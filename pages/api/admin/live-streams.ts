import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getDb } from '@/lib/database';
import { requireAdmin } from '@/lib/admin';

// Admin-only read-only view of everything live on the server right now
// (streams + overlays), with the owner's name and email, so the admin can
// see who is using the CPU. Deliberately NEVER returns the RTMP URL or
// stream key — those are the owner's private credentials.
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'GET') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const admin = requireAdmin(req, res);
    if (!admin) return;

    try {
      const db = await getDb();

      const streams = await db.all(
        `SELECT s.id, s.name, s.quality, s.status, s.started_at, s.user_id,
          u.email AS owner_email, u.name AS owner_name
         FROM streams s LEFT JOIN users u ON u.id = s.user_id
         WHERE s.status = 'running' ORDER BY s.started_at ASC`
      );

      const overlays = await db.all(
        `SELECT o.id, o.name, o.quality, o.status, o.started_at, o.user_id,
          u.email AS owner_email, u.name AS owner_name
         FROM overlays o LEFT JOIN users u ON u.id = o.user_id
         WHERE o.status = 'running' ORDER BY o.started_at ASC`
      );

      res.status(200).json({
        streams: streams.map((s: any) => ({ ...s, kind: 'stream' as const })),
        overlays: overlays.map((o: any) => ({ ...o, kind: 'overlay' as const })),
      });
    } catch (error) {
      console.error('Admin live-streams error:', error);
      res.status(500).json({ error: 'Failed to list live streams' });
    }
  });
}
