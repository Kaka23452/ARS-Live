import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb } from '@/lib/database';
import { isOverlayRunning, resumeRunningOverlays } from '@/lib/overlay';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ error: 'Method not allowed' });
    }

    // Pagination: optional query params, defaults keep the old behaviour
    // (up to 100 rows). limit is capped at 500; non-numeric values fall
    // back to the defaults instead of producing NaN in the SQL.
    const parsedLimit = parseInt(
      Array.isArray(req.query.limit) ? req.query.limit[0] : req.query.limit || '100',
      10
    );
    const limit = Number.isNaN(parsedLimit) ? 100 : Math.min(Math.max(parsedLimit, 1), 500);
    const parsedOffset = parseInt(
      Array.isArray(req.query.offset) ? req.query.offset[0] : req.query.offset || '0',
      10
    );
    const offset = Number.isNaN(parsedOffset) ? 0 : Math.max(parsedOffset, 0);

    // If the server restarted while an overlay was live, pick it back up
    // (runs once per server process).
    resumeRunningOverlays().catch((e) => console.error('[OVERLAY] Resume failed:', e));

    try {
      const user = getSessionUser(req)!;
      const db = await getDb();
      const overlays = await db.all(
        'SELECT * FROM overlays WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?',
        [user.userId, limit, offset]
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
