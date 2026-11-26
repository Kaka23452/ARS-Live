import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb } from '@/lib/database';
import { getActiveStreams } from '@/lib/ffmpeg';
import { getAllActiveStreams } from '@/lib/stream-manager';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    try {
      const user = getSessionUser(req)!;
      const db = await getDb();
      const activeStreamIds = getActiveStreams();
      const globalActiveStreams = getAllActiveStreams();
      
      // Merge both tracking methods, then keep only this user's streams —
      // the in-memory lists are global and may include other users' ids.
      const ownStreams = await db.all('SELECT id FROM streams WHERE user_id = ?', [user.userId]);
      const ownIds = new Set(ownStreams.map((s: any) => s.id));
      const allActiveIds = [...new Set([...activeStreamIds, ...globalActiveStreams.map(s => s.streamId)])]
        .filter(id => ownIds.has(id));
      
      // Update database to match actual running state — this user's rows only.
      if (allActiveIds.length > 0) {
        // Mark streams as stopped if they're not actually running
        await db.run(
          'UPDATE streams SET status = ?, error_message = ? WHERE status = ? AND user_id = ? AND id NOT IN (' + 
          allActiveIds.map(() => '?').join(',') + ')',
          ['stopped', 'Stream process not found', 'running', user.userId, ...allActiveIds]
        );
        
        // Mark streams as running if they are active but database shows stopped
        await db.run(
          'UPDATE streams SET status = ? WHERE status = ? AND user_id = ? AND id IN (' + 
          allActiveIds.map(() => '?').join(',') + ')',
          ['running', 'stopped', user.userId, ...allActiveIds]
        );
      } else {
        // No active streams - mark all of this user's running streams as stopped
        await db.run('UPDATE streams SET status = ? WHERE status = ? AND user_id = ?', ['stopped', 'running', user.userId]);
      }

      res.status(200).json({ 
        success: true,
        message: 'Stream status synchronized',
        activeStreams: allActiveIds.length
      });
    } catch (error) {
      console.error('Sync status error:', error);
      res.status(500).json({ error: 'Failed to sync stream status' });
    }
  });
}
