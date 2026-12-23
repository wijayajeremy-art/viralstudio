/**
 * ViralStudio Remotion composition: the FFmpeg-cut 9:16 video with kinetic, word-by-word
 * captions timed by Whisper (active word highlighted in the brand colour) and spring-in pop-out cards.
 */
import React from 'react';
import { AbsoluteFill, OffthreadVideo, Sequence, spring, useCurrentFrame, useVideoConfig } from 'remotion';

export type Word = { text: string; start: number; end: number };
export type Pop = { text: string; start: number; end: number; y?: number };
export type ReelProps = {
  videoSrc: string;
  duration: number;
  words: Word[];
  pops: Pop[];
  accent: string;
  pop: string;
  captionY: number;
};

type Chunk = { start: number; end: number; words: Word[] };
function chunkWords(words: Word[], total: number): Chunk[] {
  const out: Chunk[] = [];
  let cur: Word[] = [];
  const flush = () => { if (cur.length) out.push({ start: cur[0].start, end: cur[cur.length - 1].end, words: cur }); cur = []; };
  words.forEach((w, i) => {
    const prev = words[i - 1];
    if (cur.length && (cur.length >= 3 || w.start - prev.end > 0.35 || /[.!?,]$/.test(prev.text))) flush();
    cur.push(w);
  });
  flush();
  // hold each chunk until the next one starts (max +0.4s), so captions don't flicker
  return out.map((c, i) => ({ ...c, end: Math.min(out[i + 1]?.start ?? total, c.end + 0.4) }));
}

const font = '"Helvetica Neue", Helvetica, Arial, sans-serif';

const CaptionChunk: React.FC<{ chunk: Chunk; accent: string; y: number }> = ({ chunk, accent, y }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const t = chunk.start + frame / fps;
  const enter = spring({ frame, fps, config: { damping: 14, stiffness: 180 } });
  return (
    <AbsoluteFill style={{ justifyContent: 'flex-start', alignItems: 'center' }}>
      <div style={{ position: 'absolute', top: `${y * 100}%`, transform: `translateY(-50%) scale(${0.82 + 0.18 * enter})`, width: '86%', textAlign: 'center', fontFamily: font, fontWeight: 900, fontSize: 92, lineHeight: 1.1, letterSpacing: '-0.02em', textTransform: 'uppercase' }}>
        {chunk.words.map((w, i) => {
          const active = t >= w.start && t < w.end + 0.05;
          const wf = Math.max(0, Math.round((t - w.start) * fps));
          const bump = active ? spring({ frame: wf, fps, config: { damping: 10, stiffness: 260 } }) : 0;
          return (
            <span key={i} style={{ display: 'inline-block', margin: '0 10px', padding: '2px 16px', borderRadius: 18, color: '#fff', background: active ? accent : 'transparent', transform: `scale(${1 + 0.12 * bump}) rotate(${active ? -2 : 0}deg)`, WebkitTextStroke: active ? '0px' : '10px #000', paintOrder: 'stroke fill', textShadow: '0 6px 18px rgba(0,0,0,.35)' }}>
              {w.text}
            </span>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};

const PopCard: React.FC<{ text: string; color: string; y: number; len: number }> = ({ text, color, y, len }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const inS = spring({ frame, fps, config: { damping: 11, stiffness: 200 } });
  const outS = spring({ frame: frame - Math.round((len - 0.25) * fps), fps, config: { damping: 20, stiffness: 220 } });
  const s = Math.max(0, inS - outS);
  return (
    <AbsoluteFill>
      <div style={{ position: 'absolute', left: '50%', top: `${y * 100}%`, transform: `translate(-50%,-50%) scale(${s}) rotate(${-4 + 4 * inS}deg)`, background: color, color: '#1d1714', fontFamily: font, fontWeight: 900, fontSize: 84, padding: '26px 52px', borderRadius: 36, boxShadow: '0 18px 40px rgba(0,0,0,.3)', whiteSpace: 'nowrap', maxWidth: '90%' }}>
        {text}
      </div>
    </AbsoluteFill>
  );
};

export const Reel: React.FC<ReelProps> = ({ videoSrc, duration, words, pops, accent, pop, captionY }) => {
  const { fps } = useVideoConfig();
  const chunks = chunkWords(words, duration);
  const f = (s: number) => Math.max(0, Math.round(s * fps));
  return (
    <AbsoluteFill style={{ background: '#000' }}>
      {videoSrc ? <OffthreadVideo src={videoSrc} /> : null}
      {chunks.map((c, i) => (
        <Sequence key={`c${i}`} from={f(c.start)} durationInFrames={Math.max(1, f(c.end) - f(c.start))} layout="none">
          <CaptionChunk chunk={c} accent={accent} y={captionY} />
        </Sequence>
      ))}
      {pops.map((p, i) => (
        <Sequence key={`p${i}`} from={f(p.start)} durationInFrames={Math.max(1, f(p.end) - f(p.start))} layout="none">
          <PopCard text={p.text} color={pop} y={p.y ?? 0.3} len={p.end - p.start} />
        </Sequence>
      ))}
    </AbsoluteFill>
  );
};
