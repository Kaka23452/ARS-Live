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

      // Several overlays can run side by side (up to the server cap), so
      // report ALL of the caller's running overlays (Fix LATER 17a) — the
      // old code only ever returned activeIds[0], so a second live
      // overlay was invisible, and when [0] belonged to another user the
      // caller was told "not active" while their own overlay was live.
      // Another user's overlay is never revealed: ids with no row for
      // this user are skipped. Existing top-level fields (active,
      // overlay, runtime, stats) are kept as the FIRST overlay so the
      // Studio page keeps working unchanged; the full list is `overlays`.
      const entries: Array<{
        overlay: any;
        runtime: ReturnType<typeof getOverlayRuntime>;
        stats: ReturnType<typeof getOverlayStats>;
      }> = [];
      for (const overlayId of activeIds) {
        const overlay = await db.get('SELECT * FROM overlays WHERE id = ? AND user_id = ?', [overlayId, user.userId]);
        if (!overlay) continue;
        entries.push({
          overlay: { ...overlay, status: isOverlayRunning(overlay.id) ? 'running' : overlay.status },
          runtime: getOverlayRuntime(overlayId),
          stats: getOverlayStats(overlayId),
        });
      }

      if (entries.length === 0) {
        return res.status(200).json({ active: false, overlay: null, overlays: [] });
      }

      res.status(200).json({
        active: true,
        overlay: entries[0].overlay,
        runtime: entries[0].runtime,
        stats: entries[0].stats,
        overlays: entries,
      });
    } catch (error) {
      console.error('Overlay status error:', error);
      res.status(500).json({ error: 'Failed to get overlay status' });
    }
  });
}
