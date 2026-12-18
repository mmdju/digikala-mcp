// Live regression for the three 0.6.2 scenarios (hits Digikala directly).
import { TOOLS } from "../dist/tools.js";
const run = (name, args) => TOOLS.find((t) => t.name === name).run(args);

// 1. budget headphones: the graded seller must now belong to a pick (or be
//    honestly labelled search_card when Digikala has no grade for it).
const bv = await run("find_best_value", { query: "هدفون بی سیم", budget_toman: 500000, limit: 3 });
console.log("--- 1. find_best_value seller consistency");
console.log("picks sellers:", bv.picks.map((p) => p.seller));
console.log("graded:", bv.top_pick_seller?.name, "| source:", bv.top_pick_seller_source, "| warranty:", bv.top_pick_warranty);
const gradedIsPick = bv.picks.some((p) => p.seller === bv.top_pick_seller?.name);
console.log(gradedIsPick || bv.top_pick_seller_source === "search_card" ? "PASS" : "FAIL");

// 2. gibberish query: must now carry low_confidence + unmatched_terms, and
//    estimate_capped when the fuzzy count sits at the ceiling.
const gb = await run("search_digikala", { query: "قندانور ذغالی افغانی ناکجا", limit: 3 });
console.log("--- 2. gibberish query confidence");
console.log("low_confidence:", gb.low_confidence, "| unmatched:", gb.unmatched_terms, "| estimate_capped:", gb.estimate_capped);
console.log(gb.low_confidence && gb.unmatched_terms?.length ? "PASS" : "FAIL");

// 3. page clamp: page 999 must say so.
const pc = await run("search_digikala", { query: "هدفون بی سیم", page: 999, limit: 3 });
console.log("--- 3. page clamp honesty");
console.log("page:", pc.page, "| clamped:", pc.page_clamped, "| requested:", pc.page_requested);
console.log(pc.page_clamped && pc.page_requested === 999 ? "PASS" : "FAIL");

// 4. bonus: a clean query must NOT be flagged low-confidence.
const ok = await run("search_digikala", { query: "هدفون بی سیم", limit: 5 });
console.log("--- 4. clean query stays silent");
console.log("low_confidence:", ok.low_confidence, "| estimate_capped:", ok.estimate_capped);
console.log(!ok.low_confidence ? "PASS" : "FAIL");
