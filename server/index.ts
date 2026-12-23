/**
 * ViralStudio local video server: Express + FFmpeg.
 *
 *   GET  /api/health                health check + FFmpeg version
 *   POST /api/video/upload          multipart field "video" (.mp4/.mov/.m4v) -> { fileId, duration, width, height, hasAudio }
 *   POST /api/video/detect-silence  { fileId, noiseDb?, minSilence?, pad? } -> { silences, keep, removed }
 *   POST /api/video/auto-edit       { fileId?, editBlueprint } -> 202 { jobId }  (renders in the background)
 *   GET  /api/video/job/:id         render status + progress (0..1)
 *   GET  /api/video/export/:id      streams the finished MP4 (Range support); ?download=1 to save it
 *
 *   Pro tools (each returns 202 { jobId }; poll /api/video/job/:id, the finished job carries `result`):
 *   POST /api/video/import-url      { url }  yt-dlp downloads a video into uploads -> result = upload
 *   POST /api/video/transcribe      { fileId, model?, language? }  Whisper word timestamps -> result = { language, text, words }
 *   POST /api/video/card            { kind: intro|outro, title, sub?, handle?, colors? }  HyperFrames card -> result = upload
 *   POST /api/video/remotion        { editBlueprint, words, pops, colors }  FFmpeg cut + Remotion animated captions -> export
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, GlobalFonts, type SKRSContext2D } from '@napi-rs/canvas';
import { writeCardProject, type CardInput } from './hyperframes';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMP = path.join(ROOT, 'temp');
const UPLOADS = path.join(TEMP, 'uploads');
const EXPORTS = path.join(TEMP, 'exports');
const WORK = path.join(TEMP, 'work');
for (const d of [UPLOADS, EXPORTS, WORK]) fs.mkdirSync(d, { recursive: true });

const PORT = Number(process.env.API_PORT || 8787);
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
const OUT_W = 1080, OUT_H = 1920, FPS = 30;
const ID_RE = /^[a-f0-9-]{36}$/;
const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v']);
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
const WHISPER = process.env.WHISPER_PATH || 'whisper';
const WHISPER_MODEL = process.env.WHISPER_MODEL || 'base';
const HYPERFRAMES = path.join(ROOT, 'node_modules', '.bin', 'hyperframes');
const GSAP = path.join(ROOT, 'node_modules', 'gsap', 'dist', 'gsap.min.js');
const QUIET_ENV = { ...process.env, HYPERFRAMES_NO_TELEMETRY: '1', HYPERFRAMES_SKIP_SKILLS: '1', DO_NOT_TRACK: '1' };

/* ---------- fonts for text cards (FFmpeg on this Mac has no drawtext, so cards are drawn as PNGs) ---------- */
const FONT_CANDIDATES = [
  '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
  '/Library/Fonts/Arial Bold.ttf',
  '/System/Library/Fonts/Supplemental/Verdana Bold.ttf',
];
let CARD_FONT = 'sans-serif';
for (const f of FONT_CANDIDATES) {
  if (fs.existsSync(f) && GlobalFonts.registerFromPath(f, 'CardFont')) { CARD_FONT = 'CardFont'; break; }
}

/* ---------- helpers ---------- */
type RunResult = { code: number; stdout: string; stderr: string };
function run(cmd: string, args: string[], onStdout?: (chunk: string) => void, opts: { cwd?: string; env?: NodeJS.ProcessEnv; onStderr?: (chunk: string) => void } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd: opts.cwd, env: opts.env });
    let stdout = '', stderr = '';
    p.stdout.on('data', d => { const s = d.toString(); stdout += s; onStdout?.(s); });
    p.stderr.on('data', d => { opts.onStderr?.(d.toString()); stderr += d.toString(); if (stderr.length > 200_000) stderr = stderr.slice(-100_000); });
    p.on('error', reject);
    p.on('close', code => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

type Probe = { duration: number; width: number; height: number; hasAudio: boolean; fps: number };
async function probe(file: string): Promise<Probe> {
  const r = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  if (r.code !== 0) throw new HttpError(400, 'Could not read that video. Is it a valid .mp4 or .mov?');
  const j = JSON.parse(r.stdout);
  const v = (j.streams || []).find((s: any) => s.codec_type === 'video');
  if (!v) throw new HttpError(400, 'That file has no video track.');
  const rot = Math.abs(Number(v.tags?.rotate ?? v.side_data_list?.find((x: any) => x.rotation != null)?.rotation ?? 0)) % 180;
  const [n, d] = String(v.avg_frame_rate || '30/1').split('/').map(Number);
  return {
    duration: Number(j.format?.duration || v.duration || 0),
    width: rot === 90 ? v.height : v.width,
    height: rot === 90 ? v.width : v.height,
    hasAudio: (j.streams || []).some((s: any) => s.codec_type === 'audio'),
    fps: d ? Math.round((n / d) * 100) / 100 : 30,
  };
}

type UploadMeta = Probe & { fileId: string; name: string; size: number; path: string };
const metaPath = (id: string) => path.join(UPLOADS, `${id}.json`);
function getUpload(id: unknown): UploadMeta {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new HttpError(400, 'Invalid fileId.');
  if (!fs.existsSync(metaPath(id))) throw new HttpError(404, 'Unknown fileId. Upload the footage again.');
  const m = JSON.parse(fs.readFileSync(metaPath(id), 'utf8')) as UploadMeta;
  if (!fs.existsSync(m.path)) throw new HttpError(404, 'The uploaded file is gone. Upload it again.');
  return m;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const isHex = (s: unknown): s is string => typeof s === 'string' && /^#[0-9a-f]{6}$/i.test(s);

/* ---------- silence detection ---------- */
type Range = [number, number];
async function detectSilence(m: UploadMeta, noiseDb = -35, minSilence = 0.45, pad = 0.08) {
  if (!m.hasAudio) return { silences: [] as Range[], keep: [[0, r3(m.duration)]] as Range[], removed: 0 };
  const r = await run(FFMPEG, ['-hide_banner', '-nostats', '-i', m.path, '-vn', '-af', `silencedetect=noise=${noiseDb}dB:d=${minSilence}`, '-f', 'null', '-']);
  if (r.code !== 0) throw new HttpError(500, 'FFmpeg could not analyse the audio.');
  const silences: Range[] = [];
  let open: number | null = null;
  for (const line of r.stderr.split('\n')) {
    const s = line.match(/silence_start:\s*(-?[\d.]+)/);
    const e = line.match(/silence_end:\s*([\d.]+)/);
    if (s) open = Math.max(0, Number(s[1]));
    if (e && open != null) { silences.push([r3(open), r3(Number(e[1]))]); open = null; }
  }
  if (open != null) silences.push([r3(open), r3(m.duration)]);
  // keep = everything that is not silence, with a little breathing room either side
  const keep: Range[] = [];
  let cur = 0;
  for (const [a, b] of silences) {
    const end = Math.min(m.duration, a + pad);
    if (end - cur > 0.25) keep.push([r3(cur), r3(end)]);
    cur = Math.max(cur, b - pad);
  }
  if (m.duration - cur > 0.25) keep.push([r3(cur), r3(m.duration)]);
  if (!keep.length) keep.push([0, r3(m.duration)]);
  const removed = r3(m.duration - keep.reduce((s, [a, b]) => s + (b - a), 0));
  return { silences, keep, removed };
}

/* ---------- text cards ---------- */
type Overlay = { text: string; start: number; end: number; position?: 'top' | 'center' | 'bottom' | number; color?: string; textColor?: string; size?: number };
function lum(hex: string) {
  const n = parseInt(hex.slice(1), 16), c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function wrap(ctx: SKRSContext2D, text: string, max: number) {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const w of para.split(/\s+/).filter(Boolean)) {
      const t = line ? `${line} ${w}` : w;
      if (ctx.measureText(t).width > max && line) { out.push(line); line = w; } else line = t;
    }
    out.push(line);
  }
  return out.filter(l => l.length);
}
function renderCard(o: Overlay, brandColor: string, file: string) {
  const size = Math.max(28, Math.min(140, Math.round(o.size || 64)));
  const bg = isHex(o.color) ? o.color : brandColor;
  const fg = isHex(o.textColor) ? o.textColor : lum(bg) > 0.45 ? '#1d1714' : '#ffffff';
  const probeCtx = createCanvas(10, 10).getContext('2d');
  probeCtx.font = `${size}px ${CARD_FONT}`;
  const lines = wrap(probeCtx, o.text, OUT_W * 0.78);
  const lh = Math.round(size * 1.2), padX = Math.round(size * 0.55), padY = Math.round(size * 0.38);
  const w = Math.ceil(Math.max(...lines.map(l => probeCtx.measureText(l).width)) + padX * 2);
  const h = lines.length * lh + padY * 2;
  const cv = createCanvas(w + 24, h + 24); // room for the shadow
  const ctx = cv.getContext('2d');
  ctx.shadowColor = 'rgba(0,0,0,0.28)'; ctx.shadowBlur = 16; ctx.shadowOffsetY = 6;
  ctx.fillStyle = bg;
  ctx.beginPath(); ctx.roundRect(12, 8, w, h, Math.round(size * 0.42)); ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.fillStyle = fg; ctx.font = `${size}px ${CARD_FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  lines.forEach((l, i) => ctx.fillText(l, 12 + w / 2, 8 + padY + lh * i + lh / 2));
  fs.writeFileSync(file, cv.toBuffer('image/png'));
}
const posY = (p: Overlay['position']) => typeof p === 'number' && p >= 0 && p <= 1 ? p * OUT_H : p === 'top' ? OUT_H * 0.2 : p === 'center' ? OUT_H * 0.5 : OUT_H * 0.72;

/* ---------- render jobs ---------- */
type Job = { id: string; kind?: string; status: 'queued' | 'rendering' | 'done' | 'error'; progress: number; duration: number; error?: string; output?: string; createdAt: number; segments: number; overlays: number; result?: unknown };
const jobs = new Map<string, Job>();

type Seg = { fileId: string; start: number; end: number };
type Blueprint = { segments?: (Range | Seg)[]; cropTo916?: boolean; silenceTrim?: boolean; textOverlays?: Overlay[]; activeBrand?: { name?: string; colors?: string[] }; background?: string };

async function planSegments(defaultFile: string | undefined, bp: Blueprint) {
  let segs: Seg[] = (Array.isArray(bp.segments) ? bp.segments : []).map(s => Array.isArray(s)
    ? { fileId: defaultFile ?? '', start: Number(s[0]), end: Number(s[1]) }
    : { fileId: s.fileId || defaultFile || '', start: Number(s.start), end: Number(s.end) });
  const metas = new Map<string, UploadMeta>();
  const meta = (id: string) => { if (!metas.has(id)) metas.set(id, getUpload(id)); return metas.get(id)!; };
  if (!segs.length) {
    if (!defaultFile) throw new HttpError(400, 'Send a fileId or editBlueprint.segments.');
    segs = [{ fileId: defaultFile, start: 0, end: meta(defaultFile).duration }];
  }
  if (segs.length > 400) throw new HttpError(400, 'Too many segments (max 400).');
  segs = segs.map(s => { const m = meta(s.fileId); const a = Math.max(0, Math.min(s.start, m.duration)); const b = Math.max(0, Math.min(s.end, m.duration)); return { ...s, start: r3(a), end: r3(b) }; })
    .filter(s => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end - s.start >= 0.05);
  if (bp.silenceTrim) {
    const keepBy = new Map<string, Range[]>();
    for (const id of new Set(segs.map(s => s.fileId))) keepBy.set(id, (await detectSilence(meta(id))).keep);
    segs = segs.flatMap(s => keepBy.get(s.fileId)!.map(([a, b]) => ({ ...s, start: r3(Math.max(a, s.start)), end: r3(Math.min(b, s.end)) })).filter(x => x.end - x.start >= 0.2));
  }
  if (!segs.length) throw new HttpError(400, 'Nothing left to render after trimming.');
  return { segs, meta };
}

async function render(job: Job, segs: Seg[], meta: (id: string) => UploadMeta, bp: Blueprint, outFile?: string) {
  const dir = path.join(WORK, job.id); fs.mkdirSync(dir, { recursive: true });
  const brand = (bp.activeBrand?.colors || []).find(isHex) || '#b5683f';
  const bg = isHex(bp.background) ? bp.background : '#000000';
  const crop = bp.cropTo916 !== false;
  const fit = crop
    ? `scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase,crop=${OUT_W}:${OUT_H}`
    : `scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=decrease,pad=${OUT_W}:${OUT_H}:(ow-iw)/2:(oh-ih)/2:color=${bg.replace('#', '0x')}`;

  // inputs: one per uploaded file; consecutive segments from the same file are grouped into a "run"
  const inputs: string[] = []; const idx = new Map<string, number>();
  for (const s of segs) if (!idx.has(s.fileId)) { idx.set(s.fileId, inputs.length); inputs.push(meta(s.fileId).path); }
  const runs: Seg[][] = [];
  for (const s of segs) { const last = runs[runs.length - 1]; if (last && last[0].fileId === s.fileId && s.start >= last[last.length - 1].end) last.push(s); else runs.push([s]); }

  const lines: string[] = []; const pads: string[] = [];
  runs.forEach((r, i) => {
    const k = idx.get(r[0].fileId)!; const m = meta(r[0].fileId);
    const expr = r.map(s => `between(t,${s.start.toFixed(3)},${s.end.toFixed(3)})`).join('+');
    const len = r.reduce((a, s) => a + s.end - s.start, 0);
    lines.push(`[${k}:v]fps=${FPS},select='${expr}',setpts=N/${FPS}/TB,${fit},setsar=1,format=yuv420p[v${i}]`);
    lines.push(m.hasAudio
      ? `[${k}:a]aresample=48000,aformat=channel_layouts=stereo,aselect='${expr}',asetpts=N/SR/TB[a${i}]`
      : `anullsrc=r=48000:cl=stereo,atrim=duration=${len.toFixed(3)}[a${i}]`);
    pads.push(`[v${i}][a${i}]`);
  });
  lines.push(`${pads.join('')}concat=n=${runs.length}:v=1:a=1[vc][ac]`);

  // text cards -> PNG inputs, overlaid in their time windows
  const total = segs.reduce((a, s) => a + s.end - s.start, 0);
  const overlays = (Array.isArray(bp.textOverlays) ? bp.textOverlays : [])
    .filter(o => o && typeof o.text === 'string' && o.text.trim() && Number(o.end) > Number(o.start)).slice(0, 150)
    .map(o => ({ ...o, text: o.text.trim().slice(0, 200), start: Math.max(0, Number(o.start)), end: Math.min(total, Number(o.end)) }))
    .filter(o => o.end - o.start >= 0.05);
  let last = 'vc';
  overlays.forEach((o, i) => {
    const png = path.join(dir, `card${i}.png`); renderCard(o, brand, png);
    const k = inputs.length; inputs.push(png);
    const out = i === overlays.length - 1 ? 'vout' : `o${i}`;
    lines.push(`[${last}][${k}:v]overlay=x=(W-w)/2:y=${Math.round(posY(o.position))}-h/2:enable='between(t,${o.start.toFixed(3)},${o.end.toFixed(3)})'[${out}]`);
    last = out;
  });
  if (!overlays.length) lines[lines.length - 1] = lines[lines.length - 1].replace('[vc][ac]', '[vout][ac]');

  const graph = path.join(dir, 'graph.txt'); fs.writeFileSync(graph, lines.join(';\n'));
  const output = outFile || path.join(EXPORTS, `${job.id}.mp4`);
  const args = ['-hide_banner', '-nostats', '-y', ...inputs.flatMap(f => ['-i', f]), '-/filter_complex', graph,
    '-map', '[vout]', '-map', '[ac]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-r', String(FPS),
    '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-movflags', '+faststart', '-progress', 'pipe:1', output];

  job.status = 'rendering'; job.duration = r3(total); job.segments = segs.length; job.overlays = overlays.length;
  const r = await run(FFMPEG, args, chunk => {
    const m = [...chunk.matchAll(/out_time_us=(\d+)/g)].pop();
    if (m && total > 0) job.progress = Math.min(0.99, Number(m[1]) / 1e6 / total);
  });
  fs.rmSync(dir, { recursive: true, force: true });
  if (r.code !== 0) { job.status = 'error'; job.error = 'FFmpeg failed: ' + r.stderr.split('\n').filter(Boolean).slice(-3).join(' | '); console.error(r.stderr.slice(-2000)); return; }
  job.status = 'done'; job.progress = 1; job.output = output;
}

/* ---------- app ---------- */
const app = express();
app.use(express.json({ limit: '2mb' }));

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOADS,
    filename: (req, file, cb) => cb(null, `${randomUUID()}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 4 * 1024 ** 3 },
  fileFilter: (req, file, cb) => cb(null, VIDEO_EXT.has(path.extname(file.originalname).toLowerCase())),
});

const wrapA = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

app.get('/api/health', wrapA(async (req, res) => {
  const r = await run(FFMPEG, ['-version']).catch(() => null);
  const v = async (cmd: string, args: string[]) => { const x = await run(cmd, args).catch(() => null); return x && x.code === 0 ? (x.stdout || x.stderr).trim().split('\n')[0] : null; };
  const [ytdlp, hf] = await Promise.all([v(YTDLP, ['--version']), v(HYPERFRAMES, ['--version'])]);
  const whisper = fs.existsSync(WHISPER) || (await run('which', [WHISPER]).catch(() => null))?.code === 0;
  const remotion = fs.existsSync(path.join(ROOT, 'node_modules', '@remotion', 'renderer'));
  res.json({ ok: !!r && r.code === 0, ffmpeg: r?.stdout.split('\n')[0] || null, textCards: CARD_FONT === 'CardFont' ? 'system font' : 'fallback font',
    tools: { ytdlp, whisper: whisper ? WHISPER_MODEL : null, hyperframes: hf, remotion } });
}));

app.post('/api/video/upload', upload.single('video'), wrapA(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Send one .mp4 or .mov file in the "video" field.');
  const fileId = path.basename(req.file.filename, path.extname(req.file.filename));
  try {
    const p = await probe(req.file.path);
    const meta: UploadMeta = { ...p, fileId, name: req.file.originalname, size: req.file.size, path: req.file.path };
    fs.writeFileSync(metaPath(fileId), JSON.stringify(meta));
    res.json({ fileId, name: meta.name, size: meta.size, duration: r3(p.duration), width: p.width, height: p.height, hasAudio: p.hasAudio, fps: p.fps });
  } catch (e) { fs.rmSync(req.file.path, { force: true }); throw e; }
}));

app.post('/api/video/detect-silence', wrapA(async (req, res) => {
  const m = getUpload(req.body?.fileId);
  const noise = Math.max(-80, Math.min(-10, Number(req.body?.noiseDb ?? -35)));
  const minS = Math.max(0.15, Math.min(5, Number(req.body?.minSilence ?? 0.45)));
  const pad = Math.max(0, Math.min(0.5, Number(req.body?.pad ?? 0.08)));
  res.json({ fileId: m.fileId, duration: r3(m.duration), ...(await detectSilence(m, noise, minS, pad)) });
}));

app.post('/api/video/auto-edit', wrapA(async (req, res) => {
  const bp: Blueprint = req.body?.editBlueprint || {};
  const { segs, meta } = await planSegments(req.body?.fileId, bp);
  const job: Job = { id: randomUUID(), status: 'queued', progress: 0, duration: 0, createdAt: Date.now(), segments: 0, overlays: 0 };
  jobs.set(job.id, job);
  render(job, segs, meta, bp).catch(e => { job.status = 'error'; job.error = String(e?.message || e); });
  res.status(202).json({ jobId: job.id, statusUrl: `/api/video/job/${job.id}`, exportUrl: `/api/video/export/${job.id}` });
}));

// streams an uploaded original, so the editor can preview it again after a page reload
app.get('/api/video/file/:id', (req, res, next) => {
  try { const m = getUpload(req.params.id); res.sendFile(m.path, { headers: { 'Content-Type': m.path.endsWith('.mov') ? 'video/quicktime' : 'video/mp4' } }); }
  catch (e) { next(e); }
});

/* ---------- pro tools: yt-dlp, Whisper, HyperFrames, Remotion ---------- */
function startJob(kind: string, work: (job: Job) => Promise<void>) {
  const job: Job = { id: randomUUID(), kind, status: 'rendering', progress: 0, duration: 0, createdAt: Date.now(), segments: 0, overlays: 0 };
  jobs.set(job.id, job);
  work(job).then(() => { if (job.status !== 'error') { job.status = 'done'; job.progress = 1; } })
    .catch(e => { job.status = 'error'; job.error = String(e?.message || e); console.error(`[${kind}]`, e); });
  return job;
}
async function saveUpload(file: string, name: string): Promise<UploadMeta> {
  const fileId = path.basename(file, path.extname(file));
  const p = await probe(file);
  const meta: UploadMeta = { ...p, fileId, name, size: fs.statSync(file).size, path: file };
  fs.writeFileSync(metaPath(fileId), JSON.stringify(meta));
  return meta;
}
const pubUpload = (m: UploadMeta) => ({ fileId: m.fileId, name: m.name, size: m.size, duration: r3(m.duration), width: m.width, height: m.height, hasAudio: m.hasAudio, fps: m.fps });

// yt-dlp: download a video from a link (Instagram, TikTok, YouTube, ...) into uploads
app.post('/api/video/import-url', (req, res) => {
  const url = String(req.body?.url || '').trim();
  let u: URL; try { u = new URL(url); } catch { res.status(400).json({ error: 'Paste a full link that starts with https://' }); return; }
  if (!/^https?:$/.test(u.protocol) || /^(localhost|127\.|10\.|192\.168\.|\[)/.test(u.hostname)) { res.status(400).json({ error: 'Only public http(s) links can be imported.' }); return; }
  const job = startJob('import', async job => {
    const id = randomUUID();
    const args = ['--no-playlist', '--no-warnings', '--newline', '--progress', '--progress-template', 'download:%(progress._percent_str)s',
      '-f', 'bv*[vcodec^=avc1][height<=1920]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b', '--merge-output-format', 'mp4', '--max-filesize', '2G',
      '-o', path.join(UPLOADS, `${id}.%(ext)s`), '--print', 'before_dl:title', '--print', 'after_move:filepath'];
    if (process.env.YTDLP_COOKIES_BROWSER) args.push('--cookies-from-browser', process.env.YTDLP_COOKIES_BROWSER);
    args.push(url);
    const lines: string[] = [];
    const r = await run(YTDLP, args, chunk => {
      for (const l of chunk.split('\n')) { const m = l.match(/^\s*([\d.]+)%\s*$/); if (m) job.progress = Math.min(0.97, Number(m[1]) / 100); else if (l.trim()) lines.push(l.trim()); }
    });
    if (r.code !== 0) {
      const err = r.stderr.split('\n').reverse().find(l => /ERROR/.test(l)) || 'yt-dlp could not download that link.';
      throw new Error(err.replace(/^ERROR:\s*/, '').replace(/\[[^\]]+\]\s*/g, '').slice(0, 220));
    }
    const file = lines.reverse().find(l => l.startsWith(UPLOADS)) || fs.readdirSync(UPLOADS).map(f => path.join(UPLOADS, f)).find(f => path.basename(f).startsWith(id) && !f.endsWith('.json'));
    if (!file || !fs.existsSync(file)) throw new Error('The download finished but no video file was found.');
    const title = (lines.find(l => !l.startsWith(UPLOADS)) || 'Imported video').replace(/[\\/:*?"<>|]/g, '').slice(0, 60);
    job.result = pubUpload(await saveUpload(file, `${title}.mp4`));
  });
  res.status(202).json({ jobId: job.id, statusUrl: `/api/video/job/${job.id}` });
});

// Whisper: word-level transcript of an uploaded file (cached next to the upload)
type TWord = { text: string; start: number; end: number };
app.post('/api/video/transcribe', (req, res, next) => {
  let m: UploadMeta; try { m = getUpload(req.body?.fileId); } catch (e) { next(e); return; }
  const model = /^[a-z0-9.\-]{2,20}$/i.test(String(req.body?.model || '')) ? String(req.body.model) : WHISPER_MODEL;
  const language = /^[a-z]{2}$/i.test(String(req.body?.language || '')) ? String(req.body.language) : '';
  const cache = path.join(UPLOADS, `${m.fileId}.whisper-${model}${language ? '-' + language : ''}.json`);
  const job = startJob('transcribe', async job => {
    if (fs.existsSync(cache)) { job.result = JSON.parse(fs.readFileSync(cache, 'utf8')); return; }
    if (!m.hasAudio) { job.result = { language: null, text: '', words: [] }; return; }
    const dir = path.join(WORK, job.id); fs.mkdirSync(dir, { recursive: true });
    const wav = path.join(dir, 'audio.wav');
    const a = await run(FFMPEG, ['-hide_banner', '-v', 'error', '-y', '-i', m.path, '-vn', '-ac', '1', '-ar', '16000', wav]);
    if (a.code !== 0) throw new Error('FFmpeg could not extract the audio.');
    job.duration = m.duration;
    const args = [wav, '--model', model, '--word_timestamps', 'True', '--output_format', 'json', '--output_dir', dir, '--fp16', 'False', '--verbose', 'False'];
    if (language) args.push('--language', language);
    const r = await run(WHISPER, args, undefined, { onStderr: c => { const p = [...c.matchAll(/(\d+)\/(\d+) \[/g)].pop(); if (p) job.progress = Math.min(0.97, Number(p[1]) / Number(p[2])); } });
    if (r.code !== 0) throw new Error('Whisper failed: ' + r.stderr.split('\n').filter(Boolean).slice(-1)[0]);
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'audio.json'), 'utf8'));
    const words: TWord[] = [];
    for (const seg of j.segments || []) for (const w of seg.words || []) {
      const raw = String(w.word || ''); const text = raw.trim(); if (!text) continue;
      const last = words[words.length - 1];
      if (last && !/^\s/.test(raw)) { last.text += text; last.end = r3(w.end); } // "$10" + ",000" -> "$10,000"
      else words.push({ text, start: r3(w.start), end: r3(w.end) });
    }
    fs.rmSync(dir, { recursive: true, force: true });
    const result = { language: j.language || null, text: String(j.text || '').trim(), words, model };
    fs.writeFileSync(cache, JSON.stringify(result));
    job.result = result;
  });
  res.status(202).json({ jobId: job.id, statusUrl: `/api/video/job/${job.id}` });
});

// HyperFrames: animated intro / outro card in brand colours, saved as a new upload
app.post('/api/video/card', (req, res) => {
  const b = req.body || {};
  const title = String(b.title || '').trim().slice(0, 140);
  if (!title) { res.status(400).json({ error: 'The card needs a title.' }); return; }
  const card: CardInput = { kind: b.kind === 'outro' ? 'outro' : 'intro', title, sub: String(b.sub || '').slice(0, 90), handle: String(b.handle || '').slice(0, 40),
    colors: (Array.isArray(b.colors) ? b.colors : []).filter(isHex).slice(0, 6), duration: Number(b.duration) || undefined };
  const job = startJob('card', async job => {
    const dir = path.join(WORK, job.id); writeCardProject(dir, card, GSAP);
    const id = randomUUID(); const out = path.join(UPLOADS, `${id}.mp4`);
    const r = await run(HYPERFRAMES, ['render', '-o', out], chunk => {
      const m = [...chunk.matchAll(/@hf-progress (\{.*\})/g)].pop(); if (m) { try { job.progress = Math.min(0.97, JSON.parse(m[1]).pct / 100); } catch { /* ignore */ } }
    }, { cwd: dir, env: QUIET_ENV });
    fs.rmSync(dir, { recursive: true, force: true });
    if (r.code !== 0 || !fs.existsSync(out)) throw new Error('HyperFrames could not render the card: ' + (r.stderr || r.stdout).split('\n').filter(Boolean).slice(-2).join(' '));
    job.result = pubUpload(await saveUpload(out, `${card.kind === 'intro' ? 'Intro' : 'Outro'} card.mp4`));
  });
  res.status(202).json({ jobId: job.id, statusUrl: `/api/video/job/${job.id}` });
});

// Remotion: FFmpeg cuts and crops, then Remotion animates word-by-word captions and pop-outs on top
let remotionBundle: Promise<string> | null = null;
app.post('/api/video/remotion', wrapA(async (req, res) => {
  const bp: Blueprint = { ...(req.body?.editBlueprint || {}), textOverlays: [] };
  const { segs, meta } = await planSegments(req.body?.fileId, bp);
  const words = (Array.isArray(req.body?.words) ? req.body.words : []).filter((w: any) => w && typeof w.text === 'string' && Number(w.end) > Number(w.start))
    .slice(0, 3000).map((w: any) => ({ text: w.text.slice(0, 40), start: Number(w.start), end: Number(w.end) }));
  const pops = (Array.isArray(req.body?.pops) ? req.body.pops : []).filter((p: any) => p && typeof p.text === 'string' && Number(p.end) > Number(p.start))
    .slice(0, 40).map((p: any) => ({ text: p.text.slice(0, 40), start: Number(p.start), end: Number(p.end), y: Math.max(0.1, Math.min(0.9, Number(p.y) || 0.3)) }));
  const cols: string[] = (Array.isArray(req.body?.colors) ? req.body.colors : []).filter(isHex);
  const job = startJob('remotion', async job => {
    const base: Job = { id: randomUUID(), status: 'queued', progress: 0, duration: 0, createdAt: Date.now(), segments: 0, overlays: 0 };
    const baseFile = path.join(EXPORTS, `${base.id}.mp4`);
    const tick = setInterval(() => { job.progress = base.progress * 0.3; }, 250);
    await render(base, segs, meta, bp, baseFile).finally(() => clearInterval(tick));
    if (base.status === 'error') throw new Error(base.error);
    job.duration = base.duration; job.segments = base.segments; job.overlays = words.length + pops.length;
    const { bundle } = await import('@remotion/bundler');
    const { selectComposition, renderMedia } = await import('@remotion/renderer');
    remotionBundle ??= bundle({ entryPoint: path.join(ROOT, 'server', 'remotion', 'index.ts') }).catch(e => { remotionBundle = null; throw e; });
    const serveUrl = await remotionBundle;
    job.progress = 0.35;
    const inputProps = { videoSrc: `http://127.0.0.1:${PORT}/api/video/export/${base.id}`, duration: base.duration, words, pops,
      accent: cols[0] || '#b5683f', pop: cols.find(c => c !== cols[0]) || '#f3dc8a', captionY: 0.72 };
    const composition = await selectComposition({ serveUrl, id: 'Reel', inputProps });
    await renderMedia({ composition, serveUrl, codec: 'h264', audioCodec: 'aac', pixelFormat: 'yuv420p', inputProps,
      outputLocation: path.join(EXPORTS, `${job.id}.mp4`), onProgress: ({ progress }) => { job.progress = 0.35 + progress * 0.64; } });
    fs.rmSync(baseFile, { force: true });
  });
  res.status(202).json({ jobId: job.id, statusUrl: `/api/video/job/${job.id}`, exportUrl: `/api/video/export/${job.id}` });
}));

app.get('/api/video/job/:id', (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j) { res.status(404).json({ error: 'Unknown render job.' }); return; }
  const { output, ...pub } = j; res.json(pub);
});

app.get('/api/video/export/:id', (req, res) => {
  const id = req.params.id;
  if (!ID_RE.test(id)) { res.status(400).json({ error: 'Invalid id.' }); return; }
  const file = path.join(EXPORTS, `${id}.mp4`);
  if (!fs.existsSync(file)) { const j = jobs.get(id); res.status(j && j.status !== 'done' ? 409 : 404).json({ error: j ? `Render is ${j.status}.` : 'No such export.' }); return; }
  if (req.query.download) res.download(file, `viralstudio-reel-${new Date().toISOString().slice(0, 10)}.mp4`);
  else res.sendFile(file, { headers: { 'Content-Type': 'video/mp4' } });
});

app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  const status = err instanceof HttpError ? err.status : err?.code === 'LIMIT_FILE_SIZE' ? 413 : 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: status === 500 ? 'Something went wrong on the video server.' : err.message });
});

app.listen(PORT, '127.0.0.1', () => console.log(`ViralStudio video server on http://127.0.0.1:${PORT} (temp files in ${TEMP})`));
