import type { NextApiRequest } from 'next';

// Tiny in-memory rate limiter — no new dependencies.
//
// Fixed-window counters keyed by an arbitrary string (client IP, account
// email, overlay dir + user id, ...). State lives only in this process:
// a restart clears all counters, and in a multi-process deployment each
// process has its own counters. That is acceptable for this self-hosted
// single-process app; it is NOT a distributed limiter.
//
// Usage: call checkLimit() first (it does NOT count), then recordHit()
// when the attempt should count (e.g. only failed logins count towards
// the per-account limit, so typos do not lock out a legit user as fast).
// A successful login should call resetLimit() for the account key.
const hits = new Map<string, number[]>();

function prune(key: string, windowMs: number, now: number): number[] {
  const list = hits.get(key) || [];
  const fresh = list.filter((t) => now - t < windowMs);
  if (fresh.length === 0) {
    hits.delete(key);
  } else {
    hits.set(key, fresh);
  }
  return fresh;
}

// True when the key has already hit `limit` attempts inside the window.
// Does not record an attempt. retryAfterSeconds is 0 when not limited.
export function checkLimit(
  key: string,
  limit: number,
  windowMs: number
): { allowed: boolean; retryAfterSeconds: number } {
  const now = Date.now();
  const fresh = prune(key, windowMs, now);
  if (fresh.length < limit) {
    return { allowed: true, retryAfterSeconds: 0 };
  }
  const retryAfterSeconds = Math.ceil((fresh[0] + windowMs - now) / 1000);
  return { allowed: false, retryAfterSeconds: Math.max(retryAfterSeconds, 1) };
}

// Record one attempt for the key (prunes expired entries first).
export function recordHit(key: string, windowMs: number): void {
  const now = Date.now();
  const fresh = prune(key, windowMs, now);
  fresh.push(now);
  hits.set(key, fresh);
  // Bound memory: drop fully-expired buckets if the map grows unbounded
  // (e.g. an attacker cycling keys). Expired buckets are pruned lazily
  // here; live buckets are never dropped.
  if (hits.size > 10000) {
    for (const [k, list] of hits) {
      if (list.length === 0 || now - list[list.length - 1] >= windowMs) {
        hits.delete(k);
      }
      if (hits.size <= 10000) break;
    }
  }
}

// Clear all recorded attempts for the key (e.g. after a successful login).
export function resetLimit(key: string): void {
  hits.delete(key);
}

// Best-effort client IP for per-IP limits. X-Forwarded-For is trusted
// here because this app sits behind a single proxy/tunnel — if it is
// ever exposed directly, an attacker can spoof XFF and dodge a per-IP
// limit (per-account limits still apply).
export function getClientIp(req: NextApiRequest): string {
  const forwarded = req.headers['x-forwarded-for'];
  const first = Array.isArray(forwarded)
    ? forwarded[0]
    : forwarded?.split(',')[0]?.trim();
  return first || req.socket.remoteAddress || 'unknown';
}
