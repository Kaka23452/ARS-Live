import { spawn, ChildProcess, execFile } from 'child_process';
import { getDb, logActivity } from './database';
import { registerStream, unregisterStream } from './stream-manager';
import { killFFmpegProcess } from './processKiller';
import { updateStreamStats, clearStreamStats } from './streamStats';
import { maskRtmpUrl, toRtmps } from './validation';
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
}

const activeStreams = new Map<number, StreamProcess>();

export interface StreamOptions {
  videoPath: string;
  rtmpUrl: string;
  quality: '720p' | '1080p';
  loop: boolean;
}

export const qualityPresets = {
  // YouTube's recommended bitrates (2026): 720p30 → 2500-4000 Kbps,
  // 1080p30 → 4500 Kbps. videoBitrate is both the target (-b:v) and the
  // floor (-minrate): the picture is mostly static dashboard content, so
  // without a minrate the ABR encoder would idle near ~400 Kbps and
  // YouTube warns the bitrate is too low. maxrate == bitrate keeps the
  // stream CBR-like. 720p was raised 2500k -> 3500k on 2026-11-26 at the
  // user's request, but it FAILED: YouTube went "No data" within ~1 min
  // of restart (was "Poor" but picture showing at 2500k) — the extra
  // encode CPU starved FFmpeg. REVERTED to 2500k on 2026-11-26 16:46 IST.
  // YouTube's OFFICIAL policy (support.google.com/youtube/answer/2853702,
  // checked 2026-11-26): 720p30 H.264 minimum = 3 Mbps, recommended 8 Mbps.
  // 2500k is BELOW YouTube's minimum — that is one reason YouTube shows
  // "Poor". 3000k is EXACTLY YouTube's minimum (only +20% over 2500k, vs
  // +40% for the failed 3500k). Testing 3000k on 2026-11-26 17:01 IST per
  // the user's decision to follow YouTube's policy. If 3000k also starves
  // (speed < 0.95x or FPS < 30), revert to 2500k and accept YouTube "Poor".
  '720p': {
    resolution: '1280:720',
    videoBitrate: '3000k',
    maxBitrate: '3000k',
    bufferSize: '6000k',
  },
  '1080p': {
    resolution: '1920:1080',
    videoBitrate: '4500k',
    maxBitrate: '4500k',
    bufferSize: '9000k',
  },
};

export async function startStream(streamId: number, options: StreamOptions): Promise<void> {
  const preset = qualityPresets[options.quality];
  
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
  });

  const db = await getDb();

  ffmpegProcess.on('error', async (error) => {
    console.error(`FFmpeg error for stream ${streamId}:`, error);
    await db.run(
      'UPDATE streams SET status = ?, error_message = ?, pid = NULL WHERE id = ?',
      ['error', error.message, streamId]
    );
    await logActivity('stream_error', `Stream ${streamId} encountered an error: ${error.message}`);
    activeStreams.delete(streamId);
    unregisterStream(streamId);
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
    unregisterStream(streamId);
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
        
      await db.run(
        'UPDATE streams SET status = ?, error_message = ?, pid = NULL WHERE id = ?',
        ['stopped', errorMessage, streamId]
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

  let errorOutput = '';
  
  ffmpegProcess.stderr?.on('data', (data) => {
    // H4: FFmpeg prints the full destination URL ("Output #0, flv, to
    // 'rtmp://...<key>'") on stderr. Mask it before logging or storing.
    const output = maskRtmpUrl(data.toString());
    console.log(`Stream ${streamId} FFmpeg:`, output);
    errorOutput += output;
    
    // Update stream statistics
    updateStreamStats(streamId, output);
  });

  // Also handle 'close' event as a fallback
  ffmpegProcess.on('close', (code, signal) => {
    console.log(`FFmpeg process for stream ${streamId} closed with code ${code} and signal ${signal}`);
    // Ensure it's removed from active streams
    if (activeStreams.has(streamId)) {
      activeStreams.delete(streamId);
      unregisterStream(streamId);
    }
  });

  // Update stream status to running
  await db.run(
    'UPDATE streams SET status = ?, pid = ?, started_at = CURRENT_TIMESTAMP, error_message = NULL WHERE id = ?',
    ['running', ffmpegProcess.pid || null, streamId]
  );

  // Register stream globally
  registerStream(streamId);

  await logActivity('stream_started', `Stream ${streamId} started`);
}

export async function stopStream(streamId: number, caller?: string): Promise<void> {
  const streamProcess = activeStreams.get(streamId);
  const db = await getDb();
  
  console.log(`[STOP REQUEST] Stream ${streamId} - Process exists: ${!!streamProcess}, Caller: ${caller || new Error().stack?.split('\n')[2]?.trim()}`);
  
  // Add safety check - verify this is an intentional stop
  const stream = await db.get('SELECT status, pid, rtmp_url FROM streams WHERE id = ?', [streamId]);
  if (!stream) {
    console.error(`[STOP ABORT] Stream ${streamId} not found in database`);
    return;
  }
  
  // Only stop if stream is actually running in database
  if (stream.status !== 'running') {
    console.log(`[STOP SKIP] Stream ${streamId} is already ${stream.status}, skipping stop`);
    return;
  }
  
  // Remove from active streams first
  activeStreams.delete(streamId);
  unregisterStream(streamId);
  
  // Update database immediately to reflect stopped status
  await db.run(
    'UPDATE streams SET status = ?, pid = NULL WHERE id = ?',
    ['stopped', streamId]
  );
  
  let killed = false;
  
  // Method 1: Try to kill using the ChildProcess object
  if (streamProcess?.process && !streamProcess.process.killed) {
    try {
      streamProcess.process.kill('SIGKILL');
      killed = true;
      console.log(`Killed stream ${streamId} using ChildProcess.kill()`);
    } catch (e) {
      console.log('ChildProcess.kill() failed:', e);
    }
  }
  
  // Method 2: Kill by stored PID — direct process.kill, no shell.
  const pid = streamProcess?.process?.pid || stream?.pid;
  if (pid && !killed) {
    console.log(`Trying to kill FFmpeg process with PID: ${pid}`);

    try {
      process.kill(pid, 'SIGKILL');
      killed = true;
      console.log(`Successfully killed FFmpeg process ${pid} for stream ${streamId}`);
    } catch (e) {
      console.log(`process.kill ${pid} failed:`, (e as Error).message);
    }
  }

  // Method 3: Kill by stream ID pattern via pkill (argv, no shell).
  // The pattern is built ONLY from the numeric streamId. The RTMP URL
  // must never be used here: it is user-supplied, and interpolating it
  // into a shell command is a command injection (C1) — a crafted URL
  // such as rtmp://x/$(...) would execute as root on stop.
  try {
    await execFileAsync('pkill', ['-9', '-f', `streamid:${streamId}`]);
    killed = true;
    console.log(`Used pkill to stop processes with streamid:${streamId}`);
  } catch {
    // pkill exits 1 when nothing matched — expected when already dead.
  }

  // Method 4: Use dedicated kill script (argv, no URL argument).
  // The script kills by stream ID only; it takes no RTMP URL parameter.
  if (!killed) {
    try {
      const scriptPath = path.join(process.cwd(), 'scripts', 'kill-stream.sh');
      await execFileAsync('sh', [scriptPath, String(streamId)]);
      console.log(`Used kill script to stop stream ${streamId}`);
    } catch (e) {
      console.log('Kill script failed:', (e as Error).message);
    }
  }
  
  // Clear stream statistics
  clearStreamStats(streamId);
  
  await logActivity('stream_stopped', `Stream ${streamId} stop requested`);
}

export function getActiveStreams(): number[] {
  return Array.from(activeStreams.keys());
}

export async function stopAllStreams(): Promise<void> {
  activeStreams.forEach((streamProcess, streamId) => {
    streamProcess.process.kill('SIGTERM');
  });
  activeStreams.clear();
  
  const db = await getDb();
  await db.run('UPDATE streams SET status = ?, pid = NULL WHERE status = ?', ['stopped', 'running']);
}