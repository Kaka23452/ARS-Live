import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb, logActivity } from '@/lib/database';
import { stopOverlay, isOverlayRunning } from '@/lib/overlay';
import { config as appConfig } from '@/lib/config';
import fs from 'fs/promises';
import path from 'path';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const { overlayId } = req.body;

    if (!overlayId) {
      return res.status(400).json({ error: 'Overlay ID is required' });
    }

    try {
      const user = getSessionUser(req)!;
      const db = await getDb();
      const overlay = await db.get('SELECT * FROM overlays WHERE id = ? AND user_id = ?', [overlayId, user.userId]);

      if (!overlay) {
        return res.status(404).json({ error: 'Overlay not found' });
      }

      if (isOverlayRunning(overlay.id)) {
        await stopOverlay(overlay.id, 'API /api/overlay/delete');
      }

      const overlayDir = path.join(appConfig.storage.overlayDir, overlay.html_dir);
      await fs.rm(overlayDir, { recursive: true, force: true });
      // NOTE (REVIEW Fix LATER 25a — NOT removed): the legacy
      // 'data/overlays' path is still written — lib/overlay.ts keeps each
      // overlay's Chromium profile at data/overlays/<dir>/chrome-profile
      // (startChromium/resume paths), so deleting only OVERLAY_DIR would
      // orphan the profile. Remove this rm only together with that
      // profile location in lib/overlay.ts; see OVERLAY-STUDIO.md.
      await fs.rm(path.join(process.cwd(), 'data', 'overlays', overlay.html_dir), { recursive: true, force: true });

      await db.run('DELETE FROM overlays WHERE id = ? AND user_id = ?', [overlayId, user.userId]);
      await logActivity('overlay_deleted', `Overlay "${overlay.name}" deleted`, user.userId);

      res.status(200).json({ success: true, message: 'Overlay deleted successfully' });
    } catch (error) {
      console.error('Delete overlay error:', error);
      res.status(500).json({ error: 'Failed to delete overlay' });
    }
  });
}
