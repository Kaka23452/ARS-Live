# QC-Live on Altare — Setup Guide (24/7)

This guide installs QC-Live on an **Altare sandbox** so it runs as a
continuous 24/7 live stream (YouTube / any RTMP). It is the exact setup
proven on the live Altare sandbox — follow it in order, one command at a
time, and do not skip the gotchas.

## What you get

- Next.js app (dashboard, Overlay Studio, multi-user + admin controls)
- Overlay streaming: Xvfb + Google Chrome render the overlay HTML,
  FFmpeg captures it (1920x1080, 30fps) and pushes RTMPS to YouTube
- `supervisor.sh`: 30s loop that restarts a dead server and a dead
  zrok2 share, so the stream survives crashes
- Dashboard reachable through a **zrok2** reserved name at the FIXED
  URL `https://qc-live.shares.zrok.io` (port 3000 is NOT exposed on
  Altare). Free plan, no credit card, 5 GB/day. The name `qc-live` is
  reserved in the `public` namespace (`zrok2 create name qc-live`);
  the share is `zrok2 share public localhost:3000 -n public:qc-live
  --headless`. Cloudflare Tunnel is NOT used (the old
  `live.agentfree.qd.je` domain could never work — it is a subdomain
  and Cloudflare refuses subdomains as zones).

## 0. Altare panel — Startup Command (DO THIS FIRST)

The sandbox runs through **proot** (fake-root). The real entrypoint is the
hidden folder `/home/container/.sandbox/start.sh`.

- In the Altare panel, set the sandbox **Startup Command** to exactly:

  ```
  ./.sandbox/start.sh
  ```

  WITH the dot. The dotless `./sandbox/start.sh` never existed.
- Do NOT use `/bin/bash` as the Startup Command: it runs OUTSIDE proot as
  UID 988 and `/root/` is locked there. Do NOT use `sleep infinity`: it
  hijacks the console.
- Inside proot, `/root` = `/home/container/rootfs/root`. QC-Live lives at
  `/root/qc-live`.

## 1. Open the console and clone the repo

```bash
cd /root
git clone https://github.com/Kaka23452/QC-Live.git qc-live
cd /root/qc-live
```

## 2. Install the tools

**Node 20 ONLY.** Node 24 FAILS the `better-sqlite3` native build. Never
use Node 24 for this app.

```bash
# Node 20 (example: download the official binary — adjust the version if needed)
curl -sL -o /tmp/node-v20.tar.xz https://nodejs.org/dist/v20.20.1/node-v20.20.1-linux-x64.tar.xz
tar --no-same-owner -xf /tmp/node-v20.tar.xz -C /usr/local --strip-components=1
node --version   # must print v20.x
```

```bash
# FFmpeg, Xvfb, Chrome, zrok2, unzip (Debian/Ubuntu sandbox)
apt-get update && apt-get install -y ffmpeg xvfb unzip curl git
# Google Chrome (the `chromium` apt package is a broken snap wrapper — use Chrome)
curl -sL -o /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
apt-get install -y /tmp/chrome.deb
ln -sf /usr/bin/google-chrome-stable /usr/bin/chromium
# zrok2 (v2 binary is named `zrok2`, NOT `zrok`; get the latest release
# from https://github.com/openziti/zrok/releases — v2.0.11 proven here)
curl -sL -o /tmp/zrok.tar.gz https://github.com/openziti/zrok/releases/download/v2.0.11/zrok_2.0.11_linux_amd64.tar.gz
tar -xzf /tmp/zrok.tar.gz -C /tmp
mv /tmp/zrok2 /usr/local/bin/zrok2
zrok2 version   # must print v2.x
# Enable zrok2 with your account token (get it from https://api-v2.zrok.io
# — Account Token, copy icon; NEVER paste the token in chat or commit it):
#   zrok2 enable <token>
# Then reserve the fixed name (once — it persists across restarts):
#   zrok2 create name qc-live
# The share itself is started by supervisor.sh (step 5).
```

## 3. Create `.env.local` (secrets — NEVER commit this file)

```bash
cp .env.example .env.local
```

Edit `.env.local` and set these (all required):

| Variable | Value |
|---|---|
| `AUTH_USERNAME` | admin login name, e.g. `admin` (lowercase) |
| `AUTH_PASSWORD` | **bcrypt hash** of the admin password, NOT the password itself. Generate it with `node -e "console.log(require('bcryptjs').hashSync('your-password', 10))"` (run it inside the repo after `npm ci`, so bcryptjs is available). |
| `SESSION_SECRET` | a long random string (32+ chars). Generate with `openssl rand -base64 32`. |
| `NODE_ENV` | `production` |
| `PORT` | `3000` |
| `DATABASE_PATH` | `/root/qc-live/data/streams.db` — **must be OUTSIDE `.next/`** (see gotcha below) |
| `OVERLAY_DIR` | `/root/qc-live/data/overlay-files` — **must be OUTSIDE `.next/`** |

The server REFUSES to start without `AUTH_PASSWORD` and `SESSION_SECRET`.

## 4. Install, build, fix the standalone output

```bash
npm ci
npm run build
```

**Standalone CSS fix (required after EVERY rebuild):** `next build` does
NOT copy `.next/static` and `public` into `.next/standalone/`, so pages
render unstyled unless you copy them:

```bash
cp -r .next/static .next/standalone/.next/static
cp -r public .next/standalone/public
```

**Run the STANDALONE server, never `next start`:** `next start` CORRUPTS
the bcrypt hash (Next.js expands `$` refs loading `.env.local`) and the
login breaks. Always run:

```bash
cd /root/qc-live && env $(cat .env.local) nohup node .next/standalone/server.js > server.log 2>&1 &
```

The server process is named **`next-server`**, NOT `node`. To stop it, use
`pkill -f next-server` (or `pkill -f "standalone/server.js"`).

## 5. Start the supervisor (24/7 auto-restart)

```bash
setsid nohup bash /root/qc-live/supervisor.sh > /root/qc-live/supervisor.log 2>&1 < /dev/null &
```

The supervisor checks the server health and the zrok2 share every 30s
and restarts whichever is dead. The dashboard URL is FIXED
(`https://qc-live.shares.zrok.io`) via the reserved zrok2 name — it
never changes on restart.

**Auto-start on boot:** add this line to `/root/.bash_profile` so the
supervisor starts on every proot login shell (container boot):

```bash
pgrep -f "supervisor.sh" >/dev/null || setsid nohup bash /root/qc-live/supervisor.sh > /root/qc-live/supervisor.log 2>&1 < /dev/null &
```

## 6. Open the dashboard and start the stream

```bash
curl -s http://127.0.0.1:3000/api/health
```

- Open `https://qc-live.shares.zrok.io` in a browser, log in as the admin user.
- Upload an overlay (HTML + music) in **Overlay Studio**, then **Start**
  it from the Dashboard. The overlay must be started MANUALLY after every
  server restart (auto-resume is not built yet).
- Watch **Active Streams**, **Stream Health** (bitrate / fps / quality)
  and YouTube Studio health ("Excellent").

## 6b. Overlay image storage API (`/api/overlay-images/<dir>`)

Card/extra images in an overlay (e.g. the Steal an Egg dashboard) used to
live as base64 data URLs in the browser's localStorage (5 MB quota) —
uploads failed with "Storage full". IndexedDB fixed the preview browser
but does NOT sync to the stream (the state-sync only copies localStorage),
so images never showed on YouTube. The fix: images live as **files on the
server**.

- `POST /api/overlay-images/<dir>` with `Content-Type: text/plain` and a
  JSON body `{ "action": "upload", "key": "<safe-key>", "dataUrl": "data:image/jpeg;base64,..." }`
  returns `{ "ok": true, "url": "/api/overlay-serve/<dir>/images/<key>.jpg" }`.
  The dashboard stores that short URL in its registry (localStorage), so
  the preview AND the stream's Chromium load the same URL. No browser
  storage limit, reload-proof.
- `POST` with `{ "action": "delete", "key": "<safe-key>" }` deletes the
  file (all extensions for that key). Remove in the dashboard = registry
  entry + server file deleted; add = upload + registry entry; both freely
  repeatable. Re-uploading the same key overwrites the file.
- Files live in `data/overlay-files/<dir>/images/` and are served by the
  existing `overlay-serve` route (correct MIME type, CSP sandbox).
- Security (same model as `overlay-state` / `overlay-serve`): no login
  check on purpose — the sandboxed overlay document (opaque origin, no
  session) must be able to use it. The 32-hex `dir` is unguessable; the
  key is a strict allowlist (`^[a-z0-9][a-z0-9_-]{0,63}$`); only
  JPEG/PNG/WebP/GIF data URLs are accepted (never SVG/HTML); 10 MB cap.
  Standalone dashboard use (no `/api/overlay-serve/` path) falls back to
  IndexedDB instead of the server.

## 7. Deploying an update

1. Stop the overlay from the Dashboard (clean FFmpeg stop).
2. Back up uploads: `cp -r .next/standalone/public/uploads /tmp/uploads-backup`
3. `pkill -f supervisor.sh; pkill -f next-server`
4. Confirm `DATABASE_PATH` + `OVERLAY_DIR` are still in `.env.local`.
5. `git pull` (or unzip the new files), then `npm ci && npm run build`.
6. Copy `.next/static` + `public` into `.next/standalone/` (step 4) and
   restore the uploads backup.
7. Restart the standalone server + supervisor (steps 4–5), check
   `/api/health`, and Start the overlay again.

## Gotchas (learned the hard way)

- **Node 24 breaks the build** (`better-sqlite3`). Use Node 20, always.
- **`next start` breaks login** (bcrypt hash corruption). Use the
  standalone server with `env $(cat .env.local)`.
- **Data must NEVER live inside `.next/`:** a `npm run build` wipes the
  build output, and the standalone server resolves the DB/overlay paths
  under it. `DATABASE_PATH` and `OVERLAY_DIR` must point outside `.next/`
  (e.g. `/root/qc-live/data/...`), and uploads must be backed up before
  every build.
- **Altare restarts the container on its own** (node maintenance). Files
  under `/home/container` persist; running processes do not. The
  `.bash_profile` supervisor line is what brings the server back.
- **One overlay ≈ 108% of one core** on the 1.5-vCPU box (FFmpeg ~58%,
  Chrome ~23%, proot ~27%). Do NOT run 2 overlays at once — they will
  buffer. A second user can stream ALONE, not simultaneously.
- **30fps, not 60fps.** 60fps doubles the encoder load and the stream
  buffers on this box.
- **Use RTMPS, not RTMP.** Port 1935 is throttled from the sandbox;
  RTMPS (port 443) works. The app converts YouTube `rtmp://` URLs to
  `rtmps://` automatically.
- **Preview vs stream are two browsers.** Changes made with Interact in
  the Overlay Studio preview are synced to the server and the stream's
  Chrome reloads within ~5s — do not expect them to appear instantly.
- **The dashboard URL is FIXED** (`https://qc-live.shares.zrok.io`)
  via the zrok2 reserved name. If it stops responding, check
  `zrok.log` and that the `zrok2 share` process is running
  (`pgrep -f "zrok2 share"`); the supervisor restarts it within 30s.
