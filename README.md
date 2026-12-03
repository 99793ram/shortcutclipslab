# LocalClip

Local OpusClip-style MVP: paste a YouTube URL → download → transcribe → find highlights → render vertical 9:16 Shorts with captions. Runs entirely on your machine. No paid APIs. No watermark.

## Stack

| Layer | Tool |
| --- | --- |
| Frontend | React + Vite (JS) |
| Backend | Node.js + Express (JS) |
| Download | `yt-dlp` |
| Transcription | Python + `faster-whisper` |
| Rendering | FFmpeg |
| Storage | Local JSON + files under `data/` |

## System dependencies

Install these on Linux before running:

```bash
# FFmpeg (system). LocalClip also bundles imageio-ffmpeg as a fallback
# because some static ffmpeg builds crash (exit -11) on YouTube streams.
sudo apt update && sudo apt install -y ffmpeg

# yt-dlp (recommended: standalone binary)
curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o ~/.local/bin/yt-dlp
chmod a+rx ~/.local/bin/yt-dlp
# ensure ~/.local/bin is on your PATH

# Node 22+ is required for yt-dlp YouTube JS challenges (--js-runtimes node)
node -v

# Python + venv tooling
sudo apt install -y python3 python3-pip python3-venv
```

Also requires **Node.js 18+** and **npm**.

Verify:

```bash
ffmpeg -version
yt-dlp --version
node -v
```

## Install

```bash
cd localclip/server
npm install
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

cd ../client
npm install
```

The server prefers `server/.venv/bin/python` automatically when present (override with `LOCALCLIP_PYTHON`).

## Run

Terminal 1 — API (port **4000**):

```bash
cd localclip/server
npm run dev
```

Terminal 2 — UI (port **5173**, proxies `/api` → Express):

```bash
cd localclip/client
npm run dev
```

Open **http://localhost:5173**

## Example usage

1. Paste a **public** YouTube URL on the home page.
2. Optionally adjust max clips / min–max seconds (defaults: 5 clips, 20–40s).
3. Click **Generate Clips**.
4. Watch progress: download → transcribe → highlights → render.
5. Preview vertical clips, download the MP4s, and grab a JPG thumbnail generated with each clip.

Health check: `GET http://localhost:4000/api/health` → `{ "ok": true }`

## Data layout

```
data/
  input/         # downloaded source videos
  transcripts/   # Whisper JSON
  clips/         # rendered 9:16 mp4s
  jobs/          # per-job JSON state
```

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4000` | Express port |
| `WHISPER_MODEL` | `tiny` | faster-whisper model size (`tiny` is much faster on CPU; use `base` for quality) |
| `LOCALCLIP_LANGUAGE` / `WHISPER_LANGUAGE` | `hi` (subs on) / `en` (subs off) | Caption + Whisper language (`hi`, `en`, or `auto`). Subtitles off defaults to English so title/caption stay Latin. |
| `LOCALCLIP_PYTHON` | `server/.venv/bin/python` if present | Python used for transcription |
| `MAX_VIDEO_SECONDS` | `0` (unlimited) | Optional hard cap; long VODs allowed by default |
| `DOWNLOAD_TIMEOUT_MS` | `6h` | yt-dlp timeout for long downloads |
| `TRANSCRIBE_TIMEOUT_MS` | `8h` | Whisper timeout for long videos |
| `USE_LLM_HIGHLIGHTER` | `false` | Future Ollama path; heuristic used when false |
| `LOCALCLIP_COOKIES` / `YTDLP_COOKIES` | — | Path to Netscape `cookies.txt` for YouTube bot checks |
| `LOCALCLIP_COOKIES_FROM_BROWSER` | auto (`chrome` if installed) | Browser for `--cookies-from-browser` |
| `LOCALCLIP_NO_BROWSER_COOKIES` | unset | Set `1` to disable auto browser cookies |

### YouTube “Sign in to confirm you’re not a bot”

LocalClip uses the project venv’s `yt-dlp` with:
- Chrome/Firefox cookies (`--cookies-from-browser`)
- EJS challenge solver (`--remote-components ejs:github`)

Stay logged into YouTube in Chrome, then retry. Or place exported cookies at `localclip/data/youtube.cookies.txt`.

```bash
cd localclip/server
source .venv/bin/activate
pip install -r requirements.txt   # includes yt-dlp + secretstorage
```

Prompt drafts for a future LLM highlighter live in `server/prompts.md`.

## API

- `POST /api/jobs` — create job `{ url, maxClips, minSeconds, maxSeconds }`
- `GET /api/jobs/:id` — poll status + clips
- `GET /api/clips/:filename` — stream mp4
- `GET /api/health` — liveness

## Notes

- First Whisper run downloads the model weights (needs network once).
- Private / age-gated / unavailable videos will fail with a readable error.
- Highlight picking is a local heuristic in v1 (excitement keywords, speech density, Q&A patterns, CTA penalties).
