import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb, logActivity } from '@/lib/database';
import { validateRtmpUrl } from '@/lib/validation';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const { name, videoId, rtmpUrl, quality, loopEnabled } = req.body;

    if (!name || !videoId || !rtmpUrl) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    // C1: reject a crafted RTMP URL before it is stored (shell metachars
    // such as $ ` ; " must never reach a shell command or a log line).
    const urlError = validateRtmpUrl(rtmpUrl);
    if (urlError) {
      return res.status(400).json({ error: urlError });
    }

    try {
      const user = getSessionUser(req)!;
      const db = await getDb();
      
      // Check if video exists and belongs to this user
      const video = await db.get('SELECT * FROM videos WHERE id = ? AND user_id = ?', [videoId, user.userId]);
      
      if (!video) {
        return res.status(404).json({ error: 'Video not found' });
      }

      // Check if stream already exists
      const existingStream = await db.get(
        'SELECT * FROM streams WHERE name = ? AND video_id = ? AND rtmp_url = ? AND user_id = ?',
        [name, videoId, rtmpUrl, user.userId]
      );

      if (existingStream) {
        return res.status(400).json({ error: 'Stream already exists with this configuration' });
      }

      // Create stream record (not started)
      const result = await db.run(
        'INSERT INTO streams (name, video_id, rtmp_url, quality, loop_enabled, status, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [name, videoId, rtmpUrl, quality || '720p', loopEnabled ? 1 : 0, 'stopped', user.userId]
      );

      await logActivity('stream_created', `Stream "${name}" created`, user.userId);

      res.status(200).json({ 
        success: true, 
        streamId: result.lastID,
        message: 'Stream created successfully' 
      });
    } catch (error) {
      console.error('Create stream error:', error);
      res.status(500).json({ error: 'Failed to create stream' });
    }
  });
}
