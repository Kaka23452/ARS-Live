// Thin view over lib/ffmpeg.ts's activeStreams map — the single source of
// truth for live video streams (Fix 9).
//
// This module used to keep its own Map, updated at different points than
// the ffmpeg map (registered after the DB write in startStream, never
// cleared by stopAllStreams), so dashboard-status / status / sync-status
// could disagree with the ffmpeg map about the same stream. All reads now
// consult the ffmpeg map; the register/unregister functions below are
// retained as deprecated no-ops only so existing imports keep compiling —
// startStream() registers on spawn and the exit/error/stop paths remove
// the entry, so there is nothing left for them to record.

import { getActiveStreams, getStreamInfo } from './ffmpeg';

export function getStreamStatus(streamId: number) {
  const info = getStreamInfo(streamId);
  if (!info) return undefined;
  return {
    streamId,
    startTime: info.startedAt,
    status: 'running' as const,
  };
}

export function getAllActiveStreams() {
  return getActiveStreams().map((streamId) => {
    const info = getStreamInfo(streamId);
    return {
      streamId,
      startTime: info ? info.startedAt : new Date(),
      status: 'running' as const,
    };
  });
}

/** @deprecated No-op: the ffmpeg map is the only registry now. */
export function registerStream(streamId: number) {
  // Intentionally empty — startStream() registers in the ffmpeg map.
}

/** @deprecated No-op: the ffmpeg map is the only registry now. */
export function unregisterStream(streamId: number) {
  // Intentionally empty — the exit/error/stop paths remove from the map.
}
