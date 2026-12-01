# ARS-Live — Multi-User (signup / login, per-user isolation) + Real Admin Controls

> **Deploy THIS zip, not the v1 `ars-live-multiuser-deploy.zip`.** This package
> supersedes v1: it contains everything from v1 (multi-user signup/login,
> per-user isolation) PLUS the real admin controls below. The user has NOT
> deployed v1 yet — v1 must not be deployed.

Each user now has a **separate account + separate dashboard**: email + password
signup/login, and their own videos, streams and overlays. A user can never see
or touch another user's rows (lists are filtered; direct access returns 404,
never 403, so one user cannot even learn that another user's row exists).

## Admin controls (new in this package)

On the **Users** page (admin-only, sidebar → Users). The admin manages
**accounts and live streams (resources)** — never another user's private
things (no RTMP key, no password, no video/overlay library is visible to
the admin anywhere).

| Control | What it does |
|---|---|
| **Live now** (top of Users page) | Every stream + overlay currently running on the server, any owner, with owner name/email, quality, started-at. Read-only list. |
| **Stop** (per live item) | Admin global force-stop: stops that running stream/overlay regardless of owner. Returns 400 if it is not running. |
| **Block / Unblock** | Blocks the login immediately. Blocking FIRST stops the user's running streams + overlays, then sets status `blocked`. A blocked user who is already logged in gets a 401 on their next request. Unblock restores login. |
| **Delete** | Stops the user's running streams + overlays, deletes their videos/streams/overlays/activity rows, then deletes their files (video files, overlay HTML + music dirs, Chromium profile dirs — best-effort, never fails if a file is already gone). |
| **Reset password** | Sets a new password for any user (min 6 chars, bcrypt). Use when someone forgets theirs — there is no email forgot-password flow. |
| **Make Admin / Make User** | Changes a user's role. |
| **Users list columns** | Name, email, role, status badge (Active/Blocked), content counts (videos/streams/overlays), last login, created date. |

**Safety guards (enforced in the APIs and in the UI):**
- An admin can NEVER delete / block / demote themselves.
- The LAST admin can NEVER be deleted / blocked / demoted (400
  "Cannot remove the last admin" / "You cannot … your own account").
  Promoting a user to admin and resetting a password are always allowed.
- Role changes apply on the NEXT request, not just the next login
  (`requireAuth` syncs the role from the DB every request) — so demoting
  a rogue admin locks them out immediately.
- Every admin action is written to `activity_logs` with the acting
  admin's userId and the target user's email (blocked, unblocked,
  deleted, password reset, role changed, admin force-stop).

**Break-glass admin login:** if the admin forgets the DB password, the
env credentials in `.env.local` (`AUTH_USERNAME` / `AUTH_PASSWORD`) still
log in — login checks the env credentials FIRST, then the DB. The env
values are server-side secrets, so this does not weaken security. It
does NOT bypass a block: a blocked admin row still gets 401 (another
admin can unblock them).

## What changed

- **Users table** (`lib/database.ts`): `users` (id, email UNIQUE, password_hash,
  name, role `admin`/`user`, created_at, `status` TEXT DEFAULT 'active'
  ('active'/'blocked'), `last_login_at` DATETIME). `user_id` added to `videos`,
  `streams`, `overlays`, `activity_logs` (guarded `ALTER TABLE`, same pattern
  as the old `updated_at` migration).
- **Admin migration** (runs in `getDb()`): if the `users` table is empty, the
  admin user is created from env (`AUTH_USERNAME` / `AUTH_PASSWORD` hash) with
  role `admin`, and all pre-existing videos / streams / overlays are assigned
  to that admin. **Nothing is lost on upgrade; the existing admin login
  (`admin` / `sradmin`) keeps working.**
- **Signup**: `pages/auth/signup.tsx` + `pages/api/auth/signup.ts` — Name,
  Email, Password (min 6 chars), duplicate email → 409. Passwords are
  bcrypt-hashed (10 rounds); plain-text passwords are never stored or logged.
- **Login**: `pages/auth/login.tsx` + `pages/api/auth/login.ts` — Email field
  (was Username). Break-glass FIRST: env admin credentials always work
  (recovery if the DB password is forgotten). Then the normal DB lookup:
  blocked users get 401 "Account is blocked". Every successful login
  updates `last_login_at`. Legacy clients sending `username` still work.
- **Session + auth check**: `SessionData.user` is now
  `{ isLoggedIn, userId, email, name, role }` (`lib/auth.ts`).
  `getSessionUser(req)` helper returns the session user or null.
  `requireAuth` (`lib/authMiddleware.ts`) verifies on EVERY request that the
  session user still exists in the DB, is `active`, and syncs the role from
  the DB — so a block, delete, or demote takes effect on the next request.
- **Admin APIs** (`lib/admin.ts` shared helpers — `requireAdmin`,
  `guardUserMutation`, `stopAllUserStreams`, `deleteUserData`):
  `pages/api/users/block.ts`, `pages/api/users/delete.ts`,
  `pages/api/users/reset-password.ts`, `pages/api/users/role.ts`,
  `pages/api/admin/live-streams.ts` (running streams + overlays with owner
  name/email — never the RTMP URL/key),
  `pages/api/admin/force-stop.ts` (stops any owner's running stream/overlay).
- **Isolation** — every data API scopes to the logged-in user:
  `streams/*` (list/create/start/stop/status/update/delete/dashboard-status/
  stats/sync-status/force-stop/cleanup), `videos/*` (list/upload/delete),
  `overlay/*` (list/upload/start/stop/status/delete),
  `system/stats` (active-stream count), `serve-video` and `thumbnails`
  (owner check before serving, 404 otherwise). `overlay-serve` is unchanged
  (unguessable random dir name is the protection, as before).
- **UI**: login page links to signup and vice versa. The header shows the
  logged-in user's name + role (Admin/User). Admins get a **Users** nav item
  and the `/users` page (`pages/api/users/list.ts`, admin-only) with status
  badges, last login, content counts, Block/Unblock, Reset password,
  Make Admin/Make User, Delete (with confirm dialogs), and the "Live now"
  section with per-item Stop buttons. Self-actions and last-admin actions
  are disabled in the UI and refused (400) by the APIs.
- **Two deliberate behaviour changes for isolation:**
  - `force-stop` is now **per-user** — it only stops the caller's own streams.
    The old version killed ALL FFmpeg processes on the machine, which would
    have killed another user's live stream. A truly stuck orphan FFmpeg
    process has to be killed from the terminal.
  - Starting an overlay while another overlay is running now returns
    `400 "A stream is already running"` instead of silently stopping the
    other overlay (it may belong to another user). The one-overlay-at-a-time
    rule stays global (1.25 vCPU cannot run two).

## Open signup — read this

**Signup is OPEN: anyone with the link can create an account.** That is what
was asked for. If that becomes a problem, say so and it can be restricted
(e.g. admin-only invites or a signup invite code). There is no email
verification, password reset, or OAuth — out of scope.

## Deploy on the sandbox (Altare)

Run these in the Altare web console, one at a time. The running server is
only down for ~10 seconds at the restart step; the tunnel link does not change.

```bash
# 0. Download this zip to the sandbox (link from Muse) and extract it
#    into /root/ars-live (it contains only the changed files):
cd /root/ars-live
python3 -c "import zipfile; zipfile.ZipFile('/tmp/multiuser-admin.zip').extractall('/root/ars-live'); print('DONE')"
ls lib/database.ts pages/auth/signup.tsx lib/admin.ts pages/api/admin/live-streams.ts   # all must exist

# 1. Stop the supervisor first (it restarts the server if it dies),
#    then stop the server. The server process is named `next-server` —
#    kill it by PID or with pkill -f next-server.
#    DO NOT use `pkill -f standalone/server.js` — it does not match.
pkill -f supervisor.sh
pkill -f next-server
sleep 2
ps aux | grep next-server | grep -v grep   # must print nothing

# 2. Install + build (Node 20 only, never Node 24)
npm ci
npm run build

# 3. Copy static assets into the standalone build (needed every rebuild)
cp -r .next/static .next/standalone/.next/static
cp -r public .next/standalone/public

# 4. Start the server the STANDALONE way (next start corrupts the bcrypt hash)
cd /root/ars-live && env $(cat .env.local) nohup node .next/standalone/server.js > server.log 2>&1 &

# 5. Restart the supervisor
setsid nohup bash /root/ars-live/supervisor.sh > /root/ars-live/supervisor.log 2>&1 < /dev/null &

# 6. Verify
sleep 3
curl -s http://localhost:3000/api/health
curl -s -o /dev/null -w "signup page: %{http_code}\n" http://localhost:3000/auth/signup
```

## Verify in the browser

1. Open the dashboard link, log in as **admin / sradmin** — your old videos,
   streams and overlays must all still be there (migration assigns them to
   admin). The header shows `Admin (Admin)` and a **Users** nav item.
2. Open `/auth/signup` in a private window, create the friend's account
   (name + email + password) — it lands on an **empty** dashboard (no admin
   videos/streams/overlays visible).
3. As the friend, create a stream — the admin's dashboard must NOT show it,
   and vice versa.
4. As admin, open **Users**: the friend is listed with status Active and
   content counts. The **Live now** section shows the friend's running
   stream with their name (never their stream key). Try **Block** on
   yourself — the button is disabled; try **Delete** on yourself — disabled.
   Reset the friend's password and log in as them with the new password.

## Notes / known limits

- The login form has `noValidate`: the legacy admin identifier is `admin`
  (not an email address) and must still submit. The server validates.
  New accounts always use a real email address.
- `activity_logs` now stores `user_id` (best-effort; server-side events such
  as FFmpeg errors have no user, so they store NULL). No API exposes the logs.
- Video preview in the UI loads `/uploads/<filename>` (Next.js static
  serving, no auth) — files there stay reachable to anyone who knows the
  random filename, exactly like the overlay HTML URLs. That is pre-existing
  behaviour and was not changed; the API-level serving (`/api/serve-video`,
  `/api/thumbnails`) is now owner-checked.
- Local verification (2026-11-23, Node 20.19.0): `npm ci` + `npm run build`
  pass with zero errors. 40 curl checks against the standalone server all
  passed: admin self-delete 400, self-demote 400, signup 200, non-admin
  admin-API 403, block stops the user's running stream + login 401 +
  live session 401, unblock restores login, password reset (old 401,
  new 200), promote/demote (role applies on next request, no re-login
  needed), live-streams shows owner email/name and hides the RTMP URL,
  admin force-stop stops another user's stream (non-running 400,
  per-user force-stop on another user's stream 404), delete removes the
  user's rows + files and login 401, break-glass env password works
  after the admin's DB password is changed, last_login_at updates,
  users list returns status/last_login_at/counts.
  (V1's 37 isolation checks still apply — the v1 code is included
  unchanged in this package.)
- UNTESTED: a real overlay **start** (Chromium render + RTMP) on the sandbox
  — needs the sandbox's real Chrome; the API-level isolation around it is
  tested. A real video stream start as a non-admin user is also untested
  (needs a real video file + RTMP key). A real block/delete of a user with
  a genuinely live FFmpeg stream is untested locally (tested with a
  DB-marked running stream; the stop path is the same code as the normal
  stop API).
- Cosmetic quirk, not a bug: user ids can skip numbers (e.g. first signup
  gets id 3). SQLite AUTOINCREMENT consumes a sequence number even for an
  `INSERT OR IGNORE` that hits the UNIQUE email constraint (the break-glass
  login does one on every env-admin login). No phantom rows are created.

## Real monitor fix (2026-11-23)

The dashboard's system monitor was partly fake. Fixed — every stat is now
measured live, nothing is mocked or hardcoded.

**What was fake:**
- **System CPU** — `pages/api/system/stats.ts` rolled a random number
  (`Math.floor(Math.random() * 10) + 1`, labelled "Mock 1-10%"). Every
  refresh showed a new random 1–10%.
- **DB Average Query Time** — hardcoded to `1` (ms) in the same file,
  labelled "Mock value". It always showed 1ms whatever the DB really did.
- **"JVM Heap Memory" label** — wrong name on the dashboard card. The value
  is Node.js `process.memoryUsage()` heap; this is a Node app, not Java.

**What is real now:**
- **System CPU** — measured with `os.cpus()`: per-core times sampled twice
  ~500ms apart, `100 * (1 - idleDiff/totalDiff)` across all cores, integer,
  clamped 0–100. The stats endpoint takes ~0.5s longer per call; the
  dashboard polls it, so that is fine.
- **DB Average Query Time** — the real user-scoped
  `SELECT id FROM streams WHERE user_id = ?` query is timed with
  `performance.now()` on every stats call; a module-level rolling window of
  the last 20 measurements is reported, rounded to 1 decimal. Never a
  hardcoded value.
- **"Node Heap Memory"** — the card is renamed; the heap value itself was
  already real and is unchanged.
- The **Stream Capacity** estimate (`idealStreams`) now uses the real CPU
  value, so it responds to actual load instead of a random number.

**Already real, untouched:** System Memory (`os.totalmem`/`freemem`), System
Disk (`df -k /`), heap values, Active Streams (live FFmpeg list), AMS CPU
(live `ps aux` FFmpeg sum).

**Local verification (2026-11-23, Node 20.19.0):** `npm ci` + `npm run build`
pass, zero errors. 9 authed `curl` calls to `/api/system/stats` on the
standalone server: `systemCpu` = 38, 17, 39 (idle), 29, 31 (1-core load),
56, 38 (2-core load), 5 (recovered) — distinct every call, far outside the
old mock's 1–10 range, rising under a CPU burner and falling after it.
`dbAvgQueryTime` = 0.9, 0.7, 0.6, 0.5, 0.5, 0.5, 0.4, 0.4, 0.4 — real
decimals, a rolling average converging, never exactly 1. No "Mock",
`Math.random`, or "JVM" remains in `stats.ts` or anywhere in the repo; the
built dashboard chunk contains "Node Heap Memory" and no "JVM Heap".

**Deploy on the sandbox (Altare) — this zip goes ON TOP of the already
deployed multi-user admin build (server running it since 04:00 IST):**
same pattern as before, one command at a time. The server is only down for
~10 seconds at the restart step; the tunnel link does not change.

```bash
# 0. Download this zip to the sandbox and extract it into /root/ars-live
#    (it contains only the changed files):
cd /root/ars-live
python3 -c "import zipfile; zipfile.ZipFile('/tmp/realmonitor.zip').extractall('/root/ars-live'); print('DONE')"
ls pages/api/system/stats.ts pages/dashboard/index.tsx   # both must exist

# 1. Stop the supervisor first, then stop the server (process is named
#    `next-server` — kill by PID or with pkill -f next-server; do NOT use
#    `pkill -f standalone/server.js`, it does not match):
pkill -f supervisor.sh
pkill -f next-server
sleep 2
ps aux | grep next-server | grep -v grep   # must print nothing

# 2. Install + build (Node 20 only, never Node 24)
npm ci
npm run build

# 3. Copy static assets into the standalone build (needed every rebuild)
cp -r .next/static .next/standalone/.next/static
cp -r public .next/standalone/public

# 4. Start the server the STANDALONE way (next start corrupts the bcrypt hash)
cd /root/ars-live && env $(cat .env.local) nohup node .next/standalone/server.js > server.log 2>&1 &

# 5. Restart the supervisor
setsid nohup bash /root/ars-live/supervisor.sh > /root/ars-live/supervisor.log 2>&1 < /dev/null &

# 6. Verify — log in as admin first, then check the stats (needs the
#    session cookie; in the browser just open the dashboard and watch
#    System CPU change between refreshes, and confirm the card reads
#    "Node Heap Memory"):
sleep 3
curl -s http://localhost:3000/api/health
curl -s -o /dev/null -w "dashboard: %{http_code}\n" http://localhost:3000/dashboard
```

**Verify in the browser:** open the dashboard, refresh twice — System CPU
must show different values (real measurement) and the heap card must read
"Node Heap Memory". DB Average Query Time shows a decimal (e.g. 0.4ms),
not a fixed 1ms.

---

## Security fix (C1+C2+H2+H4) — 2026-11-23

A read-only code review + terminal verification on the sandbox found 2
CRITICAL and 2 HIGH bugs. All four are fixed in this build
(`ars-live-securityfix-deploy.zip`, on top of the deployed build).

### What was wrong, and what changed

**C1 (CRITICAL) — RTMP URL shell injection → root RCE.**
`stopStream()` interpolated the user-supplied RTMP URL into shell
commands (`ps/grep`, `pkill -f`, `sh kill-stream.sh <url>`). Any
registered user could hide `$(...)` in a Custom RTMP URL and get code
execution as root on stop / force-stop / block / delete.
- `lib/validation.ts` (new): server-side allowlist — only
  `^rtmps?://[A-Za-z0-9._:/?=&%+\-]+$`, max 500 chars; YouTube keys
  must match `^[A-Za-z0-9_-]{1,100}$`. Enforced in
  `pages/api/streams/create.ts`, `pages/api/streams/[id]/update.ts`
  and `pages/api/overlay/upload.ts` (400 on violation).
- `lib/ffmpeg.ts` `stopStream()`: no shell at all any more. Kill by
  `process.kill(pid)`, `execFile('pkill', ['-9','-f',
  'streamid:<id>'])` (pattern built only from the numeric stream ID),
  and `execFile('sh', [kill-stream.sh, String(id)])`.
- `scripts/kill-stream.sh`: takes only the numeric stream ID now, kills
  by `streamid:` only, rejects non-numeric IDs. The RTMP URL argument
  is gone.

**C2 (CRITICAL) — Stored XSS via overlay HTML → admin takeover.**
Overlay HTML was served from the app origin with no sandboxing, and the
preview iframe used `allow-scripts allow-same-origin` together.
- `pages/api/overlay-serve/[...path].ts`: now sends
  `Content-Security-Policy: sandbox` and `X-Content-Type-Options:
  nosniff` on every overlay file.
- `pages/overlay/index.tsx`: preview iframe sandbox no longer includes
  `allow-same-origin` (preview localStorage is now ephemeral — noted in
  a code comment).
- Overlay files moved out of `public/`: they now live in
  `data/overlay-files/<random-dir>/` (`OVERLAY_DIR` env, default
  `./data/overlay-files`), so they can never be served statically.
  Updated in `lib/config.ts`, `lib/overlay.ts`, `lib/admin.ts`,
  `pages/api/overlay/{upload,start,delete}.ts` and
  `pages/api/overlay-serve/[...path].ts`. The `/uploads/:path*` rewrite
  in `next.config.js` is KEPT — video preview
  (`components/VideoPreview.tsx`) uses `/uploads/<file>` URLs, and after
  the move no overlay file exists under `public/` any more, so the
  rewrite can only reach the ownership-checked `serve-video` route.

**H2 (HIGH) — Hardcoded fallback admin hash + session secret.**
`lib/config.ts` had a committed bcrypt hash and session secret as
fallbacks. Both are removed: `AUTH_PASSWORD` and `SESSION_SECRET` are
now required — the server throws a clear error and refuses to start
without them. `.env.example` now documents the REAL names
(`AUTH_USERNAME` / `AUTH_PASSWORD` as a bcrypt hash, `SESSION_SECRET`,
`NODE_ENV=production`).

**H4 (HIGH) — RTMP keys in server.log.**
`lib/ffmpeg.ts` now masks every RTMP URL before logging or storing
(`maskRtmpUrl` in `lib/validation.ts`):
`rtmp://host/path/<key>` is logged as `rtmp://host/path/****`. FFmpeg
stderr is masked before it is logged or kept as error output.

### Verified locally (Node 20.19.0, standalone server)

- `npm ci` + `npm run build`: pass, zero errors.
- C1: 6 malicious URLs (`$(...)`, backticks, `;`, `"`, space, `|`) on
  stream create → all HTTP 400; malicious URL on overlay upload → 400.
  A poisoned DB row (`rtmp://x/$(touch /tmp/pwned_marker)/`,
  status `running`) stopped cleanly via the API — the marker file was
  NEVER created, status became `stopped`.
- C2: uploaded HTML with `<script>fetch('/api/users/list')</script>`
  served logged-out with `Content-Security-Policy: sandbox` and
  `X-Content-Type-Options: nosniff`; `/uploads/overlays/<dir>/file`
  → 401 logged-out, 404 logged-in (no longer under `public/`); file on
  disk under `data/overlay-files/<dir>/`; no `allow-same-origin` in any
  built chunk.
- H2: no hardcoded hash/secret left in `lib/config.ts`; server started
  without env vars returns HTTP 500 with `Missing required environment
  variable: AUTH_PASSWORD` in the log.
- H4: legit stream start to a dead RTMP port logged only
  `rtmp://127.0.0.1:1935/live/****`; `grep testkey123 server.log` → 0.

### Deploy on the sandbox (on top of the deployed build)

```bash
# 0. FIRST add NODE_ENV=production to .env.local (the session cookie is
#    only Secure when NODE_ENV=production; without it the cookie is not
#    Secure). AUTH_PASSWORD and SESSION_SECRET are already set — verify:
grep -c "^AUTH_PASSWORD=" /root/ars-live/.env.local   # must print 1
grep -c "^SESSION_SECRET=" /root/ars-live/.env.local  # must print 1
echo "NODE_ENV=production" >> /root/ars-live/.env.local
grep -c "^NODE_ENV=production" /root/ars-live/.env.local  # must print 1

# 1. Download + extract the zip on top of /root/ars-live
cd /tmp && wget -O securityfix.zip "<LINK>"
cd /root/ars-live && python3 -c "import zipfile; zipfile.ZipFile('/tmp/securityfix.zip').extractall('/root/ars-live'); print('DONE')"

# 2. Stop supervisor + server (supervisor FIRST, or it restarts the server)
pkill -f supervisor.sh; pkill -f "next-serve[r]"; sleep 2
ps aux | grep "next-serve[r]" | grep -v grep   # must print nothing

# 3. Install + build (Node 20 only — Node 24 breaks better-sqlite3)
npm ci && npm run build

# 4. Static copy + start the server the STANDALONE way
cp -r .next/static .next/standalone/.next/static && cp -r public .next/standalone/public
cd /root/ars-live && env $(cat .env.local) nohup node .next/standalone/server.js > server.log 2>&1 &

# 5. Restart the supervisor
setsid nohup bash /root/ars-live/supervisor.sh > /root/ars-live/supervisor.log 2>&1 < /dev/null &

# 6. Verify
sleep 3
curl -s http://localhost:3000/api/health
grep -c "rtmp://" /root/ars-live/server.log   # 0 (no stream has run yet)
grep -rn "allow-same-origin" /root/ars-live/pages/overlay/index.tsx  # only the comment, not the sandbox attribute
```

**Verify in the browser:** log in, open Overlay Studio — upload any HTML
overlay and open its preview; the preview still renders (scripts run,
but without same-origin it cannot reach app APIs). Create a stream with
a normal YouTube key — it must save; a URL containing `$` or backticks
must be rejected with 400.

**Note:** if any overlay was uploaded BEFORE this deploy, it still lives
under `public/uploads/overlays/` on the sandbox while the new code reads
from `data/overlay-files/` — it will show "HTML file is missing" and
must be re-uploaded. (As of 2026-11-23 no overlay had been uploaded yet,
so this should not affect anyone.)

---

## Overlay frame + YouTube health fix (2026-11-23 ~06:30 IST)

**What was wrong (found on a real live YouTube stream):**
1. **Frame wrong** — the Steal an Egg dashboard rendered tiny in a
   corner of the 1920x1080 stream with white space around it, while the
   same HTML fills the frame in OBS. Cause: Overlay Studio had no OBS
   Browser Source Properties (Width/Height/Custom CSS), so Chromium
   opened 1920x1080 with no CSS and the page laid itself out small.
2. **YouTube error** — "keyframe frequency 8.3 seconds, use 4 seconds or
   less". Cause: no `-g` flag, so libx264 defaulted to GOP 250 = 8.3 s
   at 30 fps.
3. **YouTube warning** — bitrate 326–524 Kbps, recommends 2500 Kbps.
   Cause: the dashboard is mostly static, so ABR encoding used far less
   than the 2000k target.

**What was fixed:**
- **Browser Source Properties** (OBS-like) on every overlay: Width
  (default 1920), Height (default 1080), Custom CSS (default = OBS's
  own `body { background-color: rgba(0, 0, 0, 0); margin: 0px auto; overflow: hidden; }`).
  Xvfb screen, Chromium window and FFmpeg capture all use the overlay's
  Width × Height; the CSS is injected as a `<style>` block by
  `overlay-serve` (CSP sandbox header kept). New fields in the upload
  form ("Browser Source Properties" section) and in the start API
  (optional overrides, persisted). The stage preview scales to the
  overlay's Width × Height. Existing overlays get 1920x1080 + the OBS
  CSS automatically via a DB migration backfill — no re-upload needed.
- **Keyframes every 2 s** (`-g 60 -keyint_min 60 -sc_threshold 0`) in
  BOTH the overlay encoder (`lib/overlay.ts`) and the video-stream
  encoder (`lib/ffmpeg.ts`).
- **Bitrates = YouTube's recommendations**: 720p → 2500k, 1080p →
  4500k, with `-minrate` equal to the target in both encoders so static
  frames are padded instead of dropping to ~400 Kbps.

**Deploy (on the sandbox, in /root/ars-live) — same pattern as before:**

```bash
cd /tmp && wget -O overlayfix.zip "<download-link>" && ls -la overlayfix.zip
cd /root/ars-live && python3 -c "import zipfile; zipfile.ZipFile('/tmp/overlayfix.zip').extractall('/root/ars-live'); print('DONE')"
# Verify the fix landed:
grep -c "OBS_DEFAULT_CSS\|custom_css" pages/overlay/index.tsx pages/api/overlay-serve/[...path].ts
grep -c "\-g 60" lib/overlay.ts lib/ffmpeg.ts
# Stop supervisor + server first:
pkill -f supervisor.sh; pkill -f next-server; sleep 2
ps aux | grep "next-serve[r]" | grep -v grep   # must print nothing
# Install + build (Node 20 only — Node 24 breaks better-sqlite3):
npm ci && npm run build
# Static copy + start the server the STANDALONE way:
cp -r .next/static .next/standalone/.next/static && cp -r public .next/standalone/public
cd /root/ars-live && env $(cat .env.local) nohup node .next/standalone/server.js > server.log 2>&1 &
# Restart the supervisor:
setsid nohup bash /root/ars-live/supervisor.sh > /root/ars-live/supervisor.log 2>&1 < /dev/null &
# Verify:
sleep 3
curl -s http://localhost:3000/api/health
```

⚠️ **Deploying stops the currently LIVE overlay stream** (the server
restarts). After deploy, go to Overlay Studio and press **Start Stream**
again on the overlay. The existing overlay picks up the new defaults
(1920x1080 + OBS CSS) automatically — no re-upload needed.

**Verify in the browser:** log in, open Overlay Studio — the stage should
show the dashboard filling the whole frame (no white space, no tiny
corner). In YouTube Studio → Stream Health, the keyframe error and the
low-bitrate warning should be gone (bitrate should read ~2500 Kbps for
720p, keyframe interval ~2 s).

## Concurrent streams (measured capacity)

OBS-like, per user — one output per user, like one OBS per user:

- **Per user: max ONE live stream at a time** — your overlay OR your video
  stream. Starting one while your own other stream is live is refused
  (400, generic message). Like OBS: one output per user.
- **Server-wide: cap from the `MAX_CONCURRENT_STREAMS` env var** (default
  2, minimum 1) — any mix: overlays + video streams. A start past the cap
  is refused (400, generic message, no owner or stream named). Changing
  the value needs a server restart. This is what lets two users (e.g. the
  owner + a friend) run their overlays together.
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

### Deploy (sandbox)

Same deploy pattern as the earlier fixes:

1. Download `ars-live-concurrent-deploy.zip` to the sandbox and extract it
   on top of the deployed build:
   `cd /root/ars-live && curl -sL -o /tmp/concurrent.zip "<download-url>" && unzip -o /tmp/concurrent.zip`
2. Stop the supervisor and the server first (a live stream stops — this is
   expected):
   `pkill -f supervisor.sh; pkill -f next-server; sleep 2`
3. `npm ci && npm run build` (must pass, zero errors).
4. Copy the static files into the standalone build (every rebuild needs
   this, or the pages render unstyled):
   `cp -r .next/static .next/standalone/.next/static && cp -r public .next/standalone/public`
5. Start the standalone server (it loads `.env.local`, including the data
   env vars):
   `cd /root/ars-live && env $(cat .env.local) nohup node .next/standalone/server.js > server.log 2>&1 &`
6. Restart the supervisor:
   `setsid nohup bash /root/ars-live/supervisor.sh > /root/ars-live/supervisor.log 2>&1 < /dev/null &`
7. Verify: `curl -s http://localhost:3000/api/health` → `{"status":"healthy",...}`;
   log in as admin and confirm the dashboard loads.

NOTE: the sandbox currently has NO overlays (the previous one was wiped by
a rebuild before the data env vars existed; the user will re-create it
after deploy). The data env vars `DATABASE_PATH=/root/ars-live/data/streams.db`
+ `OVERLAY_DIR=/root/ars-live/data/overlay-files` are already set in the
sandbox `.env.local` — the deploy must NOT remove them, and data must stay
outside `.next/` (a rebuild wipes `.next/standalone/`). Video uploads stay
under `./public/uploads` — back up `.next/standalone/public/uploads/`
before a build and restore it after, or uploaded videos are lost.
