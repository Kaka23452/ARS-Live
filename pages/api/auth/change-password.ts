import { NextApiRequest, NextApiResponse } from 'next';
import bcrypt from 'bcryptjs';
import { requireAuth } from '@/lib/authMiddleware';
import { getDb, logActivity } from '@/lib/database';
import { getSessionUser } from '@/lib/auth';
import { checkLimit, recordHit, resetLimit } from '@/lib/rateLimit';

// Self-service change password for the LOGGED-IN user (final audit, Dec 2026).
// Before this, a user could only get a new password from an admin
// (pages/api/users/reset-password.ts) — there was no way to change your
// own password, and no email-based forgot-password flow exists at all
// (the app has no SMTP/email config anywhere, so an email reset link
// cannot be sent — see pages/auth/forgot-password.tsx).
//
// How it works: the user must prove the CURRENT password (bcrypt compare
// against their own DB row), then the new password (min 6 chars, same
// policy as signup/admin reset) is hashed and stored, and
// users.session_version is bumped so every OTHER session of this user
// dies (same mechanism as an admin reset, review item 13b). The current
// session is re-sealed with the new version, so the user stays logged
// in on this device/browser and is not kicked out by their own change.
// Brute-force guard: 10 failed attempts / 15 min per account; only
// failures count, a success clears the key.
//
// NOTE: the env-admin (break-glass) account logs in via AUTH_PASSWORD
// and its DB hash is synced to the env hash on every env login
// (login.ts), so the current-password check works for the admin too.
// If the DB hash is ever stale (rotated env password, no env login
// since), the admin can log in once via the env credentials to sync it,
// or reset via the Users page.
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const user = getSessionUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Not authenticated' });
    }

    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current and new password are required' });
    }
    if (String(newPassword).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    if (String(newPassword) === String(currentPassword)) {
      return res.status(400).json({ error: 'New password must be different from the current one' });
    }

    const limitKey = `changepw:account:${user.userId}`;
    const limit = checkLimit(limitKey, 10, 15 * 60 * 1000);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      return res.status(429).json({ error: 'Too many attempts. Try again later.' });
    }

    try {
      const db = await getDb();
      const row = await db.get(
        'SELECT password_hash, session_version FROM users WHERE id = ?',
        [user.userId]
      );
      if (!row) {
        return res.status(404).json({ error: 'User not found' });
      }

      const isValid = await bcrypt.compare(String(currentPassword), row.password_hash);
      if (!isValid) {
        recordHit(limitKey, 15 * 60 * 1000);
        await logActivity('change_password_failed', `Failed password change attempt for user ${user.email}`, user.userId);
        return res.status(401).json({ error: 'Current password is incorrect' });
      }

      const passwordHash = await bcrypt.hash(String(newPassword), 10);
      const newVersion = (row.session_version ?? 0) + 1;
      await db.run(
        'UPDATE users SET password_hash = ?, session_version = ? WHERE id = ?',
        [passwordHash, newVersion, user.userId]
      );

      // Re-seal THIS session with the new version so the user is not
      // logged out by their own change; every other session (other
      // devices, or a stolen one) still fails the version check.
      const session = (req as any).session;
      if (session?.user) {
        session.user.sessionVersion = newVersion;
        await session.save();
      }

      resetLimit(limitKey);
      await logActivity('change_password', `User ${user.email} changed their password`, user.userId);
      return res.status(200).json({ success: true, message: 'Password changed' });
    } catch (error) {
      console.error('Change password error:', error);
      res.status(500).json({ error: 'Failed to change password' });
    }
  });
}
