import { spawn, ChildProcess, execFile } from 'child_process';
import { getDb, logActivity } from './database';
import { qualityPresets, findPidsByCmdlinePattern, isPidAlive, getActiveStreams } from './ffmpeg';
import { toRtmps, maskRtmpUrl } from './validation';
import { getMaxConcurrentStreams } from './concurrency';
import { config as appConfig } from './config';
import { StreamStats, calculateStreamQuality } from './streamStats';
import { withLock, withLiveStreamsLock } from './mutex';
import { resolveStreamQuality } from './autoBalance';
import path from 'path';
import fs from 'fs';
import { promisify } from 'util';

// argv-based execution only. Values interpolated into a shell string here
// used to be a command-injection footgun (overlayId is number-typed today,
// but a future non-numeric value would have executed); all pkill calls
// below go through execFile with a separate argv array.
const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Overlay Studio — renders an uploaded HTML file ("Browser Source") in
// headless Chromium on a virtual X display (Xvfb), captures the frame with
// FFmpeg (x11grab), mixes in a looped music file ("Media Source") and
// streams it to the overlay's RTMP URL.
// The frame size comes from the overlay's Browser Source Properties
// (Width/Height, default 1920x1080 — OBS-like), so the page fills the
// stream instead of sitting small in a corner.
// Several overlays can run side by side, bounded by the concurrency
// policy: max 1 live stream per user (overlay OR video) and the
// server-wide MAX_CONCURRENT_STREAMS cap (default 3 — 3 users for now) — enforced in the
// start routes AND in resumeRunningOverlays() (Fix LATER 17b). The old
// "one overlay at a time, server-wide" comment was wrong: it
// contradicted the cap and hid the caller's other overlays from the
// status endpoint (fixed in pages/api/overlay/status.ts, Fix LATER 17a).
// ---------------------------------------------------------------------------

export interface OverlayOptions {
  htmlUrl: string;
  musicPath?: string | null;
  rtmpUrl: string;
  // 'auto' = let lib/autoBalance.ts pick from this host's CPU + upload.
  // The upload form stores '720p'/'1080p'/'auto'; only two qualities
  // exist (Dec 2026, Samat): 720p @ 30fps or 1080p @ 60fps. A stored
  // 'auto' (or a ladder id) is resolved the same way — never passed raw
  // to FFmpeg. There is no 1080p30 / 1440p / 4K preset, and fps never
  // goes below 30 (FPS FLOOR).
  quality: '720p' | '1080p' | '720p-4000k' | 'auto';
  profileDir: string;
  width: number;
  height: number;
}

interface OverlayHandles {
  overlayId: number;
  display: string;
  profileDir: string;
  xvfb: ChildProcess;
  chromium: ChildProcess;
  ffmpeg: ChildProcess | null;
  stopping: boolean;
  restarts: number;
  checking: boolean;
  watchdog: NodeJS.Timeout | null;
  startedAt: Date;
  // Concrete preset the stack actually runs at (auto-balance resolution
  // of 'auto'). Recorded so status / auto-balance can show the real preset.
  preset: string;
}

const activeOverlays = new Map<number, OverlayHandles>();

const MAX_RESTARTS = 3;
const WATCHDOG_INTERVAL_MS = 10000;
const DISPLAY_CANDIDATES = [':99', ':98', ':97', ':96', ':95'];
const DEFAULT_OVERLAY_WIDTH = 1920;
const DEFAULT_OVERLAY_HEIGHT = 1080;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isAlive(proc: ChildProcess | null | undefined): boolean {
  return !!proc && !proc.killed && proc.exitCode === null;
}

function resolveChromium(): string {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const absolutePaths = [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/opt/meta-chromium/chrome',
  ];
  for (const p of absolutePaths) {
    if (fs.existsSync(p)) return p;
  }
  return 'chromium'; // rely on PATH; a spawn error will surface clearly
}

function resolveXvfb(): string {
  if (process.env.XVFB_PATH) return process.env.XVFB_PATH;
  if (fs.existsSync('/usr/bin/Xvfb')) return '/usr/bin/Xvfb';
  return 'Xvfb';
}

async function waitForXSocket(display: string, timeoutMs = 10000): Promise<boolean> {
  const num = display.replace(':', '');
  const socketPath = `/tmp/.X11-unix/X${num}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(socketPath)) return true;
    await sleep(200);
  }
  return false;
}

async function startXvfb(width: number, height: number): Promise<{ display: string; proc: ChildProcess }> {
  // Display probing is serialised on the 'xvfb-display' lock (Fix LATER
  // 17c): two concurrent startOverlay() calls could otherwise both spawn
  // on :99, and the loser would see the winner's socket and return a
  // dead/failed Xvfb proc. The lock is the innermost one (live-streams
  // -> per-overlay -> xvfb-display), so lock order stays consistent.
  // The spawned proc is ALSO verified alive after the socket appears:
  // a stale socket from a dead Xvfb (or the winner's socket, for a
  // caller that did not go through the lock) must not count as ready.
  return withLock('xvfb-display', async () => {
  const xvfbPath = resolveXvfb();
  for (const display of DISPLAY_CANDIDATES) {
    const proc = spawn(xvfbPath, [display, '-screen', '0', `${width}x${height}x24`, '-ac', '-nolisten', 'tcp'], {
      detached: false,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const ready = await waitForXSocket(display);
    if (ready && isAlive(proc) && (proc.pid === undefined || isPidAlive(proc.pid))) {
      console.log(`[OVERLAY] Xvfb started on display ${display} (PID ${proc.pid})`);
      return { display, proc };
    }
    console.log(`[OVERLAY] Display ${display} unavailable (socket taken or Xvfb died), trying next`);
    try { proc.kill('SIGKILL'); } catch { /* already dead */ }
  }
  throw new Error('Could not start Xvfb: no free display (tried :99-:95). Is Xvfb installed?');
  });
}

function startChromium(display: string, htmlUrl: string, profileDir: string, width: number, height: number): ChildProcess {
  const chromiumPath = resolveChromium();
  fs.mkdirSync(profileDir, { recursive: true });
  const args = [
    '--kiosk',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-infobars',
    '--disable-session-crashed-bubble',
    '--disable-dev-shm-usage',
    // --no-sandbox: ACCEPTED RISK (Fix LATER 23d) — Chromium refuses to
    // start as root without it, and this server runs the app as root
    // inside its container. With it, the renderer has no OS-level
    // sandbox: a renderer escape would run as the container's user.
    // Mitigations in place: overlay HTML is served sandboxed
    // (overlay-serve CSP `sandbox allow-scripts`, opaque origin, no
    // allow-same-origin) and the page is the user's own uploaded file,
    // not arbitrary third-party web content. Proper fix: run Chromium as
    // a dedicated non-root user and drop this flag — not done here, code
    // unchanged, this comment only documents the accepted risk.
    '--no-sandbox',
    '--disable-gpu',
    '--hide-scrollbars',
    '--disable-features=Translate',
    '--noerrdialogs',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    `--window-size=${width},${height}`,
    '--window-position=0,0',
    `--user-data-dir=${profileDir}`,
    htmlUrl,
  ];
  const proc = spawn(chromiumPath, args, {
    detached: false,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, DISPLAY: display },
  });
  console.log(`[OVERLAY] Chromium started on ${display} (PID ${proc.pid}) -> ${htmlUrl}`);
  proc.stderr?.on('data', (data) => {
    const line = data.toString().trim();
    if (line) console.log(`[OVERLAY] Chromium: ${line.slice(0, 500)}`);
  });
  return proc;
}

function startFfmpeg(overlayId: number, display: string, options: OverlayOptions): ChildProcess {
  const preset = qualityPresets[options.quality];
  const args: string[] = [
    '-f', 'x11grab',
    '-video_size', `${options.width}x${options.height}`,
    '-framerate', String(preset.fps),
    '-draw_mouse', '0',
    '-i', display,
  ];
  if (options.musicPath) {
    args.push('-stream_loop', '-1', '-i', options.musicPath);
  }
  args.push(
    '-metadata', `comment=overlayid:${overlayId}`,
    '-metadata', `title=Overlay ${overlayId}`,
    '-c:v', 'libx264',
    // ultrafast: the 1.25 vCPU sandbox cannot sustain 30fps realtime on
    // veryfast (~0.8x speed) — the stream falls behind and YouTube sees
    // bursty / insufficient video. ultrafast is 2-3x faster and holds
    // realtime; quality loss is negligible for a mostly-static dashboard.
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
  );
  if (options.musicPath) {
    args.push('-c:a', 'aac', '-b:a', '128k', '-ar', '44100');
  } else {
    args.push('-an');
  }
  args.push('-f', 'flv', options.rtmpUrl);

  const proc = spawn('ffmpeg', args, {
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  console.log(`[OVERLAY] FFmpeg started for overlay ${overlayId} (PID ${proc.pid})`);
  return proc;
}

async function killProc(proc: ChildProcess | null | undefined, label: string): Promise<void> {
  if (!proc || proc.killed || proc.exitCode !== null) return;
  try {
    proc.kill('SIGKILL');
    console.log(`[OVERLAY] Killed ${label} (PID ${proc.pid})`);
  } catch (e) {
    console.log(`[OVERLAY] Failed to kill ${label}:`, e);
  }
}

async function startStack(overlayId: number, options: OverlayOptions): Promise<{
  display: string;
  xvfb: ChildProcess;
  chromium: ChildProcess;
  ffmpeg: ChildProcess;
}> {
  const { display, proc: xvfb } = await startXvfb(options.width, options.height);
  const chromium = startChromium(display, options.htmlUrl, options.profileDir, options.width, options.height);
  // Let the page load and paint before capture starts.
  await sleep(4000);
  const ffmpeg = startFfmpeg(overlayId, display, options);
  return { display, xvfb, chromium, ffmpeg };
}

async function stopStack(h: OverlayHandles): Promise<void> {
  await killProc(h.ffmpeg, 'overlay FFmpeg');
  await killProc(h.chromium, 'overlay Chromium');
  await killProc(h.xvfb, 'overlay Xvfb');
  // Skip the pkill sweep when the stack is already dead (Fix LATER 12):
  // the old code ran all three pkill fallbacks on every stop, even when
  // killProc() above had already killed everything — mirroring the
  // conditional pkill in lib/ffmpeg.ts stopStream() (Fix 4). A forked
  // child that outlives its recorded parent is NOT caught by this early
  // return; the stop path sweeps those afterwards via
  // reconcileStrayOverlay(), and the restart path relies on the next
  // stop's sweep for the same.
  if (await waitForOverlayStackDeath(h, 500)) return;
  // Fallback: kill any strays by anchored marker / display / profile dir.
  // argv-based pkill (no shell interpolation) and anchored patterns:
  // `overlayid:1` must not match `overlayid:10`/`12`/`100`, and
  // `Xvfb :99` must not match another display. Chromium carries no
  // overlayid: marker on its argv, so it is matched by its
  // --user-data-dir, which embeds the overlay's unique profile dir.
  try {
    await execFileAsync('pkill', ['-9', '-f', overlayMarkerPattern(h.overlayId)]);
  } catch { /* nothing matched */ }
  try {
    await execFileAsync('pkill', ['-9', '-f', `Xvfb ${h.display}([[:space:]]|$)`]);
  } catch { /* nothing matched */ }
  if (h.profileDir) {
    try {
      await execFileAsync('pkill', ['-9', '-f', escapeRegExp(h.profileDir)]);
    } catch { /* nothing matched */ }
  }
}

// Anchored marker pattern for the overlay FFmpeg: the marker is a separate
// argv token (`-metadata comment=overlayid:<id>`), so in the space-joined
// cmdline the id is always followed by a space or end-of-line.
function overlayMarkerPattern(overlayId: number): string {
  return `overlayid:${overlayId}([[:space:]]|$)`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// True once every process of the stack is actually gone. `proc.killed`
// alone does not prove death (it is set as soon as kill() is called), so
// this checks the exit code and the PID.
async function waitForOverlayStackDeath(h: OverlayHandles, timeoutMs = 2000): Promise<boolean> {
  const procs = [h.ffmpeg, h.chromium, h.xvfb];
  const allDead = () =>
    procs.every((p) => !p || p.exitCode !== null || !isPidAlive(p.pid));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (allDead()) return true;
    await sleep(100);
  }
  return allDead();
}

// Finds and SIGKILLs stray overlay processes that are NOT part of the live
// handle (e.g. left behind by a crashed or restarted server process).
// - FFmpeg: anchored overlayid: marker (stream 1 never matches 10/12/100).
// - Chromium: its --user-data-dir, which embeds the overlay's 32-hex
//   html_dir via the profile dir (Chromium's argv has no overlayid:).
// - Xvfb: displays in :99-:95 that no live overlay claims AND that have
//   an X socket — an Xvfb on an unclaimed display can only be an orphan
//   from a dead server process, since this app only ever uses these five
//   displays. Live overlays' processes are never touched.
// Returns the PIDs killed, by kind. Callers must hold the live-streams
// lock: a start mid-flight has spawned its Xvfb but not yet registered
// its handle, and the sweep would otherwise mistake it for an orphan.
export async function reconcileStrayOverlay(
  overlayId: number,
  profileDir?: string
): Promise<{ ffmpeg: number[]; chromium: number[]; xvfb: number[] }> {
  const live = activeOverlays.get(overlayId);
  const livePids = new Set<number>(
    [live?.ffmpeg?.pid, live?.chromium?.pid, live?.xvfb?.pid]
      .filter((p): p is number => typeof p === 'number')
  );
  const killed: { ffmpeg: number[]; chromium: number[]; xvfb: number[] } = {
    ffmpeg: [],
    chromium: [],
    xvfb: [],
  };

  killed.ffmpeg = (await findPidsByCmdlinePattern(overlayMarkerPattern(overlayId)))
    .filter((pid) => !livePids.has(pid));

  if (profileDir) {
    killed.chromium = (await findPidsByCmdlinePattern(escapeRegExp(profileDir)))
      .filter((pid) => !livePids.has(pid));
  }

  const claimedDisplays = new Set([...activeOverlays.values()].map((h) => h.display));
  for (const display of DISPLAY_CANDIDATES) {
    if (claimedDisplays.has(display)) continue;
    if (!fs.existsSync(`/tmp/.X11-unix/X${display.replace(':', '')}`)) continue;
    const pids = (await findPidsByCmdlinePattern(`Xvfb ${display}([[:space:]]|$)`))
      .filter((pid) => !livePids.has(pid));
    killed.xvfb.push(...pids);
  }

  for (const pid of [...killed.ffmpeg, ...killed.chromium, ...killed.xvfb]) {
    try {
      process.kill(pid, 'SIGKILL');
      console.log(`[OVERLAY] Reconcile: killed stray PID ${pid} for overlay ${overlayId}`);
    } catch {
      // Already dead.
    }
  }
  return killed;
}

async function markDb(overlayId: number, status: string, errorMessage: string | null, pid: number | null, actualQuality?: string | null): Promise<void> {
  try {
    const db = await getDb();
    if (status === 'running') {
      await db.run(
        'UPDATE overlays SET status = ?, pid = ?, started_at = CURRENT_TIMESTAMP, error_message = NULL, actual_quality = ? WHERE id = ?',
        [status, pid, actualQuality ?? null, overlayId]
      );
    } else {
      await db.run(
        'UPDATE overlays SET status = ?, error_message = ?, pid = NULL WHERE id = ?',
        [status, errorMessage, overlayId]
      );
    }
  } catch (e) {
    console.error('[OVERLAY] DB update failed:', e);
  }
}

async function restartStack(h: OverlayHandles, options: OverlayOptions, reason: string): Promise<boolean> {
  if (h.stopping) return false;
  if (h.restarts >= MAX_RESTARTS) {
    const errorMessage = `Stream kept failing (${reason}); stopped after ${MAX_RESTARTS} restart attempts. Check the RTMP URL/key.`;
    console.error(`[OVERLAY] Overlay ${h.overlayId}: giving up after ${MAX_RESTARTS} restarts (${reason})`);
    await markDb(h.overlayId, 'error', errorMessage, null);
    await logActivity('overlay_error', `Overlay ${h.overlayId} stopped after ${MAX_RESTARTS} restart attempts (${reason})`);
    await stopOverlay(h.overlayId, 'watchdog-max-restarts');
    // P2-7: stopOverlay() unconditionally writes 'stopped' (its clean-stop
    // path) — that overwrote the 'error' just written above, so a crashed
    // stream ended up looking like a clean user stop with no error message
    // (the same bug Fix LATER 18b fixed on the video path in
    // lib/ffmpeg.ts, where a non-zero exit writes 'error'). Re-apply
    // 'error' AFTER the stop so it sticks as the final DB status; clean
    // stops (code 0 / SIGTERM / SIGKILL) never reach here, they still go
    // through stopOverlay() alone and stay 'stopped'.
    await markDb(h.overlayId, 'error', errorMessage, null);
    return false;
  }
  h.restarts += 1;
  console.log(`[OVERLAY] Overlay ${h.overlayId}: restarting stack (attempt ${h.restarts}/${MAX_RESTARTS}, reason: ${reason})`);
  await stopStack(h);
  await sleep(2000);
  try {
    const stack = await startStack(h.overlayId, options);
    h.display = stack.display;
    h.xvfb = stack.xvfb;
    h.chromium = stack.chromium;
    h.ffmpeg = stack.ffmpeg;
    attachFfmpegHandlers(h, options);
    await markDb(h.overlayId, 'running', null, stack.ffmpeg.pid || null, h.preset);
    return true;
  } catch (e) {
    console.error(`[OVERLAY] Overlay ${h.overlayId}: restart failed:`, e);
    return restartStack(h, options, 'restart-failed');
  }
}

function attachFfmpegHandlers(h: OverlayHandles, options: OverlayOptions): void {
  const ffmpeg = h.ffmpeg;
  if (!ffmpeg) return;
  let stderrTail = '';
  ffmpeg.stderr?.on('data', (data) => {
    // Masked like the video path (Fix LATER 23c): FFmpeg prints the full
    // destination URL ("Output #0, flv, to 'rtmp://...<key>'") on stderr,
    // so raw stderr must never be stored or logged unmasked — the next
    // console.log here would otherwise leak the stream key.
    const output = maskRtmpUrl(data.toString());
    stderrTail = (stderrTail + output).slice(-2000);
    // Preset target bitrate (720p: 3000, 1080p60: 12000) so overlay quality
    // scoring compares against the real target (Fix LATER 18d).
    updateOverlayStats(h.overlayId, output, parseInt(qualityPresets[options.quality].videoBitrate, 10));
  });
  ffmpeg.on('error', async (error) => {
    console.error(`[OVERLAY] FFmpeg error for overlay ${h.overlayId}:`, error);
    if (!h.stopping) {
      await restartStack(h, options, `ffmpeg-error: ${error.message}`);
    }
  });
  ffmpeg.on('exit', async (code, signal) => {
    console.log(`[OVERLAY] FFmpeg exit for overlay ${h.overlayId} - code: ${code}, signal: ${signal}`);
    if (h.stopping) return;
    if (signal === 'SIGTERM' || signal === 'SIGKILL' || code === 0) return;
    await restartStack(h, options, `ffmpeg-exit code ${code}`);
  });
}

// Lightweight per-overlay stats parsed from FFmpeg stderr (mirrors streamStats).
const overlayStats = new Map<number, {
  lastBitrate: number;
  lastFps: number;
  lastSpeed: number;
  lastDataTransferred: number; // bytes
  lastDuration: number; // seconds
  lastUpdate: Date;
  droppedFrames: number;
  totalFrames: number;
  targetBitrate?: number; // kbps, preset target (720p: 3000, 1080p60: 12000)
}>();
function updateOverlayStats(overlayId: number, output: string, targetBitrateKbps?: number): void {
  const bitrateMatch = output.match(/bitrate=\s*([\d.]+)kbits\/s/);
  const fpsMatch = output.match(/fps=\s*([\d.]+)/);
  const speedMatch = output.match(/speed=\s*([\d.]+)x/);
  const sizeMatch = output.match(/size=\s*([0-9]+)kB/);
  const timeMatch = output.match(/time=(\d{2}):(\d{2}):(\d{2}\.\d+)/);
  // dup/drop live on the same FFmpeg progress line as frame= (Fix LATER
  // 18d): parse them when present so drop-based scoring can fire for
  // overlays too. Until the first progress line carrying them arrives
  // they stay 0 and the drop factor simply does not apply — no log is
  // emitted for their absence, since most stderr chunks are not
  // progress lines at all.
  const frameMatch = output.match(/frame=\s*(\d+).*dup=\s*(\d+).*drop=\s*(\d+)/);
  if (bitrateMatch || fpsMatch || speedMatch || sizeMatch || timeMatch || frameMatch) {
    const prev = overlayStats.get(overlayId) || {
      lastBitrate: 0, lastFps: 0, lastSpeed: 0,
      lastDataTransferred: 0, lastDuration: 0, lastUpdate: new Date(),
      droppedFrames: 0, totalFrames: 0,
      targetBitrate: undefined as number | undefined,
    };
    let duration = prev.lastDuration;
    if (timeMatch) {
      duration = parseInt(timeMatch[1]) * 3600 + parseInt(timeMatch[2]) * 60 + parseFloat(timeMatch[3]);
    }
    overlayStats.set(overlayId, {
      lastBitrate: bitrateMatch ? parseFloat(bitrateMatch[1]) : prev.lastBitrate,
      lastFps: fpsMatch ? parseFloat(fpsMatch[1]) : prev.lastFps,
      lastSpeed: speedMatch ? parseFloat(speedMatch[1]) : prev.lastSpeed,
      lastDataTransferred: sizeMatch ? parseInt(sizeMatch[1]) * 1024 : prev.lastDataTransferred,
      lastDuration: duration,
      lastUpdate: new Date(),
      droppedFrames: frameMatch ? parseInt(frameMatch[3]) : prev.droppedFrames,
      totalFrames: frameMatch ? parseInt(frameMatch[1]) : prev.totalFrames,
      targetBitrate: targetBitrateKbps ?? prev.targetBitrate,
    });
  }
}

export function getOverlayStats(overlayId: number) {
  return overlayStats.get(overlayId) || null;
}

// All running overlays as StreamStats, so /api/streams/stats can include
// them in the Dashboard's Stream Health averages and quality counts.
export function getAllOverlayStats(): StreamStats[] {
  const out: StreamStats[] = [];
  for (const [overlayId, s] of overlayStats) {
    // Only overlays with a live FFmpeg process count.
    if (!activeOverlays.has(overlayId)) continue;
    const stats: StreamStats = {
      streamId: overlayId,
      bitrate: s.lastBitrate,
      fps: s.lastFps,
      speed: s.lastSpeed,
      // Parsed from the FFmpeg progress line (frame=/dup=/drop=) instead
      // of the old hardcoded 0s (Fix LATER 18d) — 0 only until the first
      // such line arrives, and then drop-based scoring can fire.
      droppedFrames: s.droppedFrames,
      totalFrames: s.totalFrames,
      dataTransferred: s.lastDataTransferred,
      duration: s.lastDuration,
      lastUpdate: s.lastUpdate,
      errors: [],
      quality: 'good',
      targetBitrate: s.targetBitrate,
    };
    stats.quality = calculateStreamQuality(stats);
    out.push(stats);
  }
  return out;
}

function startWatchdog(h: OverlayHandles, options: OverlayOptions): void {
  if (h.watchdog) clearInterval(h.watchdog);
  h.watchdog = setInterval(async () => {
    if (h.stopping || h.checking) return;
    h.checking = true;
    try {
      if (!isAlive(h.xvfb)) {
        await restartStack(h, options, 'xvfb-died');
      } else if (!isAlive(h.chromium)) {
        console.log(`[OVERLAY] Overlay ${h.overlayId}: Chromium died, relaunching it`);
        try { await killProc(h.chromium, 'dead overlay Chromium'); } catch { /* ignore */ }
        h.chromium = startChromium(h.display, options.htmlUrl, options.profileDir, options.width, options.height);
      } else if (!isAlive(h.ffmpeg)) {
        await restartStack(h, options, 'ffmpeg-died');
      }
    } catch (e) {
      console.error(`[OVERLAY] Watchdog error for overlay ${h.overlayId}:`, e);
    } finally {
      h.checking = false;
    }
  }, WATCHDOG_INTERVAL_MS);
}

export async function startOverlay(overlayId: number, options: OverlayOptions): Promise<void> {
  // Callers (the start API route, overlay resume) hold the live-streams
  // lock across the cap check + this call; this per-overlay lock
  // serialises start vs stop of the same overlay.
  return withLock(`overlay:${overlayId}`, () => startOverlayLocked(overlayId, options));
}

async function startOverlayLocked(overlayId: number, options: OverlayOptions): Promise<void> {
  // Concurrency policy (per user: max 1 live stream; server-wide: cap
  // from the MAX_CONCURRENT_STREAMS env var, see lib/concurrency.ts) is
  // enforced in the API routes, not here: they count live in-memory
  // handles across overlays AND video streams. This function only guards
  // against starting the SAME overlay twice. Several overlays run side
  // by side, each on its own X display (:99-:95).
  // Duplicate-start guard (Fix 10): never overwrite a live stack in the
  // map — that orphaned the old Xvfb/Chromium/FFmpeg and the new stack's
  // handlers then fought the old one. A handle whose three processes are
  // all dead is stale (exit handler raced) and is dropped, not kept.
  const existing = activeOverlays.get(overlayId);
  if (existing) {
    // Strict liveness: isAlive() alone reports a SIGKILLed-but-not-yet-
    // reaped process as dead, which would let a second stack start while
    // the old Chromium still holds the profile dir.
    const procAlive = (p: ChildProcess | null | undefined) =>
      !!p && p.exitCode === null && (p.pid === undefined || isPidAlive(p.pid));
    if (procAlive(existing.xvfb) || procAlive(existing.chromium) || procAlive(existing.ffmpeg)) {
      throw new Error('Overlay is already running');
    }
    activeOverlays.delete(overlayId);
    overlayStats.delete(overlayId);
  }

  // Auto-balance (lib/autoBalance.ts): resolve 'auto' (or a ladder id)
  // to a CONCRETE preset from this host's CPU + measured upload BEFORE
  // anything spawns — startFfmpeg / attachFfmpegHandlers / the watchdog
  // all look the preset up by id, and 'auto' is not a real preset.
  // Everything below uses resolvedOptions, never the raw `options`.
  const resolved = resolveStreamQuality(options.quality, getActiveOverlays().length + getActiveStreams().length);
  const resolvedOptions: OverlayOptions = { ...options, quality: resolved.preset };
  if (resolved.warnings.length > 0) {
    for (const w of resolved.warnings) console.log(`[AUTO-BALANCE] Overlay ${overlayId}: ${w}`);
  }
  console.log(`[AUTO-BALANCE] Overlay ${overlayId}: requested '${options.quality}' → running ${resolved.preset} (${qualityPresets[resolved.preset].videoBitrate}). ${resolved.reason}`);

  const stack = await startStack(overlayId, resolvedOptions);
  const handles: OverlayHandles = {
    overlayId,
    display: stack.display,
    // Recorded on the handle so stop/reconcile can find this overlay's
    // Chromium by its --user-data-dir even after a restart replaced the
    // ChildProcess objects. No DB schema change: the overlays table only
    // stores the FFmpeg pid.
    profileDir: resolvedOptions.profileDir,
    xvfb: stack.xvfb,
    chromium: stack.chromium,
    ffmpeg: stack.ffmpeg,
    stopping: false,
    restarts: 0,
    checking: false,
    watchdog: null,
    startedAt: new Date(),
    preset: resolved.preset,
  };
  activeOverlays.set(overlayId, handles);
  attachFfmpegHandlers(handles, resolvedOptions);
  startWatchdog(handles, resolvedOptions);
  await markDb(overlayId, 'running', null, stack.ffmpeg.pid || null, resolved.preset);
  await logActivity('overlay_started', `Overlay ${overlayId} started at ${resolved.preset}`);
}

export async function stopOverlay(overlayId: number, caller?: string): Promise<void> {
  // Live-streams lock first (the no-handle path sweeps unclaimed X
  // displays, so it must not run while a start is mid-flight), then the
  // per-overlay lock — always in this order, never the reverse.
  return withLiveStreamsLock(() =>
    withLock(`overlay:${overlayId}`, () => stopOverlayLocked(overlayId, caller))
  );
}

async function stopOverlayLocked(overlayId: number, caller?: string): Promise<void> {
  const h = activeOverlays.get(overlayId);
  if (h) {
    h.stopping = true;
    if (h.watchdog) {
      clearInterval(h.watchdog);
      h.watchdog = null;
    }
    await stopStack(h);
    // Kill-then-verify (Fix 4): the DB row is marked 'stopped' ONLY after
    // all three processes are confirmed dead. The old code deleted the
    // handle and wrote 'stopped' before killing anything, so a surviving
    // Chromium/Xvfb kept running with no record — and resume then started
    // a second stack on top of it. The handle stays in the map until
    // death is confirmed, so a failed stop can still be retried (and a
    // start still sees the overlay as running).
    if (!(await waitForOverlayStackDeath(h))) {
      // Second pass: SIGKILL by recorded PID, then re-check.
      for (const proc of [h.ffmpeg, h.chromium, h.xvfb]) {
        if (proc?.pid && proc.exitCode === null) {
          try { process.kill(proc.pid, 'SIGKILL'); } catch { /* dead */ }
        }
      }
      if (!(await waitForOverlayStackDeath(h))) {
        console.error(`[OVERLAY] Overlay ${overlayId}: stack still alive after stop attempts — NOT marking stopped, so a retry can still find it`);
        await logActivity('overlay_stop_failed', `Overlay ${overlayId} stop failed: stack processes are still alive after kill attempts`);
        return;
      }
    }
    // Death confirmed: sweep anything that escaped its handle (e.g. a
    // Chromium forked from the recorded one) before clearing state.
    await reconcileStrayOverlay(overlayId, h.profileDir);
    activeOverlays.delete(overlayId);
    overlayStats.delete(overlayId);
    console.log(`[OVERLAY] Overlay ${overlayId} stopped (caller: ${caller || 'unknown'})`);
  } else {
    // No in-memory handle (e.g. server restarted): still kill strays —
    // FFmpeg by its overlayid: marker, Chromium by its --user-data-dir
    // (which embeds the overlay's 32-hex html_dir), Xvfb on displays no
    // live overlay claims. Only then mark the row stopped.
    let profileDir: string | undefined;
    try {
      const db = await getDb();
      const row = await db.get('SELECT html_dir FROM overlays WHERE id = ?', [overlayId]);
      if (row?.html_dir) {
        profileDir = path.join(process.cwd(), 'data', 'overlays', row.html_dir, 'chrome-profile');
      }
    } catch {
      // DB unavailable: marker-only reconcile still runs below.
    }
    await reconcileStrayOverlay(overlayId, profileDir);
  }
  await markDb(overlayId, 'stopped', null, null);
  await logActivity('overlay_stopped', `Overlay ${overlayId} stopped`);
}

export function getActiveOverlays(): number[] {
  return Array.from(activeOverlays.keys());
}

export function isOverlayRunning(overlayId: number): boolean {
  return activeOverlays.has(overlayId);
}

// True only when every process of the overlay's stack (Xvfb, Chromium,
// FFmpeg) is actually alive right now — unlike isOverlayRunning(), which
// only reports that a handle exists in the map. Used by the overlay
// start route's post-spawn liveness check (Fix LATER 18c).
export function isOverlayStackAlive(overlayId: number): boolean {
  const h = activeOverlays.get(overlayId);
  if (!h) return false;
  const procAlive = (p: ChildProcess | null | undefined) =>
    !!p && p.exitCode === null && (p.pid === undefined || isPidAlive(p.pid));
  return procAlive(h.xvfb) && procAlive(h.chromium) && procAlive(h.ffmpeg);
}

export function getOverlayRuntime(overlayId: number): {
  pid: number | null;
  chromiumPid: number | null;
  xvfbPid: number | null;
  startedAt: string;
  restarts: number;
  display: string;
  preset: string;
} | null {
  const h = activeOverlays.get(overlayId);
  if (!h) return null;
  return {
    pid: h.ffmpeg?.pid || null,
    // Chromium/Xvfb PIDs are recorded on the live handle (no DB schema
    // change: the overlays table only stores the FFmpeg pid), so a stop
    // or reconcile can kill the exact processes instead of pattern
    // matching.
    chromiumPid: h.chromium?.pid || null,
    xvfbPid: h.xvfb?.pid || null,
    startedAt: h.startedAt.toISOString(),
    restarts: h.restarts,
    display: h.display,
    preset: h.preset,
  };
}

// Frame dimension from a DB row: must be an integer in 320–3840, else the
// 1920x1080 default. Guards the resume path against stale/bad rows.
function clampDimension(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : parseInt(String(value ?? ''), 10);
  return Number.isInteger(n) && n >= 320 && n <= 3840 ? n : fallback;
}

// Build the runtime options for an overlay DB row (shared by the start API
// and by the boot resume below, so both construct them the same way).
export function buildOverlayOptions(overlay: any): OverlayOptions {
  const htmlUrl = `http://127.0.0.1:${appConfig.app.port}/api/overlay-serve/${overlay.html_dir}/${encodeURIComponent(overlay.html_filename)}`;
  const musicPath = overlay.music_filename
    ? path.join(appConfig.storage.overlayDir, overlay.html_dir, overlay.music_filename)
    : null;
  const profileDir = path.join(process.cwd(), 'data', 'overlays', overlay.html_dir, 'chrome-profile');
  // Auto-balance: a stored 'auto' (or ladder id) resolves to a concrete
  // preset here, so the native canvas size below is computed from a real
  // resolution. Plain '720p'/'1080p' pass through unchanged; unknown
  // values fall back to 720p (resolveStreamQuality handles both). The
  // live-handle count is passed so the cores-per-stream budget is real:
  // this overlay is not live yet, so the count excludes it.
  const quality = resolveStreamQuality(
    overlay.quality,
    getActiveOverlays().length + getActiveStreams().length
  ).preset;
  // Render the pipeline natively at the output resolution: a 720p stream
  // uses a 1280x720 canvas instead of the stored 1920x1080, so Chromium
  // paints ~55% fewer pixels and FFmpeg captures at the output size (the
  // scale becomes a no-op). On the 1.25 vCPU sandbox the 1920x1080 canvas
  // + ultrafast only held 0.78x speed (21-25 fps) and YouTube went
  // "No data" (2026-11-26); native 720p is what makes 30fps hold. The
  // overlay-serve fit script scales the 1920x1080 design to fit the
  // canvas, so the picture is unchanged. The stored width/height
  // (Browser Source Properties) is kept only as a fallback if the preset
  // resolution cannot be parsed.
  const preset = qualityPresets[quality];
  const [nativeW, nativeH] = preset.resolution.split(':').map(Number);
  const width = Number.isInteger(nativeW) && nativeW > 0
    ? nativeW
    : clampDimension(overlay.width, DEFAULT_OVERLAY_WIDTH);
  const height = Number.isInteger(nativeH) && nativeH > 0
    ? nativeH
    : clampDimension(overlay.height, DEFAULT_OVERLAY_HEIGHT);
  return {
    htmlUrl,
    musicPath,
    // Normalize stored rtmp:// YouTube URLs to rtmps:// (port 1935 is
    // blocked from this sandbox; port 443 works). Non-YouTube URLs pass
    // through unchanged.
    rtmpUrl: toRtmps(overlay.rtmp_url),
    quality,
    profileDir,
    width,
    height,
  };
}

// Resume overlays that were 'running' when the server process went away
// (container restart / crash). Runs once per server process, triggered by
// the overlay status/list endpoints which the dashboard polls — so a
// restarted server picks the stream back up within seconds, without the
// user having to press Start again.
let resumeAttempted = false;

export async function resumeRunningOverlays(): Promise<void> {
  if (resumeAttempted) return;
  resumeAttempted = true;
  // Held for the whole loop: a user start racing the resume could
  // otherwise pass the cap check while the resume is mid-start, and the
  // reconcile below must not run while a start is mid-flight.
  return withLiveStreamsLock(async () => {
  try {
    const db = await getDb();
    const rows = await db.all("SELECT * FROM overlays WHERE status = 'running'");
    for (const row of rows) {
      if (activeOverlays.has(row.id)) continue;
      try {
        const options = buildOverlayOptions(row);
        const htmlPath = path.join(
          appConfig.storage.overlayDir,
          row.html_dir,
          row.html_filename
        );
        if (!fs.existsSync(htmlPath)) {
          await markDb(row.id, 'error', 'Overlay HTML file is missing on the server. Re-upload the overlay.', null);
          continue;
        }
        // Concurrency policy (Fix LATER 17b): resume must NOT bypass the
        // same per-user-1 and server-wide cap the start routes enforce
        // (Fix 10 left this gap). Live state comes only from the
        // in-memory handles, like the routes. The whole loop already
        // holds the live-streams lock, so these checks cannot race a
        // concurrent user start — and rows resumed earlier in this same
        // loop are already in the live sets, so a second overlay of the
        // same user is caught too. A skipped row is marked 'error' (with
        // the reason) instead of silently left 'running': it is visible
        // in the UI, and the user can start it manually after stopping
        // the conflicting stream.
        const ownOverlayRows = await db.all('SELECT id FROM overlays WHERE user_id = ?', [row.user_id]);
        const ownVideoRows = await db.all('SELECT id FROM streams WHERE user_id = ?', [row.user_id]);
        const ownLive = ownOverlayRows.some((o: any) => getActiveOverlays().includes(o.id)) ||
          ownVideoRows.some((s: any) => getActiveStreams().includes(s.id));
        if (ownLive) {
          console.error(`[OVERLAY] Skipping resume of overlay ${row.id}: user ${row.user_id} already has a live stream`);
          await markDb(row.id, 'error', 'Could not resume after server restart: you already have a live stream running. Stop it, then start this overlay manually.', null);
          continue;
        }
        if (getActiveOverlays().length + getActiveStreams().length >= getMaxConcurrentStreams()) {
          console.error(`[OVERLAY] Skipping resume of overlay ${row.id}: server is at the live-stream cap (${getMaxConcurrentStreams()})`);
          await markDb(row.id, 'error', 'Could not resume after server restart: the server is already running the maximum number of live streams. Stop one, then start this overlay manually.', null);
          continue;
        }
        // Kill any orphaned stack from the dead server process first, or
        // the resume would stream twice to the same RTMP URL (and leak
        // another X display) on top of the still-running old stack.
        await reconcileStrayOverlay(row.id, options.profileDir);
        console.log(`[OVERLAY] Resuming overlay ${row.id} ("${row.name}") after server restart`);
        await startOverlay(row.id, options);
      } catch (e) {
        console.error(`[OVERLAY] Failed to resume overlay ${row.id}:`, e);
        await markDb(row.id, 'error', `Could not resume after server restart: ${(e as Error).message}`, null);
      }
    }
  } catch (e) {
    console.error('[OVERLAY] Resume check failed:', e);
  }
  });
}
