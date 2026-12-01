// Server-wide cap on simultaneous live streams (overlays + video streams).
//
// NOT a guessed number: the cap is set from the MEASURED load on the real
// server, via the MAX_CONCURRENT_STREAMS env var. Default 3 if unset or
// invalid; minimum 1. Changing the value needs a server restart (the
// process env is fixed at start).
//
// 3 users for now (Dec 2026): each user may run at most 1 live stream, so
// cap 3 = 3 simultaneous streams on the 4 vCPU host (~1.3 core each — see
// lib/autoBalance.ts, which budgets CPU per live stream). When CPU is
// increased and more users are taken, raise this cap AND re-check the
// auto-balance ladder; the cap alone does not make higher presets safe.
//
// Read at request time (not module scope) so a running process picks the
// value from its own environment on every check, and so tests can vary it.
export function getMaxConcurrentStreams(): number {
  const raw = process.env.MAX_CONCURRENT_STREAMS;
  const parsed = raw === undefined ? NaN : parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1) return 3;
  return parsed;
}
