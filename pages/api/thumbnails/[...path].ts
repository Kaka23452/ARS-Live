import { NextApiRequest, NextApiResponse } from 'next';
import fs from 'fs';
import path from 'path';
import { config } from '@/lib/config';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb } from '@/lib/database';

// Serves video thumbnails. Only the owner of the video may fetch its
// thumbnail: the thumbnail filename is <video-basename>_thumb.jpg, so the
// owning video row is looked up by that basename and its user_id must match
// the logged-in user, otherwise 404.
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    const { path: filePath } = req.query;
    
    if (!filePath || typeof filePath !== 'object') {
      return res.status(400).json({ error: 'Invalid file path' });
    }

    const filename = filePath.join('/');
    const thumbnailDir = path.join(config.storage.uploadDir, 'thumbnails');
    const fullPath = path.join(thumbnailDir, filename);

    // Security: Ensure the path doesn't escape the thumbnail directory.
    // The trailing path.sep matters: a bare startsWith also matches a
    // sibling directory (e.g. thumbnails-evil). The == case stays
    // allowed — the path IS the base directory itself, so it is inside.
    const resolvedPath = path.resolve(fullPath);
    const resolvedThumbnailDir = path.resolve(thumbnailDir);

    if (resolvedPath !== resolvedThumbnailDir && !resolvedPath.startsWith(resolvedThumbnailDir + path.sep)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Ownership check: find the video this thumbnail belongs to.
    // Exact match on the reconstructed video filename — the old
    // `WHERE filename LIKE '<base>.%'` let LIKE wildcards (% / _) in a
    // crafted basename match another video's row. The extension is one
    // of the isVideoFile() allowlist (lib/storage.ts), so try each.
    const user = getSessionUser(req)!;
    const base = path.basename(filename).replace(/_thumb\.jpg$/i, '');
    const db = await getDb();
    const video = await db.get(
      'SELECT user_id FROM videos WHERE filename IN (?, ?, ?, ?, ?)',
      ['.mp4', '.avi', '.mov', '.mkv', '.webm'].map((ext) => `${base}${ext}`)
    );
    if (!video || video.user_id !== user.userId) {
      return res.status(404).json({ error: 'File not found' });
    }

    // Check if file exists
    if (!fs.existsSync(resolvedPath)) {
      // Return a default thumbnail
      res.setHeader('Content-Type', 'image/svg+xml');
      res.status(200).send(`
        <svg width="640" height="360" xmlns="http://www.w3.org/2000/svg">
          <rect width="640" height="360" fill="#262626"/>
          <path d="M320 140 L380 180 L320 220 Z" fill="#666"/>
        </svg>
      `);
      return;
    }

    const stat = fs.statSync(resolvedPath);
    const fileSize = stat.size;
    
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Length', fileSize);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    
    fs.createReadStream(resolvedPath).pipe(res);
  });
}
