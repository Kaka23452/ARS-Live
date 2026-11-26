import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getDb, logActivity } from '@/lib/database';
import {
  requireAdmin,
  getUserById,
  guardUserMutation,
  stopAllUserStreams,
} from '@/lib/admin';

// Admin-only: block or unblock a user.
// Blocking FIRST stops their running streams + overlays, THEN sets the
// status — so nothing keeps streaming for a blocked user. requireAuth
// kicks an already-logged-in blocked user on their next request (401).
// Unblocking is always allowed (no guards). The last admin and the
// admin themselves can never be blocked.
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const admin = requireAdmin(req, res);
    if (!admin) return;

    const { userId, blocked } = req.body;
    const targetId = Number(userId);
    if (!targetId || typeof blocked !== 'boolean') {
      return res.status(400).json({ error: 'userId and blocked (true/false) are required' });
    }

    try {
      const db = await getDb();
      const target = await getUserById(db, targetId);
      if (!target) {
        return res.status(404).json({ error: 'User not found' });
      }

      if (blocked) {
        const refused = await guardUserMutation(db, admin.userId, target, 'block');
        if (refused) {
          return res.status(400).json({ error: refused });
        }
        // Stop their live streams/overlays BEFORE flipping the status.
        await stopAllUserStreams(db, target.id);
        await db.run("UPDATE users SET status = 'blocked' WHERE id = ?", [target.id]);
        await logActivity('user_blocked', `Admin ${admin.email} blocked user ${target.email}`, admin.userId);
        return res.status(200).json({ success: true, message: `User ${target.email} blocked` });
      }

      await db.run("UPDATE users SET status = 'active' WHERE id = ?", [target.id]);
      await logActivity('user_unblocked', `Admin ${admin.email} unblocked user ${target.email}`, admin.userId);
      return res.status(200).json({ success: true, message: `User ${target.email} unblocked` });
    } catch (error) {
      console.error('Block user error:', error);
      res.status(500).json({ error: 'Failed to update user status' });
    }
  });
}
