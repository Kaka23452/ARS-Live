#!/bin/sh
# Kill stream script - finds and kills FFmpeg processes by stream ID only.
#
# Takes ONLY the numeric stream ID as an argument. It must NEVER receive
# the RTMP URL: the URL is user-supplied, and interpolating it into a
# shell command is a command injection (C1) — a crafted URL could execute
# arbitrary commands as root when a stream is stopped.

STREAM_ID=$1

if [ -z "$STREAM_ID" ]; then
  echo "Usage: $0 <stream_id>"
  exit 1
fi

# The stream ID must be numeric; anything else is rejected outright.
case "$STREAM_ID" in
  ''|*[!0-9]*)
    echo "Invalid stream ID: $STREAM_ID"
    exit 1
    ;;
esac

echo "Attempting to kill stream $STREAM_ID"

# Method 1: Find by stream ID in process args
PIDS=$(ps aux | grep ffmpeg | grep "streamid:$STREAM_ID" | grep -v grep | awk '{print $2}')
if [ ! -z "$PIDS" ]; then
  echo "Found FFmpeg processes with streamid:$STREAM_ID - PIDs: $PIDS"
  for PID in $PIDS; do
    kill -9 $PID 2>/dev/null && echo "Killed PID $PID"
  done
  exit 0
fi

# Method 2: Use pkill as fallback (stream ID pattern only)
pkill -9 -f "streamid:$STREAM_ID" 2>/dev/null && echo "Killed via pkill streamid"

echo "Stream $STREAM_ID stop attempted"
