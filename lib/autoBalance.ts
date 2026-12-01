// Auto-balancing for FFmpeg → YouTube live streaming.
//
// WHAT IT DOES
// ------------
// Picks the safest starting quality for a stream from the HOST (CPU cores,
// measured upload speed) and, while a stream is live, evaluates the live
// FFmpeg stats (fps / speed / bitrate / dropped frames) and recommends
// hold / downgrade / upgrade / degraded — one ladder step at a time.
//
// WHAT IT DOES NOT DO
// -------------------
// - It never changes bitrate mid-stream. FFmpeg's `-b:v` is fixed at spawn:
//   applying a recommendation ALWAYS means stop + start again (a restart).
//   The API route only RECOMMENDS; it never restarts anything itself.
// - It never goes below 30fps. FPS FLOOR = 30, hard (Samat, Dec 2026:
//   "YouTube will not accept below 30fps"). A downgrade means lower
//   resolution/bitrate ONLY (1080p60 → 720p30), never a lower fps —
//   there are no 24fps / 15fps presets anywhere. If even 720p30 cannot
//   hold 30fps, the stream is marked 'degraded' (not "fixed" by dropping
//   fps) so Samat knows the CPU must be increased.
// - It never creates 1440p or 4K presets. x264 ultrafast cannot hold them
//   realtime on a 4 vCPU box. Those resolutions appear in the YouTube
//   table below as REFERENCE ONLY.
//
// CORRECTION (Dec 2026 — Samat overrode the earlier "no 60fps" rule)
// -----------------------------------------------------------------
// Quality options are ONLY TWO: 720p @ 30fps OR 1080p @ 60fps, nothing
// higher. The earlier version of this file said "30fps only, never
// 60fps" — that instruction is SUPERSEDED. The ladder is now:
//   720p-3000k (30fps) → 720p-4000k (30fps) → 1080p-12000k (60fps)
// 1080p60 eats ~2x the CPU of 720p30, so on 4 vCPU / 3 users, three
// 1080p60 streams together will NOT run — the upgrade to 1080p60 is
// gated on ~2 cores per stream (1 live stream on 4 vCPU, or a bigger
// box) AND upload headroom (12000k needs UPLOAD_MBPS >= 24 measured).
// There is NO 1080p30 preset: 1080p only exists at 60fps / 12000k.
//
// YOUTUBE NUMBERS — TWO TABLES, DO NOT CONFUSE THEM
// --------------------------------------------------
// (a) The table Samat pasted (YouTube Help Center ingestion guidance):
//     720p@30 = 4 Mbps, 720p@60 = 6 Mbps, 1080p@30 = 10 Mbps,
//     1080p@60 = 12 Mbps, 1440p@30 = 15 Mbps, 1440p@60 = 24 Mbps,
//     4K@30 = 30 Mbps, 4K@60 = 35 Mbps. CBR, 2s keyframe, AAC 128k.
// (b) Google's OFFICIAL recommended RANGES for live ingestion are LOWER:
//     720p30 = 1500–4000 Kbps, 1080p30 = 3000–6000 Kbps. The pasted
//     table's 1080p@30 = 10 Mbps is the top of YouTube's "supported"
//     range, NOT the recommended operating point — and 1080p30 does not
//     exist in this app anyway (see correction above). The ladder's top
//     step is Samat's table value for 1080p60 (12 Mbps), gated hard by
//     CPU/upload/concurrency so it is only used when the box proves it
//     can hold it.
// History: on the old 1.25 vCPU box, 720p at 3500k FAILED (speed ~0.8x,
// YouTube "No data") and had to be reverted to 3000k — so the ladder
// starts at 3000k and only climbs on live stats that PROVE the box
// keeps up.
//
// 3 USERS FOR NOW (Dec 2026) — CONCURRENCY BUDGET
// -----------------------------------------------
// MAX_CONCURRENT_STREAMS default is 3 (lib/concurrency.ts): each user runs
// at most 1 live stream, so 3 users = 3 simultaneous streams on the 4
// vCPU host — about 1.3 CPU cores per stream. That budget is why the
// ladder is conservative: when 3 streams share the box, 1080p60 is OFF
// the table (see pickPreset cap 4 below) and everything stays at 720p.
// SCALING NOTE: when CPU is increased and more users are taken, raise the
// cap AND re-check this ladder — a bigger cap alone does not make 1080p60
// safe for all streams at once. The rule to revisit is cores-per-stream:
// 1080p60 needs ~2 cores per stream; 720p30 needs ~1.3. So e.g. 8 vCPU /
// 4 streams ≈ 2 cores each → 1080p60 becomes the safe auto step-up;
// 8 vCPU / 6 streams ≈ 1.3 each → still 720p. Measure again on the new
// box; do not just raise the cap.
//
// UNCHANGED ENCODER FACTS (already matched the table before this file)
// ---------------------------------------------------------------------
// Audio: AAC 128k, 44.1 kHz (`-c:a aac -b:a 128k -ar 44100`) — matches.
// Keyframes: 2s interval — `-g` = 2 × fps (60 at 30fps, 120 at 60fps),
// `-keyint_min` the same, `-sc_threshold 0` — matches.
// Rate control: `-minrate` + `-maxrate` + `-nal-hrd cbr` = CBR-like — matches.
// None of those are touched by auto-balancing; only resolution + bitrate
// + fps (the ladder) move, and fps only ever 30 or 60 — never below 30.
//
// KEEP IN SYNC: the ladder bitrates/resolutions/fps below MUST match
// lib/ffmpeg.ts `qualityPresets` (same ids, same numbers). If one changes,
// change the other — the start paths look the preset up by id there.

import os from 'os';
import { config } from './config';

// ---------------------------------------------------------------------------
// YouTube table (Samat's paste) + Google's official recommended ranges.
// ---------------------------------------------------------------------------

export interface YoutubeTableRow {
  resolution: string;
  fps: 30 | 60;
  /** Mbps from Samat's pasted table (YouTube ingestion guidance). */
  tableMbps: number;
  /** Google's official recommended live range in Kbps, when known. */
  googleRecommendedKbps?: [number, number];
  /** True when this row has a ladder preset in this app. */
  inLadder: boolean;
}

export const YOUTUBE_TABLE: YoutubeTableRow[] = [
  { resolution: '720p', fps: 30, tableMbps: 4, googleRecommendedKbps: [1500, 4000], inLadder: true },
  { resolution: '720p', fps: 60, tableMbps: 6, inLadder: false },
  { resolution: '1080p', fps: 30, tableMbps: 10, googleRecommendedKbps: [3000, 6000], inLadder: false },
  { resolution: '1080p', fps: 60, tableMbps: 12, inLadder: true },
  { resolution: '1440p', fps: 30, tableMbps: 15, inLadder: false },
  { resolution: '1440p', fps: 60, tableMbps: 24, inLadder: false },
  { resolution: '4K (2160p)', fps: 30, tableMbps: 30, inLadder: false },
  { resolution: '4K (2160p)', fps: 60, tableMbps: 35, inLadder: false },
];

// ---------------------------------------------------------------------------
// The ladder — ONLY two qualities: 720p @ 30fps, 1080p @ 60fps.
// ---------------------------------------------------------------------------

export type ConcretePresetId = '720p' | '720p-4000k' | '1080p';
export type RequestedQuality = ConcretePresetId | 'auto';

export interface LadderStep {
  id: ConcretePresetId;
  label: string;
  resolution: string;
  /** Frames per second (30 or 60 — never below 30, FPS FLOOR). */
  fps: 30 | 60;
  /** Target video bitrate in Kbps (= -b:v = -minrate = -maxrate, CBR). */
  bitrateKbps: number;
  /** -bufsize in Kbps (2x the bitrate, same as the existing presets). */
  bufferKbps: number;
  /** Keyframe interval in frames (2s × fps: 60 at 30fps, 120 at 60fps). */
  keyframeFrames: number;
}

export const AUTO_BALANCE_LADDER: LadderStep[] = [
  { id: '720p', label: '720p @ 30fps · 3 Mbps', resolution: '1280:720', fps: 30, bitrateKbps: 3000, bufferKbps: 6000, keyframeFrames: 60 },
  { id: '720p-4000k', label: '720p @ 30fps · 4 Mbps', resolution: '1280:720', fps: 30, bitrateKbps: 4000, bufferKbps: 8000, keyframeFrames: 60 },
  { id: '1080p', label: '1080p @ 60fps · 12 Mbps', resolution: '1920:1080', fps: 60, bitrateKbps: 12000, bufferKbps: 24000, keyframeFrames: 120 },
];

function ladderIndex(id: string): number {
  const i = AUTO_BALANCE_LADDER.findIndex((s) => s.id === id);
  return i === -1 ? 0 : i;
}

// ---------------------------------------------------------------------------
// Host inputs.
// ---------------------------------------------------------------------------

/** Logical CPU cores on this box (os.cpus(), 1 on failure). */
export function getCpuCores(): number {
  try {
    const n = os.cpus().length;
    return Number.isInteger(n) && n > 0 ? n : 1;
  } catch {
    return 1;
  }
}

// Live system CPU % (0–100), measured the same way
// pages/api/system/stats.ts does it: sample os.cpus() twice ~500ms apart
// and take the busy fraction across all cores. No shell commands, no new
// dependencies. Returns null when it cannot be measured (no CPUs, no
// time elapsed, or os.cpus() throws) so callers can fall back to
// "unknown" instead of inventing a number. The 500ms sample makes the
// caller async — that is the same cost the system-stats route already
// pays, and the auto-balance route is polled, not hot-path.
export async function measureSystemCpuPercent(sampleMs = 500): Promise<number | null> {
  try {
    const snapshot = (): { idle: number; total: number } | null => {
      const cpus = os.cpus();
      if (!cpus || cpus.length === 0) return null;
      let idle = 0;
      let total = 0;
      for (const cpu of cpus) {
        idle += cpu.times.idle;
        total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
      }
      return { idle, total };
    };
    const start = snapshot();
    if (!start) return null;
    await new Promise((resolve) => setTimeout(resolve, sampleMs));
    const end = snapshot();
    if (!end) return null;
    const idleDiff = end.idle - start.idle;
    const totalDiff = end.total - start.total;
    if (totalDiff <= 0) return null;
    const percent = Math.round(100 * (1 - idleDiff / totalDiff));
    return Math.max(0, Math.min(100, percent));
  } catch {
    return null;
  }
}

/**
 * Measured upload speed in Mbps, from UPLOAD_MBPS (see .env.example).
 * Default is a conservative 20 — even on a 200 Mbit/s host, do NOT assume
 * the full port speed: the real upload to YouTube's ingest is what counts,
 * and it must be MEASURED (speed test to an ingest region) before raising
 * this. The headroom rule below caps the stream at HALF of this number.
 * Note: 1080p60 needs 12 Mbps, so it needs UPLOAD_MBPS >= 24 measured —
 * at the default 20 the ladder never steps up past 720p.
 */
export function getUploadMbps(): number {
  const v = config.app.uploadMbps;
  return Number.isFinite(v) && v > 0 ? v : 20;
}

// ---------------------------------------------------------------------------
// pickPreset — what to START with.
// ---------------------------------------------------------------------------

export interface PickPresetResult {
  preset: ConcretePresetId;
  reason: string;
  /** Non-fatal warnings (e.g. upload headroom violated — still starting). */
  warnings: string[];
}

/**
 * Pick the starting preset for a stream.
 *
 * @param cpuCores — logical cores on this box.
 * @param cpuHeadroomPercent — % of CPU currently free (100 = idle box).
 *   Pass 100 when unknown — the ladder itself is already conservative.
 * @param uploadMbps — MEASURED upload speed in Mbps (not the port speed).
 * @param requestedQuality — 'auto', or an explicit preset id. An explicit
 *   choice is honoured UNLESS it breaks a cap, in which case it is
 *   clamped DOWN to the highest safe step and the reason says so.
 * @param activeStreamCount — live streams ALREADY running before this
 *   start (excluding this one). Default 0. The budget is cores PER
 *   STREAM: total streams = active + this one.
 *
 * Caps, in order:
 *  1. CPU ladder: <2 cores → 720p-3000k only; 2–3 cores → up to 720p-4000k;
 *     >=4 cores → up to 1080p60, but 'auto' NEVER starts at 1080p60:
 *     it starts at 720p30 and only steps up when live stats prove it
 *     (see evaluateAutoBalance). Starting at 12000k unproven would
 *     repeat the 3500k failure on a bigger box.
 *  2. CPU headroom: <50% free → 720p-3000k only; 50–80% → up to 720p-4000k.
 *  3. Upload headroom (Samat's rule): target bitrate must be <= HALF the
 *     upload speed. 20 Mbps upload → 10 Mbps cap (1080p60 needs 12, so
 *     it is OUT at the default); 24 Mbps → 12 Mbps cap (1080p60 allowed);
 *     8 Mbps → 4 Mbps cap (720p-4000k max); 5 Mbps → 2.5 Mbps cap, which
 *     even the lowest step breaks — then we still start at 720p-3000k
 *     (YouTube's 720p minimum) but WITH a warning, because going lower
 *     would trip YouTube's low-bitrate warning instead. The fps floor
 *     forbids "fixing" this by dropping fps.
 *  4. CONCURRENCY (3 users for now): cores per stream = cpuCores /
 *     (activeStreamCount + 1). Below 2 cores per stream there is no
 *     1080p60 — cap at 720p-4000k. On the 4 vCPU host: 1 stream = 4.0
 *     cores (1080p60 allowed), 2 streams = 2.0 (allowed), 3 streams
 *     = ~1.3 (720p only). This is the binding cap when all 3 users are
 *     live at once, and it applies to explicit 1080p requests too — a
 *     third user starting at 1080p60 would starve the other two.
 */
export function pickPreset(
  cpuCores: number,
  cpuHeadroomPercent: number,
  uploadMbps: number,
  requestedQuality: RequestedQuality,
  activeStreamCount = 0
): PickPresetResult {
  const warnings: string[] = [];
  const cores = Number.isFinite(cpuCores) && cpuCores > 0 ? Math.floor(cpuCores) : 1;
  const headroom = Number.isFinite(cpuHeadroomPercent)
    ? Math.max(0, Math.min(100, cpuHeadroomPercent))
    : 100;
  const upload = Number.isFinite(uploadMbps) && uploadMbps > 0 ? uploadMbps : 20;
  const alreadyLive = Number.isFinite(activeStreamCount) && activeStreamCount > 0
    ? Math.floor(activeStreamCount)
    : 0;
  const totalStreams = alreadyLive + 1;
  const coresPerStream = cores / totalStreams;

  // CPU cap: highest ladder index this box may start at.
  let cpuCapIndex = 0;
  if (cores >= 4) cpuCapIndex = 2;
  else if (cores >= 2) cpuCapIndex = 1;
  if (headroom < 50) cpuCapIndex = Math.min(cpuCapIndex, 0);
  else if (headroom < 80) cpuCapIndex = Math.min(cpuCapIndex, 1);

  // Upload cap: highest ladder index whose bitrate is <= upload / 2.
  const uploadCapKbps = (upload * 1000) / 2;
  let uploadCapIndex = -1;
  for (let i = 0; i < AUTO_BALANCE_LADDER.length; i++) {
    if (AUTO_BALANCE_LADDER[i].bitrateKbps <= uploadCapKbps) uploadCapIndex = i;
  }
  if (uploadCapIndex === -1) {
    warnings.push(
      `Upload headroom violated: ${upload} Mbps upload allows at most ` +
        `${uploadCapKbps / 1000} Mbps stream bitrate (half the upload), but ` +
        `even the lowest step (720p @ 30fps, 3 Mbps) is above that. Starting at ` +
        `720p 3 Mbps anyway (YouTube's 720p minimum) — measure the real ` +
        `upload speed and set UPLOAD_MBPS, or the stream may buffer. ` +
        `The fps floor forbids dropping below 30fps to "fix" this.`
    );
    uploadCapIndex = 0;
  }

  // Concurrency cap: below 2 cores per stream, no 1080p60 at all —
  // it eats ~2x the CPU of 720p30.
  let concurrencyCapIndex = AUTO_BALANCE_LADDER.length - 1;
  if (coresPerStream < 2) {
    concurrencyCapIndex = 1;
    warnings.push(
      `${totalStreams} simultaneous streams share ${cores} vCPU ` +
        `(~${coresPerStream.toFixed(1)} core each) — no 1080p @ 60fps while this many ` +
        `streams are live; capped at 720p. A 1080p60 step-up needs ~2 cores ` +
        `per stream (fewer live streams, or a bigger box).`
    );
  }

  const capIndex = Math.min(cpuCapIndex, uploadCapIndex, concurrencyCapIndex);

  // 'auto': conservative start — ALWAYS 720p @ 30fps (3 Mbps), the
  // lowest step. (capIndex cannot push it lower than 0, and 0 is the
  // auto start by design.) The higher steps are NEVER an auto start;
  // they are only reached by a live-stats upgrade (evaluateAutoBalance).
  if (requestedQuality === 'auto') {
    const step = AUTO_BALANCE_LADDER[0];
    return {
      preset: step.id,
      reason:
        `Auto: ${cores} vCPU, ${totalStreams} stream(s) live incl. this one ` +
        `(~${coresPerStream.toFixed(1)} core each), ${upload} Mbps upload ` +
        `(headroom cap ${uploadCapKbps / 1000} Mbps), ${headroom}% CPU free → starting at ` +
        `${step.label}. Step-ups happen only if live stats prove the box ` +
        `keeps up (see evaluateAutoBalance).`,
      warnings,
    };
  }

  // Explicit choice: honour it unless a cap forces a clamp-down.
  const wantedIndex = ladderIndex(requestedQuality);
  const index = Math.min(wantedIndex, capIndex);
  const step = AUTO_BALANCE_LADDER[index];
  if (index < wantedIndex) {
    const wanted = AUTO_BALANCE_LADDER[wantedIndex];
    return {
      preset: step.id,
      reason:
        `Requested ${wanted.label} but this box cannot start there ` +
        `(${cores} vCPU, ${totalStreams} stream(s) live incl. this one, ` +
        `${upload} Mbps upload) — clamped down to ` +
        `${step.label}. Raise CPU/upload headroom, stop another stream, ` +
        `or pick a lower quality.`,
      warnings,
    };
  }
  return {
    preset: step.id,
    reason: `Explicit choice ${step.label} is within this box's caps (${cores} vCPU, ${totalStreams} stream(s) live incl. this one, ${upload} Mbps upload).`,
    warnings,
  };
}

/**
 * Resolve a stored/requested quality to a concrete preset using THIS
 * host's resources (CPU cores from os, upload from UPLOAD_MBPS, headroom
 * 100 = no live CPU measurement at spawn time).
 * @param activeStreamCount — live streams ALREADY running before this
 *   start (excluding this one); the start paths pass the live-handle
 *   count, so the cores-per-stream budget is real, not assumed.
 * Unknown values fall back to 720p.
 */
export function resolveStreamQuality(
  requested: string | null | undefined,
  activeStreamCount = 0
): PickPresetResult {
  const q = (requested || '720p') as RequestedQuality;
  const allowed: RequestedQuality[] = ['720p', '720p-4000k', '1080p', 'auto'];
  const safe: RequestedQuality = allowed.includes(q) ? q : '720p';
  return pickPreset(getCpuCores(), 100, getUploadMbps(), safe, activeStreamCount);
}

// ---------------------------------------------------------------------------
// evaluateAutoBalance — what to do NEXT, from live FFmpeg stats.
// ---------------------------------------------------------------------------

export interface AutoBalanceStats {
  /** Frames per second FFmpeg is encoding (30 or 60 = realtime target). */
  fps: number;
  /** Encoding speed from FFmpeg stderr (1.0 = realtime). */
  speed: number;
  /** Actual output bitrate in Kbps (FFmpeg stderr bitrate=). */
  bitrate: number;
  droppedFrames: number;
  totalFrames: number;
  /** System CPU % (0–100) when the caller measured it; undefined = unknown. */
  cpuPercent?: number;
}

export type AutoBalanceDecision = 'hold' | 'downgrade' | 'upgrade' | 'degraded';

export interface AutoBalanceEvaluation {
  decision: AutoBalanceDecision;
  currentPreset: ConcretePresetId;
  recommendedPreset: ConcretePresetId;
  reason: string;
  /** True when acting means stop + start again (never mid-stream). */
  restartRequired: boolean;
  nextAction: string;
}

/**
 * Evaluate ONE stats snapshot. The caller (dashboard / API route) must NOT
 * restart on a single 'downgrade'/'upgrade': FFmpeg stats are noisy at
 * start-up, so require 3 consecutive identical evaluations (~30s of
 * polling) before stopping and restarting at the recommended step.
 * A 'degraded' decision needs NO restart — there is nowhere lower to go.
 *
 * FPS FLOOR = 30, hard. Thresholds are relative to the CURRENT preset's
 * fps, never an absolute fps number, so 1080p60 is judged against 60:
 *  - downgrade: speed < 0.95, OR fps < 95% of the preset's fps
 *    (720p30: < 28.5; 1080p60: < 57), OR drop rate > 5%.
 *    A downgrade ALWAYS lands on 720p @ 30fps (3 Mbps): 1080p60 eats ~2x
 *    the CPU of 720p30, so a struggling 1080p60 needs the full step down,
 *    not a half step. Fps is NEVER lowered to "fix" a struggle.
 *  - degraded: the downgrade triggers fire while already at the lowest
 *    step (720p30). The preset stays 720p30, restartRequired is false,
 *    and the reason says the CPU is too low and must be increased —
 *    dropping below 30fps is forbidden (YouTube will not accept it).
 *  - upgrade: speed >= 1.0 AND fps >= 98% of the preset's fps AND
 *    bitrate within 15% of the current target AND drop rate <= 1% AND
 *    (CPU unknown OR CPU < 70%). The step to 1080p60 additionally needs
 *    ~2 cores per stream AND upload >= 24 Mbps (12 Mbps is half of 24).
 *    CPU >= 70% blocks the step-up — the box has no headroom to spare.
 *  - otherwise: hold.
 */
export function evaluateAutoBalance(
  stats: AutoBalanceStats,
  currentPreset: ConcretePresetId,
  activeStreamCount = 0,
  cpuCores = getCpuCores(),
  uploadMbps = getUploadMbps()
): AutoBalanceEvaluation {
  const currentIndex = ladderIndex(currentPreset);
  const current = AUTO_BALANCE_LADDER[currentIndex];
  const dropRate = stats.totalFrames > 0 ? stats.droppedFrames / stats.totalFrames : 0;
  const totalStreams = (Number.isFinite(activeStreamCount) && activeStreamCount > 0
    ? Math.floor(activeStreamCount)
    : 0) + 1;
  const cores = Number.isFinite(cpuCores) && cpuCores > 0 ? Math.floor(cpuCores) : 1;
  const coresPerStream = cores / totalStreams;
  const upload = Number.isFinite(uploadMbps) && uploadMbps > 0 ? uploadMbps : 20;
  const hold = (reason: string): AutoBalanceEvaluation => ({
    decision: 'hold',
    currentPreset: current.id,
    recommendedPreset: current.id,
    reason,
    restartRequired: false,
    nextAction: 'Keep streaming at the current preset; keep polling stats.',
  });

  // No stats yet (stream just started, FFmpeg has not printed a progress
  // line): never decide on empty data.
  if ((!stats.speed || stats.speed === 0) && (!stats.fps || stats.fps === 0)) {
    return hold('No FFmpeg stats yet — the stream just started. Wait for progress lines before judging.');
  }

  // --- Downgrade triggers (any one fires) ---
  // fps is judged against THIS preset's fps (30 or 60) — never against a
  // fixed 30, and never by lowering fps: the floor is 30, hard.
  const fpsFloor = current.fps * 0.95;
  const downgradeReasons: string[] = [];
  if (stats.speed < 0.95) downgradeReasons.push(`encoding speed ${stats.speed.toFixed(2)}x is below 0.95x (encoder cannot keep realtime)`);
  if (stats.fps < fpsFloor) downgradeReasons.push(`fps ${stats.fps} is below ${fpsFloor.toFixed(1)} (target ${current.fps}, 95% of preset fps)`);
  if (dropRate > 0.05) downgradeReasons.push(`drop rate ${(dropRate * 100).toFixed(1)}% is above 5%`);
  if (downgradeReasons.length > 0) {
    if (currentIndex === 0) {
      // FPS FLOOR: already at 720p @ 30fps — there is no lower preset,
      // and dropping fps below 30 is forbidden. Mark degraded so Samat
      // knows the CPU must be increased; do NOT restart (nothing to
      // restart into) and do NOT "fix" it by lowering fps.
      return {
        decision: 'degraded',
        currentPreset: current.id,
        recommendedPreset: current.id,
        reason:
          `Stream is struggling at the lowest step (${downgradeReasons.join('; ')}), ` +
          `and it cannot go lower: 720p @ 30fps is the floor — fps must never ` +
          `drop below 30 (YouTube will not accept it). The CPU is too low for ` +
          `even 720p30: stop other streams or increase the CPU.`,
        restartRequired: false,
        nextAction:
          `Do not restart at a lower quality — there is none. Stop other live ` +
          `streams, or move to a bigger box, then restart this stream.`,
      };
    }
    // Downgrade ALWAYS lands on 720p @ 30fps (see header): a struggling
    // 1080p60 needs the full step down.
    const next = AUTO_BALANCE_LADDER[0];
    return {
      decision: 'downgrade',
      currentPreset: current.id,
      recommendedPreset: next.id,
      reason: `Stream is struggling: ${downgradeReasons.join('; ')}.`,
      restartRequired: true,
      nextAction:
        `Stop the stream and start it again at ${next.label} (FFmpeg ` +
        `bitrate/fps cannot change mid-stream). Confirm the downgrade on 3 ` +
        `consecutive bad snapshots before restarting — one noisy sample ` +
        `is not proof.`,
    };
  }

  // --- Upgrade triggers (ALL must hold) ---
  if (currentIndex < AUTO_BALANCE_LADDER.length - 1) {
    const bitrateOk =
      stats.bitrate > 0 &&
      Math.abs(stats.bitrate - current.bitrateKbps) / current.bitrateKbps <= 0.15;
    const cpuOk = stats.cpuPercent === undefined || stats.cpuPercent < 70;
    const cpuNote =
      stats.cpuPercent === undefined
        ? ' (system CPU was not measured — check host CPU before restarting)'
        : '';
    if (
      stats.speed >= 1.0 &&
      stats.fps >= current.fps * 0.98 &&
      bitrateOk &&
      dropRate <= 0.01 &&
      cpuOk
    ) {
      const next = AUTO_BALANCE_LADDER[currentIndex + 1];
      // The step to 1080p60 needs ~2 cores per stream. With 3 streams on
      // 4 vCPU (~1.3 each) the step-up is refused even though this one
      // stream looks healthy — the other two streams would starve. The
      // stream stays where it is; stopping another stream (or a bigger
      // box) re-opens the step-up.
      if (next.fps === 60 && coresPerStream < 2) {
        return hold(
          `Stream is healthy, but ${totalStreams} streams share ${cores} vCPU ` +
            `(~${coresPerStream.toFixed(1)} core each) — no 1080p @ 60fps step-up while ` +
            `this many streams are live. Stay at ${current.label}; stop another ` +
            `stream first, or move to a bigger box.`
        );
      }
      // The step to 1080p60 needs 12 Mbps, i.e. upload >= 24 Mbps by
      // the half-upload headroom rule.
      if (next.fps === 60 && upload < 24) {
        return hold(
          `Stream is healthy, but 1080p @ 60fps needs 12 Mbps, and the ` +
            `measured upload is ${upload} Mbps (headroom rule: bitrate <= half ` +
            `the upload, so 1080p60 needs >= 24 Mbps). Stay at ${current.label}; ` +
            `measure the real upload and set UPLOAD_MBPS if it is higher.`
        );
      }
      return {
        decision: 'upgrade',
        currentPreset: current.id,
        recommendedPreset: next.id,
        reason:
          `Stream is healthy: speed ${stats.speed.toFixed(2)}x, fps ${stats.fps}, ` +
          `bitrate ${Math.round(stats.bitrate)} Kbps (target ${current.bitrateKbps}), ` +
          `drop rate ${(dropRate * 100).toFixed(1)}%${cpuNote}. One step up is safe to try.`,
        restartRequired: true,
        nextAction:
          `Stop the stream and start it again at ${next.label} (FFmpeg ` +
          `bitrate/fps cannot change mid-stream). Confirm on 3 consecutive ` +
          `good snapshots first. If the higher step struggles, it will ` +
          `downgrade again the same way.`,
      };
    }
    if (stats.cpuPercent !== undefined && stats.cpuPercent >= 70) {
      return hold(
        `Stream is healthy but system CPU is ${stats.cpuPercent}% — no ` +
          `headroom for a step up. Stay at ${current.label}.`
      );
    }
  }

  return hold(
    `Stream is stable at ${current.label} (speed ${stats.speed.toFixed(2)}x, ` +
      `fps ${stats.fps}, bitrate ${Math.round(stats.bitrate)} Kbps). No change needed.`
  );
}
