// The global gate: the one line every upstream call passes through before it
// reaches Digikala (src/gate.ts). Offline and deterministic - the state machine
// takes its clock as an argument, so the whole 10s/20s/30s cooldown ladder is
// proved without waiting a second for any of it.
// Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { GateState, Gatekeeper, makeGate } from "../dist/gate.js";
import { GATE_SLOT_TTL_MS } from "../dist/config.js";

const TUNING = { minGapMs: 500, maxInflight: 2, cooldownMs: [10_000, 20_000, 30_000] };

const fresh = () => new GateState(TUNING);

test("a quiet gate lets the first caller straight through", () => {
  const gate = fresh();
  assert.deepEqual(gate.acquire(1_000), { allow: true });
});

test("a second call inside the gap is told to wait, and passes after it", () => {
  const gate = fresh();
  assert.equal(gate.acquire(1_000).allow, true);
  const refused = gate.acquire(1_100);
  assert.equal(refused.allow, false);
  assert.equal(refused.reason, "pacing");
  assert.equal(refused.waitMs, 400); // the gap started at 1,000ms
  gate.done("ok", 1_100);
  assert.deepEqual(gate.acquire(1_500), { allow: true });
});

// Two at a time is what the measurements allow: six parallel calls were the
// ones that tripped the CDN's challenge, and no per-isolate limit can count
// calls living in other isolates.
test("no more than the measured-safe number of calls is ever in flight", () => {
  const gate = fresh();
  assert.equal(gate.acquire(0).allow, true);
  assert.equal(gate.acquire(1_000).allow, true);
  const third = gate.acquire(2_000);
  assert.equal(third.allow, false);
  assert.equal(third.reason, "pacing");
  gate.done("ok", 2_000);
  assert.deepEqual(gate.acquire(2_500), { allow: true });
});

test("consecutive blocks step the cooldown 10s, then 20s, then 30s", () => {
  const gate = fresh();
  let now = 0;
  const block = () => {
    assert.equal(gate.acquire(now).allow, true, `expected a slot at ${now}ms`);
    gate.done("blocked", now);
  };

  block(); // t=0, first block
  assert.deepEqual(gate.acquire(1_000), { allow: false, waitMs: 9_000, reason: "cooldown" });

  now = 10_000; // the cooldown has run out, so a call goes through and blocks again
  block();
  assert.deepEqual(gate.acquire(11_000), { allow: false, waitMs: 19_000, reason: "cooldown" });

  now = 30_000;
  block();
  assert.deepEqual(gate.acquire(31_000), { allow: false, waitMs: 29_000, reason: "cooldown" });

  now = 60_000;
  block();
  assert.deepEqual(
    gate.acquire(61_000),
    { allow: false, waitMs: 29_000, reason: "cooldown" },
    "the ladder stops growing at 30s"
  );
});

test("a healthy answer resets the ladder, without cancelling a live cooldown", () => {
  const gate = fresh();
  // Two calls in flight: one blocked, one perfectly fine. The fine one is not
  // proof the challenge is over, so the cooldown still has to be served.
  assert.equal(gate.acquire(0).allow, true);
  assert.equal(gate.acquire(1_000).allow, true);
  gate.done("blocked", 1_000);
  gate.done("ok", 1_100);
  assert.equal(gate.acquire(2_000).reason, "cooldown");

  // Once the air is clear, the first block after it starts at 10s again.
  assert.equal(gate.acquire(11_000).allow, true);
  gate.done("ok", 11_000);
  assert.equal(gate.acquire(20_000).allow, true);
  gate.done("blocked", 20_000);
  assert.equal(gate.acquire(25_000).waitMs, 5_000, "back to the 10s step");
});

test("a network or 5xx failure is not a block, so it earns no cooldown", () => {
  const gate = fresh();
  assert.equal(gate.acquire(0).allow, true);
  gate.done("error", 0);
  assert.deepEqual(gate.acquire(1_000), { allow: true });
});

test("the Durable Object surface answers acquire and done over JSON", async () => {
  const gate = new Gatekeeper();
  const call = async (path, body) => {
    const res = await gate.fetch(
      new Request(`https://gate.internal${path}`, { method: "POST", body: JSON.stringify(body ?? {}) })
    );
    assert.equal(res.status, 200);
    return res.json();
  };

  assert.deepEqual(await call("/acquire"), { allow: true });
  await call("/done", { outcome: "blocked" });
  const refused = await call("/acquire");
  assert.equal(refused.allow, false);
  assert.equal(refused.reason, "cooldown");
  assert.ok(refused.waitMs > 9_000 && refused.waitMs <= 10_000, `unexpected wait ${refused.waitMs}`);

  assert.equal((await gate.fetch(new Request("https://gate.internal/nope"))).status, 404);
});

test("a gate refusal is passed through to the caller, wait and all", async () => {
  const gate = makeGate({
    fetch: async () => Response.json({ allow: false, waitMs: 250, reason: "cooldown" }),
  });
  assert.deepEqual(await gate.acquire(), { allow: false, waitMs: 250, reason: "cooldown" });
});

// Every failure of the gate itself has to end in "go ahead": the service must
// never be worse than it was before the gate existed.
test("a gate that throws or answers nonsense fails open", async () => {
  const seen = [];
  const gate = makeGate({
    fetch: async (req) => {
      seen.push(new URL(req.url).pathname);
      if (seen.length === 1) throw new Error("no route to the gate");
      if (seen.length === 2) return new Response("teapot", { status: 500 }); // the /done call
      return Response.json({ unexpected: true });
    },
  });

  assert.deepEqual(await gate.acquire(), { allow: true, degraded: true });
  await gate.done("blocked"); // must not throw either
  assert.deepEqual(await gate.acquire(), { allow: true, degraded: true });
  assert.deepEqual(seen, ["/acquire", "/done", "/acquire"]);
});

test("a gate that never answers times out into fail-open", async () => {
  // The stub ignores the abort signal, so the timeout has to be enforced here.
  const gate = makeGate({ fetch: () => new Promise(() => {}) }, 20);
  assert.deepEqual(await gate.acquire(), { allow: true, degraded: true });
});

// ---- abandoned slots ----
//
// A slot is handed back by /done. When that call never arrives - a lost or
// hanging Durable Object RPC - the plain in-flight counter used to stay at the
// cap, and every later caller was refused: fail-open in the design, fail-closed
// in production. The deadline turns that permanent outage into one bounded wait.

test("a slot whose /done never arrives is reclaimed at its deadline", () => {
  const gate = fresh();
  assert.equal(gate.acquire(0).allow, true);
  assert.equal(gate.acquire(1_000).allow, true);
  assert.equal(gate.acquire(2_000).allow, false, "the cap applies while both are live");

  // Still held one millisecond before the deadline: reclaiming early would let
  // calls that are legitimately in flight lose their place in the line.
  assert.equal(gate.acquire(GATE_SLOT_TTL_MS - 1).allow, false);

  const after = GATE_SLOT_TTL_MS + 600;
  assert.equal(gate.acquire(after).allow, true, "the abandoned slot came back");
  assert.equal(gate.acquire(after + 600).allow, true, "and so did the second one");
  assert.equal(gate.acquire(after + 1_200).allow, false, "the cap is still 2 afterwards");
});

test("reclaiming an abandoned slot is not a block, so it starts no cooldown", () => {
  const gate = fresh();
  gate.acquire(0);
  gate.acquire(1_000);
  // Neither caller ever reported back, so nobody was challenged by the CDN and
  // the 10s/20s/30s ladder has nothing to climb.
  assert.equal(gate.acquire(GATE_SLOT_TTL_MS + 600).allow, true);
  const refused = gate.acquire(GATE_SLOT_TTL_MS + 601);
  assert.equal(refused.allow, false);
  assert.equal(refused.reason, "pacing", "pacing, never cooldown");
});
