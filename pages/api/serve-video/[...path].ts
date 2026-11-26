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

    // Security: Ensure the path doesn't escape the upload directory
    const resolvedPath = path.resolve(fullPath);
    const resolvedUploadDir = path.resolve(uploadDir);
    
    if (!resolvedPath.startsWith(resolvedUploadDir)) {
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

    // Support for video streaming with range requests
    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
      const chunksize = end - start + 1;
      const file = fs.createReadStream(resolvedPath, { start, end });
      
      const head = {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunksize,
        'Content-Type': 'video/mp4',
      };
      
      res.writeHead(206, head);
      file.pipe(res);
    } else {
      const head = {
        'Content-Length': fileSize,
        'Content-Type': 'video/mp4',
      };
      res.writeHead(200, head);
      fs.createReadStream(resolvedPath).pipe(res);
    }
  });
}
