import { getIronSession, IronSession, SessionOptions } from 'iron-session';
import { NextApiRequest, NextApiResponse } from 'next';
import { GetServerSidePropsContext, GetServerSidePropsResult } from 'next';
import bcrypt from 'bcryptjs';
import { config } from './config';

export interface SessionUser {
  isLoggedIn: boolean;
  userId: number;
  email: string;
  name: string;
  role: string;
  // DB users.session_version at login time. requireAuth (API) and
  // checkSsrAuth (SSR pages) compare it with the DB on every request:
  // an admin password reset bumps the DB version, so every session
  // sealed before the reset gets a 401 (see lib/database.ts migration
  // + pages/api/users/reset-password.ts). Optional so sessions sealed
  // before this field existed still unseal; a missing value is treated
  // as version 0, which matches a DB row that was never reset.
  sessionVersion?: number;
}

export interface SessionData {
  user?: SessionUser;
}

export const sessionOptions: SessionOptions = {
  password: config.session.secret,
  cookieName: 'streaming-app-session',
  // Explicit session lifetime + cookie flags (review items 13c, 22a).
  // Option names verified against the iron-session v8 docs
  // (iron-session ^8.0.1 in package.json) — not guessed:
  // - ttl is in seconds; 1209600 = 14 days, iron-session's own
  //   default, made explicit here instead of relying on it silently.
  //   maxAge is NOT set separately: iron-session derives it as
  //   ttl - 60s, so the cookie always expires before the seal does.
  // - httpOnly: true — JS (including any XSS) cannot read the cookie.
  // - sameSite: 'lax' — the cookie is withheld on cross-site POSTs,
  //   which is the CSRF defence for the state-changing APIs. There is
  //   NO separate CSRF token in this codebase (grep for csrf/CSRF in
  //   pages/, lib/, components/ is empty). A token system is a bigger
  //   change and was NOT added without a live test; SameSite + session
  //   auth is the documented mitigation for now.
  ttl: 1209600, // 14 days, in seconds
  cookieOptions: {
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    sameSite: 'lax',
  },
};

export async function getSession(
  req: NextApiRequest | GetServerSidePropsContext['req'],
  res: NextApiResponse | GetServerSidePropsContext['res']
): Promise<IronSession<SessionData>> {
  return getIronSession<SessionData>(req, res, sessionOptions);
}

// Returns the logged-in session user, or null. Works inside requireAuth
// handlers (requireAuth attaches the session to the request) and inside
// withSessionRoute handlers.
export function getSessionUser(req: NextApiRequest): SessionUser | null {
  const session = (req as any).session as IronSession<SessionData> | undefined;
  if (session?.user?.isLoggedIn) {
    return session.user;
  }
  return null;
}

export function withSessionRoute(
  handler: (req: NextApiRequest, res: NextApiResponse) => Promise<void>
) {
  return async (req: NextApiRequest, res: NextApiResponse) => {
    const session = await getSession(req, res);
    (req as any).session = session;
    return handler(req, res);
  };
}

export function withSessionSsr<
  P extends { [key: string]: unknown } = { [key: string]: unknown },
>(
  handler: (
    context: GetServerSidePropsContext,
  ) => GetServerSidePropsResult<P> | Promise<GetServerSidePropsResult<P>>,
) {
  return async (context: GetServerSidePropsContext) => {
    const session = await getSession(context.req, context.res);
    (context.req as any).session = session;
    return handler(context);
  };
}

// Legacy env-based credential check. Kept as a safety net for login: if a
// user row cannot be found but the identifier matches the env admin, the
// env hash is checked. The users table (seeded from env on first boot) is
// the primary path.
export async function validateCredentials(username: string, password: string): Promise<boolean> {
  const validUsername = config.auth.username;
  const hashedPassword = config.auth.password;
  
  if (username !== validUsername) {
    return false;
  }

  try {
    return await bcrypt.compare(password, hashedPassword);
  } catch (error) {
    console.error('Error comparing passwords:', error);
    return false;
  }
}
