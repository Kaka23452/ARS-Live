import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb } from '@/lib/database';
import { getActiveOverlays, getOverlayRuntime, getOverlayStats, isOverlayRunning, resumeRunningOverlays } from '@/lib/overlay';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    // If the server restarted while an overlay was live, pick it back up
    // (runs once per server process; the dashboard polls this endpoint).
    resumeRunningOverlays().catch((e) => console.error('[OVERLAY] Resume failed:', e));

    try {
      const user = getSessionUser(req)!;
      const db = await getDb();
      const activeIds = getActiveOverlays();

      if (activeIds.length === 0) {
        return res.status(200).json({ active: false, overlay: null });
      }

      // The running overlay may belong to another user (one overlay at a
      // time, server-wide). Never reveal it — report "not active" instead.
      const overlayId = activeIds[0];
      const overlay = await db.get('SELECT * FROM overlays WHERE id = ? AND user_id = ?', [overlayId, user.userId]);
      if (!overlay) {
        return res.status(200).json({ active: false, overlay: null });
      }

      const runtime = getOverlayRuntime(overlayId);
      const stats = getOverlayStats(overlayId);

      res.status(200).json({
        active: true,
        overlay: { ...overlay, status: isOverlayRunning(overlay.id) ? 'running' : overlay.status },
        runtime,
        stats,
      });
    } catch (error) {
      console.error('Overlay status error:', error);
      res.status(500).json({ error: 'Failed to get overlay status' });
    }
  });
}
