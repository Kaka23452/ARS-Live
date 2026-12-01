import { NextApiRequest, NextApiResponse } from 'next';
import { getSession } from '@/lib/auth';
import { getDb } from '@/lib/database';

// Returns the session user, but re-checks the DB first — the same checks
// requireAuth runs (review item 22b): a blocked/deleted user, or a
// session sealed before an admin password reset (users.session_version
// bump, review item 13b), gets a 401 instead of a stale session user.
// Previously this returned the sealed session user with no DB check at
// all, so the frontend thought a blocked user was still logged in.
// The role in the response is synced from the DB, same as requireAuth.
export default async function meRoute(req: NextApiRequest, res: NextApiResponse) {
  const session = await getSession(req, res);

  if (!session.user?.isLoggedIn) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  try {
    const db = await getDb();
    const row = await db.get(
      'SELECT id, status, role, session_version FROM users WHERE id = ?',
      [session.user.userId]
    );
    if (!row) {
      return res.status(401).json({ error: 'Account no longer exists' });
    }
    if (row.status && row.status !== 'active') {
      return res.status(401).json({ error: 'Account is blocked' });
    }
    const sessionVersion = session.user.sessionVersion ?? 0;
    if (row.session_version != null && sessionVersion !== row.session_version) {
      return res.status(401).json({ error: 'Session expired. Please log in again.' });
    }
    if (row.role && row.role !== session.user.role) {
      session.user.role = row.role;
      await session.save();
    }

    // user: { isLoggedIn, userId, email, name, role }
    return res.status(200).json({ user: session.user });
  } catch (e) {
    console.error('me user check failed:', e);
    return res.status(500).json({ error: 'Authentication check failed' });
  }
}
