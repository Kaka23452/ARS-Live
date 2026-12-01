import { NextApiRequest, NextApiResponse } from 'next';
import fs from 'fs';
import path from 'path';
import { config } from '@/lib/config';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb } from '@/lib/database';

// Serves video files tracked in the videos table. Only the owner of a video
// may stream it: the file is looked up by its (unique, random) filename and
// the row's user_id must match the logged-in user, otherwise 404.
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    const { path: filePath } = req.query;
    
    if (!filePath || typeof filePath !== 'object') {
      return res.status(400).json({ error: 'Invalid file path' });
    }

    const filename = filePath.join('/');
    const uploadDir = config.storage.uploadDir;
    const fullPath = path.join(uploadDir, filename);

    // Security: Ensure the path doesn't escape the upload directory.
    // The trailing path.sep matters: a bare startsWith also matches a
    // sibling directory (e.g. public/uploads-evil). The == case stays
    // allowed — the path IS the base directory itself, so it is inside.
    const resolvedPath = path.resolve(fullPath);
    const resolvedUploadDir = path.resolve(uploadDir);

    if (resolvedPath !== resolvedUploadDir && !resolvedPath.startsWith(resolvedUploadDir + path.sep)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Ownership check: the requested file must be a video owned by this user.
    const user = getSessionUser(req)!;
    const db = await getDb();
    const video = await db.get(
      'SELECT user_id FROM videos WHERE filename = ?',
      [path.basename(filename)]
    );
    if (!video || video.user_id !== user.userId) {
      return res.status(404).json({ error: 'File not found' });
    }

    // Check if file exists
    if (!fs.existsSync(resolvedPath)) {
      return res.status(404).json({ error: 'File not found' });
    }

    const stat = fs.statSync(resolvedPath);
    const fileSize = stat.size;
    const range = req.headers.range;

    // Content-Type from the file extension, not hardcoded video/mp4:
    // uploads may be .webm/.mkv/.mov/.avi too (isVideoFile() in
    // lib/storage.ts allows all five) and browsers may refuse to play
    // a mismatched type. Unknown extension falls back to video/mp4.
    const VIDEO_MIME_TYPES: Record<string, string> = {
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
      '.mkv': 'video/x-matroska',
      '.mov': 'video/quicktime',
      '.avi': 'video/x-msvideo',
    };
    const contentType =
      VIDEO_MIME_TYPES[path.extname(resolvedPath).toLowerCase()] || 'video/mp4';

    // Support for video streaming with range requests
    if (range) {
      // Strict single-range form only: "bytes=<start>-<end?>". Anything
      // else (multi-range, suffix range, garbage) is a 416, never a
      // guessed parse — the old parseInt on unchecked parts turned NaN /
      // negative / out-of-range values into bogus Content-Range and
      // negative Content-Length headers.
      const match = /^bytes=(\d+)-(\d*)$/.exec(range.trim());
      if (!match) {
        res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
        res.end();
        return;
      }
      const start = parseInt(match[1], 10);
      let end = match[2] ? parseInt(match[2], 10) : fileSize - 1;
      // Clamp an end past EOF (RFC 9110); a start at/past EOF, or an
      // end before the start, is unsatisfiable -> 416.
      if (end >= fileSize) end = fileSize - 1;
      if (start >= fileSize || end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
        res.end();
        return;
      }
      const chunksize = end - start + 1;
      const file = fs.createReadStream(resolvedPath, { start, end });

      const head = {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunksize,
        'Content-Type': contentType,
      };

      res.writeHead(206, head);
      file.pipe(res);
    } else {
      const head = {
        'Content-Length': fileSize,
        'Content-Type': contentType,
      };
      res.writeHead(200, head);
      fs.createReadStream(resolvedPath).pipe(res);
    }
  });
}
