import { NextApiRequest, NextApiResponse } from 'next';
import formidable from 'formidable';
import { spawn } from 'child_process';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb, logActivity } from '@/lib/database';
import { saveUploadedFile, generateFileName, isVideoFile, MAX_FILE_SIZE } from '@/lib/storage';
import { generateThumbnail } from '@/lib/thumbnail';

export const config = {
  api: {
    bodyParser: false,
  },
};

export const runtime = 'nodejs';

// Probe a video's duration in whole seconds with ffprobe (same spawn
// pattern as lib/thumbnail.ts's ffmpeg call, argv-only, no shell).
// Returns null on ANY failure — ffprobe missing, timeout, unparseable
// output — so a probe problem never fails the upload; the videos.duration
// column just stays NULL for that row, as it did for every video before
// this was added.
const FFPROBE_TIMEOUT_MS = 15000;

async function probeDurationSeconds(videoPath: string): Promise<number | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: number | null) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }
    };

    let ffprobe;
    try {
      ffprobe = spawn('ffprobe', [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_format',
        videoPath,
      ]);
    } catch {
      done(null);
      return;
    }

    let stdout = '';
    ffprobe.stdout.on('data', (data: Buffer) => {
      // Cap the buffer: ffprobe -show_format output is tiny, but never
      // let a pathological file grow it unbounded.
      if (stdout.length < 1024 * 1024) stdout += data.toString();
    });
    ffprobe.stderr.on('data', () => {
      // -v quiet keeps this empty; drain it so the pipe can't block.
    });
    ffprobe.on('error', () => done(null));
    ffprobe.on('close', () => {
      try {
        const parsed = JSON.parse(stdout);
        const raw = parsed?.format?.duration;
        const seconds = typeof raw === 'string' ? parseFloat(raw) : Number(raw);
        done(Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds) : null);
      } catch {
        done(null);
      }
    });

    const timer = setTimeout(() => {
      try {
        ffprobe.kill('SIGKILL');
      } catch {
        // Already exited — the close handler settles the promise.
      }
      done(null);
    }, FFPROBE_TIMEOUT_MS);
  });
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const form = formidable({
    maxFileSize: MAX_FILE_SIZE,
  });

  try {
    const [fields, files] = await form.parse(req);
    const file = Array.isArray(files.file) ? files.file[0] : files.file;

    if (!file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    if (!isVideoFile(file.originalFilename || '')) {
      return res.status(400).json({ error: 'Invalid file type. Only video files are allowed.' });
    }

    const filename = generateFileName(file.originalFilename || 'video.mp4');
    // formidable already spooled the upload to disk: copy the temp file
    // instead of loading the whole file into RAM with fs.readFile.
    const filePath = await saveUploadedFile(file.filepath, filename);

    // Generate thumbnail
    let thumbnailPath = null;
    try {
      const thumbnailName = filename.replace(/\.[^/.]+$/, '') + '_thumb.jpg';
      thumbnailPath = await generateThumbnail(filePath, thumbnailName);
    } catch (error) {
      console.error('Failed to generate thumbnail:', error);
      // Continue without thumbnail
    }

    // Probe duration (ffprobe). Failure is non-fatal: duration stays
    // NULL and the upload still succeeds — see probeDurationSeconds.
    let duration: number | null = null;
    try {
      duration = await probeDurationSeconds(filePath);
    } catch (error) {
      console.error('Failed to probe video duration:', error);
    }

    const db = await getDb();
    const user = getSessionUser(req)!;
    const result = await db.run(
      'INSERT INTO videos (filename, original_name, file_path, thumbnail_path, duration, file_size, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [filename, file.originalFilename, filePath, thumbnailPath, duration, file.size, user.userId]
    );

    await logActivity('video_uploaded', `Video "${file.originalFilename}" uploaded`, user.userId);

    res.status(200).json({
      id: result.lastID,
      filename,
      originalName: file.originalFilename,
      fileSize: file.size,
      duration,
    });
  } catch (error) {
    console.error('Upload error:', error);
    res.status(500).json({ error: 'Failed to upload file' });
  }
  });
}