# Overlay Studio — deployment & operations note

## What it is

An OBS-style **1920x1080 Overlay Studio** screen in the ARS-Live dashboard
(`/overlay`). The user uploads one HTML file (the **Browser Source**) plus an
optional music file (the **Media Source**). Starting the overlay:

1. Starts **Xvfb** on a virtual display (`:99`, falls back to `:98`–`:95`) at
   1920x1080x24.
2. Starts **Chromium** in kiosk mode on that display, loading the uploaded
   HTML from `http://127.0.0.1:3000/api/overlay-serve/<random-dir>/<file>.html`.
3. Starts **FFmpeg** capturing the display with `x11grab` (30 fps), scaling
   to the chosen quality (720p default / 1080p), mixing the looped music
   file as AAC audio, and streaming FLV to the overlay's RTMP URL
   (same YouTube RTMP/key flow as normal streams).

A watchdog checks the stack every 10 s: a dead Chromium is relaunched; a
dead FFmpeg/Xvfb restarts the whole stack (up to 3 attempts, then the
overlay is marked `error` with the reason shown in the UI). Concurrency
policy: **per user, max ONE live stream at a time** (your overlay OR your
video), and **server-wide cap** (`MAX_CONCURRENT_STREAMS`, default 3 —
3 users for now).
Starting an overlay does NOT stop another one — if you already have a
live stream, or the server is at its cap, the start is refused.

If the Node server restarts while an overlay was live, the next
`/api/overlay/status` or `/api/overlay/list` call (the dashboard polls
every 5 s) resumes it automatically — so a container restart does not
leave the stream stopped.

## Browser Source Properties (OBS-like)

Like an OBS Browser Source, each overlay has **Width** (default 1920),
**Height** (default 1080) and **Custom CSS** (default = OBS's own default:
`body { background-color: rgba(0, 0, 0, 0); margin: 0px auto; overflow: hidden; }`).

- The **Xvfb screen, Chromium window and FFmpeg capture size all use the
  overlay's Width × Height**, so the page fills the stream frame exactly
  like it does in OBS — no more dashboard sitting small in a corner with
  white space around it.
- The **Custom CSS is injected as a `<style>` block** into the HTML when
  `overlay-serve` serves it (before `</head>`), for both the server's
  Chromium and the dashboard preview. The CSP `sandbox` header still
  applies, so this does not weaken the C2 fix.
- Overlays uploaded **before** this feature get Width 1920, Height 1080
  and the OBS default CSS automatically (DB migration backfill) — no
  re-upload needed. Restart a running overlay after deploy to pick them up.
- The stage preview scales to the selected overlay's Width × Height.

## Encoder settings (YouTube Stream Health)

- **Keyframes every 2 s** (`-g 60 -keyint_min 60 -sc_threshold 0` at
  30 fps) in both the overlay encoder and the video-stream encoder.
  YouTube requires ≤ 4 s; libx264's default GOP of 250 frames is 8.3 s,
  which YouTube flagged as an error.
- **Bitrate targets = YouTube's recommendations**: 720p → 2500 Kbps,
  1080p → 4500 Kbps, with `-minrate` set to the same value so mostly
  static dashboard frames are padded to the target instead of dropping
  to ~400 Kbps (YouTube's low-bitrate warning).

## Files changed / added

Modified:
- `lib/database.ts` — new `overlays` table (`CREATE TABLE IF NOT EXISTS`).
- `lib/ffmpeg.ts` — `qualityPresets` exported (reused by the overlay encoder).
- `lib/storage.ts` — `isAudioFile()` / `isHtmlFile()` helpers.
- `components/Layout.tsx` — "Overlay Studio" nav item.
- `pages/dashboard/index.tsx` — "Open Overlay Studio" quick action.

Added:
- `lib/overlay.ts` — Xvfb + Chromium + FFmpeg lifecycle, watchdog, resume.
- `pages/api/overlay/upload.ts` — upload HTML + music, creates overlay row.
- `pages/api/overlay/list.ts` — list overlays (in-memory status override).
- `pages/api/overlay/start.ts` — start overlay stream.
- `pages/api/overlay/stop.ts` — stop overlay stream.
- `pages/api/overlay/status.ts` — running overlay + bitrate/fps + restarts.
- `pages/api/overlay/delete.ts` — stop + delete files + row.
- `pages/api/overlay-serve/[...path].ts` — serves overlay files with correct
  MIME types (no login — Chromium has no session; the random 32-hex
  directory name is the protection).
- `pages/overlay/index.tsx` — Overlay Studio UI (1920x1080 scaled preview
  with Interact toggle, upload form, overlay list, live status).
- `OVERLAY-STUDIO.md` — this note.

No auth/login code was touched. No new npm dependencies.

## Prerequisites (one-time)

```bash
sudo apt update && sudo apt install -y chromium xvfb fonts-liberation fonts-noto-color-emoji
```

- `chromium` provides `/usr/bin/chromium` (auto-detected). If Chromium lives
  elsewhere, set `CHROMIUM_PATH=/path/to/chromium` in `.env.local`.
- `xvfb` provides `/usr/bin/Xvfb` (auto-detected, or `XVFB_PATH`).
- `fonts-liberation` (and emoji fonts) so the rendered page has sane fonts.
- FFmpeg 6+ already installed. 720p is the recommended default on a
  low-CPU system (jaise 1.25 vCPU) — 1080p x264 + Chromium may drop frames.

## Deploy (kisi bhi system pe, tumhare clone folder me)

```bash
cd /path/to/ars-live
# 1. Copy the changed/added files from this repo (same paths).
# 2. Install + build with Node 20 (never Node 24 — better-sqlite3 fails):
export PATH=/path/to/node-v20/bin:$PATH   # apne Node 20 install ka path lagao, ya `nvm use 20` chalao
npm ci
npm run build
# 3. Standalone static copy (required — otherwise CSS 404s / unstyled page):
cp -r .next/static .next/standalone/.next/static
cp -r public .next/standalone/public
# 4. Restart the server the standalone way (NOT `npm run start`):
pkill -f next-server; sleep 2
cd /path/to/ars-live
# Safe env loader (never `env $(cat .env.local)` — it word-splits values
# with spaces, tries to run `# comment` lines as programs, and leaks
# VAR=value pairs into the process table). Missing file = clear error.
[ -f .env.local ] || { echo ".env.local missing — create it first"; exit 1; }
set -a; . ./.env.local; set +a
nohup node .next/standalone/server.js > server.log 2>&1 &
# The supervisor (if installed) will keep it up; otherwise restart it.
# 5. Verify:
curl -s http://localhost:3000/api/health
#    then open the dashboard → Overlay Studio, upload an HTML file and start it.
```

No DB migration is needed: the `overlays` table is created by `getDb()` on
first use, like the existing tables.

**Standalone path note:** `.next/standalone/server.js` does
`process.chdir(__dirname)`, so when running standalone, relative paths
resolve under `.next/standalone/` — the SQLite DB lives at
`.next/standalone/data/streams.db`, uploads at
`.next/standalone/public/uploads/`, and Chromium profiles at
`.next/standalone/data/overlays/<dir>/chrome-profile`. This is the same
behaviour as the existing video uploads, not something Overlay Studio
introduces — just be aware of it when looking for files.

## How to use

1. Dashboard → **Overlay Studio**.
2. **New Overlay**: name, HTML file (`.html`, single self-contained file),
   optional music (`.mp3`/`.m4a`/`.wav`/`.ogg`), YouTube stream key (or
   custom RTMP URL), quality (720p recommended), and **Browser Source
   Properties** — Width / Height (default 1920x1080) and Custom CSS
   (pre-filled with the OBS default; change it if your page needs different
   margins/background). Upload.
3. Click the overlay card to preview it on the 1920x1080 stage. **Interact:
   ON** lets you click inside the page.
4. **Start Stream** — Chromium + FFmpeg start; the LIVE badge, uptime,
   bitrate/fps and auto-restart count appear above the stage.
5. **Stop Stream** / **Delete** from the overlay card.

## Limitations & what still needs testing on your server

- **Real Chromium render (UNTESTED on your server).** The capture pipeline
  was verified locally (Xvfb + x11grab + FFmpeg produced valid 1280x720@30fps
  + AAC FLV), but this VM's Chromium build refuses to start ("Hatch WebGL
  domain policy is required"), so frames captured here were black. On your
  server, install stock Debian Chromium and confirm the page actually
  renders (watch the stage preview and the YouTube live picture).
- **Real RTMP to YouTube (UNTESTED).** Local test streamed to a file instead
  of RTMP. First real run: start an overlay with the real YouTube key and
  confirm YouTube Studio shows the live stream.
- **CPU on 1.25 vCPU (UNTESTED).** Chromium + x264 720p30 + Xvfb is heavy.
  Start with 720p; if frames drop, there is no lighter option short of a
  bigger server.
- **localStorage is fresh on first run.** The streamed page runs in the
  server browser with its own profile (persisted per overlay under
  `data/overlays/<dir>/chrome-profile`, so settings survive restarts of the
  same overlay). Settings you change in the dashboard preview iframe are
  synced to the server (parent bridge → state.json) and the streamed copy
  picks them up on its 5s poll — they are no longer browser-only.
  (Live proof pending — storage-shim live test, see FINAL-PLAN P0-2.)
  If a page needs imported settings, use its own import/export if it has one.
- **Single HTML file only.** Sibling local files (images/CSS next to the
  HTML) are not uploaded. External URLs (images, fonts, SSE) load fine.
- **No audio from the page itself.** The page is muted (`--mute-audio`);
  stream audio comes only from the uploaded music file.
- **Live streams are capped — see "Concurrent streams" below**
  (per user: 1; server-wide: `MAX_CONCURRENT_STREAMS` env var).
- **Overlay files are served without login** (`/api/overlay-serve/...`),
  protected only by the unguessable random directory name. Do not upload
  anything sensitive as an overlay.

## Concurrent streams

OBS-like, per user — one output per user, like one OBS per user:

- **Per user: max ONE live stream at a time** — your overlay OR your video
  stream. Starting one while your own other stream is live is refused
  (400, generic message). Like OBS: one output per user.
- **Server-wide: cap from the `MAX_CONCURRENT_STREAMS` env var** (default
  3, minimum 1 — 3 users for now) — any mix: overlays + video streams. A start past the cap
  is refused (400, generic message, no owner or stream named). Changing
  the value needs a server restart.
- **Overlays stay per-user isolated** — each user sees and runs only their
  own overlays; only the RUNNING cap changed (earlier builds refused a
  second overlay server-wide).
- The caps count LIVE processes only (in-memory handles), never the DB
  `status` column — a stale `running` row after a restart never blocks a
  user (the known H1 issue).

### How to set the cap (measure, don't guess)

The cap is NOT picked from this doc — it comes from the real load on the
server:

1. Start 1 live stream, let it run a few minutes, note System CPU on the
   dashboard (and Stream Health in YouTube Studio).
2. Start a 2nd live stream, let it run a few minutes, note CPU again.
3. Work out the per-stream CPU cost: `(CPU with 2 streams − CPU with
   1 stream)`. Then the cap is `floor(80% ÷ per-stream CPU)` — e.g. if
   one stream costs ~15% CPU, the cap is `floor(80 ÷ 15) = 5`.
4. Set `MAX_CONCURRENT_STREAMS` in `.env.local` to that number and
   restart the server for it to take effect.

Target: 5 concurrent users (admin + 4 friends). That needs a per-stream
cost of ~16% CPU or less (`floor(80 ÷ 16) = 5`). If the measured cost is
higher — e.g. one overlay costs ~40% CPU, so the cap is only 2 — the box
cannot reach 5: a bigger server (more CPU) is needed. The env var sets
the limit, it cannot create capacity the hardware does not have. If 2
streams already push CPU over ~85% or YouTube shows buffering, set the
cap to 1.

- **Honest warning:** 1.25 vCPU is small for 2 overlays at once (each one
  runs Chromium + Xvfb + FFmpeg). If there is buffering or frame drops,
  run one at a time or drop quality (720p instead of 1080p).
