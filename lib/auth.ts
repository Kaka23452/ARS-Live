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
}

export interface SessionData {
  user?: SessionUser;
}

export const sessionOptions: SessionOptions = {
  password: config.session.secret,
  cookieName: 'streaming-app-session',
  cookieOptions: {
    secure: process.env.NODE_ENV === 'production',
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
