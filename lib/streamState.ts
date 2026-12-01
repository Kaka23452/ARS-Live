// Thin view over lib/ffmpeg.ts's activeStreams map — the single source of
// truth for live video streams (Fix 9).
//
// This module used to keep its own `{ [streamId]: status }` object, but it
// was only ever written from the start API: FFmpeg's exit/error handlers
// never cleared it, so a crashed stream stayed 'running' here forever and
// pages/api/streams/list.ts kept showing it as running. All reads now
// consult the ffmpeg map, which the exit/error handlers clear; the
// setters below are retained (as no-ops) only so existing callers keep
// compiling — startStream()/stopStream() maintain the map themselves.

import { getActiveStreams, getStreamInfo } from './ffmpeg';

export interface StreamStateEntry {
  status: 'running' | 'stopped' | 'error';
  startedAt: string;
  lastChecked: string;
}

export function setStreamRunning(streamId: number) {
  // No-op (kept for API compatibility): startStream() registers the
  // stream in the ffmpeg map itself, and that map is the live truth.
}

export function setStreamStopped(streamId: number) {
  // No-op (kept for API compatibility): stopStream() and the FFmpeg
  // exit/error handlers remove the stream from the ffmpeg map.
}

export function getStreamState(streamId: number): StreamStateEntry | undefined {
  const info = getStreamInfo(streamId);
  if (!info) return undefined;
  return {
    status: 'running',
    startedAt: info.startedAt.toISOString(),
    lastChecked: new Date().toISOString(),
  };
}

export function getAllStreamStates(): { [streamId: number]: StreamStateEntry } {
  const out: { [streamId: number]: StreamStateEntry } = {};
  for (const id of getActiveStreams()) {
    const state = getStreamState(id);
    if (state) out[id] = state;
  }
  return out;
}

export function isStreamRunning(streamId: number): boolean {
  return getActiveStreams().includes(streamId);
}
