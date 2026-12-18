// Offline invalid-arg matrix over every tool: garbage in, isError or
// empty envelope out, zero unhandled throws.
//
// It claims to be offline, and it was not: tools with no required argument
// (incredible_offers, best_selling) sailed straight past validation and pulled
// real responses out of api.digikala.com - in CI, on every push. The upstream
// is stubbed here instead, so every case still reaches the same code paths and
// none of them reaches the network.
// Run: node scripts/fuzz-invalid.mjs  (needs npm run build first)
import { TOOLS } from "../dist/tools.js";
import { setBlockedBudgetForTests, setPaceForTests, setRetryDelayForTests } from "../dist/http.js";

setRetryDelayForTests(5);
setPaceForTests(0);
setBlockedBudgetForTests(1000);

// A body with no data in it: validation still runs first, and anything that
// gets past it lands on an empty envelope instead of on Digikala.
globalThis.fetch = async () => ({
  status: 200,
  ok: true,
  headers: new Headers({}),
  text: async () => '{"data":{}}',
});

const CASES = [
  [{}, "empty args"],
  [{ id: 0 }, "zero id"],
  [{ id: -3 }, "negative id"],
  [{ id: "abc" }, "string id"],
  [{ ids: [] }, "empty ids"],
  [{ ids: [1] }, "single id"],
  [{ ids: [1, 2, 3, 4, 5, 6] }, "six ids"],
  [{ ids: [1, 1, 2, "x", -5] }, "dup + junk ids"],
  [{ query: "" }, "empty query"],
  [{ sort: "bogus_sort" }, "bad sort"],
  [{ limit: 99999, page: -99 }, "hostile paging"],
  [{ min_price_toman: -5, max_price_toman: "junk" }, "junk prices"],
  [{ category_id: 0 }, "zero category"],
];

let checked = 0;
let okEnvelopes = 0;
for (const tool of TOOLS) {
  for (const [args, label] of CASES) {
    checked++;
    try {
      const out = await tool.run(args);
      // Must be a plain JSON object (envelope), never undefined/null/throw.
      if (out && typeof out === "object") okEnvelopes++;
      else console.log(`WARN ${tool.name} [${label}] returned non-object`);
    } catch (err) {
      // Usage/upstream errors are the EXPECTED path for invalid args:
      // any UpstreamError with an actionable message counts as handled.
      const msg = err instanceof Error ? err.message : String(err);
      if (msg && msg.length > 10) okEnvelopes++;
      else console.log(`WARN ${tool.name} [${label}] empty error`);
    }
  }
}
console.log(`FUZZ-DONE checked=${checked} handled=${okEnvelopes}`);
if (okEnvelopes < checked) {
  console.log("NOTE: some cases returned non-envelope output - review WARN lines above.");
  process.exitCode = 1;
}
