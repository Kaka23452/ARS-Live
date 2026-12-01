# ARS-Live — Setup Guide (kisi bhi system pe)

Ye guide ARS-Live ko **kisi bhi Linux system / VPS / Docker host** pe chalane ke
liye hai — ye generic rasta hai, koi alag setup file nahi hai.

App khud kisi ek host pe depend nahi karta: Next.js app hai, SQLite file,
FFmpeg + Xvfb + Chromium (sirf Overlay Studio ke liye). Jo bhi system ye
cheezein de sake, uspe chalega.

## Kya chahiye (requirements)

| Cheez | Version / note |
|---|---|
| Linux system (VPS, dedicated, ya apna server) | Debian/Ubuntu ya koi bhi distro, Docker bhi chalega |
| Node.js | **20 ONLY** (`.nvmrc` / `package.json` `engines` — Node 20.x). Node 24 use mat karo |
| FFmpeg | `ffmpeg -version` se check karo |
| Xvfb + Chrome/Chromium | **Sirf Overlay Studio ke liye.** Video-only stream ho to bhi install karo, warna overlay start nahi hoga |
| Git, curl | Clone aur install ke liye |
| Disk / RAM | Videos ke liye disk, ek overlay lagbhag 1 core khata hai — cap 3 hai (per user 1, server-wide max 3); 3 live streams pe sab 720p, ~1.3 core/stream |
| Port | 3000 (app), 80/443 agar Nginx/domain use kar rahe ho |

Docker use kar rahe ho to Node/FFmpeg/Xvfb/Chromium alag se install karne ki
zaroorat nahi — `Dockerfile` me sab hai (`node:20-alpine` + FFmpeg + Xvfb +
Chromium + HEALTHCHECK). Neeche "Docker wala rasta" dekho.

## 1. Clone karo

```bash
git clone https://github.com/Kaka23452/ARS-Live.git ars-live
cd ars-live
```

Koi fixed folder nahi hai — jahan clone kiya, wahi `APP_DIR` hai. Aage ke
steps me `/path/to/ars-live` ka matlab tumhara clone folder hai.

## 2. Tools install karo

### Debian / Ubuntu

```bash
apt-get update && apt-get install -y ffmpeg xvfb unzip curl git
# Chrome (overlay ke liye). Chromium bhi chalega agar tumhare distro me
# sahi package ho — Debian/Ubuntu pe Google Chrome use karo:
curl -sL -o /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
apt-get install -y /tmp/chrome.deb
ln -sf /usr/bin/google-chrome-stable /usr/bin/chromium
```

### Node 20

```bash
# nvm ho to:
nvm install 20 && nvm use 20
# ya official binary (version adjust kar lo):
curl -sL -o /tmp/node-v20.tar.xz https://nodejs.org/dist/v20.20.1/node-v20.20.1-linux-x64.tar.xz
tar --no-same-owner -xf /tmp/node-v20.tar.xz -C /usr/local --strip-components=1
node --version   # v20.x hona chahiye
```

### Dusre distro (Fedora / RHEL / Arch)

Package manager alag hai (`dnf` / `pacman`), package naam bhi thode alag ho
sakte hain — lekin list wahi hai: **Node 20, FFmpeg, Xvfb, Chrome/Chromium,
git, curl.** Node ke liye hamesha official Node 20 binary ya nvm use karo,
distro ka purana Node mat lo.

## 3. `.env.local` banao (secrets — kabhi commit mat karo)

```bash
cp .env.example .env.local
```

Ye values set karo (sab required):

| Variable | Value |
|---|---|
| `AUTH_USERNAME` | admin login name, e.g. `admin` |
| `AUTH_PASSWORD` | admin password ka **bcrypt hash**, password khud nahi. Generate karo: `npm run generate-password` (ya `node scripts/generate-password-hash.js`) |
| `SESSION_SECRET` | lamba random string (32+ chars). `openssl rand -base64 32` |
| `NODE_ENV` | `production` |
| `PORT` | `3000` |
| `DATABASE_PATH` | **absolute path, `.next/` ke BAHAR.** Example: `/path/to/ars-live/data/streams.db` |
| `OVERLAY_DIR` | **absolute path, `.next/` ke BAHAR.** Example: `/path/to/ars-live/data/overlay-files` |

**Data kabhi `.next/` ke andar mat rakho** — `npm run build` `.next/` ko wipe
kar deta hai, aur production server relative `DATABASE_PATH` pe start hone
se mana kar deta hai (Fix 3 guard). Pehle ek overlay rebuild se wipe ho
chuka hai, isliye ye rule hai.

Server `AUTH_PASSWORD` aur `SESSION_SECRET` ke bina start nahi hoga
(fail-closed).

## 4. Install, build, standalone fix

```bash
npm ci
npm run build
```

**Standalone CSS fix (har rebuild ke baad zaroori):** `next build`
`.next/static` aur `public` ko `.next/standalone/` me copy nahi karta, to
pages bina CSS ke dikhenge:

```bash
cp -r .next/static .next/standalone/.next/static
cp -r public .next/standalone/public
```

**Standalone server chalao, kabhi `npm start` / `next start` mat chalao**
(login toot jata hai — bcrypt hash corrupt hota hai):

```bash
cd /path/to/ars-live
# Safe env loader — kabhi `env $(cat .env.local)` mat use karo (values
# word-split hote hain, `# comment` lines program samajh ke chalti hain,
# secrets `ps` me dikhte hain). Missing file = clear error.
[ -f .env.local ] || { echo ".env.local missing — create it first (step 3)"; exit 1; }
set -a; . ./.env.local; set +a
node .next/standalone/server.js
```

Check karo:

```bash
curl -s http://127.0.0.1:3000/api/health
```

Healthy JSON aana chahiye. Server process ka naam **`next-server`** hai,
`node` nahi — rokne ke liye `pkill -f next-server` use karo.

## 5. 24/7 chalana — supervisor (generic)

`supervisor.sh` — default generic supervisor hai: **na kisi khaas host,
na kisi khaas tunnel.** Sirf server ko 30s me health-check karta hai, dead ho to
restart karta hai (backoff 10s → 60s, pehle purana server marna + port free
hona verify karta hai, logs 100MB pe rotate karta hai).

```bash
# APP_DIR = jahan clone hai (default: script wala folder)
setsid nohup bash /path/to/ars-live/supervisor.sh > /path/to/ars-live/supervisor.log 2>&1 < /dev/null &
```

Auto-start (system reboot pe) — apne system ke hisaab se ek rasta chuno:

- **systemd (recommended, kisi bhi Linux VPS pe):** example unit file
  `ars-live.service` repo me hai — paths/User apne system ke hisaab se
  badlo, `/etc/systemd/system/` me copy karo, `systemctl enable --now
  ars-live`. Ya seedha standalone server chalane wali apni service banao.
- **PM2:** `DEPLOYMENT.md` me ecosystem example hai (script:
  `.next/standalone/server.js`, kabhi `npm start` nahi).
- **Docker:** `docker-compose -f docker-compose.production.yml up -d`
  (`restart: unless-stopped` pehle se hai).

Tunnel is supervisor me nahi hai — expose karne ka rasta alag se chuno
(neeche step 6).

## 6. Public expose karo — 3 raste, jo system pe suit kare

App sirf `localhost:3000` pe sunta hai. Public URL ke liye ek rasta chuno:

### A. Nginx + apna domain (recommended, production ke liye)

Apna domain + SSL (Let's Encrypt) ho to Nginx reverse proxy lagao.
Poora config `DEPLOYMENT.md` me hai: port 80 → 443 redirect,
`proxy_pass http://localhost:3000`, `client_max_body_size 2G`,
`X-Forwarded-For` / `X-Forwarded-Proto` headers. Ye sabse stable rasta hai.

### B. Tunnel (koi domain/server expose nahi hai to)

Koi bhi ek tunnel, jo tumhare system pe chale:

- **Serveo (free, SSH):** `ssh -R ars-live:80:localhost:3000 serveo.net`
  → stable URL `https://ars-live.serveousercontent.com`
  (serveo pe key register karni padti hai, warna random URL milta hai).
- **Cloudflare Tunnel (`cloudflared`):** free, apna domain ya
  `*.trycloudflare.com` URL.
- **zrok (optional):** `zrok2 share public localhost:3000` — zrok ek optional
  tunnel hai, generic system pe chalega, zaroori nahi hai. Token kabhi chat me
  ya repo me mat daalo.

Tunnel ko bhi supervisor ki tarah chalana hai to `supervisor.sh`
me `TUNNEL_CMD` env var set karo (example neeche) — supervisor us command
ko bhi restart karega. `TUNNEL_CMD` set nahi hai to tunnel skip hota hai.

```bash
# Example: Serveo tunnel supervisor ke saath chalana ho to:
TUNNEL_CMD="ssh -o StrictHostKeyChecking=no -R ars-live:80:localhost:3000 serveo.net" \
  setsid nohup bash /path/to/ars-live/supervisor.sh > /path/to/ars-live/supervisor.log 2>&1 < /dev/null &
```

### C. Docker wala rasta

```bash
docker-compose -f docker-compose.production.yml up -d
```

Isme `build: .` hai (Dockerfile use hota hai), env names `AUTH_*` hain,
healthcheck `/api/health` pe hai. `.env` file me `AUTH_USERNAME`,
`AUTH_PASSWORD` (bcrypt hash) aur `SESSION_SECRET` set karne honge, warna
compose fail-closed start hone se mana kar dega. Data volumes
`./data:/app/data` aur `./public/uploads:/app/public/uploads` hain.

**Vercel:** is repo se Vercel deploy nahi hota, aur app Vercel pe as-is chal
hi nahi sakti (persistent SQLite file, long-running FFmpeg/Xvfb/Chrome,
24/7 supervisor — sab serverless se incompatible hain). Vercel sirf alag
`qc-live-proxy` repo me proxy tha, wo rasta ab nahi chahiye.

## 7. Update deploy karna

1. Dashboard se overlay stop karo (clean FFmpeg stop).
2. Uploads backup lo: `cp -r .next/standalone/public/uploads /tmp/uploads-backup`
   (DB live ho to `cp` mat karo — `sqlite3 data/streams.db ".backup ..."` use karo).
3. Supervisor + server roko: `pkill -f supervisor.sh; pkill -f next-server`
4. Confirm karo `DATABASE_PATH` + `OVERLAY_DIR` abhi bhi `.env.local` me hain.
5. `git pull`, phir `npm ci && npm run build`.
6. `.next/static` + `public` ko `.next/standalone/` me copy karo (step 4) aur
   uploads backup restore karo.
7. Server + supervisor dobara start karo (steps 4–5), `/api/health` check
   karo, overlay dobara start karo.

## Gotchas (har system pe lagte hain)

- **Node 20 ONLY.** Node 24 use mat karo.
- **`next start` login todta hai.** Hamesha standalone server + safe loader
  (`set -a; . ./.env.local; set +a`).
- **Data kabhi `.next/` ke andar nahi.** `DATABASE_PATH` / `OVERLAY_DIR`
  absolute aur `.next/` ke bahar hone chahiye.
- **Ek overlay ≈ 1 core.** Cap 3 hai (per user 1, server-wide max 3). 3 live
  streams pe ~1.3 core/stream — sab 720p; 1080p60 ke liye ~2 cores/stream
  chahiye, isliye 3 live pe 1080p step-up OFF hai.
- **Sirf do qualities: 720p @ 30fps ya 1080p @ 60fps.** 60fps sirf 1080p pe
  hai (12 Mbps), aur sirf tab jab ~2 cores/stream + measured upload ≥ 24 Mbps
  ho. FPS floor 30, hard — kabhi 30 se neeche nahi.
- **YouTube pe RTMPS use karo, RTMP nahi.** App YouTube `rtmp://` ko
  `rtmps://` me convert kar deta hai.
- **Preview vs stream do browsers hain.** Overlay Studio preview me edit
  parent bridge se state.json me save hota hai aur stream 5s poll pe pick
  karta hai (turant nahi, kuch seconds me); stream start pe last saved
  state load hoti hai.
- **Live test se pehle:** `npm run typecheck` phir `npm run build` — ye
  sabse pehle. Poora checklist review log FIXES-LATER.md ke end me hai.

## Auto-balancing (FFmpeg → YouTube)

Streams ab **Auto** quality pe start ho sakte hain (StreamForm me "Auto
(recommended)", default bhi Auto hai). Auto ka matlab:

- **Sirf do qualities (Dec 2026, Samat): 720p @ 30fps ya 1080p @ 60fps.**
  Ladder: **720p 3 Mbps (30fps) → 720p 4 Mbps (30fps) → 1080p 12 Mbps
  (60fps).** 1080p30, 1440p aur 4K presets nahi hain. **FPS FLOOR = 30,
  hard** — downgrade ka matlab sirf resolution/bitrate kam karna hai
  (1080p60 → 720p30), fps kabhi 30 se neeche nahi jata. Agar 720p30 pe
  bhi speed/fps na bane to stream `'degraded'` mark hota hai (CPU badhana
  hai), fps ghata ke "fix" nahi hota.
- **Start pe:** `lib/autoBalance.ts` is host ke CPU cores + measured upload
  speed se starting preset chunta hai — seedha YouTube table ka top number
  nahi lagata. **Auto hamesha 720p 3 Mbps se start karta hai**; upar tabhi
  jata hai jab live stats prove karein. Caps: `<2` cores → sirf 720p
  3 Mbps; 2–3 cores → max 720p 4 Mbps; 4+ cores → 1080p60 tabhi jab kam
  streams live hon aur upload allow kare. Target bitrate hamesha
  **upload speed ka aadha** se zyada nahi (headroom rule) — `UPLOAD_MBPS`
  env se aata hai, default 20. **1080p60 ko 12 Mbps chahiye, isliye uske
  liye UPLOAD_MBPS ≥ 24 measured hona zaroori hai** — default 20 pe auto
  kabhi 1080p60 tak nahi pahunchega.
- **3 users for now:** `MAX_CONCURRENT_STREAMS` default 3 hai — 4 vCPU pe
  3 streams = ~1.3 core per stream. **3 streams live hon to 1080p60 step-up
  nahi hota** (usko ~2 cores per stream chahiye); sirf 1–2 live streams pe
  hi 1080p60 khulta hai. CPU badhane pe cap aur ladder dono dobara check
  karo — cap badhana akele 1080p60 safe nahi karta.
- **Live stats pe:** FFmpeg stderr se fps / speed / bitrate / dropped frames
  padh ke `GET /api/streams/auto-balance?streamId=<id>` batata hai — hold,
  downgrade, upgrade ya degraded, reason ke saath. Downgrade tab jab
  speed < 0.95x ya fps preset ke 95% se neeche (720p30: < 28.5; 1080p60:
  < 57) ya drop rate > 5% — aur downgrade **hamesha 720p @ 30fps** pe
  aata hai. Upgrade tab jab speed ≥ 1.0x, fps preset ke 98% se upar,
  bitrate target ke 15% andar, drop ≤ 1% aur CPU < 70%.
- **Apply karna = restart.** FFmpeg bitrate/fps mid-stream change nahi hota —
  recommendation sirf recommendation hai, API khud restart nahi karta.
  Ek snapshot pe bharosa mat karo: **3 consecutive same recommendations**
  ke baad hi stop + start karo.
- **YouTube table vs ladder:** Samat wali table (720p@30 = 4 Mbps, 1080p@60
  = 12 Mbps) YouTube ki ingestion guidance hai; Google ki official
  recommended range kam hai (720p 1500–4000k, 1080p 3000–6000k). Ladder ka
  top step Samat ke table ka 1080p60 (12 Mbps) hai — lekin CPU/upload/
  concurrency gates ke saath, taaki unproven 12 Mbps purane 3500k failure
  jaisa na ho (3500k pe 1.25 vCPU box ne speed ~0.8x deke YouTube "No data"
  kar diya tha). Audio (AAC 128k, 44.1 kHz), keyframe (2s) aur CBR pehle se
  table se match karte hain, wo change nahi hue.

**Naye host (Ubuntu 24.04, 4 vCPU, 8 GB, 200 Mbit/s) pe kya expect karein:**
Auto se start karo to pehle **720p @ 30fps, 3 Mbps** milega. Kuch der stats
dekho (speed ~1.0x, fps ~30, drop ~0%): 3 consecutive good snapshots ke
baad **720p 4 Mbps**, phir **1080p @ 60fps, 12 Mbps** try kar sakte ho —
restart karke, **sirf tab jab 1 stream live ho aur UPLOAD_MBPS ≥ 24
measured ho**. 3 users ek saath live hon to 720p pe raho. Agar speed
< 0.95x ya fps gire to wapas 720p 3 Mbps. `UPLOAD_MBPS` ko pehle
**measure karo** (YouTube ingest ki taraf speed test) — port 200 Mbit/s ka
matlab upload bhi 200 Mbps ho, ye zaroori nahi; default 20 hi rehne do jab
tak measure na ho.

## Setup generic hai

Ye setup kisi ek host ya tunnel pe depend nahi karta: folder = jahan clone
kiya, wahi; tunnel = Nginx / Serveo / Cloudflare / zrok — jo chaho; auto-start
= systemd / PM2 / Docker, apne system ke hisaab se.

