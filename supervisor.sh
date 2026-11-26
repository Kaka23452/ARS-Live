#!/bin/bash
# QC-Live supervisor — keeps the server + zrok2 share alive.
#
# 30-second loop:
#   - If GET /api/health fails, kill the standalone server and restart it
#     (with the env from .env.local).
#   - If the zrok2 public share is dead, restart it
#     (zrok2 share public localhost:3000 -n public:qc-live --headless).
#
# The dashboard URL is FIXED: https://qc-live.shares.zrok.io
# (zrok2 reserved name "qc-live" in the public namespace; free plan,
# no credit card, 5 GB/day). The name persists across restarts.
# Cloudflare Tunnel is NOT used anymore.
#
# This script is proven on the Altare sandbox. The app directory defaults
# to /root/qc-live (Altare + proot); override it with QC_LIVE_DIR if you
# installed the app somewhere else.
#
# Run it detached (it never exits on its own):
#   setsid nohup bash /root/qc-live/supervisor.sh > /root/qc-live/supervisor.log 2>&1 < /dev/null &
#
# For auto-start on every proot login shell, add this to /root/.bash_profile:
#   pgrep -f "supervisor.sh" >/dev/null || setsid nohup bash /root/qc-live/supervisor.sh > /root/qc-live/supervisor.log 2>&1 < /dev/null &
#
# NOTE: the server process is named "next-server", NOT "node" — use
# `pkill -f next-server` to stop it. `pkill -f supervisor.sh` stops this
# supervisor. `pkill -f "zrok2 share"` stops the share.

APP_DIR="${QC_LIVE_DIR:-/root/qc-live}"
cd "$APP_DIR" || exit 1

# Never run twice: if another supervisor.sh is already running, exit.
# (Prevents the duplicate-supervisor race: two supervisors both trying to
# restart the same server/zrok. To restart, kill the old one first, then
# start the new one. Added 2026-11-26 after a V642 deploy started a second
# supervisor without killing the first.)
if pgrep -f "^bash .*supervisor\.sh$" | grep -v "^$$$" | grep -q .; then
  echo "supervisor.sh already running — exiting (kill the old one first to restart)."
  exit 0
fi

while true; do
  # 10s health-check timeout (was 3s): /api/health can be slow to answer
  # on this box, and a 3s timeout made the supervisor kill a healthy-but-
  # slow server, then the replacement hit EADDRINUSE because the old
  # server had not released port 3000 yet (seen 2026-11-26).
  curl -s -m 10 http://localhost:3000/api/health >/dev/null 2>&1 || { pkill -f "standalone/server.js"; sleep 2; env $(cat "$APP_DIR/.env.local") nohup node "$APP_DIR/.next/standalone/server.js" > "$APP_DIR/server.log" 2>&1 & sleep 5; }
  pgrep -f "zrok2 share public" >/dev/null 2>&1 || { pkill -f "zrok2 share"; sleep 2; nohup zrok2 share public localhost:3000 -n public:qc-live --headless > "$APP_DIR/zrok.log" 2>&1 & sleep 10; }
  sleep 30
done
