import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb, logActivity } from '@/lib/database';
import { startOverlay, isOverlayRunning, isOverlayStackAlive, getActiveOverlays, buildOverlayOptions } from '@/lib/overlay';
import { getActiveStreams } from '@/lib/ffmpeg';
import { getMaxConcurrentStreams } from '@/lib/concurrency';
import { withLiveStreamsLock } from '@/lib/mutex';
import { parseBooleanField } from '@/lib/validation';
import { config as appConfig } from '@/lib/config';
import path from 'path';
import fs from 'fs';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const { overlayId, width, height, customCss, fitToScreen } = req.body;

    if (!overlayId) {
      return res.status(400).json({ error: 'Missing overlay ID' });
    }

    try {
      const user = getSessionUser(req)!;
      const db = await getDb();
      const overlay = await db.get('SELECT * FROM overlays WHERE id = ? AND user_id = ?', [overlayId, user.userId]);

      if (!overlay) {
        return res.status(404).json({ error: 'Overlay not found' });
      }

      if (overlay.status === 'running' || isOverlayRunning(overlay.id)) {
        return res.status(400).json({ error: 'Overlay is already running' });
      }

      // Concurrency policy (OBS-like, per user):
      // - one live stream per user (overlay OR video stream);
      // - server-wide cap from the MAX_CONCURRENT_STREAMS env var
      //   (default 3, minimum 1 — 3 users for now) — set from the MEASURED load on the
      //   real server, never guessed; changing it needs a restart.
      // Live state comes ONLY from in-memory handles — the DB `status`
      // column can be stale after a restart (H1) and must never block.
      // The whole check + start runs under the live-streams lock (Fix 10):
      // without it, two concurrent starts could both pass the cap check
      // before either one registered, and the cap would be exceeded.
      await withLiveStreamsLock(async () => {
      const ownVideoRows = await db.all('SELECT id FROM streams WHERE user_id = ?', [user.userId]);
      const ownVideoLive = ownVideoRows.some((s: any) => getActiveStreams().includes(s.id));
      if (ownVideoLive) {
        return res.status(400).json({ error: 'You already have a live video stream running. Stop it before starting an overlay.' });
      }
      const maxConcurrent = getMaxConcurrentStreams();
      if (getActiveOverlays().length + getActiveStreams().length >= maxConcurrent) {
        return res.status(400).json({ error: 'The server is already running the maximum number of live streams. Stop one before starting another.' });
      }
      // In-map re-check: a start for this same overlay may have landed
      // while this request awaited the DB above. startOverlay() also
      // guards, but returning 400 here beats its 500.
      if (isOverlayRunning(overlay.id)) {
        return res.status(400).json({ error: 'Overlay is already running' });
      }

      // Optional Browser Source Properties override (same validation as
      // upload): lets an existing overlay's frame size / CSS change
      // without re-uploading. Persisted to the row, then used by the
      // start below. Absent fields keep the stored values.
      const updates: string[] = [];
      const values: unknown[] = [];
      if (width !== undefined && width !== null) {
        const w = parseInt(String(width), 10);
        if (!Number.isInteger(w) || w < 320 || w > 3840) {
          return res.status(400).json({ error: 'Width must be an integer between 320 and 3840' });
        }
        updates.push('width = ?');
        values.push(w);
        overlay.width = w;
      }
      if (height !== undefined && height !== null) {
        const h = parseInt(String(height), 10);
        if (!Number.isInteger(h) || h < 320 || h > 3840) {
          return res.status(400).json({ error: 'Height must be an integer between 320 and 3840' });
        }
        updates.push('height = ?');
        values.push(h);
        overlay.height = h;
      }
      if (customCss !== undefined && customCss !== null) {
        if (typeof customCss !== 'string' || customCss.length > 5000) {
          return res.status(400).json({ error: 'Custom CSS must be at most 5000 characters' });
        }
        updates.push('custom_css = ?');
        values.push(customCss);
        overlay.custom_css = customCss;
      }
      if (fitToScreen !== undefined && fitToScreen !== null) {
        const fit = parseBooleanField(fitToScreen);
        if (fit === null) {
          return res.status(400).json({ error: 'fitToScreen must be a boolean' });
        }
        updates.push('fit_to_screen = ?');
        values.push(fit ? 1 : 0);
        overlay.fit_to_screen = fit ? 1 : 0;
      }
      if (updates.length > 0) {
        values.push(overlay.id);
        await db.run(`UPDATE overlays SET ${updates.join(', ')} WHERE id = ?`, values);
      }

      // Chromium runs on this server, so it loads the page from localhost.
      const options = buildOverlayOptions(overlay);
      const htmlPath = path.join(
        appConfig.storage.overlayDir,
        overlay.html_dir,
        overlay.html_filename
      );

      if (!fs.existsSync(htmlPath)) {
        return res.status(400).json({ error: 'Overlay HTML file is missing on the server. Re-upload the overlay.' });
      }
      if (options.musicPath && !fs.existsSync(options.musicPath)) {
        return res.status(400).json({ error: 'Overlay music file is missing on the server. Re-upload the overlay.' });
      }

      await startOverlay(overlay.id, options);

      // Startup liveness check (Fix LATER 18c, minimal safe version):
      // startOverlay returns once the stack is spawned, not once
      // Chromium has painted — the old code returned 200 with only a
      // fixed 4s sleep and no verification. Wait briefly and check all
      // three processes are still alive; on immediate failure return
      // 502. This cannot prove the page actually painted (that needs a
      // screenshot / CDP check — not done here, see the log line). The
      // DB row is deliberately NOT flipped to 'error' here: the
      // watchdog owns recovery (it relaunches a dead Chromium and
      // restarts the stack up to 3 times), so the stream may still come
      // up — the 502 only reports that the stack died at once. The 1s
      // wait holds the live-streams lock, like the video start route.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if (!isOverlayStackAlive(overlay.id)) {
        console.error(`[OVERLAY] Overlay ${overlay.id} failed startup liveness check: stack died immediately after start (watchdog may still recover it; paint not verified)`);
        return res.status(502).json({ error: 'Overlay failed to start: Chromium/Xvfb/FFmpeg died immediately after starting. It may recover via the watchdog — check the overlay status.' });
      }

      await logActivity('overlay_started', `Overlay "${overlay.name}" started`, user.userId);

      res.status(200).json({
        success: true,
        overlayId: overlay.id,
        message: 'Overlay stream started successfully',
      });
      });
    } catch (error: any) {
      console.error('Start overlay error:', error);
      res.status(500).json({ error: error?.message || 'Failed to start overlay stream' });
    }
  });
}
