# ViralStudio (local video server)

Runs the ViralStudio app on your Mac with real FFmpeg rendering for the Edits tab.

## Setup (once)

```bash
brew install ffmpeg node yt-dlp openai-whisper
npm install
npx remotion browser ensure
```

Remotion, HyperFrames and GSAP come in with `npm install`. HyperFrames downloads its own headless Chrome on its first render.

## Run

```bash
npm run dev
```

Open http://localhost:5173. Vite serves the app and forwards `/api/*` to the Express video server on port 8787.

## In Edits → AI edit actions

- **Upload Raw Footage**: sends .mp4/.mov clips to the server (`temp/uploads/`) and puts them in the 9:16 preview.
- **Auto-Cut Silences**: FFmpeg `silencedetect` finds pauses and splits the timeline around them.
- **Render & Download MP4**: FFmpeg trims and joins the kept clips, crops to 1080×1920, burns in your text layers as brand-coloured cards and exports H.264/AAC to `temp/exports/`.

## Pro tools (second row of the bar)

- **Import from link** (yt-dlp): downloads a video from Instagram, TikTok, YouTube and most sites into your footage. Private or login-only posts fail unless you start the server with `YTDLP_COOKIES_BROWSER=chrome npm run dev`. Keep yt-dlp fresh with `brew upgrade yt-dlp`. Only import videos you made or have permission to use.
- **Synced captions** (Whisper): transcribes each talking clip with word timestamps and rebuilds the captions lane so every caption lands when you say it. The Captions stage uses these words automatically once they exist. Change the model with `WHISPER_MODEL=small npm run dev` (more accurate, slower). Transcripts are cached in `temp/uploads/`.
- **Intro / outro card** (HyperFrames): renders an animated card in your brand colours and handle, and puts it at the start or end of the timeline. The Cut stage keeps it there.
- **Render animated captions** (Remotion): FFmpeg cuts and crops, then Remotion adds bold word-by-word captions (the spoken word is highlighted in your brand colour) and spring-in pop-outs. The composition is in `server/remotion/Reel.tsx`. Remotion is free for individuals and companies of up to 3 people; bigger teams need a company licence (remotion.dev/license).

The server render covers cuts, 9:16 crop and text. B-roll overlays, music, effects, keyframes, emoji stickers and speed changes are only in the in-browser Export for now.

## API

| Route | What it does |
| --- | --- |
| `GET /api/health` | FFmpeg check |
| `POST /api/video/upload` | multipart field `video` → `{ fileId, duration, width, height, hasAudio }` |
| `POST /api/video/detect-silence` | `{ fileId, noiseDb?=-35, minSilence?=0.45 }` → `{ silences, keep, removed }` |
| `POST /api/video/auto-edit` | `{ fileId, editBlueprint: { segments: [[start,end]] or [{fileId,start,end}], cropTo916, silenceTrim, textOverlays: [{text,start,end,position,color}], activeBrand: { colors } } }` → `{ jobId }` |
| `POST /api/video/import-url` | `{ url }` → job; result is an upload (yt-dlp) |
| `POST /api/video/transcribe` | `{ fileId, model?, language? }` → job; result `{ language, text, words: [{text,start,end}] }` (Whisper) |
| `POST /api/video/card` | `{ kind: intro\|outro, title, sub?, handle?, colors? }` → job; result is an upload (HyperFrames) |
| `POST /api/video/remotion` | `{ editBlueprint, words, pops, colors }` → job + exportUrl (FFmpeg + Remotion) |
| `GET /api/video/job/:id` | status and progress of any job |
| `GET /api/video/export/:id` | streams the MP4 (`?download=1` to save) |

`temp/` is git-ignored. Delete it any time to free space.
