// Live verification for this round of fixes: browse+budget sort parity,
// group-scoped compare differences, and the batch early-failure semantic.
// Run: npm run build && node scripts/verify-fixes-live.mjs (needs network)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({ command: "node", args: ["dist/index.js"] });
const client = new Client({ name: "verify-fixes", version: "0.1.0" }, { capabilities: {} });
await client.connect(transport);

async function call(name, args) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content?.[0]?.text || "";
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* error text */ }
  return { isError: !!res.isError, parsed, text };
}

let failures = 0;
const check = (label, cond, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} ${label}${detail ? " | " + detail : ""}`);
  if (!cond) failures++;
};

// 1. browse_category with a budget auto-switches to cheapest sort.
const b = await call("browse_category", { category_id: 22, max_price_toman: 2_000_000, limit: 5 });
const bPrices = (b.parsed?.items ?? []).map((c) => c.price_toman).filter((p) => typeof p === "number");
check("browse+budget sorts cheapest", b.parsed?.sort?.includes("ارزان") && bPrices.every((p) => p <= 2_000_000), `sort=${b.parsed?.sort} n=${bPrices.length}`);

// 2. compare spec_differences carry group + attribute (no merged rows).
const s = await call("search_digikala", { query: "لپ تاپ", limit: 2 });
const ids = (s.parsed?.items ?? []).map((c) => c.id);
if (ids.length >= 2) {
  const c = await call("compare_products", { ids });
  const rows = c.parsed?.spec_differences ?? [];
  check("compare rows carry group", rows.length === 0 || (rows[0].group && rows[0].attribute), `rows=${rows.length}`);
} else {
  check("compare rows carry group", false, "no ids from search");
}

// 3. batch: dead id anywhere -> missing_ids, live cards still returned.
const dead = await call("get_products_batch", { ids: [999999999, ids[0] ?? 1] });
check("batch dead id becomes missing_ids", !dead.isError && (dead.parsed?.missing_ids ?? []).includes(999999999));

// 4. batch: live id first, dead id later -> partial answer with missing_ids.
if (ids.length) {
  const part = await call("get_products_batch", { ids: [ids[0], 999999999] });
  check("batch partial answer keeps card", !part.isError && part.parsed?.items?.length === 1 && (part.parsed?.missing_ids ?? []).length === 1);
} else {
  check("batch partial answer keeps card", false, "no ids from search");
}

await client.close();
console.log(failures ? `VERIFY-FAILED ${failures}` : "VERIFY-DONE");
process.exitCode = failures ? 1 : 0;
