// What the upstream error log says, so the gate's numbers can be tuned from
// data instead of guesswork. Two kinds matter most: `blocked` rows are blocks
// Digikala really served us, and `wait` rows are callers the gate's queue
// handed back without ever reaching Digikala.
//
//   npm run stats                  # last 7 days, deployed database
//   npm run stats -- --days 30
//   npm run stats -- --local       # the local wrangler dev database
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DB = "digikala-mcp-errors";
const DAY_MS = 24 * 3600 * 1000;

const args = process.argv.slice(2);
const daysIdx = args.indexOf("--days");
const days = daysIdx >= 0 ? Number(args[daysIdx + 1]) : 7;
const local = args.includes("--local");
const target = local ? "--local" : "--remote";
const where = local ? "local database" : "deployed database";

if (!Number.isFinite(days) || days <= 0) {
  console.error("usage: node scripts/gate-stats.mjs [--days N] [--local]");
  process.exit(2);
}

// The installed CLI, run by the same node that runs this script: spawning an
// `npx.cmd` shim is refused on Windows, and resolving it here keeps the script
// working from any directory.
const WRANGLER = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));

// Wrangler prints its banner and the JSON payload on stdout; the payload is the
// only array in there.
function query(sql) {
  let out;
  try {
    out = execFileSync(process.execPath, [WRANGLER, "d1", "execute", DB, target, "--json", "--command", sql], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    });
  } catch (err) {
    const detail = `${err.stdout ?? ""}${err.stderr ?? ""}`.trim();
    throw new Error(`wrangler d1 execute failed${detail ? `:\n${detail.slice(0, 600)}` : ""}`);
  }
  const start = out.indexOf("[");
  const end = out.lastIndexOf("]");
  if (start < 0 || end < 0) throw new Error(`could not read wrangler output:\n${out.slice(0, 600)}`);
  return JSON.parse(out.slice(start, end + 1))[0]?.results ?? [];
}

const since = Date.now() - days * DAY_MS;

const byDay = query(
  `SELECT date(created_at/1000,'unixepoch') AS day, kind, COUNT(*) AS n FROM error_logs ` +
    `WHERE created_at >= ${since} GROUP BY day, kind ORDER BY day DESC`
);
const byTool = query(
  `SELECT tool, kind, COUNT(*) AS n FROM error_logs WHERE created_at >= ${since} ` +
    `GROUP BY tool, kind ORDER BY n DESC LIMIT 12`
);
const allTime = query("SELECT COUNT(*) AS rows_all, MIN(created_at) AS oldest, MAX(created_at) AS newest FROM error_logs")[0] ?? {};

const KINDS = ["blocked", "wait", "http", "network", "usage"];
const stamp = (ms) => (typeof ms === "number" ? new Date(ms).toISOString().replace("T", " ").slice(0, 16) : "-");

console.log(`digikala-mcp upstream log - last ${days} day(s), ${where}`);
if (!byDay.length) {
  console.log(`\nnothing recorded in this window.`);
} else {
  const perDay = new Map();
  for (const row of byDay) {
    const counts = perDay.get(row.day) ?? {};
    counts[row.kind] = row.n;
    perDay.set(row.day, counts);
  }
  const seen = [...new Set(byDay.map((r) => r.kind))];
  const width = Math.max(6, ...seen.map((k) => k.length));
  console.log(`\n${"day".padEnd(11)}${seen.map((k) => k.padStart(width + 1)).join("")}${"total".padStart(7)}`);
  for (const [day, counts] of perDay) {
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const cells = seen.map((k) => String(counts[k] ?? 0).padStart(width + 1)).join("");
    console.log(`${day.padEnd(11)}${cells}${String(total).padStart(7)}`);
  }
  const totals = {};
  for (const row of byDay) totals[row.kind] = (totals[row.kind] ?? 0) + row.n;
  console.log(`\nwindow totals: ${Object.entries(totals).map(([k, n]) => `${k} ${n}`).join(", ")}`);
}

if (byTool.length) {
  console.log("\nby tool (a call that failed here is what the agent saw):");
  for (const row of byTool) {
    const label = KINDS.includes(row.kind) ? row.kind : `kind:${row.kind}`;
    console.log(`  ${String(row.n).padStart(4)}  ${label.padEnd(9)} ${row.tool}`);
  }
}

console.log(
  `\nall time: ${allTime.rows_all ?? 0} rows, oldest ${stamp(allTime.oldest)}, newest ${stamp(allTime.newest)}`
);

const blocked = byDay.filter((r) => r.kind === "blocked").reduce((a, r) => a + r.n, 0);
const waited = byDay.filter((r) => r.kind === "wait").reduce((a, r) => a + r.n, 0);
const noGateData = local && !blocked && !waited;
if (noGateData) {
  console.log("\nread it like this: nothing to tune in this window - no blocks and no queue refusals.");
} else if (!blocked) {
  console.log(
    `\nread it like this: ${waited} caller(s) were handed back by the queue and no block was recorded - ` +
      "the gate may be queueing more than it has to, so loosen GATE_MIN_GAP_MS / GATE_COOLDOWN_MS in src/config.ts before tightening anything else."
  );
} else {
  console.log(
    `\nread it like this: ${blocked} real block(s), ${waited} caller(s) handed back by the queue. ` +
      "Blocks that stay clustered mean the gate is not holding - check GATE_MAX_INFLIGHT, and whether gate warnings show up in `wrangler tail`. " +
      "Many queue refusals with few blocks is the opposite: the gate has room to relax."
  );
}
