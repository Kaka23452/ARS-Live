import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb } from '@/lib/database';
import { getStreamStats } from '@/lib/streamStats';
import { getStreamInfo, getActiveStreams } from '@/lib/ffmpeg';
import { getActiveOverlays } from '@/lib/overlay';
import {
  AUTO_BALANCE_LADDER,
  YOUTUBE_TABLE,
  pickPreset,
  evaluateAutoBalance,
  getCpuCores,
  getUploadMbps,
  measureSystemCpuPercent,
} from '@/lib/autoBalance';

// GET /api/streams/auto-balance?streamId=<id>
//
// READ-ONLY recommendation endpoint (requireAuth, own streams only).
// It NEVER restarts, stops, or changes anything: it reads the live FFmpeg
// stats for the stream, runs lib/autoBalance.ts over them, and returns
// what to do next — hold / downgrade / upgrade — plus the YouTube table
// and the ladder, so the dashboard can show the advice.
//
// Why a recommendation and not an action: FFmpeg's bitrate is fixed at
// spawn, so applying a change ALWAYS means stop + start again. That is
// a user decision (it drops the live stream for a few seconds), never
// something an API poll should do by itself. The caller must ALSO
// require 3 consecutive identical recommendations before acting — one
// stats snapshot is noisy, especially right after start.

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'GET') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const streamId = parseInt(String(req.query.streamId || ''), 10);
    if (!Number.isInteger(streamId) || streamId < 1) {
      return res.status(400).json({ error: 'Missing or invalid streamId query parameter' });
    }

    try {
      const user = getSessionUser(req)!;
      const db = await getDb();
      const stream = await db.get(
        'SELECT id, name, quality, actual_quality, status FROM streams WHERE id = ? AND user_id = ?',
        [streamId, user.userId]
      );
      if (!stream) {
        return res.status(404).json({ error: 'Stream not found' });
      }

      const cpuCores = getCpuCores();
      const uploadMbps = getUploadMbps();
      const liveInfo = getStreamInfo(streamId);
      const running = !!liveInfo;
      // Live streams already running (excluding this one — it is not
      // running in this branch, or is counted separately below) so the
      // cores-per-stream budget is real, not assumed.
      const activeStreamCount =
        getActiveOverlays().length + getActiveStreams().length - (running ? 1 : 0);
      // The preset FFmpeg actually runs at: live handle first, then the
      // recorded actual_quality, then the stored request. 'auto' is not a
      // real preset — it is resolved below for the not-running case.
      const livePreset = liveInfo?.preset ?? stream.actual_quality ?? null;
      const stats = getStreamStats(streamId);

      // P2-4: live system CPU, measured once per request (os.cpus() sampled
      // twice ~500ms apart, same pattern as pages/api/system/stats.ts).
      // null = could not be measured: callers below fall back to the old
      // "unknown" behaviour (pickPreset headroom 100, evaluateAutoBalance
      // cpuPercent undefined) instead of inventing a number.
      const cpuPercent = await measureSystemCpuPercent();

      // Not running: recommend what the NEXT start should use.
      if (!running || !stats) {
        const picked = pickPreset(cpuCores, cpuPercent === null ? 100 : 100 - cpuPercent, uploadMbps, (stream.quality as any) || '720p', activeStreamCount);
        return res.status(200).json({
          streamId: stream.id,
          name: stream.name,
          running,
          requestedQuality: stream.quality,
          currentPreset: livePreset,
          stats: stats ?? null,
          recommendation: {
            decision: 'hold' as const,
            recommendedPreset: picked.preset,
            reason:
              `Stream is not running${stats ? '' : ' (no live stats yet)'} — ` +
              `this is the preset the next start would use. ${picked.reason}`,
            restartRequired: false,
            nextAction: `Start the stream (quality '${stream.quality}' in the DB) and it will run at ${picked.preset}.`,
          },
          host: { cpuCores, uploadMbps, uploadHeadroomKbps: Math.floor((uploadMbps * 1000) / 2), systemCpuPercent: cpuPercent },
          ladder: AUTO_BALANCE_LADDER,
          youtubeTable: YOUTUBE_TABLE,
          notes: [
            'Recommendations never restart the stream by themselves.',
            'Act only on 3 consecutive identical recommendations.',
            'Only two qualities exist: 720p @ 30fps or 1080p @ 60fps. 1440p and 4K are in the YouTube table for reference only. FPS never goes below 30.',
          ],
        });
      }

      // Running with stats: evaluate the live picture.
      const currentPreset = (livePreset as any) || '720p';
      const evaluation = evaluateAutoBalance(
        {
          fps: stats.fps,
          speed: stats.speed,
          bitrate: stats.bitrate,
          droppedFrames: stats.droppedFrames,
          totalFrames: stats.totalFrames,
          // P2-4: live system CPU from measureSystemCpuPercent() above.
          // undefined only when the measurement failed — then the upgrade
          // rule treats CPU as unknown, exactly as before.
          cpuPercent: cpuPercent ?? undefined,
        },
        currentPreset,
        activeStreamCount,
        cpuCores,
        uploadMbps
      );

      return res.status(200).json({
        streamId: stream.id,
        name: stream.name,
        running: true,
        requestedQuality: stream.quality,
        currentPreset: evaluation.currentPreset,
        stats: {
          fps: stats.fps,
          speed: stats.speed,
          bitrateKbps: stats.bitrate,
          droppedFrames: stats.droppedFrames,
          totalFrames: stats.totalFrames,
          quality: stats.quality,
          targetBitrateKbps: stats.targetBitrate ?? null,
          lastUpdate: stats.lastUpdate,
        },
        recommendation: evaluation,
        host: { cpuCores, uploadMbps, uploadHeadroomKbps: Math.floor((uploadMbps * 1000) / 2), systemCpuPercent: cpuPercent },
        ladder: AUTO_BALANCE_LADDER,
        youtubeTable: YOUTUBE_TABLE,
        notes: [
          'Recommendations never restart the stream by themselves.',
          'Act only on 3 consecutive identical recommendations.',
          'Applying a change means stop + start again — FFmpeg bitrate cannot change mid-stream.',
        ],
      });
    } catch (error) {
      console.error('Auto-balance check error:', error);
      res.status(500).json({ error: 'Failed to check auto-balance' });
    }
  });
}
