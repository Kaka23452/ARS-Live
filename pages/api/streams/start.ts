import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb, logActivity } from '@/lib/database';
import { startStream, getActiveStreams } from '@/lib/ffmpeg';
import { getActiveOverlays } from '@/lib/overlay';
import { getMaxConcurrentStreams } from '@/lib/concurrency';
import { setStreamRunning } from '@/lib/streamState';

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
    //   (default 2, minimum 1) — set from the MEASURED load on the
    //   real server, never guessed; changing it needs a restart.
    // Live state comes ONLY from in-memory handles — the DB `status`
    // column can be stale after a restart (H1) and must never block.
    const ownOverlayRows = await db.all('SELECT id FROM overlays WHERE user_id = ?', [user.userId]);
    const ownOverlayLive = ownOverlayRows.some((o: any) => getActiveOverlays().includes(o.id));
    if (ownOverlayLive) {
      return res.status(400).json({ error: 'You already have a live overlay running. Stop it before starting a video stream.' });
    }
    const maxConcurrent = getMaxConcurrentStreams();
    if (getActiveOverlays().length + getActiveStreams().length >= maxConcurrent) {
      return res.status(400).json({ error: 'The server is already running the maximum number of live streams. Stop one before starting another.' });
    }

    // Start FFmpeg process
    await startStream(stream.id, {
      videoPath: stream.file_path,
      rtmpUrl: stream.rtmp_url,
      quality: stream.quality || '720p',
      loop: stream.loop_enabled === 1,
    });

    // Mark stream as running in global state
    setStreamRunning(stream.id);

    res.status(200).json({ 
      success: true, 
      streamId: stream.id,
      message: 'Stream started successfully' 
    });
  } catch (error) {
    console.error('Start stream error:', error);
    res.status(500).json({ error: 'Failed to start stream' });
  }
  });
}
