// The gate checked where it actually runs: `wrangler dev` starts workerd, a
// real Durable Object answers, and the scenarios below drive the real http.ts
// through it with Digikala stubbed out. This is the part unit tests cannot
// reach - the request/response objects a Durable Object stub is bound to only
// exist in the workers runtime, and that is where this gate once failed open
// silently.
//
//   npm run test:runtime
//
// Prints one line per expectation and exits non-zero if any of them failed.
// The server is always stopped, on both platforms.
import { spawn, execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

const PORT = Number(process.env.GATE_PORT ?? 8789);
const CONFIG = "scripts/gate-harness.toml";
const BASE = `http://127.0.0.1:${PORT}`;
const BOOT_TIMEOUT_MS = 120_000;

const failures = [];
function check(name, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures.push(name);
}

function startServer() {
  // The installed CLI directly, not `npx`: spawning a .cmd shim is refused on
  // Windows (EINVAL) and npx would spend a second resolving the package again.
  const cli = join("node_modules", "wrangler", "bin", "wrangler.js");
  if (!existsSync(cli)) throw new Error(`${cli} is missing - run npm ci first`);
  const child = spawn(process.execPath, [cli, "dev", "-c", CONFIG, "--port", String(PORT), "--log-level", "warn"], {
    stdio: ["ignore", "pipe", "pipe"],
    // Own process group on POSIX, so the whole tree (workerd included) can be
    // stopped at the end.
    detached: process.platform !== "win32",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
  });
  let log = "";
  child.stdout.on("data", (chunk) => {
    log += chunk;
  });
  child.stderr.on("data", (chunk) => {
    log += chunk;
  });
  return { child, log: () => log };
}

function stopServer(child) {
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(-child.pid, "SIGTERM");
    }
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      /* already gone */
    }
  }
}

async function waitForHealth() {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(3_000) });
      if (res.ok) return true;
    } catch {
      /* not up yet */
    }
    await sleep(1_000);
  }
  return false;
}

async function scenario(path) {
  const res = await fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${path} answered HTTP ${res.status}`);
  return res.json();
}

async function runChecks() {
  console.log(`harness up on ${BASE} (workerd + a real Durable Object)\n`);

  // 1. The gate contract itself: three turns spaced past the gap must show the
  //    in-flight cap, not the pacing rule.
  const direct = await scenario("/scenario/direct?instance=runtime-direct");
  const steps = direct.steps ?? [];
  check("first turn is allowed", steps[0]?.decision?.allow === true);
  check("second turn is allowed", steps[1]?.decision?.allow === true);
  check(
    "third turn is refused by the in-flight cap",
    steps[2]?.decision?.allow === false && steps[2]?.decision?.reason === "pacing",
    JSON.stringify(steps[2]?.decision ?? null)
  );
  check("a turn is allowed again once the slots come back", steps[3]?.afterTwoReleases?.allow === true);

  // 2. Six parallel calls against a slow upstream: the cap holds and every
  //    caller still gets an answer.
  const parallel = await scenario("/scenario/concurrency?n=6&instance=runtime-parallel");
  check("all six upstream calls happened", parallel.upstreamCalls === 6, `calls ${parallel.upstreamCalls}`);
  check(
    "never more than two upstream calls at once",
    parallel.maxConcurrentUpstream <= 2,
    `saw ${parallel.maxConcurrentUpstream}`
  );
  check(
    "every parallel caller got an answer",
    Array.isArray(parallel.results) && parallel.results.every((r) => r === "ok"),
    parallel.results?.join(",")
  );

  // 3. The whole cooldown story, through http.ts and the DO.
  const cool = await scenario("/scenario/cooldown?instance=runtime-cooldown");
  check("a challenge block surfaces as a blocked error", cool.block?.kind === "blocked", `kind ${cool.block?.kind}`);
  check(
    "the block puts the whole service in a 10s cooldown",
    cool.block?.cooldown?.allow === false &&
      cool.block?.cooldown?.reason === "cooldown" &&
      cool.block?.cooldown?.waitMs > 9_000,
    JSON.stringify(cool.block?.cooldown ?? null)
  );
  check(
    "the next caller waits the cooldown out and then gets data",
    cool.afterCooldown?.ok === true && cool.afterCooldown?.upstreamCalls === 1,
    `ok=${cool.afterCooldown?.ok} calls=${cool.afterCooldown?.upstreamCalls}`
  );
  check(
    "it reached Digikala only after the cooldown",
    cool.afterCooldown?.upstreamEnteredAfterMs >= 9_000,
    `entered after ${cool.afterCooldown?.upstreamEnteredAfterMs}ms`
  );
  check(
    "a success leaves no cooldown behind",
    // Either the 500ms pacing gap refuses the immediate probe ("pacing") or,
    // on a slower runner, the gap has already passed and the probe is allowed.
    // What must never show up here is "cooldown".
    cool.afterSuccess?.reason !== "cooldown",
    JSON.stringify(cool.afterSuccess ?? null)
  );
  check(
    "blocking again restarts the ladder at 10s",
    cool.blockAgain?.cooldown?.reason === "cooldown" && cool.blockAgain?.cooldown?.waitMs > 9_000,
    JSON.stringify(cool.blockAgain?.cooldown ?? null)
  );
  check(
    "a caller that cannot outlast the queue is told so, without touching Digikala",
    cool.tooImpatient?.kind === "wait" &&
      cool.tooImpatient?.upstreamCalls === 0 &&
      /retry the same call in about \d+ seconds/i.test(cool.tooImpatient?.message ?? ""),
    `kind=${cool.tooImpatient?.kind} calls=${cool.tooImpatient?.upstreamCalls}`
  );

  // 4. Every way the gate can be broken has to leave the tools working. The
  //    last phase is not a fail-open case: it is plain upstream trouble with no
  //    gate in the picture at all.
  const down = await scenario("/scenario/gate-down?instance=runtime-down");
  const failOpen = ["noGate", "gateThrows", "gateHangs", "gateNonsense"];
  for (const name of failOpen) {
    const phase = down[name] ?? {};
    check(
      `fail-open: ${name} still serves the call`,
      phase.ok === true && phase.upstreamCalls === 1,
      `ok=${phase.ok} calls=${phase.upstreamCalls}`
    );
  }
  const storm = down.upstream5xx ?? {};
  check(
    "a 5xx storm still ends in the upstream error after four attempts",
    storm.ok === false && storm.kind === "http" && storm.status === 503 && storm.upstreamCalls === 4,
    `kind=${storm.kind} status=${storm.status} calls=${storm.upstreamCalls}`
  );
}

const server = startServer();
let booted = false;
try {
  booted = await waitForHealth();
  if (!booted) {
    console.error(`\nwrangler dev did not answer on ${BASE}/health within ${BOOT_TIMEOUT_MS / 1000}s.`);
    console.error(server.log().slice(-2_000));
  } else {
    await runChecks();
  }
} catch (err) {
  console.error(`\nruntime check threw: ${err instanceof Error ? err.message : String(err)}`);
  console.error(server.log().slice(-1_500));
  failures.push("runtime check completed");
} finally {
  stopServer(server.child);
  await sleep(500);
}

if (!booted) failures.push("harness booted");
console.log(
  `\n${failures.length ? `FAILED (${failures.length}): ${failures.join(", ")}` : "all runtime checks passed"}`
);
process.exit(failures.length ? 1 : 0);
