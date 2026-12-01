import { NextApiRequest, NextApiResponse } from 'next';
import fs from 'fs';
import path from 'path';
import { config as appConfig } from '@/lib/config';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { checkLimit, recordHit } from '@/lib/rateLimit';

export const config = { api: { bodyParser: false } };

const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MB — localStorage tops out ~5-10 MB

// Overlay state sync API: GET/POST the localStorage state of one overlay,
// keyed by its random 32-hex html_dir.
//
// WRITES REQUIRE LOGIN (POST goes through requireAuth, like every other
// mutating API): before this, anyone who knew the 32-hex dir — visible in
// preview URLs, page source and logs — could POST a forged state.json and
// deface the live stream. GET stays open on purpose: the server's Chromium
// (no user session) and the sandboxed overlay document (opaque origin, no
// session cookie) must be able to READ the state, and the state is the
// dashboard's own public display data — the same data already visible on
// the public stream. Do not store anything sensitive in overlay state.
//
// HOW PREVIEW EDITS REACH THE STREAM (fixed Dec 2026 — was a known
// trade-off): the injected state-sync script in overlay-serve pushes
// state changes from the sandboxed preview iframe, but that document has
// no session cookie, so a direct POST here gets 401. The script now
// hands the state to the dashboard parent page via postMessage
// ('qc-state-save', see pages/overlay/index.tsx), which POSTs with its
// session. The stream's Chromium still loads the last saved state on
// start (server-embedded state) and reloads when the 5s poll sees a
// newer server state. The other half of the fix is in overlay-serve:
// localStorage is BLOCKED in the sandboxed document (opaque origin), so
// the script installs an in-memory Storage shim seeded from the embedded
// state — without it, the embedded state could never be applied and the
// page would silently fall back to hardcoded defaults.
// What is still NOT done: a per-overlay signed token (the alternative
// fix) — the parent bridge above covers the only writer that matters
// (the preview), and the stream Chromium never edits state, so no token
// system is needed. Do not re-open POST to restore direct pushes.
//
// POST is also rate-limited per dir + user (120/min) and the body is
// capped at 10 MB (MAX_BODY_BYTES) — that cap is the per-dir state quota:
// the stored state.json can never exceed one 10 MB snapshot.
//
// CORS is wide open (*): the sandboxed document fetches this from an
// opaque origin, so a same-origin fetch is cross-origin for it. POSTs use
// Content-Type text/plain so they stay CORS-simple (no preflight).
function cors(res: NextApiResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function stateFilePath(dir: string): string | null {
  if (!/^[a-f0-9]{32}$/.test(dir)) return null;
  const base = path.resolve(appConfig.storage.overlayDir);
  const file = path.resolve(base, dir, 'state.json');
  if (!file.startsWith(base + path.sep)) return null;
  return file;
}

function readRawBody(req: NextApiRequest): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  cors(res);
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  const { dir } = req.query;
  if (typeof dir !== 'string') {
    res.status(400).json({ error: 'Invalid dir' });
    return;
  }
  const file = stateFilePath(dir);
  if (!file) {
    res.status(400).json({ error: 'Invalid dir' });
    return;
  }

  if (req.method === 'GET') {
    try {
      if (!fs.existsSync(file)) {
        return res.status(200).json({ updatedAt: 0, clientId: '', state: {} });
      }
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (!parsed || typeof parsed.state !== 'object' || !parsed.state) {
        return res.status(200).json({ updatedAt: 0, clientId: '', state: {} });
      }
      return res.status(200).json({
        updatedAt: parsed.updatedAt || 0,
        clientId: parsed.clientId || '',
        state: parsed.state,
      });
    } catch (e) {
      return res.status(200).json({ updatedAt: 0, clientId: '', state: {} });
    }
  }

  if (req.method === 'POST') {
    // Writes require a logged-in user (see header comment for the
    // trade-off this makes with the sandboxed/Chromium state-sync push).
    return requireAuth(req, res, async (req, res) => {
      const user = getSessionUser(req);
      const limit = checkLimit(`overlay-state:${dir}:${user?.userId ?? 'anon'}`, 120, 60 * 1000);
      if (!limit.allowed) {
        return res.status(429).json({ error: 'Too many state updates. Try again later.' });
      }
      recordHit(`overlay-state:${dir}:${user?.userId ?? 'anon'}`, 60 * 1000);
      try {
      const raw = await readRawBody(req);
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.state !== 'object' || !parsed.state || typeof parsed.clientId !== 'string') {
        return res.status(400).json({ error: 'Invalid body' });
      }
      const updatedAt = Date.now();
      const toSave = { updatedAt, clientId: parsed.clientId, state: parsed.state };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(toSave), 'utf-8');
      return res.status(200).json({ ok: true, updatedAt });
    } catch (e) {
      return res.status(400).json({ error: 'Invalid body' });
    }
    });
  }

  res.setHeader('Allow', 'GET, POST, OPTIONS');
  return res.status(405).json({ error: 'Method not allowed' });
}
