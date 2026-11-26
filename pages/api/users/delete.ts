import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getDb, logActivity } from '@/lib/database';
import {
  requireAdmin,
  getUserById,
  guardUserMutation,
  stopAllUserStreams,
  deleteUserData,
} from '@/lib/admin';

// Admin-only: delete a user and everything they own.
// Order: stop their running streams + overlays first, then delete their
// files (best-effort), then their DB rows. Refuses self-delete and
// deleting the last admin. The admin's own audit log entry is kept
// (it is recorded under the admin's userId).
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const admin = requireAdmin(req, res);
    if (!admin) return;

    const { userId } = req.body;
    const targetId = Number(userId);
    if (!targetId) {
      return res.status(400).json({ error: 'userId is required' });
    }

    try {
      const db = await getDb();
      const target = await getUserById(db, targetId);
      if (!target) {
        return res.status(404).json({ error: 'User not found' });
      }

      const refused = await guardUserMutation(db, admin.userId, target, 'delete');
      if (refused) {
        return res.status(400).json({ error: refused });
      }

      await stopAllUserStreams(db, target.id);
      const filesRemoved = await deleteUserData(db, target.id);

      await logActivity(
        'user_deleted',
        `Admin ${admin.email} deleted user ${target.email} (${filesRemoved} files/dirs removed)`,
        admin.userId
      );

      return res.status(200).json({ success: true, message: `User ${target.email} deleted` });
    } catch (error) {
      console.error('Delete user error:', error);
      res.status(500).json({ error: 'Failed to delete user' });
    }
  });
}
