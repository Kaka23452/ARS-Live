import { spawn, ChildProcess, exec } from 'child_process';
import { getDb, logActivity } from './database';
import { qualityPresets } from './ffmpeg';
import { toRtmps } from './validation';
import { config as appConfig } from './config';
import { StreamStats, calculateStreamQuality } from './streamStats';
import path from 'path';
import fs from 'fs';
import { promisify } from 'util';

const execAsync = promisify(exec);

// ---------------------------------------------------------------------------
// Overlay Studio — renders an uploaded HTML file ("Browser Source") in
// headless Chromium on a virtual X display (Xvfb), captures the frame with
// FFmpeg (x11grab), mixes in a looped music file ("Media Source") and
// streams it to the overlay's RTMP URL.
// The frame size comes from the overlay's Browser Source Properties
// (Width/Height, default 1920x1080 — OBS-like), so the page fills the
// stream instead of sitting small in a corner.
// One overlay stream runs at a time (single-admin app, small VPS).
// ---------------------------------------------------------------------------

export interface OverlayOptions {
  htmlUrl: string;
  musicPath?: string | null;
  rtmpUrl: string;
  quality: '720p' | '1080p';
  profileDir: string;
  width: number;
  height: number;
}

interface OverlayHandles {
  overlayId: number;
  display: string;
  xvfb: ChildProcess;
  chromium: ChildProcess;
  ffmpeg: ChildProcess | null;
  stopping: boolean;
  restarts: number;
  checking: boolean;
  watchdog: NodeJS.Timeout | null;
  startedAt: Date;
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
  const xvfbPath = resolveXvfb();
  for (const display of DISPLAY_CANDIDATES) {
    const proc = spawn(xvfbPath, [display, '-screen', '0', `${width}x${height}x24`, '-ac', '-nolisten', 'tcp'], {
      detached: false,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const ready = await waitForXSocket(display);
    if (ready) {
      console.log(`[OVERLAY] Xvfb started on display ${display} (PID ${proc.pid})`);
      return { display, proc };
    }
    console.log(`[OVERLAY] Display ${display} unavailable, trying next`);
    try { proc.kill('SIGKILL'); } catch { /* already dead */ }
  }
  throw new Error('Could not start Xvfb: no free display (tried :99-:95). Is Xvfb installed?');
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
    '-framerate', '30',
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
    // -g 60 forces a keyframe every 2 s; -sc_threshold 0 stops
    // scene-cut keyframes so the interval stays exactly 2 s.
    '-g', '60',
    '-keyint_min', '60',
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
    '-r', '30',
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
  // Fallback: kill any strays by overlay id / display pattern.
  try {
    await execAsync(`pkill -9 -f "overlayid:${h.overlayId}"`);
  } catch { /* nothing matched */ }
  try {
    await execAsync(`pkill -9 -f "Xvfb ${h.display}"`);
  } catch { /* nothing matched */ }
}

async function markDb(overlayId: number, status: string, errorMessage: string | null, pid: number | null): Promise<void> {
  try {
    const db = await getDb();
    if (status === 'running') {
      await db.run(
        'UPDATE overlays SET status = ?, pid = ?, started_at = CURRENT_TIMESTAMP, error_message = NULL WHERE id = ?',
        [status, pid, overlayId]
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
    console.error(`[OVERLAY] Overlay ${h.overlayId}: giving up after ${MAX_RESTARTS} restarts (${reason})`);
    await markDb(h.overlayId, 'error', `Stream kept failing (${reason}); stopped after ${MAX_RESTARTS} restart attempts. Check the RTMP URL/key.`, null);
    await logActivity('overlay_error', `Overlay ${h.overlayId} stopped after ${MAX_RESTARTS} restart attempts (${reason})`);
    await stopOverlay(h.overlayId, 'watchdog-max-restarts');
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
    await markDb(h.overlayId, 'running', null, stack.ffmpeg.pid || null);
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
    const output = data.toString();
    stderrTail = (stderrTail + output).slice(-2000);
    updateOverlayStats(h.overlayId, output);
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
}>();
function updateOverlayStats(overlayId: number, output: string): void {
  const bitrateMatch = output.match(/bitrate=\s*([\d.]+)kbits\/s/);
  const fpsMatch = output.match(/fps=\s*([\d.]+)/);
  const speedMatch = output.match(/speed=\s*([\d.]+)x/);
  const sizeMatch = output.match(/size=\s*([0-9]+)kB/);
  const timeMatch = output.match(/time=(\d{2}):(\d{2}):(\d{2}\.\d+)/);
  if (bitrateMatch || fpsMatch || speedMatch || sizeMatch || timeMatch) {
    const prev = overlayStats.get(overlayId) || {
      lastBitrate: 0, lastFps: 0, lastSpeed: 0,
      lastDataTransferred: 0, lastDuration: 0, lastUpdate: new Date(),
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
      droppedFrames: 0,
      totalFrames: 0,
      dataTransferred: s.lastDataTransferred,
      duration: s.lastDuration,
      lastUpdate: s.lastUpdate,
      errors: [],
      quality: 'good',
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
  // Concurrency policy (per user: max 1 live stream; server-wide: cap
  // from the MAX_CONCURRENT_STREAMS env var, see lib/concurrency.ts) is
  // enforced in the API routes, not here: they count live in-memory
  // handles across overlays AND video streams. This function only guards
  // against starting the SAME overlay twice. Several overlays run side
  // by side, each on its own X display (:99-:95).
  if (activeOverlays.has(overlayId)) {
    throw new Error('Overlay is already running');
  }

  const stack = await startStack(overlayId, options);
  const handles: OverlayHandles = {
    overlayId,
    display: stack.display,
    xvfb: stack.xvfb,
    chromium: stack.chromium,
    ffmpeg: stack.ffmpeg,
    stopping: false,
    restarts: 0,
    checking: false,
    watchdog: null,
    startedAt: new Date(),
  };
  activeOverlays.set(overlayId, handles);
  attachFfmpegHandlers(handles, options);
  startWatchdog(handles, options);
  await markDb(overlayId, 'running', null, stack.ffmpeg.pid || null);
  await logActivity('overlay_started', `Overlay ${overlayId} started`);
}

export async function stopOverlay(overlayId: number, caller?: string): Promise<void> {
  const h = activeOverlays.get(overlayId);
  if (h) {
    h.stopping = true;
    if (h.watchdog) {
      clearInterval(h.watchdog);
      h.watchdog = null;
    }
    activeOverlays.delete(overlayId);
    overlayStats.delete(overlayId);
    await stopStack(h);
    console.log(`[OVERLAY] Overlay ${overlayId} stopped (caller: ${caller || 'unknown'})`);
  } else {
    // No in-memory handle (e.g. server restarted): still kill strays.
    try {
      await execAsync(`pkill -9 -f "overlayid:${overlayId}"`);
    } catch { /* nothing matched */ }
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

export function getOverlayRuntime(overlayId: number): {
  pid: number | null;
  startedAt: string;
  restarts: number;
  display: string;
} | null {
  const h = activeOverlays.get(overlayId);
  if (!h) return null;
  return {
    pid: h.ffmpeg?.pid || null,
    startedAt: h.startedAt.toISOString(),
    restarts: h.restarts,
    display: h.display,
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
  const quality = overlay.quality === '1080p' ? '1080p' : '720p';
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
}
