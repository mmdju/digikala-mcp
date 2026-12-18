// Cache tests: TTL, in-flight coalescing, failure hygiene, eviction.
// Offline: no network, tiny TTLs, fake timers via real short sleeps.
// Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { cached } from "../dist/cache.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("a fresh value is computed once then served from cache", async () => {
  const key = `t-basic-${Date.now()}`;
  let calls = 0;
  const fn = async () => (++calls, "v");
  assert.equal(await cached(key, 60_000, fn), "v");
  assert.equal(await cached(key, 60_000, fn), "v");
  assert.equal(calls, 1);
});

test("expired entries are recomputed, never served stale", async () => {
  const key = `t-exp-${Date.now()}`;
  let calls = 0;
  await cached(key, 20, async () => `v${++calls}`);
  await sleep(40);
  assert.equal(await cached(key, 60_000, async () => `v${++calls}`), "v2");
  assert.equal(calls, 2);
});

test("concurrent identical calls coalesce to one computation", async () => {
  const key = `t-coal-${Date.now()}`;
  let calls = 0;
  const fn = async () => {
    calls++;
    await sleep(30);
    return "shared";
  };
  const results = await Promise.all([
    cached(key, 60_000, fn),
    cached(key, 60_000, fn),
    cached(key, 60_000, fn),
  ]);
  assert.deepEqual(results, ["shared", "shared", "shared"]);
  assert.equal(calls, 1);
});

test("old entries are evicted once the entry cap is exceeded", async () => {
  const base = `t-evict-${Date.now()}-`;
  let firstCalls = 0;
  await cached(base + "0", 600_000, async () => `v${++firstCalls}`);
  // 120 fresh keys is far past the 48-entry cap, so the first key must be gone.
  for (let i = 1; i <= 120; i++) {
    await cached(base + i, 600_000, async () => `v${i}`);
  }
  const again = await cached(base + "0", 600_000, async () => `v${++firstCalls}`);
  assert.equal(again, "v2");
  assert.equal(firstCalls, 2, "the evicted entry is recomputed");
});

test("failures are NOT cached: next call retries", async () => {
  const key = `t-fail-${Date.now()}`;
  let calls = 0;
  await assert.rejects(
    cached(key, 60_000, async () => {
      calls++;
      throw new Error("boom");
    })
  );
  assert.equal(await cached(key, 60_000, async () => `ok${++calls}`), "ok2");
  assert.equal(calls, 2);
});
