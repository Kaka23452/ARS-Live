#!/bin/bash
# ARS-Live supervisor — keeps the standalone server alive on ANY Linux
# system. No fixed folder, no fixed URL.
#
# 30-second loop:
#   - If GET /api/health fails, kill the standalone server and restart it
#     (with the env from .env.local).
#   - If TUNNEL_CMD is set and its process is dead, restart it.
#   - Restarts back off on consecutive failures (10s, 20s, ... capped at
#     60s) and verify the old server is dead + the port is free before
#     restarting, instead of a blind `sleep 2` (see the wait helpers below).
#
# Config (env vars, sab optional):
#   ARS_LIVE_DIR — app folder. Default: is script wala folder.
#   PORT        — app port. Default: 3000 (ya .env.local me PORT).
#   TUNNEL_CMD  — tunnel chalane ka poora command, e.g.:
#     TUNNEL_CMD="ssh -o StrictHostKeyChecking=no -R ars-live:80:localhost:3000 serveo.net"
#     TUNNEL_CMD="cloudflared tunnel --url http://localhost:3000"
#     Set nahi hai to tunnel skip hota hai — supervisor sirf server chalata hai.
#   TUNNEL_LOG  — tunnel log file. Default: $APP_DIR/tunnel.log
#
# Run it detached (it never exits on its own):
#   setsid nohup bash /path/to/ars-live/supervisor.sh > /path/to/ars-live/supervisor.log 2>&1 < /dev/null &
#
# NOTE: the server process is named "next-server", NOT "node" — use
# `pkill -f next-server` to stop it. `pkill -f supervisor.sh` stops this
# supervisor.
#
# CONTRADICTION (UNVERIFIED — confirm against a live process list):
# MULTIUSER.md says `pkill -f standalone/server.js` does NOT match the
# live server, but this supervisor kills with exactly that pattern.
# One of the two is wrong; until someone runs
# `ps aux | grep -E "next-server|standalone/server.js"` on the live box
# and checks which pattern matches, this script keeps the
# standalone/server.js pattern AND verifies death + a free port 3000
# after every pkill (wait_for_server_death / wait_for_port_free below),
# so a non-matching pkill is loud instead of silently restarting into
# EADDRINUSE. Do NOT change the pattern on a guess.

# APP_DIR: env se, warna is script ka folder (koi fixed default nahi).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${ARS_LIVE_DIR:-$SCRIPT_DIR}"
cd "$APP_DIR" || exit 1

PORT="${PORT:-3000}"
TUNNEL_LOG="${TUNNEL_LOG:-$APP_DIR/tunnel.log}"

# Never run twice: if another supervisor.sh is already running, exit.
# (Prevents the duplicate-supervisor race: two supervisors both trying to
# restart the same server. To restart, kill the old one first, then
# start the new one.)
#
# Robust guard: match any command line mentioning supervisor.sh (any
# interpreter, any path, any args); our own PID is excluded. The `[s]`
# trick keeps this pgrep from matching its own command line.
if pgrep -f "[s]upervisor\.sh" | grep -v "^$$$" | grep -q .; then
  echo "supervisor.sh already running — exiting (kill the old one first to restart)."
  exit 0
fi

# --- helpers ---

# Rotate a log file once it passes 100 MB: move it to .1 (overwriting any
# previous .1) instead of letting server.log / tunnel.log grow forever on a
# 24/7 box. No logrotate dependency.
rotate_log() {
  local file="$1"
  [ -f "$file" ] || return 0
  local size
  size=$(stat -c%s "$file" 2>/dev/null || stat -f%z "$file" 2>/dev/null || echo 0)
  if [ "$size" -gt 104857600 ]; then
    mv -f "$file" "$file.1"
    echo "supervisor: rotated $file (>100MB) to $file.1"
  fi
}

# Wait until no process matches the server pattern anymore (poll, up to
# ~10s), instead of a blind `sleep 2` — the old fixed sleep caused the
# EADDRINUSE restart failure (new server started before the old one
# released the port).
wait_for_server_death() {
  local i
  for i in $(seq 1 20); do
    pgrep -f "standalone/server.js" >/dev/null 2>&1 || return 0
    sleep 0.5
  done
  echo "supervisor: WARNING: server still alive 10s after pkill — new server may hit EADDRINUSE (see the pkill-contradiction note at the top)."
  return 1
}

# Wait until the port stops answering TCP connects (bash /dev/tcp probe,
# no ss/lsof dependency), up to ~10s.
wait_for_port_free() {
  local i
  for i in $(seq 1 20); do
    if ! (exec 3<>/dev/tcp/127.0.0.1/"$PORT") 2>/dev/null; then
      return 0
    fi
    sleep 0.5
  done
  echo "supervisor: WARNING: port $PORT still busy 10s after kill."
  return 1
}

# Start the standalone server with the env from .env.local.
# Safe loader: the old `env $(cat .env.local)` word-split values with
# spaces, tried to run `# comment` lines as programs, and leaked
# VAR=value pairs into the process table (ps). `set -a; . file;
# set +a` sources the file in this shell instead. Missing file = clear
# error + no silent start without env.
start_server() {
  if [ ! -f "$APP_DIR/.env.local" ]; then
    echo "supervisor: ERROR: $APP_DIR/.env.local missing — cannot start server (AUTH_PASSWORD/SESSION_SECRET live there)."
    return 1
  fi
  rotate_log "$APP_DIR/server.log"
  set -a
  # shellcheck disable=SC1091
  . "$APP_DIR/.env.local"
  set +a
  nohup node "$APP_DIR/.next/standalone/server.js" > "$APP_DIR/server.log" 2>&1 &
}

# Start the tunnel, if one was configured. The command is run via bash -c
# so a full command line (with flags) works; it is only ever started from
# the TUNNEL_CMD env var you set yourself — never from repo files.
start_tunnel() {
  [ -n "$TUNNEL_CMD" ] || return 0
  rotate_log "$TUNNEL_LOG"
  echo "supervisor: starting tunnel: $TUNNEL_CMD"
  nohup bash -c "$TUNNEL_CMD" > "$TUNNEL_LOG" 2>&1 &
}

# Restart backoff state: consecutive health failures wait longer before
# the next restart (10s, 20s, 30s, ... capped at 60s) instead of
# hammering a transient every 30s forever with no pause.
# The count is only logged — there is no restart cap, because a 24/7
# supervisor must never give up entirely.
server_failures=0
server_restarts=0

while true; do
  # 10s health-check timeout: /api/health can be slow to answer, and a
  # short timeout made the supervisor kill a healthy-but-slow server,
  # then the replacement hit EADDRINUSE because the old server had not
  # released the port yet.
  if curl -s -m 10 "http://localhost:$PORT/api/health" >/dev/null 2>&1; then
    server_failures=0
  else
    server_failures=$((server_failures + 1))
    server_restarts=$((server_restarts + 1))
    backoff=$((server_failures * 10))
    [ "$backoff" -gt 60 ] && backoff=60
    echo "supervisor: health check failed (consecutive failure #$server_failures, restart #$server_restarts) — killing server, ${backoff}s backoff before restart."
    pkill -f "standalone/server.js"
    wait_for_server_death || true
    wait_for_port_free || true
    sleep "$backoff"
    start_server || echo "supervisor: server start skipped (see error above); will retry in 30s."
    sleep 5
  fi
  # Tunnel: only if TUNNEL_CMD is set. Match by the first word of the
  # command so flags/args don't break the check.
  if [ -n "$TUNNEL_CMD" ]; then
    tunnel_prog="${TUNNEL_CMD%% *}"
    tunnel_prog="$(basename "$tunnel_prog")"
    if ! pgrep -f "$tunnel_prog" >/dev/null 2>&1; then
      pkill -f "$tunnel_prog" 2>/dev/null || true
      sleep 2
      start_tunnel
      sleep 10
    fi
  fi
  sleep 30
done
