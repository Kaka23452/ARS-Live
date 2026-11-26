import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb } from '@/lib/database';
import { parseBooleanField } from '@/lib/validation';

// Toggle Fit to Screen for an existing overlay (no re-upload, no stream
// restart). The next serve of the overlay's HTML picks the new value up,
// so the preview shows it after a reload.
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const { overlayId, fitToScreen } = req.body;

    if (!overlayId) {
      return res.status(400).json({ error: 'Missing overlay ID' });
    }

    if (fitToScreen === undefined || fitToScreen === null) {
      return res.status(400).json({ error: 'fitToScreen is required' });
    }
    const fit = parseBooleanField(fitToScreen);
    if (fit === null) {
      return res.status(400).json({ error: 'fitToScreen must be a boolean' });
    }

    try {
      const user = getSessionUser(req)!;
      const db = await getDb();
      const overlay = await db.get('SELECT id FROM overlays WHERE id = ? AND user_id = ?', [overlayId, user.userId]);

      if (!overlay) {
        return res.status(404).json({ error: 'Overlay not found' });
      }

      await db.run('UPDATE overlays SET fit_to_screen = ? WHERE id = ?', [fit ? 1 : 0, overlayId]);

      res.status(200).json({ success: true, overlayId, fitToScreen: fit });
    } catch (error) {
      console.error('Update overlay error:', error);
      res.status(500).json({ error: 'Failed to update overlay' });
    }
  });
}
