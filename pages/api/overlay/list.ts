import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb } from '@/lib/database';
import { isOverlayRunning, resumeRunningOverlays } from '@/lib/overlay';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    // If the server restarted while an overlay was live, pick it back up
    // (runs once per server process).
    resumeRunningOverlays().catch((e) => console.error('[OVERLAY] Resume failed:', e));

    try {
      const user = getSessionUser(req)!;
      const db = await getDb();
      const overlays = await db.all(
        'SELECT * FROM overlays WHERE user_id = ? ORDER BY created_at DESC',
        [user.userId]
      );

      // Override status with in-memory state if available (same pattern as
      // streams/list.ts): the DB row can go stale if the server restarted.
      const overlaysWithCorrectStatus = overlays.map((overlay: any) => {
        if (isOverlayRunning(overlay.id)) {
          return { ...overlay, status: 'running' };
        }
        if (overlay.status === 'running') {
          return { ...overlay, status: 'stopped' };
        }
        return overlay;
      });

      res.status(200).json({ overlays: overlaysWithCorrectStatus });
    } catch (error) {
      console.error('List overlays error:', error);
      res.status(500).json({ error: 'Failed to list overlays' });
    }
  });
}
