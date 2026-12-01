// Per-process in-memory mutex — serialises check-then-act sequences that
// would otherwise race between concurrent API requests.
//
// Node is single-threaded, but an `await` between a check and the act lets
// another request interleave: two concurrent starts can both pass the
// server-wide cap check (or the same-stream check) before either one
// registers the stream. One promise chain per key, FIFO order, no new
// dependencies. Not re-entrant: never call withLock with a key the current
// flow already holds — acquire outer keys before inner ones, always in the
// same order (live-streams lock first, then the per-stream/per-overlay one).
//
// Lock keys in use:
// - 'live-streams' — anything that mutates the live set as a whole:
//   the start routes' cap/per-user check + start, overlay resume, and
//   overlay stop (its stray-process sweep looks at other overlays'
//   displays, so it must not run while a start is mid-flight).
// - `stream:<id>` / `overlay:<id>` — start vs stop of the same stream.

const chains = new Map<string, Promise<void>>();

export async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = chains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // `current` resolves when this holder finishes; the next waiter chains
  // onto it, so waiters run in arrival order.
  const current = previous.then(() => gate);
  chains.set(key, current);
  try {
    await previous;
    return await fn();
  } finally {
    release();
    if (chains.get(key) === current) chains.delete(key);
  }
}

// Serialises the live-set mutations (start routes, overlay resume,
// overlay stop). See the key list above.
export async function withLiveStreamsLock<T>(fn: () => Promise<T>): Promise<T> {
  return withLock('live-streams', fn);
}
