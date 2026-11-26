import { NextApiRequest, NextApiResponse } from 'next';
import fs from 'fs';
import path from 'path';
import { config as appConfig } from '@/lib/config';

export const config = { api: { bodyParser: false } };

const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MB — localStorage tops out ~5-10 MB

// Overlay state sync API: GET/POST the localStorage state of one overlay,
// keyed by its random 32-hex html_dir.
//
// This route has no login check on purpose, the same as overlay-serve:
// the sandboxed overlay document (opaque origin, no session) must be able
// to read and write it, and the server's Chromium has no user session
// either. The 32-hex dir is unguessable, and the state is the dashboard's
// own public display data (pets, timers, settings, images) — the same data
// already visible on the public stream. Do not store anything sensitive
// in overlay localStorage.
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
  }

  res.setHeader('Allow', 'GET, POST, OPTIONS');
  return res.status(405).json({ error: 'Method not allowed' });
}
