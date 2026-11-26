import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb } from '@/lib/database';
import { getStreamStats, getAllStreamStats, getAverageStats } from '@/lib/streamStats';
import { getAllOverlayStats } from '@/lib/overlay';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'GET') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const { streamId } = req.query;

    try {
      const user = getSessionUser(req)!;

      if (streamId) {
        // Get stats for a specific stream — only if it belongs to this user.
        const db = await getDb();
        const stream = await db.get('SELECT id FROM streams WHERE id = ? AND user_id = ?', [parseInt(streamId as string), user.userId]);
        if (!stream) {
          return res.status(404).json({ error: 'Stream statistics not found' });
        }
        const stats = getStreamStats(parseInt(streamId as string));
        if (!stats) {
          return res.status(404).json({ error: 'Stream statistics not found' });
        }
        res.status(200).json(stats);
      } else {
        // Only this user's streams: filter the in-memory stats to the ids
        // owned by this user, then average over that subset.
        // Overlays are live streams too: include the user's running overlays
        // (as StreamStats) or the Dashboard's Stream Health shows 0 while an
        // overlay is live on YouTube.
        const db = await getDb();
        const ownStreams = await db.all('SELECT id FROM streams WHERE user_id = ?', [user.userId]);
        const ownIds = new Set(ownStreams.map((s: any) => s.id));
        const allStats = getAllStreamStats().filter(s => ownIds.has(s.streamId));
        const ownOverlays = await db.all('SELECT id FROM overlays WHERE user_id = ?', [user.userId]);
        const ownOverlayIds = new Set(ownOverlays.map((o: any) => o.id));
        const overlayStats = getAllOverlayStats().filter(s => ownOverlayIds.has(s.streamId));
        allStats.push(...overlayStats);
        const averages = getAverageStats(allStats);
        
        res.status(200).json({
          streams: allStats,
          averages,
          summary: {
            totalStreams: allStats.length,
            excellentStreams: allStats.filter(s => s.quality === 'excellent').length,
            goodStreams: allStats.filter(s => s.quality === 'good').length,
            fairStreams: allStats.filter(s => s.quality === 'fair').length,
            poorStreams: allStats.filter(s => s.quality === 'poor').length,
            streamsWithErrors: allStats.filter(s => s.errors.length > 0).length
          }
        });
      }
    } catch (error) {
      console.error('Stream stats error:', error);
      res.status(500).json({ error: 'Failed to get stream statistics' });
    }
  });
}
