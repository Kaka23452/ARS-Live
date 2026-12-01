import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb, logActivity } from '@/lib/database';
import { startStream, getActiveStreams, getStreamInfo, isPidAlive } from '@/lib/ffmpeg';
import { getActiveOverlays } from '@/lib/overlay';
import { getMaxConcurrentStreams } from '@/lib/concurrency';
import { withLiveStreamsLock } from '@/lib/mutex';
import { setStreamRunning } from '@/lib/streamState';
import fs from 'fs';
import path from 'path';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { streamId } = req.body;

  if (!streamId) {
    return res.status(400).json({ error: 'Missing stream ID' });
  }

  try {
    const user = getSessionUser(req)!;
    const db = await getDb();
    
    // Get stream details — only if it belongs to this user (404 otherwise,
    // so another user's rows are never revealed).
    const stream = await db.get(
      'SELECT s.*, v.file_path FROM streams s JOIN videos v ON s.video_id = v.id WHERE s.id = ? AND s.user_id = ?',
      [streamId, user.userId]
    );
    
    if (!stream) {
      return res.status(404).json({ error: 'Stream not found' });
    }

    if (stream.status === 'running') {
      return res.status(400).json({ error: 'Stream is already running' });
    }

    // Concurrency policy (OBS-like, per user):
    // - one live stream per user (overlay OR video stream);
    // - server-wide cap from the MAX_CONCURRENT_STREAMS env var
    //   (default 3, minimum 1 — 3 users for now) — set from the MEASURED load on the
    //   real server, never guessed; changing it needs a restart.
    // Live state comes ONLY from in-memory handles — the DB `status`
    // column can be stale after a restart (H1) and must never block.
    // The whole check + start runs under the live-streams lock (Fix 10):
    // without it, two concurrent starts could both pass the cap check
    // before either one registered, and the cap would be exceeded.
    await withLiveStreamsLock(async () => {
      const ownOverlayRows = await db.all('SELECT id FROM overlays WHERE user_id = ?', [user.userId]);
      const ownOverlayLive = ownOverlayRows.some((o: any) => getActiveOverlays().includes(o.id));
      if (ownOverlayLive) {
        return res.status(400).json({ error: 'You already have a live overlay running. Stop it before starting a video stream.' });
      }
      const maxConcurrent = getMaxConcurrentStreams();
      if (getActiveOverlays().length + getActiveStreams().length >= maxConcurrent) {
        return res.status(400).json({ error: 'The server is already running the maximum number of live streams. Stop one before starting another.' });
      }
      // In-map re-check: a start for this same stream may have landed
      // while this request awaited the DB above. startStream() also
      // guards, but returning 400 here beats its 500.
      if (getActiveStreams().includes(stream.id)) {
        return res.status(400).json({ error: 'Stream is already running' });
      }

      // Start FFmpeg process. The live-handle count is passed so the
      // auto-balance cores-per-stream budget is real: this stream is
      // not live yet, so the count excludes it.
      await startStream(stream.id, {
        videoPath: stream.file_path,
        rtmpUrl: stream.rtmp_url,
        quality: stream.quality || '720p',
        loop: stream.loop_enabled === 1,
        activeStreamCount: getActiveOverlays().length + getActiveStreams().length,
      });

      // Mark stream as running in global state
      setStreamRunning(stream.id);

      // Startup liveness check (Fix LATER 18c): spawn succeeding does
      // not mean the stream is healthy — FFmpeg can exit at once on a
      // missing video file or a bad RTMP URL/key, and the old code
      // returned 200 anyway. Wait briefly, then verify the process is
      // still alive and the video file exists; on immediate failure
      // return 502. The exit handler will correct the DB row to 'error'
      // (lib/ffmpeg.ts), so nothing is written here and stopStream() is
      // not called — there is nothing left to kill. The 1s wait holds
      // the live-streams lock; that is deliberate, so a concurrent start
      // cannot pass the cap check while this stream is dying.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const videoPath = stream.file_path as string;
      const videoExists = !!videoPath && fs.existsSync(
        path.isAbsolute(videoPath) ? videoPath : path.join(process.cwd(), videoPath)
      );
      const liveInfo = getStreamInfo(stream.id);
      const stillAlive = !!liveInfo && (liveInfo.pid === null || isPidAlive(liveInfo.pid));
      if (!videoExists || !stillAlive) {
        const reason = !videoExists
          ? 'video file is missing on the server'
          : 'FFmpeg exited immediately after starting';
        console.error(`[START] Stream ${stream.id} failed startup liveness check: ${reason}`);
        return res.status(502).json({ error: `Stream failed to start: ${reason}. Check the video file and the RTMP URL/key.` });
      }

      res.status(200).json({
        success: true,
        streamId: stream.id,
        // The CONCRETE preset FFmpeg actually runs at (auto-balance
        // resolution of 'auto' — see lib/autoBalance.ts). The stored
        // `quality` keeps the user's request.
        preset: liveInfo?.preset ?? null,
        message: 'Stream started successfully'
      });
    });
  } catch (error) {
    console.error('Start stream error:', error);
    res.status(500).json({ error: 'Failed to start stream' });
  }
  });
}
