// Tiny TTL cache with in-flight request coalescing. Enough for a
// single-user local server; on Workers this same module is the per-isolate
// layer, and worker.ts widens it with the Cache API (no KV - its 1,000 writes
// a day ran out and took the whole service with it).

type Entry = { value: unknown; expires: number };

const store = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();
// Upstream payloads are large (a search page is hundreds of KB of parsed JSON),
// so keeping hundreds of them in an isolate's heap is a memory risk on Workers
// (128MB limit). The shared Cache API already widens TTLs across isolates; this
// in-memory map only needs to cover the hot handful.
const MAX_ENTRIES = 48;

function evict(now: number): void {
  for (const [k, e] of store) {
    if (e.expires <= now) store.delete(k);
  }
  while (store.size >= MAX_ENTRIES) {
    const oldest = store.keys().next();
    if (oldest.done) break;
    store.delete(oldest.value);
  }
}

export async function cached<T>(
  key: string,
  ttlMs: number,
  fn: () => Promise<T>
): Promise<T> {
  const now = Date.now();
  const hit = store.get(key);
  if (hit && hit.expires > now) {
    // Refresh recency so a hot entry is not evicted ahead of a cold one.
    store.delete(key);
    store.set(key, hit);
    return hit.value as T;
  }
  if (hit) store.delete(key);
  const ongoing = inflight.get(key);
  if (ongoing) return ongoing as Promise<T>;
  const p = fn().finally(() => inflight.delete(key));
  inflight.set(key, p);
  const value = await p;
  evict(Date.now());
  store.set(key, { value, expires: Date.now() + ttlMs });
  return value;
}

export const MIN = 60_000;
export const HOUR = 3_600_000;
