/**
 * HyperFrames (HeyGen, open source): HTML + GSAP compositions rendered to MP4 by headless Chrome.
 * ViralStudio uses it for animated intro (hook) and outro (CTA) cards in the brand's colours.
 */
import fs from 'node:fs';
import path from 'node:path';

export type CardInput = {
  kind: 'intro' | 'outro';
  title: string;
  sub?: string;
  handle?: string;
  colors?: string[];
  duration?: number;
};

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const isHex = (s: unknown): s is string => typeof s === 'string' && /^#[0-9a-f]{6}$/i.test(s);
function lum(hex: string) {
  const n = parseInt(hex.slice(1), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

export function cardHtml(c: CardInput) {
  const cols = (c.colors || []).filter(isHex);
  const accent = cols[0] || '#b5683f';
  const ground = cols.find(x => lum(x) > 0.6) || '#f6efe6';
  const pop = cols.find(x => x !== accent && x !== ground) || '#f3dc8a';
  const ink = lum(ground) > 0.45 ? '#1d1714' : '#ffffff';
  const onAccent = lum(accent) > 0.45 ? '#1d1714' : '#ffffff';
  const dur = Math.max(1.5, Math.min(6, Number(c.duration) || (c.kind === 'intro' ? 2.8 : 3.2)));
  const words = c.title.trim().split(/\s+/).slice(0, 18);
  const size = words.length <= 4 ? 150 : words.length <= 8 ? 118 : 92;
  const wordSpans = words.map((w, i) => `<span class="w" id="w${i}">${esc(w)}</span>`).join(' ');
  const sub = c.sub?.trim() ? `<div id="sub">${esc(c.sub.trim().slice(0, 90))}</div>` : '';
  const handle = c.handle?.trim() ? `<div id="handle">${esc(c.handle.trim().slice(0, 40))}</div>` : '';
  const pill = c.kind === 'outro' ? `<div id="pill">Follow for more</div>` : '';
  return `<!doctype html>
<html lang="en" data-resolution="portrait">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=1080, height=1920" />
<script src="gsap.min.js"></script>
<style>
  :root { --ground:${ground}; --ink:${ink}; --accent:${accent}; --pop:${pop}; --on-accent:${onAccent}; }
  * { margin:0; padding:0; box-sizing:border-box; }
  html, body { width:1080px; height:1920px; overflow:hidden; background:var(--ground); }
  #root { width:100%; height:100%; position:relative; font-family:"Helvetica Neue", Helvetica, Arial, sans-serif; color:var(--ink); }
  #blob { position:absolute; width:1500px; height:1500px; border-radius:50%; background:var(--accent); left:-210px; top:${c.kind === 'intro' ? '1180px' : '-760px'}; }
  #blob2 { position:absolute; width:520px; height:520px; border-radius:50%; background:var(--pop); right:-160px; top:${c.kind === 'intro' ? '170px' : '1420px'}; }
  #stack { position:absolute; left:90px; right:90px; top:0; bottom:0; display:flex; flex-direction:column; justify-content:center; gap:44px; }
  #title { font-size:${size}px; line-height:1.02; font-weight:800; letter-spacing:-0.035em; }
  .w { display:inline-block; }
  .w.hi { color:var(--accent); }
  #sub { font-size:52px; line-height:1.2; font-weight:500; opacity:.8; }
  #handle { position:absolute; left:90px; bottom:150px; font-size:44px; font-weight:700; letter-spacing:-0.01em; ${c.kind === 'intro' ? 'color:var(--on-accent);' : ''} }
  #pill { align-self:flex-start; background:var(--accent); color:var(--on-accent); font-size:54px; font-weight:800; padding:26px 54px; border-radius:999px; }
</style>
</head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${dur}" data-width="1080" data-height="1920">
  <div id="blob" class="clip" data-start="0" data-duration="${dur}" data-track-index="0"></div>
  <div id="blob2" class="clip" data-start="0" data-duration="${dur}" data-track-index="1"></div>
  <div id="stack" class="clip" data-start="0" data-duration="${dur}" data-track-index="2">
    <div id="title">${wordSpans}</div>
    ${sub}
    ${pill}
  </div>
  ${handle ? handle.replace('<div id="handle">', `<div id="handle" class="clip" data-start="0" data-duration="${dur}" data-track-index="3">`) : ''}
</div>
<script>
  const tl = gsap.timeline({ paused: true });
  const n = ${words.length};
  document.getElementById('w' + Math.max(0, n - 1)).classList.add('hi');
  tl.fromTo('#blob', { scale: 0.6, opacity: 0 }, { scale: 1, opacity: 1, duration: 0.7, ease: 'power3.out' }, 0);
  tl.fromTo('#blob2', { scale: 0 }, { scale: 1, duration: 0.6, ease: 'back.out(1.6)' }, 0.15);
  for (let i = 0; i < n; i++) tl.fromTo('#w' + i, { y: 70, opacity: 0, rotate: 4 }, { y: 0, opacity: 1, rotate: 0, duration: 0.38, ease: 'power4.out' }, 0.2 + i * Math.min(0.11, 1.1 / n));
  ${sub ? "tl.fromTo('#sub', { y: 30, opacity: 0 }, { y: 0, opacity: 0.8, duration: 0.4, ease: 'power3.out' }, 0.35 + n * Math.min(0.11, 1.1 / n));" : ''}
  ${pill ? "tl.fromTo('#pill', { scale: 0.4, opacity: 0 }, { scale: 1, opacity: 1, duration: 0.45, ease: 'back.out(2)' }, 0.5 + n * Math.min(0.11, 1.1 / n));" : ''}
  ${handle ? "tl.fromTo('#handle', { opacity: 0, y: 20 }, { opacity: 1, y: 0, duration: 0.4 }, 0.6);" : ''}
  tl.to('#stack', { y: -40, duration: ${dur}, ease: 'none' }, 0);
  tl.to('#root', { opacity: 0, duration: 0.25 }, ${dur} - 0.25);
  window.__timelines["main"] = tl;
  tl.seek(0);
</script>
</body>
</html>`;
}

/** Writes a self-contained HyperFrames project (index.html + local GSAP) into dir. */
export function writeCardProject(dir: string, c: CardInput, gsapPath: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), cardHtml(c));
  fs.copyFileSync(gsapPath, path.join(dir, 'gsap.min.js'));
  fs.writeFileSync(path.join(dir, 'hyperframes.json'), JSON.stringify({ paths: { assets: 'assets' }, media: { autoProxy: false } }, null, 2));
}
