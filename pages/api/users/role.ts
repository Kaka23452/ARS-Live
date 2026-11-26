import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getDb, logActivity } from '@/lib/database';
import { requireAdmin, getUserById, guardUserMutation } from '@/lib/admin';

// Admin-only: change a user's role ('user' or 'admin').
// Promoting is always allowed. Demoting refuses self-demotion and
// demoting the last admin (lockout protection).
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'POST' && req.method !== 'PATCH') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const admin = requireAdmin(req, res);
    if (!admin) return;

    const { userId, role } = req.body;
    const targetId = Number(userId);
    if (!targetId || (role !== 'user' && role !== 'admin')) {
      return res.status(400).json({ error: 'userId and role (user/admin) are required' });
    }

    try {
      const db = await getDb();
      const target = await getUserById(db, targetId);
      if (!target) {
        return res.status(404).json({ error: 'User not found' });
      }

      if (role === 'user' && target.role === 'admin') {
        const refused = await guardUserMutation(db, admin.userId, target, 'demote');
        if (refused) {
          return res.status(400).json({ error: refused });
        }
      }

      if (target.role === role) {
        return res.status(200).json({ success: true, message: `User is already ${role}` });
      }

      await db.run('UPDATE users SET role = ? WHERE id = ?', [role, target.id]);

      await logActivity(
        'user_role_changed',
        `Admin ${admin.email} changed ${target.email} role ${target.role} -> ${role}`,
        admin.userId
      );

      return res.status(200).json({ success: true, message: `Role updated to ${role}` });
    } catch (error) {
      console.error('Change role error:', error);
      res.status(500).json({ error: 'Failed to change role' });
    }
  });
}
