import { NextApiRequest, NextApiResponse } from 'next';
import bcrypt from 'bcryptjs';
import { getSession, validateCredentials } from '@/lib/auth';
import { getDb, logActivity } from '@/lib/database';
import { config } from '@/lib/config';
import { checkLimit, recordHit, resetLimit, getClientIp } from '@/lib/rateLimit';

// Brute-force guard (in-memory, per process — see lib/rateLimit.ts):
// 20 failed logins per 15 min per IP, plus 5 failed logins per 15 min
// per account (email). Only failures count towards the per-account limit
// and a success clears it, so a few typos do not lock a legit user out.
// The break-glass env-admin login is checked BEFORE the per-account
// limit, so the owner can always recover (it is still covered by the
// per-IP limit). X-Forwarded-For is trusted here because this app sits
// behind a single proxy/tunnel — if it is ever exposed directly, an
// attacker can spoof XFF and dodge the per-IP limit; the per-account
// limit still applies.
const LOGIN_IP_LIMIT = 20;
const LOGIN_ACCOUNT_LIMIT = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

async function startSession(req: NextApiRequest, res: NextApiResponse, user: any) {
  const session = await getSession(req, res);
  session.user = {
    isLoggedIn: true,
    userId: user.id,
    email: user.email,
    name: user.name || user.email,
    role: user.role || 'user',
    // DB users.session_version at login time — requireAuth /
    // checkSsrAuth compare it on every request, so a later admin
    // password reset kills this session (review item 13b). `?? 0`
    // covers rows from before the column existed.
    sessionVersion: user.session_version ?? 0,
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

  const identifier = String(email).trim().toLowerCase();
  const ip = getClientIp(req);
  const ipLimit = checkLimit(`login:ip:${ip}`, LOGIN_IP_LIMIT, LOGIN_WINDOW_MS);
  if (!ipLimit.allowed) {
    res.setHeader('Retry-After', String(ipLimit.retryAfterSeconds));
    return res.status(429).json({ error: 'Too many login attempts. Try again later.' });
  }

  const db = await getDb();

  // 1. Break-glass FIRST: env admin credentials always work, so the server
  // owner can recover if the admin's DB password is forgotten. The env
  // values are server-side secrets, so this does not weaken security.
  // It does NOT bypass a block: if the admin row exists and is blocked,
  // the block still applies (another admin can unblock them).
  // It is also exempt from the per-account lockout above (but NOT from
  // the per-IP limit), so a brute-force lockout can never lock the
  // owner out of their own server.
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
      // P1-4: same generic message as a wrong password — a distinct
      // 'Account is blocked' reply would confirm the account exists
      // and is blocked. Status stays 401; the block itself is unchanged.
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    // Break-glass/DB password sync (review item 13a): the env password
    // is the live credential that just validated, so sync the DB row to
    // the current env hash (config.auth.password is the bcrypt hash from
    // AUTH_PASSWORD — see lib/config.ts). Without this, rotating
    // AUTH_PASSWORD left the old DB hash valid forever: two diverging
    // permanent passwords, neither rotation revoking the other.
    // Scoped to this one admin row only (email = env username); the
    // UPDATE runs after the blocked check, so a blocked admin's hash
    // is never synced on a refused login.
    await db.run(
      'UPDATE users SET password_hash = ? WHERE id = ? AND email = ?',
      [config.auth.password, admin.id, config.auth.username]
    );
    resetLimit(`login:account:${identifier}`);
    await startSession(req, res, admin);
    return res.status(200).json({ success: true });
  }

  // Per-account lockout (DB path only — see the comment at the top).
  const accountLimit = checkLimit(`login:account:${identifier}`, LOGIN_ACCOUNT_LIMIT, LOGIN_WINDOW_MS);
  if (!accountLimit.allowed) {
    res.setHeader('Retry-After', String(accountLimit.retryAfterSeconds));
    return res.status(429).json({ error: 'Too many login attempts. Try again later.' });
  }

  // 2. Normal path: look the user up in the users table.
  const user = await db.get('SELECT * FROM users WHERE email = ?', [email]);

  if (!user) {
    recordHit(`login:ip:${ip}`, LOGIN_WINDOW_MS);
    recordHit(`login:account:${identifier}`, LOGIN_WINDOW_MS);
    await logActivity('login_failed', `Failed login attempt for email: ${email}`);
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  if (user.status && user.status !== 'active') {
    // P1-4: generic message (see the env-admin branch above) — the
    // server log still records that this was a blocked account, but
    // the client only ever sees 'Invalid credentials'.
    await logActivity('login_failed', `Blocked account login attempt: ${email}`, user.id);
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const isValid = await bcrypt.compare(password, user.password_hash);
  if (!isValid) {
    recordHit(`login:ip:${ip}`, LOGIN_WINDOW_MS);
    recordHit(`login:account:${identifier}`, LOGIN_WINDOW_MS);
    await logActivity('login_failed', `Failed login attempt for email: ${email}`, user.id);
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  resetLimit(`login:account:${identifier}`);
  await startSession(req, res, user);
  return res.status(200).json({ success: true });
}
