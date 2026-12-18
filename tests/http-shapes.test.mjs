// HTTP-shape tests: cookie harvest, block pages, status mapping.
// Offline: fetch is stubbed per-test, restored after. No network.
// Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildUrl,
  dkJson,
  setBlockedBudgetForTests,
  setPaceForTests,
  setRetryDelayForTests,
  UpstreamError,
} from "../dist/http.js";

// Keep the offline suite fast: no 2s x N backoff sleeps on stubbed failures,
// no 500ms pacing gap (the budget below would be spent waiting and the
// challenge resend would never happen), and no 20s blocked window on the
// always-blocked stub below. The budget still has to leave a happy path room to
// finish - when the runner shares CPU with the other test files, a happy path
// has been measured at ~750ms, so 400ms flaked; 1500ms leaves room and keeps
// the blocked stub short.
setRetryDelayForTests(5);
setPaceForTests(1);
setBlockedBudgetForTests(1500);

const realFetch = globalThis.fetch;

function stubFetch(handler) {
  globalThis.fetch = handler;
}

test.afterEach(() => {
  globalThis.fetch = realFetch;
});

const jsonRes = (obj, extra = {}) => ({
  status: 200,
  ok: true,
  headers: new Headers(extra.headers ?? {}),
  text: async () => JSON.stringify(obj),
});

test("buildUrl skips empty params and encodes the rest", () => {
  const u = buildUrl("/v1/search/", {
    q: "a b",
    page: 2,
    empty: "",
    nil: null,
    undef: undefined,
  });
  assert.ok(u.includes("q=a+b") || u.includes("q=a%20b"));
  assert.ok(u.includes("page=2"));
  assert.ok(!u.includes("empty="));
});

test("buildUrl repeats array values under the same key", () => {
  const u = new URL(buildUrl("/discovery/api/v2/search", { attribute_2352: [21576, 31584], q: "x" }));
  assert.deepEqual(u.searchParams.getAll("attribute_2352"), ["21576", "31584"]);
  assert.equal(u.searchParams.get("q"), "x");
});

test("multi-cookie set-cookie still yields the challenge cookie", async () => {
  // Undici joins multiple Set-Cookie into one comma-joined string via
  // get("set-cookie"), while getSetCookie() keeps them separate. The
  // harvester MUST handle digicdn_cookie in any position.
  let calls = 0;
  stubFetch(async () => {
    calls++;
    if (calls === 1) {
      return {
        status: 307,
        ok: false,
        headers: new Headers({
          "set-cookie":
            "other=1; Path=/, digicdn_cookie=ABC123; Path=/; HttpOnly",
        }),
        text: async () => "",
      };
    }
    return jsonRes({ data: { ok: true } });
  });
  const out = await dkJson("/v1/search/", { q: "x" });
  assert.deepEqual(out, { data: { ok: true } });
  assert.equal(calls, 2);
});

test("an HTML block page with 200 becomes a blocked error, not JSON", async () => {
  stubFetch(async () => ({
    status: 200,
    ok: true,
    headers: new Headers({}),
    text: async () => "<!doctype html><html>blocked</html>",
  }));
  await assert.rejects(dkJson("/v1/search/", { q: "x" }), (e) => {
    assert.ok(e instanceof UpstreamError);
    assert.equal(e.kind, "blocked");
    return true;
  });
});

test("non-JSON body tells the owner to run the probe", async () => {
  stubFetch(async () => ({
    status: 200,
    ok: true,
    headers: new Headers({}),
    text: async () => "not json at all {{{",
  }));
  await assert.rejects(dkJson("/v1/search/", { q: "x" }), (e) => {
    assert.ok(e instanceof UpstreamError);
    assert.match(e.message, /probe/);
    return true;
  });
});

test("404 is an actionable usage-adjacent http error", async () => {
  stubFetch(async () => ({
    status: 404,
    ok: false,
    headers: new Headers({}),
    text: async () => "nope",
  }));
  await assert.rejects(dkJson("/product/v1/products/1/", {}), (e) => {
    assert.ok(e instanceof UpstreamError);
    assert.equal(e.status, 404);
    return true;
  });
});
