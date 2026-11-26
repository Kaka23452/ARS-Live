import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getDb, logActivity } from '@/lib/database';
import { requireAdmin } from '@/lib/admin';
import { stopStream } from '@/lib/ffmpeg';
import { setStreamStopped } from '@/lib/streamState';
import { stopOverlay } from '@/lib/overlay';

// Admin-only GLOBAL force-stop: stops one running stream or overlay
// REGARDLESS of who owns it (the per-user /api/streams/force-stop stays
// per-user only). Use when a stream is hogging the CPU or stuck. If the
// item is not running, returns 400.
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const admin = requireAdmin(req, res);
    if (!admin) return;

    const { kind, id } = req.body;
    const targetId = Number(id);
    if ((kind !== 'stream' && kind !== 'overlay') || !targetId) {
      return res.status(400).json({ error: "kind ('stream'/'overlay') and id are required" });
    }

    try {
      const db = await getDb();

      if (kind === 'stream') {
        const stream = await db.get(
          `SELECT s.id, s.name, s.status, u.email AS owner_email FROM streams s
           LEFT JOIN users u ON u.id = s.user_id WHERE s.id = ?`,
          [targetId]
        );
        if (!stream) {
          return res.status(404).json({ error: 'Stream not found' });
        }
        if (stream.status !== 'running') {
          return res.status(400).json({ error: 'Stream is not running' });
        }
        await stopStream(targetId, 'API /api/admin/force-stop');
        setStreamStopped(targetId);
        await logActivity(
          'admin_force_stop',
          `Admin ${admin.email} force-stopped stream "${stream.name}" (owner: ${stream.owner_email || 'unknown'})`,
          admin.userId
        );
        return res.status(200).json({ success: true, message: 'Stream forcefully stopped' });
      }

      const overlay = await db.get(
        `SELECT o.id, o.name, o.status, u.email AS owner_email FROM overlays o
         LEFT JOIN users u ON u.id = o.user_id WHERE o.id = ?`,
        [targetId]
      );
      if (!overlay) {
        return res.status(404).json({ error: 'Overlay not found' });
      }
      if (overlay.status !== 'running') {
        return res.status(400).json({ error: 'Overlay is not running' });
      }
      await stopOverlay(targetId, 'API /api/admin/force-stop');
      await logActivity(
        'admin_force_stop',
        `Admin ${admin.email} force-stopped overlay "${overlay.name}" (owner: ${overlay.owner_email || 'unknown'})`,
        admin.userId
      );
      return res.status(200).json({ success: true, message: 'Overlay forcefully stopped' });
    } catch (error: any) {
      console.error('Admin force-stop error:', error);
      res.status(500).json({ error: 'Failed to force stop', details: error.message });
    }
  });
}
