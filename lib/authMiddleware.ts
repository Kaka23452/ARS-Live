import { NextApiRequest, NextApiResponse } from 'next';
import { getSession } from './auth';
import { getDb } from './database';

export async function requireAuth(
  req: NextApiRequest,
  res: NextApiResponse,
  handler: (req: NextApiRequest, res: NextApiResponse) => Promise<void>
) {
  const session = await getSession(req, res);
  
  if (!session.user?.isLoggedIn) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  // Verify the session user still exists and is active. This is what makes
  // a block take effect immediately: an already-logged-in user gets a 401
  // on their next request as soon as an admin blocks (or deletes) them.
  // The role is synced from the DB too, so a promote/demote applies on
  // the next request instead of waiting for the next login.
  // One cheap SQLite lookup per request is fine at this scale.
  try {
    const db = await getDb();
    const row = await db.get('SELECT id, status, role FROM users WHERE id = ?', [session.user.userId]);
    if (!row) {
      return res.status(401).json({ error: 'Account no longer exists' });
    }
    if (row.status && row.status !== 'active') {
      return res.status(401).json({ error: 'Account is blocked' });
    }
    if (row.role && row.role !== session.user.role) {
      session.user.role = row.role;
      await session.save();
    }
  } catch (e) {
    console.error('requireAuth user check failed:', e);
    return res.status(500).json({ error: 'Authentication check failed' });
  }

  // Attach session (and the session user) to the request for convenience.
  // Handlers read the user with getSessionUser(req) from '@/lib/auth'.
  (req as any).session = session;
  (req as any).user = session.user;
  
  return handler(req, res);
}
