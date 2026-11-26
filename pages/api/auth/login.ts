import { NextApiRequest, NextApiResponse } from 'next';
import bcrypt from 'bcryptjs';
import { getSession, validateCredentials } from '@/lib/auth';
import { getDb, logActivity } from '@/lib/database';
import { config } from '@/lib/config';

async function startSession(req: NextApiRequest, res: NextApiResponse, user: any) {
  const session = await getSession(req, res);
  session.user = {
    isLoggedIn: true,
    userId: user.id,
    email: user.email,
    name: user.name || user.email,
    role: user.role || 'user',
  };
  await session.save();
  const db = await getDb();
  await db.run('UPDATE users SET last_login_at = CURRENT_TIMESTAMP WHERE id = ?', [user.id]);
  await logActivity('login_success', `User ${user.email} logged in`, user.id);
}

export default async function loginRoute(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Accept both `email` (new) and `username` (legacy clients) as the identifier.
  const email = (req.body.email ?? req.body.username) as string | undefined;
  const { password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  const db = await getDb();

  // 1. Break-glass FIRST: env admin credentials always work, so the server
  // owner can recover if the admin's DB password is forgotten. The env
  // values are server-side secrets, so this does not weaken security.
  // It does NOT bypass a block: if the admin row exists and is blocked,
  // the block still applies (another admin can unblock them).
  if (email === config.auth.username && (await validateCredentials(email, password))) {
    await db.run(
      'INSERT OR IGNORE INTO users (email, password_hash, name, role) VALUES (?, ?, ?, ?)',
      [config.auth.username, config.auth.password, 'Admin', 'admin']
    );
    const admin = await db.get('SELECT * FROM users WHERE email = ?', [config.auth.username]);
    if (!admin) {
      return res.status(500).json({ error: 'Could not load admin account' });
    }
    if (admin.status && admin.status !== 'active') {
      return res.status(401).json({ error: 'Account is blocked' });
    }
    await startSession(req, res, admin);
    return res.status(200).json({ success: true });
  }

  // 2. Normal path: look the user up in the users table.
  const user = await db.get('SELECT * FROM users WHERE email = ?', [email]);

  if (!user) {
    await logActivity('login_failed', `Failed login attempt for email: ${email}`);
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  if (user.status && user.status !== 'active') {
    await logActivity('login_failed', `Blocked account login attempt: ${email}`, user.id);
    return res.status(401).json({ error: 'Account is blocked' });
  }

  const isValid = await bcrypt.compare(password, user.password_hash);
  if (!isValid) {
    await logActivity('login_failed', `Failed login attempt for email: ${email}`, user.id);
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  await startSession(req, res, user);
  return res.status(200).json({ success: true });
}
