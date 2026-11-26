// Server-wide cap on simultaneous live streams (overlays + video streams).
//
// NOT a guessed number: the cap is set from the MEASURED load on the real
// server, via the MAX_CONCURRENT_STREAMS env var. Default 2 if unset or
// invalid; minimum 1. Changing the value needs a server restart (the
// process env is fixed at start).
//
// Read at request time (not module scope) so a running process picks the
// value from its own environment on every check, and so tests can vary it.
export function getMaxConcurrentStreams(): number {
  const raw = process.env.MAX_CONCURRENT_STREAMS;
  const parsed = raw === undefined ? NaN : parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1) return 2;
  return parsed;
}
