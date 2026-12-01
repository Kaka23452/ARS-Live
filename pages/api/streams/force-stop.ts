import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { stopStream } from '@/lib/ffmpeg';
import { setStreamStopped } from '@/lib/streamState';
import { getDb } from '@/lib/database';

// Force-stop is per-user: it only ever stops the caller's own streams.
// (The old version killed ALL FFmpeg processes on the machine, which would
// have killed another user's live stream. A truly stuck orphan FFmpeg
// process has to be killed from the terminal.)
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const { streamId } = req.body;

    try {
      const user = getSessionUser(req)!;
      const db = await getDb();

      if (streamId) {
        // Force-stop one stream — only if it belongs to this user.
        const stream = await db.get('SELECT id FROM streams WHERE id = ? AND user_id = ?', [streamId, user.userId]);
        if (!stream) {
          return res.status(404).json({ error: 'Stream not found' });
        }
        await stopStream(streamId, 'API /api/streams/force-stop');
        setStreamStopped(streamId);
      } else {
        // No id: stop all of this user's running streams.
        const running = await db.all(
          'SELECT id FROM streams WHERE status = ? AND user_id = ?',
          ['running', user.userId]
        );
        for (const row of running) {
          await stopStream(row.id, 'API /api/streams/force-stop');
          setStreamStopped(row.id);
        }
        // NOTE (Fix 4): no blanket "mark all running as stopped" here.
        // stopStream() above marks a row 'stopped' only after its FFmpeg
        // death is verified; a row still 'running' after the loop means
        // its process could not be confirmed dead, and marking it
        // 'stopped' would hide a live orphan that no API could stop again.
      }
      
      res.status(200).json({ 
        success: true, 
        message: 'Stream(s) forcefully stopped' 
      });
    } catch (error: any) {
      console.error('Force stop error:', error);
      res.status(500).json({ 
        error: 'Failed to force stop streams',
        details: error.message 
      });
    }
  });
}
