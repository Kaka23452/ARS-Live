import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb } from '@/lib/database';
import { stopOverlay } from '@/lib/overlay';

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

      // Only stop an overlay that belongs to this user.
      const overlay = await db.get('SELECT id FROM overlays WHERE id = ? AND user_id = ?', [overlayId, user.userId]);
      if (!overlay) {
        return res.status(404).json({ error: 'Overlay not found' });
      }

      await stopOverlay(overlayId, 'API /api/overlay/stop');
      res.status(200).json({ success: true, message: 'Overlay stream stopped successfully' });
    } catch (error) {
      console.error('Stop overlay error:', error);
      res.status(500).json({ error: 'Failed to stop overlay stream' });
    }
  });
}
