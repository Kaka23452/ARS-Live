import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb } from '@/lib/database';
import { getAllActiveStreams } from '@/lib/stream-manager';
import { getActiveOverlays } from '@/lib/overlay';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'GET') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    try {
      console.log('[DASHBOARD STATUS] Fetching stream status for dashboard');
      
      const user = getSessionUser(req)!;
      const db = await getDb();
      
      // Get streams from database — only this user's rows.
      const streams = await db.all(
        'SELECT * FROM streams WHERE status = ? AND user_id = ? ORDER BY started_at DESC',
        ['running', user.userId]
      );

      // Get active streams from memory
      const globalActiveStreams = getAllActiveStreams();
      const activeIds = globalActiveStreams.map(s => s.streamId);
      
      // Filter to only show streams that are actually running in memory
      const runningStreams = streams.filter(stream => activeIds.includes(stream.id));

      // Overlays are live streams too: count the user's running overlays
      // (in-memory list is the live truth; DB status can be stale).
      const ownOverlays = await db.all('SELECT id FROM overlays WHERE user_id = ?', [user.userId]);
      const ownOverlayIds = new Set(ownOverlays.map((o: any) => o.id));
      const runningOverlayCount = getActiveOverlays().filter(id => ownOverlayIds.has(id)).length;

      // Log video + overlay counts together: the old log only showed video
      // streams, so a live overlay showed "0, 0" even while streaming.
      console.log(`[DASHBOARD STATUS] DB running streams: ${streams.length}, Memory active streams: ${activeIds.length}, Running overlays: ${runningOverlayCount}`);

      res.status(200).json({ 
        streams: runningStreams,
        activeCount: runningStreams.length + runningOverlayCount
      });
    } catch (error) {
      console.error('Dashboard status error:', error);
      res.status(500).json({ error: 'Failed to fetch stream status' });
    }
  });
}
