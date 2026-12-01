import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs/promises';
import { config } from './config';

export async function generateThumbnail(videoPath: string, thumbnailName: string): Promise<string> {
  const thumbnailDir = path.join(config.storage.uploadDir, 'thumbnails');
  
  // Ensure thumbnail directory exists
  try {
    await fs.mkdir(thumbnailDir, { recursive: true });
  } catch (error) {
    console.error('Error creating thumbnail directory:', error);
  }

  const thumbnailPath = path.join(thumbnailDir, thumbnailName);

  // Check if thumbnail already exists
  try {
    await fs.access(thumbnailPath);
    return thumbnailPath;
  } catch {
    // Thumbnail doesn't exist, generate it
  }

  // Try to find ffmpeg in common locations (async probe — the old
  // require('fs').existsSync is gone; this module already imports
  // fs/promises, so no sync fs call remains here).
  let ffmpegPath = 'ffmpeg';
  const possiblePaths = [
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
    path.join(process.cwd(), 'ffmpeg', 'bin', 'ffmpeg.exe'),
    path.join(process.cwd(), 'ffmpeg', 'ffmpeg.exe'),
  ];

  for (const p of possiblePaths) {
    try {
      await fs.access(p);
      ffmpegPath = p;
      break;
    } catch {
      // Not there, try the next candidate.
    }
  }

  return new Promise((resolve, reject) => {
    // `-ss` BEFORE `-i` is a fast keyframe seek (input seeking); after
    // `-i` it decodes up to the timestamp (slow accurate seek). A 1s
    // thumbnail does not need frame-accurate seeking.
    const args = [
      '-ss', '00:00:01.000', // Take thumbnail at 1 second
      '-i', videoPath,
      '-vframes', '1',
      '-vf', 'scale=640:360',
      '-y', // Overwrite output files
      thumbnailPath
    ];

    // Timeout + kill: a hung ffmpeg (corrupt input) used to hang the
    // upload request forever. After 30s Node kills it with SIGKILL
    // (unkillable-proof: SIGTERM can be ignored by a stuck ffmpeg) and
    // 'close' below fires with code null / signal SIGKILL and rejects.
    const ffmpeg = spawn(ffmpegPath, args, { timeout: 30_000, killSignal: 'SIGKILL' });

    ffmpeg.on('error', (error) => {
      console.error('FFmpeg error:', error);
      reject(error);
    });

    ffmpeg.on('close', (code, signal) => {
      if (code === 0) {
        resolve(thumbnailPath);
      } else {
        reject(new Error(`FFmpeg exited with code ${code}${signal ? ` (signal ${signal})` : ''}`));
      }
    });

    ffmpeg.stderr.on('data', (data) => {
      console.log('FFmpeg:', data.toString());
    });
  });
}