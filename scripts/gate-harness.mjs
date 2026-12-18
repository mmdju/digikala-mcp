// Local harness for the global gate. It runs the REAL Gatekeeper Durable
// Object, the REAL gate client and the REAL http.ts inside workerd, with
// Digikala stubbed out, so the runtime path can be exercised without a deploy.
//
//   npx wrangler dev -c scripts/gate-harness.toml --port 8788
//   curl -s 'http://127.0.0.1:8788/scenario/concurrency?n=6'
//
// Not part of the service: kept out of git like scripts/probe-*.mjs.
import { Gatekeeper, makeGate } from "../dist/gate.js";
import {
  dkJson,
  setBlockedBudgetForTests,
  setCookieStore,
  setGateSource,
  setRetryDelayForTests,
} from "../dist/http.js";

export { Gatekeeper };

const json = (body, status = 200) =>
  new Response(JSON.stringify(body, null, 2), { status, headers: { "content-type": "application/json" } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();

const challenge = (cookie) => ({
  status: 307,
  ok: false,
  headers: new Headers({ "set-cookie": `digicdn_cookie=${cookie}; Path=/; HttpOnly` }),
  text: async () => "",
});
const okBody = (obj) => ({
  status: 200,
  ok: true,
  headers: new Headers({}),
  text: async () => JSON.stringify(obj),
});

// The upstream stub, with a fresh counter per phase. It records how many calls
// were live at once and when each entered - the whole question is whether the
// gate keeps them apart.
function stubUpstream({ mode = "ok", delayMs = 0 } = {}) {
  let calls = 0;
  let live = 0;
  let maxLive = 0;
  const entered = [];
  globalThis.fetch = async () => {
    calls++;
    live++;
    maxLive = Math.max(maxLive, live);
    entered.push(now());
    if (delayMs) await sleep(delayMs);
    live--;
    if (mode === "challenge") return challenge("H" + calls);
    if (mode === "5xx") return { status: 503, ok: false, headers: new Headers({}), text: async () => "boom" };
    if (mode === "html")
      return { status: 200, ok: true, headers: new Headers({}), text: async () => "<!doctype html><html>x</html>" };
    return okBody({ data: { ok: true } });
  };
  return { stats: () => ({ calls, maxLive, entered }) };
}

// One dkJson call reported as a plain outcome, never a thrown error.
async function attempt(path, params = {}) {
  const t0 = now();
  try {
    const data = await dkJson(path, params);
    return { ok: true, ms: now() - t0, data };
  } catch (err) {
    return { ok: false, ms: now() - t0, kind: err.kind, status: err.status, message: err.message };
  }
}

async function decide(stub) {
  const res = await stub.fetch(new Request("https://gate.internal/acquire", { method: "POST" }));
  return res.json();
}
async function report(stub, outcome) {
  await stub.fetch(
    new Request("https://gate.internal/done", { method: "POST", body: JSON.stringify({ outcome }) })
  );
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === "/health") return json({ ok: true });

    const name = url.searchParams.get("instance") ?? "digikala-global";
    const stubOf = (n) => env.GATE.get(env.GATE.idFromName(n));
    const stub = stubOf(name);
    // Same shape as worker.ts: the stub is built by the factory, inside the
    // request that uses it.
    setGateSource(() => makeGate(stubOf(name)));
    setCookieStore(null);
    setBlockedBudgetForTests(null);
    setRetryDelayForTests(null);

    // Six parallel calls against a slow upstream: the gate must keep them to
    // the cap and the gap. ?gated=0 is the same run without a gate at all.
    if (path === "/scenario/concurrency") {
      const n = Number(url.searchParams.get("n") ?? 6);
      const gated = url.searchParams.get("gated") !== "0";
      if (!gated) setGateSource(null);
      const upstream = stubUpstream({ delayMs: 700 });
      const t0 = now();
      const results = await Promise.all(
        Array.from({ length: n }, (_, i) =>
          attempt(`/v1/product/harness-${i}/`, {}).then((r) => (r.ok ? "ok" : `error: ${r.message}`))
        )
      );
      const s = upstream.stats();
      return json({
        gated,
        requests: n,
        upstreamCalls: s.calls,
        maxConcurrentUpstream: s.maxLive,
        spanMs: now() - t0,
        gapsMs: s.entered.slice(1).map((t, i) => t - s.entered[i]),
        results,
      });
    }

    // The DO contract on its own: three acquires spaced past the gap must show
    // the in-flight cap, not the pacing rule.
    if (path === "/scenario/direct") {
      const steps = [];
      for (let i = 1; i <= 3; i++) {
        if (i > 1) await sleep(520);
        steps.push({ attempt: i, decision: await decide(stub) });
      }
      await report(stub, "ok");
      await report(stub, "ok");
      await sleep(520);
      steps.push({ attempt: 4, afterTwoReleases: await decide(stub) });
      return json({ steps });
    }

    // The full cooldown story, through http.ts and the DO, in one run.
    if (path === "/scenario/cooldown") {
      const phases = {};

      // 1. A real block: the DO has to hear about it. Warm the instance first:
      //    on a cold start the first Durable Object RPC can take hundreds of
      //    ms, and a 400ms budget spent waiting for it reports a network
      //    timeout instead of the challenge block this phase is testing.
      await stub.fetch(new Request("https://gate.internal/warmup")).catch(() => {});
      setBlockedBudgetForTests(800);
      setRetryDelayForTests(20);
      let upstream = stubUpstream({ mode: "challenge" });
      phases.block = await attempt("/v1/search/", { q: "block-1" });
      phases.block.upstreamCalls = upstream.stats().calls;
      phases.block.cooldown = await decide(stub);

      // 2. The queue refuses while the cooldown runs, and the caller waits it
      //    out inside its own budget, then gets a real answer.
      upstream = stubUpstream({ mode: "ok" });
      setBlockedBudgetForTests(20_000);
      const t1 = now();
      phases.afterCooldown = await attempt("/v1/search/", { q: "block-2" });
      phases.afterCooldown.waitedMs = now() - t1;
      phases.afterCooldown.upstreamCalls = upstream.stats().calls;
      phases.afterCooldown.upstreamEnteredAfterMs =
        upstream.stats().entered.length > 0 ? upstream.stats().entered[0] - t1 : null;

      // 3. A success has to leave no cooldown behind.
      phases.afterSuccess = await decide(stub);
      await report(stub, "ok");

      // 4. Blocking again restarts the ladder at 10s, not at the second step.
      //    The pause is deliberate: this call has to reach Digikala and block,
      //    so the gate's own 500ms gap must not be what turns it away first.
      await sleep(700);
      setBlockedBudgetForTests(600);
      upstream = stubUpstream({ mode: "challenge" });
      phases.blockAgain = await attempt("/v1/search/", { q: "block-3" });
      phases.blockAgain.cooldown = await decide(stub);

      // 5. A caller whose budget cannot outlast the cooldown is told so, and
      //    never reaches Digikala.
      setBlockedBudgetForTests(200);
      upstream = stubUpstream({ mode: "ok" });
      phases.tooImpatient = await attempt("/v1/search/", { q: "block-4" });
      phases.tooImpatient.upstreamCalls = upstream.stats().calls;

      return json(phases);
    }

    // Fail-open: no gate, a gate that throws, a gate that never answers.
    if (path === "/scenario/gate-down") {
      const phases = {};

      setGateSource(null);
      let upstream = stubUpstream({ mode: "ok" });
      phases.noGate = await attempt("/v1/search/", { q: "down-1" });
      phases.noGate.upstreamCalls = upstream.stats().calls;

      setGateSource(() =>
        makeGate({
          fetch: async () => {
            throw new Error("gate is down");
          },
        })
      );
      upstream = stubUpstream({ mode: "ok" });
      phases.gateThrows = await attempt("/v1/search/", { q: "down-2" });
      phases.gateThrows.upstreamCalls = upstream.stats().calls;

      // A stub that ignores the abort signal: the client's own timeout decides.
      setGateSource(() => makeGate({ fetch: () => new Promise(() => {}) }, 50));
      upstream = stubUpstream({ mode: "ok" });
      phases.gateHangs = await attempt("/v1/search/", { q: "down-3" });
      phases.gateHangs.upstreamCalls = upstream.stats().calls;

      // A gate answer that is not a decision at all.
      setGateSource(() => makeGate({ fetch: async () => json({ unexpected: true }) }));
      upstream = stubUpstream({ mode: "ok" });
      phases.gateNonsense = await attempt("/v1/search/", { q: "down-4" });
      phases.gateNonsense.upstreamCalls = upstream.stats().calls;

      // And plain upstream trouble with no gate involved at all. The retry gaps
      // are shrunk here: this phase is about the attempt count, not the clock.
      setGateSource(null);
      setRetryDelayForTests(50);
      upstream = stubUpstream({ mode: "5xx" });
      phases.upstream5xx = await attempt("/v1/search/", { q: "down-5" });
      phases.upstream5xx.upstreamCalls = upstream.stats().calls;

      return json(phases);
    }

    return json({ error: "unknown scenario", paths: ["/scenario/concurrency", "/scenario/direct", "/scenario/cooldown", "/scenario/gate-down"] }, 404);
  },
};
