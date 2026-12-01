import { NextApiRequest, NextApiResponse } from 'next';
import formidable from 'formidable';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb, logActivity } from '@/lib/database';
import { isAudioFile, isHtmlFile, MAX_FILE_SIZE } from '@/lib/storage';
import { config as appConfig } from '@/lib/config';
import { validateRtmpUrl, parseBooleanField } from '@/lib/validation';
import fs from 'fs/promises';
import path from 'path';
import { randomBytes } from 'crypto';

export const config = {
  api: {
    bodyParser: false,
  },
};

export const runtime = 'nodejs';

// Upload an overlay: one HTML file ("Browser Source", required) + one music
// file ("Media Source", optional). Files are stored under
// <overlayDir>/<random-dir>/ (data/overlay-files by default — NOT under
// public/, so an uploaded HTML file can never be served statically) and a
// row is created in `overlays`.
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
      const name = Array.isArray(fields.name) ? fields.name[0] : fields.name;
      const rtmpUrl = Array.isArray(fields.rtmpUrl) ? fields.rtmpUrl[0] : fields.rtmpUrl;
      const quality = Array.isArray(fields.quality) ? fields.quality[0] : fields.quality;
      const widthRaw = Array.isArray(fields.width) ? fields.width[0] : fields.width;
      const heightRaw = Array.isArray(fields.height) ? fields.height[0] : fields.height;
      const customCssRaw = Array.isArray(fields.customCss) ? fields.customCss[0] : fields.customCss;
      const fitToScreenRaw = Array.isArray(fields.fitToScreen) ? fields.fitToScreen[0] : fields.fitToScreen;
      const htmlFile = Array.isArray(files.html) ? files.html[0] : files.html;
      const musicFile = Array.isArray(files.music) ? files.music[0] : files.music;

      if (!name || !rtmpUrl) {
        return res.status(400).json({ error: 'Missing required fields: name and RTMP URL' });
      }

      // Browser Source Properties (OBS-like): frame size + custom CSS.
      const width = parseInt(widthRaw ?? '1920', 10);
      const height = parseInt(heightRaw ?? '1080', 10);
      if (!Number.isInteger(width) || width < 320 || width > 3840) {
        return res.status(400).json({ error: 'Width must be an integer between 320 and 3840' });
      }
      if (!Number.isInteger(height) || height < 320 || height > 3840) {
        return res.status(400).json({ error: 'Height must be an integer between 320 and 3840' });
      }
      const customCss = customCssRaw ?? '';
      if (customCss.length > 5000) {
        return res.status(400).json({ error: 'Custom CSS must be at most 5000 characters' });
      }
      // Fit to Screen (default ON when absent): scale the page to fill
      // the frame. A present-but-invalid value is a 400, not a silent
      // default — a wrong value must never silently flip the setting.
      const fitToScreen = parseBooleanField(fitToScreenRaw, true);
      if (fitToScreen === null) {
        return res.status(400).json({ error: 'fitToScreen must be a boolean' });
      }

      // C1: reject a crafted RTMP URL before it is stored.
      const urlError = validateRtmpUrl(rtmpUrl);
      if (urlError) {
        return res.status(400).json({ error: urlError });
      }

      if (!htmlFile) {
        return res.status(400).json({ error: 'No HTML file uploaded' });
      }

      if (!isHtmlFile(htmlFile.originalFilename || '')) {
        return res.status(400).json({ error: 'HTML file must end in .html or .htm' });
      }

      if (musicFile && !isAudioFile(musicFile.originalFilename || '')) {
        return res.status(400).json({ error: 'Music file must be an audio file (.mp3, .m4a, .wav, .ogg, .flac, .aac)' });
      }

      const htmlDir = randomBytes(16).toString('hex');
      const overlayDir = path.join(appConfig.storage.overlayDir, htmlDir);
      await fs.mkdir(overlayDir, { recursive: true });

      const htmlFilename = path.basename(htmlFile.originalFilename || 'index.html');
      // formidable already spooled the upload to disk: copy the temp file
      // instead of loading the whole file into RAM with fs.readFile.
      await fs.copyFile(htmlFile.filepath, path.join(overlayDir, htmlFilename));

      let musicFilename: string | null = null;
      if (musicFile) {
        musicFilename = path.basename(musicFile.originalFilename || 'music.mp3');
        await fs.copyFile(musicFile.filepath, path.join(overlayDir, musicFilename));
      }

      const db = await getDb();
      const user = getSessionUser(req)!;
      // Only two qualities exist (Dec 2026, Samat): 720p @ 30fps or
      // 1080p @ 60fps, plus 'auto' (start 720p30, step up on live stats)
      // and the middle ladder step '720p-4000k'. Anything else falls
      // back to 720p — never store an unknown value the resolver cannot
      // read (the old code coerced every non-1080p value, including
      // 'auto', silently to 720p).
      const storedQuality =
        quality === '1080p' || quality === '720p-4000k' || quality === 'auto' ? quality : '720p';
      const result = await db.run(
        `INSERT INTO overlays
          (name, html_dir, html_filename, html_original_name, music_filename, music_original_name, rtmp_url, quality, width, height, custom_css, fit_to_screen, status, user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          name,
          htmlDir,
          htmlFilename,
          htmlFile.originalFilename,
          musicFilename,
          musicFile ? musicFile.originalFilename : null,
          rtmpUrl,
          storedQuality,
          width,
          height,
          customCss,
          fitToScreen ? 1 : 0,
          'stopped',
          user.userId,
        ]
      );

      await logActivity('overlay_uploaded', `Overlay "${name}" uploaded`, user.userId);

      res.status(200).json({
        success: true,
        id: result.lastID,
        name,
        htmlDir,
        htmlFilename,
        musicFilename,
        quality: storedQuality,
        width,
        height,
        fitToScreen,
      });
    } catch (error) {
      console.error('Overlay upload error:', error);
      res.status(500).json({ error: 'Failed to upload overlay' });
    }
  });
}
