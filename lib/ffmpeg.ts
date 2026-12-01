import { spawn, ChildProcess, execFile } from 'child_process';
import { getDb, logActivity } from './database';
import { updateStreamStats, clearStreamStats } from './streamStats';
import { maskRtmpUrl, toRtmps } from './validation';
import { withLock } from './mutex';
import { resolveStreamQuality } from './autoBalance';
import path from 'path';
import fs from 'fs';
import { promisify } from 'util';

// argv-based execution only. User-supplied values (notably the RTMP URL)
// must NEVER be interpolated into a shell string (C1: command injection).
const execFileAsync = promisify(execFile);

interface StreamProcess {
  process: ChildProcess;
  streamId: number;
  pid?: number;
  startedAt: Date;
  // The CONCRETE preset this stream actually runs at (auto-balance
  // resolution of 'auto' — see lib/autoBalance.ts). Recorded so the
  // dashboard / auto-balance API can show what is really streaming.
  preset: string;
}

// The single source of truth for live video streams (Fix 9).
// lib/streamState.ts and lib/stream-manager.ts are thin views over this
// map — they keep no state of their own anymore, so a crashed stream
// cannot stay 'running' in a second registry.
const activeStreams = new Map<number, StreamProcess>();

// ---------------------------------------------------------------------------
// Process lookup helpers (shared with lib/overlay.ts for its reconcile).
// ---------------------------------------------------------------------------

// Anchored marker pattern: the marker is a separate argv token
// (`-metadata comment=streamid:<id>`), so in the space-joined cmdline the
// id is always followed by a space or end-of-line. `streamid:1` must NOT
// match `streamid:10` / `streamid:12` / `streamid:100` — a plain substring
// pkill killed the wrong streams.
function streamMarkerPattern(streamId: number): string {
  return `streamid:${streamId}([[:space:]]|$)`;
}

// PIDs whose full cmdline matches the given extended-regex pattern.
// pgrep exits 1 when nothing matched — that is an empty result, not an
// error. argv-based, no shell.
export async function findPidsByCmdlinePattern(pattern: string): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync('pgrep', ['-f', pattern]);
    return stdout
      .split('\n')
      .map((line) => parseInt(line.trim(), 10))
      .filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

// True while the PID exists. ESRCH = no such process; any other error
// (e.g. EPERM — it exists but we may not signal it) counts as alive.
export function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

// True while any trace of this stream's FFmpeg is still alive: the live
// ChildProcess object, the recorded PID, or a stray carrying the marker.
async function isStreamProcessAlive(streamId: number): Promise<boolean> {
  const entry = activeStreams.get(streamId);
  if (entry && entry.process.exitCode === null && !entry.process.killed) return true;
  if (isPidAlive(entry?.process?.pid)) return true;
  const strays = await findPidsByCmdlinePattern(streamMarkerPattern(streamId));
  return strays.some((pid) => pid !== entry?.process?.pid);
}

// Poll until no trace of the stream's FFmpeg is alive (or the timeout
// expires). SIGKILLed processes need a moment to be reaped.
async function waitForStreamDeath(streamId: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isStreamProcessAlive(streamId))) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !(await isStreamProcessAlive(streamId));
}

// Finds and SIGKILLs stray FFmpeg processes carrying this stream's marker
// that are NOT the live ChildProcess in activeStreams (e.g. left behind
// by a crashed or restarted server process). Returns the PIDs killed.
// The anchored pattern means stream 1 never matches stream 10/12/100,
// and other streams' processes are never touched.
export async function reconcileStrayStreams(streamId: number): Promise<number[]> {
  const livePid = activeStreams.get(streamId)?.process?.pid;
  const strays = (await findPidsByCmdlinePattern(streamMarkerPattern(streamId)))
    .filter((pid) => pid !== livePid);
  for (const pid of strays) {
    try {
      process.kill(pid, 'SIGKILL');
      console.log(`[RECONCILE] Killed stray FFmpeg PID ${pid} for stream ${streamId}`);
    } catch {
      // Already dead.
    }
  }
  return strays;
}

// Live-stream info for the thin-view registries (lib/streamState.ts,
// lib/stream-manager.ts) and status endpoints.
export function getStreamInfo(streamId: number): { streamId: number; pid: number | null; startedAt: Date; preset: string | null } | null {
  const entry = activeStreams.get(streamId);
  if (!entry) return null;
  return { streamId, pid: entry.pid ?? null, startedAt: entry.startedAt, preset: entry.preset ?? null };
}

export function isStreamLive(streamId: number): boolean {
  return activeStreams.has(streamId);
}

export interface StreamOptions {
  videoPath: string;
  rtmpUrl: string;
  // 'auto' = let lib/autoBalance.ts pick from this host's CPU + upload.
  // Only two qualities exist (Dec 2026, Samat): 720p @ 30fps or
  // 1080p @ 60fps. '720p-4000k' is the middle ladder step (720p30 at
  // 4 Mbps). There is no 1080p30 / 1440p / 4K preset, and fps never
  // goes below 30 (FPS FLOOR).
  quality: '720p' | '1080p' | '720p-4000k' | 'auto';
  loop: boolean;
  /** Live streams already running before this start (excluding this
   * one) — the start route passes the live-handle count so the
   * cores-per-stream budget in pickPreset is real, not assumed. */
  activeStreamCount?: number;
}

export type QualityPresetId = '720p' | '720p-4000k' | '1080p';

export const qualityPresets: Record<QualityPresetId, { resolution: string; fps: number; videoBitrate: string; maxBitrate: string; bufferSize: string }> = {
  // Only two qualities (Dec 2026 correction by Samat — the earlier
  // "30fps only, no 60fps" rule is SUPERSEDED): 720p @ 30fps (3000k or
  // 4000k) or 1080p @ 60fps (12000k, Samat's table: 1080p60 = 12 Mbps).
  // No 1080p30, no 1440p, no 4K. fps is per-preset and drives -r / -g /
  // -keyint_min below (2s keyframe = 60 frames at 30fps, 120 at 60fps).
  // FPS FLOOR = 30, hard: no preset below 30fps exists anywhere.
  // videoBitrate is both the target (-b:v) and the floor (-minrate):
  // the picture is mostly static dashboard content, so without a
  // minrate the ABR encoder would idle near ~400 Kbps and YouTube warns
  // the bitrate is too low. maxrate == bitrate keeps the stream CBR-like.
  // 720p was raised 2500k -> 3500k on 2026-11-26 at the user's request,
  // but it FAILED: YouTube went "No data" within ~1 min of restart (was
  // "Poor" but picture showing at 2500k) — the extra encode CPU starved
  // FFmpeg. REVERTED to 2500k on 2026-11-26 16:46 IST. YouTube's OFFICIAL
  // policy (support.google.com/youtube/answer/2853702, checked
  // 2026-11-26): 720p30 H.264 minimum = 3 Mbps, recommended 8 Mbps.
  // 2500k is BELOW YouTube's minimum — that is one reason YouTube shows
  // "Poor". 3000k is EXACTLY YouTube's minimum (only +20% over 2500k, vs
  // +40% for the failed 3500k). Testing 3000k on 2026-11-26 17:01 IST per
  // the user's decision to follow YouTube's policy. If 3000k also starves
  // (speed < 0.95x or FPS < 30), it is marked 'degraded' — never "fixed"
  // by dropping fps (see lib/autoBalance.ts).
  '720p': {
    resolution: '1280:720',
    fps: 30,
    videoBitrate: '3000k',
    maxBitrate: '3000k',
    bufferSize: '6000k',
  },
  // Auto-balance ladder step (lib/autoBalance.ts — keep in sync: same
  // ids, same bitrates, same fps). '720p-4000k' is the top of Google's
  // recommended 720p range (Samat's table: 720p30 = 4 Mbps).
  '720p-4000k': {
    resolution: '1280:720',
    fps: 30,
    videoBitrate: '4000k',
    maxBitrate: '4000k',
    bufferSize: '8000k',
  },
  // 1080p @ 60fps ONLY (Samat's table: 1080p60 = 12 Mbps). bufsize is
  // 2x the bitrate (24000k). ~2x the CPU of 720p30 — the auto-balance
  // gates it on ~2 cores per stream and upload >= 24 Mbps.
  '1080p': {
    resolution: '1920:1080',
    fps: 60,
    videoBitrate: '12000k',
    maxBitrate: '12000k',
    bufferSize: '24000k',
  },
};

export async function startStream(streamId: number, options: StreamOptions): Promise<void> {
  // Serialise start vs stop of the same stream: without this, a stop
  // landing between spawn and the trailing DB write could kill a
  // just-started process while start still marks it 'running'.
  return withLock(`stream:${streamId}`, () => startStreamLocked(streamId, options));
}

async function startStreamLocked(streamId: number, options: StreamOptions): Promise<void> {
  // Duplicate-start guard (Fix 10): never overwrite a live ChildProcess
  // in the map — that orphaned the old child, and the new entry's exit
  // handler then deleted the new entry. The check and the set below run
  // with no await between them, inside the per-stream lock, so two
  // concurrent starts for this id cannot both pass.
  const existing = activeStreams.get(streamId);
  if (existing) {
    // Strict liveness: `killed` alone does not prove death (it is set as
    // soon as kill() is called), so a SIGKILLed-but-not-yet-reaped
    // process must still block a new start for this id.
    const procAlive =
      existing.process.exitCode === null &&
      (existing.process.pid === undefined || isPidAlive(existing.process.pid));
    if (procAlive) {
      throw new Error('Stream is already running');
    }
    // Stale entry: the process is dead but its exit handler has not run
    // yet. Drop it so the new start cannot orphan anything.
    activeStreams.delete(streamId);
  }

  // Fetch the DB handle BEFORE spawning: the exit/error handlers below
  // reference it, and they must be attached synchronously after spawn —
  // the old code awaited getDb() first, so a near-instant FFmpeg exit
  // fired with no listener attached and the stream was then marked
  // 'running' with nothing left to clear it.
  const db = await getDb();

  // Auto-balance (lib/autoBalance.ts): 'auto' (or a ladder id) resolves
  // to a CONCRETE preset from this host's CPU + measured upload — the
  // stored quality is only a request, not what FFmpeg runs at. Explicit
  // '720p'/'1080p' pass through unchanged. The resolved preset is what
  // the encoder args below use, what the map records, and what the DB
  // stores in actual_quality (the stored `quality` column keeps the
  // user's choice, so a later start re-resolves 'auto' instead of
  // freezing the old answer).
  const resolved = resolveStreamQuality(options.quality, options.activeStreamCount ?? 0);
  const preset = qualityPresets[resolved.preset];
  if (resolved.warnings.length > 0) {
    for (const w of resolved.warnings) console.log(`[AUTO-BALANCE] Stream ${streamId}: ${w}`);
  }
  console.log(`[AUTO-BALANCE] Stream ${streamId}: requested '${options.quality}' → running ${resolved.preset} (${preset.videoBitrate}). ${resolved.reason}`);
  
  // Add a unique metadata comment to help identify this specific FFmpeg process
  const args = [
    '-re',
    ...(options.loop ? ['-stream_loop', '-1'] : []),
    '-i', options.videoPath,
    '-metadata', `comment=streamid:${streamId}`,
    '-metadata', `title=Stream ${streamId}`,
    '-c:v', 'libx264',
    // ultrafast: the 1.25 vCPU sandbox cannot sustain 30fps realtime on
    // veryfast (~0.8x speed) — the stream falls behind and YouTube sees
    // bursty / insufficient video. ultrafast holds realtime.
    '-preset', 'ultrafast',
    '-tune', 'zerolatency',
    // YouTube requires a keyframe at least every 4 s. libx264's default
    // GOP is 250 frames = 8.3 s at 30 fps (YouTube flagged exactly that).
    // -g forces a keyframe every 2 s: 2 × fps, so 60 at 30fps and 120 at
    // 60fps (1080p60). -sc_threshold 0 stops scene-cut keyframes so the
    // interval stays exactly 2 s. The fps comes from the preset — never
    // below 30 (FPS FLOOR).
    '-g', String(preset.fps * 2),
    '-keyint_min', String(preset.fps * 2),
    '-sc_threshold', '0',
    '-b:v', preset.videoBitrate,
    // Floor the bitrate at the target: static dashboard frames would
    // otherwise drop to ~400 Kbps and trip YouTube's low-bitrate warning.
    // -minrate alone does NOT pad — x264 only inserts filler when HRD is
    // on (verified locally: pure-black 10 s clip stayed at 25 Kbps with
    // -minrate alone, and hit 2450 Kbps with -nal-hrd cbr added).
    '-minrate', preset.videoBitrate,
    '-nal-hrd', 'cbr',
    '-maxrate', preset.maxBitrate,
    '-bufsize', preset.bufferSize,
    '-vf', `scale=${preset.resolution}`,
    '-r', String(preset.fps),
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', '44100',
    '-f', 'flv',
    // Normalize stored rtmp:// YouTube URLs to rtmps:// (port 1935 is
    // blocked from this sandbox; port 443 works).
    toRtmps(options.rtmpUrl),
  ];

  // Try to find ffmpeg in common locations or use system PATH
  let ffmpegPath = 'ffmpeg';
  
  // Check common Windows locations
  const possiblePaths = [
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
    path.join(process.cwd(), 'ffmpeg', 'bin', 'ffmpeg.exe'),
    path.join(process.cwd(), 'ffmpeg', 'ffmpeg.exe'),
  ];
  
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      ffmpegPath = p;
      console.log('Using FFmpeg from:', p);
      break;
    }
  }
  
  const ffmpegProcess = spawn(ffmpegPath, args, {
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  
  console.log(`Started FFmpeg process for stream ${streamId} with PID: ${ffmpegProcess.pid}`);
  
  activeStreams.set(streamId, {
    process: ffmpegProcess,
    streamId,
    pid: ffmpegProcess.pid || undefined,
    startedAt: new Date(),
    preset: resolved.preset,
  });

  // Declared BEFORE the handlers below (Fix LATER 18a): the exit handler
  // references errorOutput, and the old `let` sat after the handler
  // registrations — a near-instant exit (e.g. FFmpeg binary missing)
  // could hit the temporal dead zone. Capped at the last ~2000 chars,
  // like overlay.ts's stderrTail, so a 24/7 stream cannot grow this
  // string without bound.
  let errorOutput = '';

  ffmpegProcess.on('error', async (error) => {
    console.error(`FFmpeg error for stream ${streamId}:`, error);
    await db.run(
      'UPDATE streams SET status = ?, error_message = ?, pid = NULL WHERE id = ?',
      ['error', error.message, streamId]
    );
    await logActivity('stream_error', `Stream ${streamId} encountered an error: ${error.message}`);
    // Fix 9: the exit/error handlers clear the live state, so a crashed
    // stream does not stay 'running' in any registry. (The map is the
    // single source of truth; the thin views read it.)
    activeStreams.delete(streamId);
  });

  ffmpegProcess.on('exit', async (code, signal) => {
    console.log(`[STREAM EXIT] Stream ${streamId} - Code: ${code}, Signal: ${signal}, Time: ${new Date().toISOString()}`);
    
    // Log more details about the exit
    if (signal) {
      console.log(`[STREAM EXIT SIGNAL] Stream ${streamId} received signal: ${signal}`);
      console.trace('Exit signal trace');
    }
    
    // Remove from active streams immediately
    activeStreams.delete(streamId);
    clearStreamStats(streamId);
    
    // Log the stack trace to help debug unexpected exits
    if (code !== 0 && code !== null && signal !== 'SIGTERM' && signal !== 'SIGKILL') {
      console.error(`[UNEXPECTED EXIT] Stream ${streamId} exited unexpectedly with code ${code}`);
      console.trace();
      // Only show actual errors, not termination messages
      const errorLines = errorOutput.split('\n').filter(line => 
        line.includes('error') || line.includes('Error') || line.includes('failed')
      );
      
      const errorMessage = errorLines.length > 0 
        ? `Stream error: ${errorLines[errorLines.length - 1]}`
        : `Process exited with code ${code}`;
        
      // Non-zero exit is a failure, not a stop (Fix LATER 18b): writing
      // 'stopped' here made a crashed stream indistinguishable from a
      // clean user stop. The else branch below still writes 'stopped'
      // for code 0 / SIGTERM / SIGKILL (intentional stops).
      await db.run(
        'UPDATE streams SET status = ?, error_message = ?, pid = NULL WHERE id = ?',
        ['error', errorMessage, streamId]
      );
    } else {
      // Clean stop - check if this was intentional
      console.log(`[CLEAN EXIT] Stream ${streamId} stopped cleanly`);
      await db.run(
        'UPDATE streams SET status = ?, error_message = NULL, pid = NULL WHERE id = ?',
        ['stopped', streamId]
      );
    }
  });

  ffmpegProcess.stderr?.on('data', (data) => {
    // H4: FFmpeg prints the full destination URL ("Output #0, flv, to
    // 'rtmp://...<key>'") on stderr. Mask it before logging or storing.
    const output = maskRtmpUrl(data.toString());
    console.log(`Stream ${streamId} FFmpeg:`, output);
    // Capped (see the declaration above): a 24/7 stream's stderr would
    // otherwise grow this string for the whole lifetime of the process.
    errorOutput = (errorOutput + output).slice(-2000);
    
    // Update stream statistics
    updateStreamStats(streamId, output, parseInt(preset.videoBitrate, 10));
  });

  // Also handle 'close' event as a fallback
  ffmpegProcess.on('close', (code, signal) => {
    console.log(`FFmpeg process for stream ${streamId} closed with code ${code} and signal ${signal}`);
    // Ensure it's removed from active streams
    if (activeStreams.has(streamId)) {
      activeStreams.delete(streamId);
    }
  });

  // Update stream status to running — and record the ACTUAL preset that
  // FFmpeg runs at (auto-balance resolution), so the dashboard / API can
  // show it. The stored `quality` column is untouched: it keeps the
  // user's request ('auto' stays 'auto').
  await db.run(
    'UPDATE streams SET status = ?, pid = ?, started_at = CURRENT_TIMESTAMP, error_message = NULL, actual_quality = ? WHERE id = ?',
    ['running', ffmpegProcess.pid || null, resolved.preset, streamId]
  );

  await logActivity('stream_started', `Stream ${streamId} started at ${resolved.preset} (${preset.videoBitrate})`);
}

export async function stopStream(streamId: number, caller?: string): Promise<void> {
  // Same per-stream lock as startStream, so a stop cannot land halfway
  // through a start (and vice versa).
  return withLock(`stream:${streamId}`, () => stopStreamLocked(streamId, caller));
}

async function stopStreamLocked(streamId: number, caller?: string): Promise<void> {
  const streamProcess = activeStreams.get(streamId);
  const db = await getDb();

  console.log(`[STOP REQUEST] Stream ${streamId} - Process exists: ${!!streamProcess}, Caller: ${caller || new Error().stack?.split('\n')[2]?.trim()}`);

  const stream = await db.get('SELECT status, pid, rtmp_url FROM streams WHERE id = ?', [streamId]);
  if (!stream) {
    console.error(`[STOP ABORT] Stream ${streamId} not found in database`);
    return;
  }

  // Kill-then-verify (Fix 4): the DB row is marked 'stopped' ONLY after
  // process death is confirmed below. The old code deleted from the map
  // and wrote 'stopped' BEFORE killing, so a failed kill — or a process
  // the map had already lost — left an orphan FFmpeg streaming to
  // YouTube with a DB row that said 'stopped', and no API could stop it
  // again, because this function early-returned on non-'running' rows.
  // There is deliberately NO early return on stream.status here: a row
  // that says 'stopped' with a live process behind it is exactly the
  // orphan this must still kill.
  const pid = streamProcess?.process?.pid || stream?.pid;

  // Method 1: Try to kill using the ChildProcess object
  if (streamProcess?.process && !streamProcess.process.killed && streamProcess.process.exitCode === null) {
    try {
      streamProcess.process.kill('SIGKILL');
      console.log(`Killed stream ${streamId} using ChildProcess.kill()`);
    } catch (e) {
      console.log('ChildProcess.kill() failed:', e);
    }
  }

  // Method 2: Kill by stored PID — direct process.kill, no shell.
  if (pid && (await isStreamProcessAlive(streamId))) {
    console.log(`Trying to kill FFmpeg process with PID: ${pid}`);

    try {
      process.kill(pid, 'SIGKILL');
      console.log(`Successfully killed FFmpeg process ${pid} for stream ${streamId}`);
    } catch (e) {
      console.log(`process.kill ${pid} failed:`, (e as Error).message);
    }
  }

  // Method 3: Kill by stream ID pattern via pkill (argv, no shell) —
  // only if something is still alive (the old code ran this on every
  // stop, even when Methods 1/2 had already killed the process). The
  // pattern is built ONLY from the numeric streamId and is anchored, so
  // stopping stream 1 cannot match stream 10/12/100. The RTMP URL must
  // never be used here: it is user-supplied, and interpolating it into
  // a shell command is a command injection (C1) — a crafted URL such as
  // rtmp://x/$(...) would execute as root on stop.
  if (!(await waitForStreamDeath(streamId, 500))) {
    try {
      await execFileAsync('pkill', ['-9', '-f', streamMarkerPattern(streamId)]);
      console.log(`Used pkill to stop processes with streamid:${streamId}`);
    } catch {
      // pkill exits 1 when nothing matched — expected when already dead.
    }
  }

  // Method 4: Use dedicated kill script (argv, no URL argument).
  // The script kills by stream ID only; it takes no RTMP URL parameter.
  if (!(await waitForStreamDeath(streamId, 500))) {
    try {
      const scriptPath = path.join(process.cwd(), 'scripts', 'kill-stream.sh');
      await execFileAsync('sh', [scriptPath, String(streamId)]);
      console.log(`Used kill script to stop stream ${streamId}`);
    } catch (e) {
      console.log('Kill script failed:', (e as Error).message);
    }
  }

  // Verify death BEFORE touching any state. If the process survived every
  // method, the row stays as it is — a retry (or force-stop) can still
  // find it. Marking it 'stopped' here would hide a live orphan.
  if (!(await waitForStreamDeath(streamId))) {
    console.error(`[STOP FAILED] Stream ${streamId}: FFmpeg still alive after kill attempts — NOT marking stopped, so a retry can still find it`);
    await logActivity('stream_stop_failed', `Stream ${streamId} stop failed: FFmpeg process is still alive after kill attempts`);
    return;
  }

  // Death confirmed (or nothing was ever alive): now clear state and DB.
  activeStreams.delete(streamId);
  clearStreamStats(streamId);
  await db.run(
    'UPDATE streams SET status = ?, pid = NULL WHERE id = ?',
    ['stopped', streamId]
  );

  await logActivity('stream_stopped', `Stream ${streamId} stopped (process death verified)`);
}

export function getActiveStreams(): number[] {
  return Array.from(activeStreams.keys());
}

// NOTE (Fix LATER 23b): dead stopAllStreams() was deleted here — it
// SIGTERMed without waiting/verifying, cleared the map at once, and had
// zero callers. Per-stream stopStream() is the only stop path.