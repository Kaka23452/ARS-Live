import { NextApiRequest, NextApiResponse } from 'next';
import bcrypt from 'bcryptjs';
import { getSession } from '@/lib/auth';
import { getDb, logActivity } from '@/lib/database';
import { config } from '@/lib/config';
import { checkLimit, recordHit, getClientIp } from '@/lib/rateLimit';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Signup gate + rate limit (in-memory, per process — see lib/rateLimit.ts):
// 5 signup attempts per hour per IP, so one client cannot mass-create
// accounts. The gate is config.auth.signupEnabled (SIGNUP_ENABLED env,
// default true = current open-signup behaviour). Set SIGNUP_ENABLED=false
// in .env.local to close public signup; login — including the break-glass
// env-admin login — is NOT affected by this flag.
// No CAPTCHA / email verification here (out of scope for this fix).
const SIGNUP_IP_LIMIT = 5;
const SIGNUP_WINDOW_MS = 60 * 60 * 1000;

// Open signup: anyone with the link can register an account (role 'user').
// No email verification, no password reset — see MULTIUSER.md. Restrict this
// later (e.g. admin-only invites) if the open signup becomes a problem.
export default async function signupRoute(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Signup gate: closed when SIGNUP_ENABLED=false (see lib/config.ts).
  // Default is open, so existing behaviour is preserved unless the
  // owner turns it off. This never blocks login.
  if (!config.auth.signupEnabled) {
    return res.status(403).json({ error: 'Signup is disabled on this server' });
  }

  const ip = getClientIp(req);
  const limit = checkLimit(`signup:ip:${ip}`, SIGNUP_IP_LIMIT, SIGNUP_WINDOW_MS);
  if (!limit.allowed) {
    res.setHeader('Retry-After', String(limit.retryAfterSeconds));
    return res.status(429).json({ error: 'Too many signup attempts. Try again later.' });
  }
  recordHit(`signup:ip:${ip}`, SIGNUP_WINDOW_MS);

  const { name, email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  const cleanEmail = String(email).trim().toLowerCase();
  const cleanName = typeof name === 'string' ? name.trim() : '';

  if (!EMAIL_RE.test(cleanEmail)) {
    return res.status(400).json({ error: 'Please enter a valid email address' });
  }

  if (String(password).length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  const db = await getDb();

  const existing = await db.get('SELECT id FROM users WHERE email = ?', [cleanEmail]);
  if (existing) {
    return res.status(409).json({ error: 'An account with this email already exists' });
  }

  const passwordHash = await bcrypt.hash(String(password), 10);

  const result = await db.run(
    'INSERT INTO users (email, password_hash, name, role) VALUES (?, ?, ?, ?)',
    [cleanEmail, passwordHash, cleanName || cleanEmail, 'user']
  );

  // Re-fetch the row for a typed id (sqlite's lastID is number|undefined).
  const created = await db.get('SELECT * FROM users WHERE email = ?', [cleanEmail]);
  if (!created) {
    return res.status(500).json({ error: 'Could not create account' });
  }

  const session = await getSession(req, res);
  session.user = {
    isLoggedIn: true,
    userId: created.id,
    email: cleanEmail,
    name: cleanName || cleanEmail,
    role: 'user',
  };

  await session.save();
  await logActivity('signup', `User ${cleanEmail} signed up`, created.id);

  res.status(200).json({ success: true });
}
