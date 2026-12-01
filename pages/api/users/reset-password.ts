import { NextApiRequest, NextApiResponse } from 'next';
import bcrypt from 'bcryptjs';
import { requireAuth } from '@/lib/authMiddleware';
import { getDb, logActivity } from '@/lib/database';
import { requireAdmin, getUserById } from '@/lib/admin';

// Admin-only: reset a user's password (e.g. when they forget it — there
// is no email-based forgot-password flow). Min 6 chars, bcrypt-hashed.
// The admin may reset any password, including their own. The new
// password is never stored or logged in plain text.
// A reset also invalidates ALL of the target user's sessions: it bumps
// users.session_version, and requireAuth / checkSsrAuth 401 any session
// sealed before the bump (review item 13b). If the admin resets their
// own password, their own session dies too — they must log in again
// with the new password.
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const admin = requireAdmin(req, res);
    if (!admin) return;

    const { userId, newPassword } = req.body;
    const targetId = Number(userId);
    if (!targetId || !newPassword) {
      return res.status(400).json({ error: 'userId and newPassword are required' });
    }
    if (String(newPassword).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    try {
      const db = await getDb();
      const target = await getUserById(db, targetId);
      if (!target) {
        return res.status(404).json({ error: 'User not found' });
      }

      const passwordHash = await bcrypt.hash(String(newPassword), 10);
      // Bump session_version together with the hash (review item 13b):
      // every session sealed before this reset — including a stolen
      // one — fails the version check in requireAuth/checkSsrAuth and
      // gets a 401. COALESCE covers rows from before the column
      // existed (the ALTER in lib/database.ts defaults it to 0, but
      // a very old DB could still hold NULL).
      await db.run(
        'UPDATE users SET password_hash = ?, session_version = COALESCE(session_version, 0) + 1 WHERE id = ?',
        [passwordHash, target.id]
      );

      await logActivity(
        'user_password_reset',
        `Admin ${admin.email} reset the password for user ${target.email}`,
        admin.userId
      );

      return res.status(200).json({ success: true, message: `Password reset for ${target.email}` });
    } catch (error) {
      console.error('Reset password error:', error);
      res.status(500).json({ error: 'Failed to reset password' });
    }
  });
}
