import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb } from '@/lib/database';

// Admin-only read-only list of all users. Never returns password hashes.
// Includes per-user content counts and the caller's own id (so the UI can
// disable self-actions), plus a flag for the last admin (so the UI can
// disable actions that would remove the last admin).
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'GET') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const user = getSessionUser(req);
    if (!user || user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin access required' });
    }

    try {
      const db = await getDb();
      const users = await db.all(
        `SELECT u.id, u.email, u.name, u.role, u.status, u.created_at, u.last_login_at,
          (SELECT COUNT(*) FROM videos v WHERE v.user_id = u.id) AS video_count,
          (SELECT COUNT(*) FROM streams s WHERE s.user_id = u.id) AS stream_count,
          (SELECT COUNT(*) FROM overlays o WHERE o.user_id = u.id) AS overlay_count
         FROM users u ORDER BY u.created_at ASC`
      );

      const adminCount = users.filter((u: any) => u.role === 'admin').length;
      const lastAdminId = adminCount === 1
        ? users.find((u: any) => u.role === 'admin')?.id ?? null
        : null;

      res.status(200).json({ users, currentUserId: user.userId, lastAdminId });
    } catch (error) {
      console.error('List users error:', error);
      res.status(500).json({ error: 'Failed to list users' });
    }
  });
}
