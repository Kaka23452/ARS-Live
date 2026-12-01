import { NextApiRequest, NextApiResponse } from 'next';
import { GetServerSidePropsContext } from 'next';
import type { IronSession } from 'iron-session';
import { getSession, SessionData, SessionUser } from './auth';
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
    const row = await db.get('SELECT id, status, role, session_version FROM users WHERE id = ?', [session.user.userId]);
    if (!row) {
      return res.status(401).json({ error: 'Account no longer exists' });
    }
    if (row.status && row.status !== 'active') {
      return res.status(401).json({ error: 'Account is blocked' });
    }
    // Session-version check (review item 13b): an admin password reset
    // bumps users.session_version, so any session sealed before that
    // reset is dead even though the cookie itself is still valid.
    // A missing sessionVersion (session sealed before this field
    // existed) counts as version 0, which matches a never-reset row.
    const sessionVersion = session.user.sessionVersion ?? 0;
    if (row.session_version != null && sessionVersion !== row.session_version) {
      return res.status(401).json({ error: 'Session expired. Please log in again.' });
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

export type SsrAuthResult =
  | { user: SessionUser; session: IronSession<SessionData> }
  | { redirect: { destination: string; permanent: boolean } };

/**
 * Shared SSR guard for protected pages (review item 22b) — the
 * getServerSideProps equivalent of requireAuth. Pages used to check
 * only `session.user?.isLoggedIn`, so a blocked/deleted user (or a
 * session sealed before an admin password reset) could still see the
 * page shell. This re-reads the DB row on every SSR: missing row,
 * non-active status, or a session_version mismatch all redirect to
 * /auth/login; with { requireAdmin: true } a non-admin is redirected
 * to /dashboard instead (same behaviour the Users page had inline).
 * Returns the redirect object for getServerSideProps to return
 * directly, or { user, session } when the session is valid.
 * Fail-closed: if the DB cannot be read, no protected page renders.
 */
export async function checkSsrAuth(
  context: GetServerSidePropsContext,
  opts?: { requireAdmin?: boolean }
): Promise<SsrAuthResult> {
  const session = await getSession(context.req, context.res);
  const loginRedirect: SsrAuthResult = {
    redirect: { destination: '/auth/login', permanent: false },
  };

  if (!session.user?.isLoggedIn) {
    return loginRedirect;
  }

  try {
    const db = await getDb();
    const row = await db.get(
      'SELECT id, status, role, session_version FROM users WHERE id = ?',
      [session.user.userId]
    );
    if (!row) {
      return loginRedirect;
    }
    if (row.status && row.status !== 'active') {
      return loginRedirect;
    }
    // Same session-version check as requireAuth (review item 13b): a
    // session sealed before an admin password reset is dead.
    const sessionVersion = session.user.sessionVersion ?? 0;
    if (row.session_version != null && sessionVersion !== row.session_version) {
      return loginRedirect;
    }
    if (opts?.requireAdmin && row.role !== 'admin') {
      return { redirect: { destination: '/dashboard', permanent: false } };
    }
    if (row.role && row.role !== session.user.role) {
      session.user.role = row.role;
      await session.save();
    }
    return { user: session.user, session };
  } catch (e) {
    console.error('checkSsrAuth user check failed:', e);
    return loginRedirect;
  }
}
