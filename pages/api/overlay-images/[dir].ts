import { NextApiRequest, NextApiResponse } from 'next';
import fs from 'fs';
import path from 'path';
import { config as appConfig } from '@/lib/config';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { checkLimit, recordHit } from '@/lib/rateLimit';

export const config = { api: { bodyParser: false } };

const MAX_BODY_BYTES = 14 * 1024 * 1024; // 14 MB — the body carries a
// BASE64 image, which is ~4/3 the binary size: a 10 MB image is ~13.3 MB
// on the wire. The old 10 MB cap rejected any image over ~7.5 MB before
// the MAX_IMAGE_BYTES check below could ever run, so the documented
// "10 MB per image" was really ~7.5 MB. 14 MB lets a true 10 MB image
// through; the binary check below still enforces the 10 MB limit.
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES_PER_DIR = 100; // per-dir image count quota (disk-fill guard)
const MAX_DIR_BYTES = 100 * 1024 * 1024; // per-dir total image bytes quota

// Server-side image storage for overlays (V639 dashboard).
//
// Problem it solves: card/extra images were stored as base64 data URLs in
// the browser's localStorage (5 MB quota) — uploads failed with
// "Storage full". IndexedDB (V638) fixed the preview browser but does NOT
// sync to the live stream: the state-sync only copies localStorage, so the
// stream's Chromium never gets the IndexedDB blobs and the images never
// show on YouTube. Storing the image as a file on the server fixes both:
// the preview and the stream load the same URL, and there is no browser
// storage limit at all.
//
// How it works: the dashboard POSTs { action: 'upload', key, dataUrl } and
// gets back { ok, url } — a /api/overlay-serve/<dir>/images/<key>.<ext>
// URL that both browsers load. The registry (localStorage) holds only that
// short URL, which syncs fine through overlay-state. Delete removes the
// file. If the dashboard is used standalone (no /api/overlay-serve/ path)
// it falls back to IndexedDB instead.
//
// Security: WRITES (upload/delete, POST) require a logged-in user via
// requireAuth — before this, anyone who knew the 32-hex dir could upload
// unlimited images or delete the overlay's images. GET (listing) stays
// open on purpose: the sandboxed overlay document (opaque origin, no
// session) and the server's Chromium (no session) must be able to list
// images, and the images are the dashboard's own public display data.
// Writes keep working from the dashboard because its parent page
// (top-level, has the session cookie) proxies the sandboxed iframe's
// requests via postMessage (see pages/overlay/index.tsx); direct POSTs
// from the sandboxed document / stream Chromium now get 401.
// Hardening: dir is 32-hex + path containment; key is a strict allowlist
// (no path separators); only JPEG/PNG/WebP/GIF data URLs are accepted
// (never SVG/HTML — no script execution); 10 MB per image, 100 images /
// 100 MB per dir, 60 writes/min per dir + user. Served files go through
// overlay-serve, which sets CSP `sandbox allow-scripts` (opaque origin)
// and nosniff.
function cors(res: NextApiResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

function imagesDir(dir: string): string | null {
  if (!/^[a-f0-9]{32}$/.test(dir)) return null;
  const base = path.resolve(appConfig.storage.overlayDir);
  const d = path.resolve(base, dir, 'images');
  if (!d.startsWith(base + path.sep)) return null;
  return d;
}

function safeKey(key: string): string | null {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(key)) return null;
  return key;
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
  console.log('[overlay-images] ' + req.method + ' dir=' + String(req.query.dir || '') + ' ua=' + String(req.headers['user-agent'] || '').slice(0, 60));
  // GET stays open (see header comment): the sandboxed overlay document
  // and the stream's Chromium list images without a session.
  // V641: GET lists the stored images for a dir, so the dashboard can
  // discover server images without a localStorage registry (localStorage
  // is blocked inside the sandboxed preview iframe, so the registry save
  // fails there even when the upload itself succeeded).
  if (req.method === 'GET') {
    const { dir } = req.query;
    if (typeof dir !== 'string') {
      return res.status(400).json({ error: 'Invalid dir' });
    }
    const imgDir = imagesDir(dir);
    if (!imgDir) {
      return res.status(400).json({ error: 'Invalid dir' });
    }
    let files: string[] = [];
    try {
      if (fs.existsSync(imgDir)) {
        files = fs.readdirSync(imgDir).filter((f) => /\.(jpe?g|png|webp|gif)$/i.test(f)).sort();
      }
    } catch (e) {}
    return res.status(200).json({ ok: true, files });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, GET, OPTIONS');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  // Writes (upload/delete) require a logged-in user — see header comment.
  // The dashboard parent page (top-level, has the session cookie) proxies
  // the sandboxed iframe's upload/delete requests via postMessage, so
  // dashboard uploads keep working; direct calls from the sandboxed
  // document or the stream's Chromium (no session) now get 401.
  return requireAuth(req, res, async (req, res) => {
    const user = getSessionUser(req);
    const dirParam = typeof req.query.dir === 'string' ? req.query.dir : '';
    const writeKey = `overlay-images:${dirParam}:${user?.userId ?? 'anon'}`;
    const writeLimit = checkLimit(writeKey, 60, 60 * 1000);
    if (!writeLimit.allowed) {
      return res.status(429).json({ error: 'Too many image changes. Try again later.' });
    }
    recordHit(writeKey, 60 * 1000);
  const { dir } = req.query;
  if (typeof dir !== 'string') {
    console.log('[overlay-images] reject: Invalid dir');
    return res.status(400).json({ error: 'Invalid dir' });
  }
  const imgDir = imagesDir(dir);
  if (!imgDir) {
    console.log('[overlay-images] reject: Invalid dir');
    return res.status(400).json({ error: 'Invalid dir' });
  }

  let parsed: { action?: unknown; key?: unknown; dataUrl?: unknown };
  try {
    const raw = await readRawBody(req);
    parsed = JSON.parse(raw);
  } catch (e) {
    console.log('[overlay-images] reject: Invalid body');
    return res.status(400).json({ error: 'Invalid body' });
  }
  if (!parsed || typeof parsed !== 'object') {
    console.log('[overlay-images] reject: Invalid body');
    return res.status(400).json({ error: 'Invalid body' });
  }

  if (parsed.action === 'delete') {
    const key = typeof parsed.key === 'string' ? safeKey(parsed.key) : null;
    if (!key) {
      return res.status(400).json({ error: 'Invalid key' });
    }
    let deleted = false;
    for (const ext of Object.values(MIME_TO_EXT)) {
      const file = path.join(imgDir, key + ext);
      try {
        if (fs.existsSync(file)) {
          fs.unlinkSync(file);
          deleted = true;
        }
      } catch (e) {}
    }
    return res.status(200).json({ ok: true, deleted });
  }

  if (parsed.action === 'upload') {
    const key = typeof parsed.key === 'string' ? safeKey(parsed.key) : null;
    const dataUrl = typeof parsed.dataUrl === 'string' ? parsed.dataUrl : '';
    if (!key || !dataUrl) {
      console.log('[overlay-images] reject: Invalid body');
    return res.status(400).json({ error: 'Invalid body' });
    }
    const m = dataUrl.match(/^data:(image\/(jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
    if (!m) {
      console.log('[overlay-images] reject: bad dataUrl');
    return res.status(400).json({ error: 'Only JPEG/PNG/WebP/GIF data URLs are accepted' });
    }
    const mime = m[1];
    const ext = MIME_TO_EXT[mime];
    if (!ext) {
      return res.status(400).json({ error: 'Unsupported image type' });
    }
    const buf = Buffer.from(m[3], 'base64');
    if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) {
      return res.status(400).json({ error: 'Image too large or empty' });
    }
    try {
      // Per-dir quota (disk-fill guard): at most MAX_IMAGES_PER_DIR
      // images / MAX_DIR_BYTES total per overlay dir. Reads (GET) and the
      // stream renderer are unaffected — only uploads are refused.
      let existingCount = 0;
      let existingBytes = 0;
      if (fs.existsSync(imgDir)) {
        for (const f of fs.readdirSync(imgDir)) {
          if (!/\.(jpe?g|png|webp|gif)$/i.test(f)) continue;
          // A re-upload of the same key replaces its file, it does not
          // grow the dir — do not count this key's existing file(s).
          if (f.startsWith(key + '.')) continue;
          existingCount += 1;
          try { existingBytes += fs.statSync(path.join(imgDir, f)).size; } catch (e) {}
        }
      }
      if (existingCount >= MAX_IMAGES_PER_DIR) {
        return res.status(429).json({ error: 'Too many images in this overlay (max 100)' });
      }
      if (existingBytes + buf.length > MAX_DIR_BYTES) {
        return res.status(413).json({ error: 'Overlay image storage full (max 100 MB)' });
      }
      fs.mkdirSync(imgDir, { recursive: true });
      const file = path.join(imgDir, key + ext);
      // A re-upload in a different format leaves a stale file behind;
      // remove any other-extension file for the same key first.
      for (const e of Object.values(MIME_TO_EXT)) {
        const other = path.join(imgDir, key + e);
        if (other !== file && fs.existsSync(other)) {
          try { fs.unlinkSync(other); } catch (err) {}
        }
      }
      fs.writeFileSync(file, buf);
      const url = `/api/overlay-serve/${dir}/images/${key}${ext}`;
      console.log('[overlay-images] saved: ' + key + ext + ' -> ' + url);
      return res.status(200).json({ ok: true, url });
    } catch (e) {
      return res.status(500).json({ error: 'Could not save image' });
    }
  }

  console.log('[overlay-images] reject: Invalid action');
    return res.status(400).json({ error: 'Invalid action' });
  });
}
