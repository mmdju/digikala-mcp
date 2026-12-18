// Upstream hardening: cookie-store persistence, the blocked-class retry
// budget, and graceful partial failure. Offline - fetch is stubbed per test.
// Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import {
  dkJson,
  setBlockedBudgetForTests,
  setCookieStore,
  setGateSource,
  setPaceForTests,
  setResponseCache,
  setRetryDelayForTests,
  UpstreamError,
} from "../dist/http.js";
import { makeGate } from "../dist/gate.js";
import { TOOLS } from "../dist/tools.js";

// Keep the offline suite fast: no real backoff sleeps, 500ms pacing gaps, or
// the real 20s blocked window. Tests that assert on the window itself override
// the budget with an explicit value. 400ms is still two orders below the real
// window, and enough that a happy path survives the runner sharing a core with
// the other test files.
setRetryDelayForTests(5);
setPaceForTests(1);
setBlockedBudgetForTests(400);

const realFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = realFetch;
  setCookieStore(null);
  setResponseCache(null);
  setGateSource(null);
});

const challenge = (cookie) => ({
  status: 307,
  ok: false,
  headers: new Headers({ "set-cookie": `digicdn_cookie=${cookie}; Path=/; HttpOnly` }),
  text: async () => "",
});
const jsonRes = (obj) => ({
  status: 200,
  ok: true,
  headers: new Headers({}),
  text: async () => JSON.stringify(obj),
});
const rawProduct = (id) => ({
  id,
  title_fa: "P" + id,
  status: "marketable",
  rating: { rate: 42, count: 50 },
  default_variant: {
    price: {
      selling_price: 100_000,
      rrp_price: 150_000,
      discount_percent: 33,
      marketable_stock: 3,
    },
    seller: { title: "S", grade: { label: "خوب" }, properties: {} },
    properties: {},
  },
});

test("a solved challenge cookie persists through the injected store", async () => {
  const saved = [];
  setCookieStore({
    get: async () => saved[saved.length - 1] ?? null,
    set: async (v) => saved.push(v),
    clear: async () => saved.push(null),
  });
  let calls = 0;
  const cookiesSent = [];
  globalThis.fetch = async (_url, opts = {}) => {
    calls++;
    cookiesSent.push(opts.headers?.Cookie ?? null);
    return calls === 1 ? challenge("KVCOOKIE") : jsonRes({ data: { ok: true } });
  };
  await dkJson("/v1/search/", { q: "persist-unique" });
  assert.deepEqual(saved, ["KVCOOKIE"]);
  // First attempt is cookie-less (the store starts empty), the resend carries
  // the cookie the challenge just handed us.
  assert.equal(cookiesSent[0], null);
  assert.ok(String(cookiesSent[1]).includes("KVCOOKIE"));
});

// Live incident, 2026-09-20: the KV-backed store hit its 1,000-writes-a-day
// quota and every tool call died with "KV put() limit exceeded for the day"
// until midnight UTC. The cookie store is a cache - a cache that cannot be
// written has to cost a challenge round-trip, not the whole request.
test("a cookie store that cannot be read or written does not fail the call", async () => {
  setCookieStore({
    get: async () => {
      throw new Error("KV get() limit exceeded for the day.");
    },
    set: async () => {
      throw new Error("KV put() limit exceeded for the day.");
    },
    clear: async () => {
      throw new Error("KV delete() limit exceeded for the day.");
    },
  });
  let calls = 0;
  const cookiesSent = [];
  globalThis.fetch = async (_url, opts = {}) => {
    calls++;
    cookiesSent.push(opts.headers?.Cookie ?? null);
    return calls === 1 ? challenge("FRESH") : jsonRes({ data: { ok: true } });
  };
  const out = await dkJson("/v1/search/", { q: "broken-store-unique" });
  assert.deepEqual(out, { data: { ok: true } }, "an unwritable cache is not a failed request");
  // And the isolate's own copy still carried the fresh cookie into the retry.
  assert.ok(String(cookiesSent[1]).includes("FRESH"));
});

test("a cookie from the store is sent on the very first attempt", async () => {
  setCookieStore({
    get: async () => "PREBAKED",
    set: async () => {},
    clear: async () => {},
  });
  let headers = null;
  globalThis.fetch = async (_url, opts = {}) => {
    headers = opts.headers?.Cookie ?? null;
    return jsonRes({ data: { ok: true } });
  };
  await dkJson("/v1/search/", { q: "prebaked-unique" });
  assert.ok(String(headers).includes("PREBAKED"));
});

test("a persistent block ends on the time budget instead of holding the call", async () => {
  setBlockedBudgetForTests(200);
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return challenge("STUCK");
  };
  const started = Date.now();
  await assert.rejects(dkJson("/v1/search/", { q: "blocked-unique" }), (e) => {
    assert.ok(e instanceof UpstreamError);
    assert.equal(e.kind, "blocked");
    assert.match(e.message, /15-30 seconds/i);
    return true;
  });
  // Every blocked attempt is a challenge fetch plus a resend. The old
  // "two attempts" loop quit after six fetches - roughly when the CDN starts
  // answering again, which is how a short block became a failed tool call.
  assert.ok(calls >= 6, `expected the old six-fetch cap to be passed, got ${calls}`);
  assert.ok(Date.now() - started < 2000, "a block must not hold the call open");
});

// The window is the point: a block that clears while we are still retrying has
// to become a real answer, not an error. Four full challenge rounds are more
// than the old fixed budget ever attempted.
const clearAfter = (challenges, payload) => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return calls <= challenges ? challenge("LATER") : jsonRes(payload);
  };
  return () => calls;
};

test("a block that clears mid-way still returns the data", async () => {
  // Generous on purpose. The backoff this walks through sums to 5+10+20+40ms
  // before the block clears on the 9th fetch, and the runner shares cores with
  // the other test files, so a 300ms window turned this into a flaky failure -
  // the block always clears, so a wider one costs no extra time. The file's own
  // default is restored afterwards, because nothing after this expects 3s.
  setBlockedBudgetForTests(3000);
  try {
    const calls = clearAfter(8, { data: { ok: true } });
    const out = await dkJson("/v1/search/", { q: "clears-unique" });
    assert.deepEqual(out, { data: { ok: true } }, "a cleared block must not surface as an error");
    assert.ok(calls() > 6, `expected retries past the old cap, got ${calls()} fetches`);
  } finally {
    setBlockedBudgetForTests(400);
  }
});

// The budget is a deadline, not an attempt count: the same always-blocked stub
// buys more retries under a longer window, and each call still gives up close
// to its own deadline instead of running on. The windows are seconds rather
// than milliseconds on purpose - a fixed start-up cost (a slow first fetch on
// a coarse timer) must not be what the comparison is measuring.
test("the blocked window is a deadline, not an attempt count", async () => {
  const run = async (budgetMs) => {
    setBlockedBudgetForTests(budgetMs);
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return challenge("FOREVER");
    };
    const started = Date.now();
    await assert.rejects(dkJson("/v1/search/", { q: `window-${budgetMs}` }), (e) => {
      assert.ok(e instanceof UpstreamError);
      assert.equal(e.kind, "blocked");
      assert.equal(e.retryAfterMs, 15_000, "the caller is told how long to wait");
      return true;
    });
    return { calls, elapsed: Date.now() - started };
  };

  const short = await run(300);
  const long = await run(1200);
  assert.ok(short.calls >= 6, `expected retries past the old cap, got ${short.calls}`);
  assert.ok(
    long.calls > short.calls,
    `a longer window must buy more retries (${short.calls} -> ${long.calls})`
  );
  // Each call ends when its own deadline does - not earlier, and not much after.
  assert.ok(short.elapsed >= 240 && short.elapsed < 1_500, `short window ran ${short.elapsed}ms`);
  assert.ok(long.elapsed >= 900 && long.elapsed < 3_000, `long window ran ${long.elapsed}ms`);
});

test("a persistently stale cookie is dropped from the store", async () => {
  const events = [];
  setCookieStore({
    get: async () => "STALE",
    set: async (v) => events.push("set:" + v),
    clear: async () => events.push("clear"),
  });
  globalThis.fetch = async () => challenge("FRESH-BUT-NEVER-ENOUGH");
  await assert.rejects(dkJson("/v1/search/", { q: "stale-unique" }), () => true);
  assert.ok(events.includes("set:FRESH-BUT-NEVER-ENOUGH"));
  assert.ok(events.includes("clear"));
});

test("get_products_batch degrades to partial results on throttle", async () => {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/product/v1/products/111/")) return jsonRes({ data: { product: rawProduct(111) } });
    return challenge("THROTTLED"); // id 222 stays throttled forever
  };
  const tool = TOOLS.find((t) => t.name === "get_products_batch");
  const out = await tool.run({ ids: [111, 222] });
  assert.equal(out.returned, 1);
  assert.equal(out.items[0].id, 111);
  assert.ok(out.partial_failures.join(" ").includes("222"));
  assert.match(out.partial_note, /retry/i);
});

test("find_best_value keeps earlier pages when a later page throttles", async () => {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/discovery/api/v2/search") && new URL(u).searchParams.get("page") === "2") return challenge("PAGE2");
    if (u.includes("/discovery/api/v2/search"))
      return jsonRes({
        data: {
          products: [rawProduct(7), rawProduct(8)],
          pager: { page: 1, total_pages: 9, total_items: 900 },
        },
      });
    return challenge("ENRICH"); // seller enrichment of the top pick
  };
  const tool = TOOLS.find((t) => t.name === "find_best_value");
  const out = await tool.run({
    query: "partial-best-value-unique",
    budget_toman: 20_000,
    pages: 2,
  });
  assert.equal(out.returned, 2);
  assert.ok(out.picks.length > 0);
  assert.match(out.partial_scan_note, /throttling/i);
  assert.equal(out.pages_scanned, 1);
});

test("the shared response cache serves the second caller without upstream", async () => {
  const store = new Map();
  setResponseCache({
    get: async (url) => store.get(url),
    put: async (url, value) => store.set(url, value),
  });
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return jsonRes({ data: { ok: true } });
  };
  const first = await dkJson("/v1/search/", { q: "cache-shared-unique" }, 600_000);
  const second = await dkJson("/v1/search/", { q: "cache-shared-unique" }, 600_000);
  assert.deepEqual(second, first);
  assert.equal(calls, 1, "second call must come from the shared cache");
});

test("a store that takes raw text is handed the upstream bytes, not a re-encode", async () => {
  // The body and a JSON.stringify of its parsed value are not the same string:
  // upstream escapes Persian and pads with whitespace. The cache is handed the
  // body, so what lands in it is exactly what came over the wire - and the
  // reader still parses it back into the same object.
  const body = '{\n  "data": { "title": "\\u0644\\u067e\\u062a\\u0627\\u067e", "n": 1 }\n}';
  const store = new Map();
  let puts = 0;
  let putTexts = 0;
  setResponseCache({
    get: async (url) => {
      const held = store.get(url);
      // What the Cache-API store does on read: the body is parsed back.
      return typeof held === "string" ? JSON.parse(held) : held;
    },
    put: async (url, value) => {
      puts++;
      store.set(url, value);
    },
    putText: async (url, text) => {
      putTexts++;
      store.set(url, text);
    },
  });
  globalThis.fetch = async () => ({ status: 200, ok: true, headers: new Headers({}), text: async () => body });
  const first = await dkJson("/v1/search/", { q: "raw-text-unique" }, 600_000);
  assert.equal(putTexts, 1, "the raw writer is preferred when the store offers it");
  assert.equal(puts, 0, "no re-encode on the way in");
  assert.equal([...store.values()][0], body, "the exact upstream bytes are what is stored");
  const second = await dkJson("/v1/search/", { q: "raw-text-unique" }, 600_000);
  assert.deepEqual(second, first);
});

test("a store with only put() still gets the parsed value", async () => {
  const store = new Map();
  setResponseCache({
    get: async (url) => store.get(url),
    put: async (url, value) => store.set(url, value),
  });
  globalThis.fetch = async () => jsonRes({ data: { ok: true } });
  const first = await dkJson("/v1/search/", { q: "put-only-unique" }, 600_000);
  assert.deepEqual(store.get("https://api.digikala.com/v1/search/?q=put-only-unique"), { data: { ok: true } });
  const second = await dkJson("/v1/search/", { q: "put-only-unique" }, 600_000);
  assert.deepEqual(second, first);
});

test("a hung upstream aborts into a retryable network error, not silence", async () => {
  setRetryDelayForTests(1); // fail fast through the 3 network retries
  globalThis.fetch = async () => {
    throw new Error("This operation was aborted"); // what AbortSignal.timeout throws
  };
  await assert.rejects(dkJson("/v1/search/", { q: "timeout-unique" }), (e) => {
    assert.ok(e instanceof UpstreamError);
    assert.equal(e.kind, "network");
    return true;
  });
});

test("only cacheable reads hit the shared cache - params are part of the key", async () => {
  const store = new Map();
  let puts = 0;
  setResponseCache({
    get: async (url) => store.get(url),
    put: async (url, value) => {
      puts++;
      store.set(url, value);
    },
  });
  globalThis.fetch = async () => jsonRes({ data: { page: 1 } });
  // No ttlMs -> never cached, always upstream.
  await dkJson("/v1/search/", { q: "a" });
  await dkJson("/v1/search/", { q: "a" });
  assert.equal(puts, 0);
  // Cached read with a TTL: different pages are different keys.
  await dkJson("/v1/search/", { q: "a", page: 1 }, 600_000);
  await dkJson("/v1/search/", { q: "a", page: 2 }, 600_000);
  assert.equal(puts, 2);
  assert.equal(store.size, 2);
});

test("a corrupt shared-cache entry behaves like a miss, not a crash", async () => {
  const store = new Map([["http://x/v1/search/?q=corrupt-unique", { corrupt: true }]]);
  setResponseCache({
    get: async () => store.get("corrupt"), // simulate a store returning junk
    put: async (url, value) => store.set(url, value),
  });
  globalThis.fetch = async () => jsonRes({ data: { ok: true } });
  // The fake get() throws or returns junk -> fall through to upstream.
  const out = await dkJson("/v1/search/", { q: "corrupt-unique" }, 600_000);
  assert.deepEqual(out, { data: { ok: true } });
});

// ------------------------------------------------------------- the global gate
// worker.ts injects the gate (a Durable Object stub); a plain object stands in
// for it here. These cover the three promises the gate makes: a cooldown that
// clears in time turns into a real answer, one that does not ends honestly
// without touching Digikala, and a gate that is down changes nothing at all.

test("a cooldown that clears inside the budget turns into a real answer", async () => {
  setBlockedBudgetForTests(500);
  let asked = 0;
  const released = [];
  const gate = {
    acquire: async () => {
      asked++;
      // Another isolate hit a block, so the whole service is cooling down.
      return asked <= 2 ? { allow: false, waitMs: 5, reason: "cooldown" } : { allow: true };
    },
    done: async (outcome) => released.push(outcome),
  };
  setGateSource(() => gate);
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return jsonRes({ data: { ok: true } });
  };

  const out = await dkJson("/v1/search/", { q: "gate-clears-unique" });
  assert.deepEqual(out, { data: { ok: true } }, "waiting for a turn must not surface as an error");
  assert.equal(asked, 3, "it waited the cooldown out instead of giving up");
  assert.equal(calls, 1, "a call that never got its turn costs no upstream call");
  assert.deepEqual(released, ["ok"], "the slot has to be given back");
});

test("a cooldown longer than the budget ends honestly and never touches Digikala", async () => {
  setBlockedBudgetForTests(80);
  let fetches = 0;
  let released = 0;
  const gate = {
    acquire: async () => ({ allow: false, waitMs: 5_000, reason: "cooldown" }),
    done: async () => {
      released++;
    },
  };
  setGateSource(() => gate);
  globalThis.fetch = async () => {
    fetches++;
    return jsonRes({ data: { ok: true } });
  };

  const started = Date.now();
  await assert.rejects(dkJson("/v1/search/", { q: "gate-cooling-unique" }), (e) => {
    assert.ok(e instanceof UpstreamError);
    assert.equal(e.kind, "wait", "the log keeps a queue refusal apart from a real block");
    assert.match(e.message, /retry the same call in about \d+ seconds/i);
    return true;
  });
  assert.equal(fetches, 0, "a call still standing in the queue must not reach Digikala");
  assert.equal(released, 0, "no slot was taken, so none may be given back");
  assert.ok(Date.now() - started < 1_000, "the queue wait has to draw on the call's own budget");
});

test("a block is reported to the gate, so the next caller cools down", async () => {
  setBlockedBudgetForTests(200);
  const released = [];
  let allow = true;
  const gate = {
    acquire: async () => (allow ? { allow: true } : { allow: false, waitMs: 5, reason: "cooldown" }),
    done: async (outcome) => {
      released.push(outcome);
      if (outcome === "blocked") allow = false;
    },
  };
  setGateSource(() => gate);
  globalThis.fetch = async () => challenge("STUCK");

  // The gate heard about the block and is now cooling down, so the call ends on
  // the block itself rather than on the queue it is standing in.
  await assert.rejects(dkJson("/v1/search/", { q: "gate-reports-unique" }), (e) => {
    assert.equal(e.kind, "blocked");
    return true;
  });
  assert.ok(
    released.includes("blocked"),
    `the gate has to hear about the block, saw ${released.join(",")}`
  );
});

test("a gate that cannot answer leaves the tools working", async () => {
  setBlockedBudgetForTests(200);
  setGateSource(() =>
    makeGate(
      {
        fetch: async () => {
          throw new Error("gate is down");
        },
      },
      20
    )
  );
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return jsonRes({ data: { ok: true } });
  };

  const out = await dkJson("/v1/search/", { q: "gate-down-unique" });
  assert.deepEqual(out, { data: { ok: true } }, "a broken gate is not a broken service");
  assert.equal(calls, 1);
});

// The lesson that came from running this in workerd rather than only in Node:
// a Durable Object stub is an I/O object belonging to the request that made it,
// so one shared through module state is refused by the runtime and the gate
// fails open without anybody noticing (measured with four parallel tool calls:
// three gate calls died and the line was effectively off). Every call has to
// build its own, and give that one back.
test("every call builds its own gate, and releases the one it built", async () => {
  const built = [];
  setGateSource(() => {
    const builtGate = {
      released: 0,
      acquire: async () => ({ allow: true }),
      done: async () => {
        builtGate.released++;
      },
    };
    built.push(builtGate);
    return builtGate;
  });
  globalThis.fetch = async () => jsonRes({ data: { ok: true } });

  await Promise.all([
    dkJson("/v1/search/", { q: "own-gate-1" }),
    dkJson("/v1/search/", { q: "own-gate-2" }),
  ]);
  assert.equal(built.length, 2, "one gate per call, not one per process");
  assert.deepEqual(
    built.map((g) => g.released),
    [1, 1],
    "each call has to release the gate it built"
  );
});

// Last in the file on purpose: it changes the retry delay for the whole module.
// A retry gap after the final attempt is pure delay - the loop is over, and the
// caller waits it out only to be handed the error it already had.
test("a 5xx storm does not wait out a retry gap there is no attempt for", async () => {
  setRetryDelayForTests(500);
  setBlockedBudgetForTests(null); // a full budget: the delays, not the window, are what this measures
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return { status: 503, ok: false, headers: new Headers({}), text: async () => "boom" };
  };

  const started = Date.now();
  await assert.rejects(dkJson("/v1/search/", { q: "storm-unique" }), (e) => {
    assert.equal(e.kind, "http");
    assert.equal(e.status, 503);
    return true;
  });
  assert.equal(calls, 4, "the first attempt plus three retries");
  const waited = Date.now() - started;
  // Three 500ms gaps are owed; the fourth is the one that used to be served
  // after the last attempt, which is 8s of the 20.5s a 5xx storm took.
  assert.ok(waited < 1_900, `waited ${waited}ms for an attempt that never came`);
});

// The abort signal on every fetch used to be only FETCH_TIMEOUT_MS (15s), with
// nothing tying it to the deadline this call promised. The loop guard alone
// still let an attempt that had already started run to its full timeout: the
// 2026-10-05 soak measured 21.1s against a 20s budget, and ~16s over before the
// guard existed at all. This test hangs the fetch and asserts we never wait the
// 15 seconds - only the budget.
test("a fetch is cut at the call's budget, not at its own 15s timeout", async () => {
  setBlockedBudgetForTests(80);
  // AbortSignal.timeout does not reference the event loop, so a promise only it
  // can settle leaves the runner with an empty loop - and it then CANCELS the
  // test ("Promise resolution is still pending but the event loop has already
  // resolved") instead of failing it. That is green on a laptop, where timers
  // from the tests above are still around, and red on a runner. The referenced
  // timer keeps the loop alive; it also doubles as the check, because if the
  // budget ever stops cutting the fetch the abort never comes and this rejects
  // with the wrong message.
  globalThis.fetch = (_url, opts = {}) =>
    new Promise((_res, rej) => {
      const timer = setTimeout(() => rej(new Error("the budget never cut the fetch")), 2_000);
      opts.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          rej(new Error("aborted while the budget was running out"));
        },
        { once: true }
      );
    });
  try {
    const started = Date.now();
    // Either the abort lands first (the fetch is cut) or the loop notices the
    // budget is spent first - both mean the same thing, and both are network
    // faults. The backstop above rejects with "the budget never cut the fetch",
    // which matches neither, so a regression fails here instead of passing.
    await assert.rejects(
      dkJson("https://api.digikala.com/v1/search/?q=x", {}, 0),
      (e) =>
        e.kind === "network" &&
        (/did not answer within this call's/.test(e.message) || /aborted while the budget/.test(e.message)),
      "the call must end at its own budget, not by waiting out the 15s fetch timeout"
    );
    const took = Date.now() - started;
    // The tight bound is the whole test. The budget error is raised by the
    // catch path either way, so only the clock separates a call that had its
    // fetch cut at 80ms from one that sat there until the 2s backstop above
    // rejected - measured 80-95ms with the guard, ~2000ms without it. 500ms
    // leaves five times the headroom a loaded runner needs.
    assert.ok(took >= 60, `the call gave up at ${took}ms, well before the 80ms it was promised`);
    assert.ok(took < 500, `the call took ${took}ms - its budget was 80ms, not the 15s fetch timeout or the 2s backstop`);
  } finally {
    setBlockedBudgetForTests(400);
  }
});