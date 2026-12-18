// Regression tests for bugs found by auditing the projection against live
// Digikala payloads (2026-09-24). Every shape here is a real one.
//
//   1. advantages/disadvantages arrive as ARRAYS, and the old string-only
//      short() silently turned them into null
//   2. marketable_stock is often ABSENT (not 0) - a missing field must not
//      read as "out of stock"
//   3. clothing carries colour and size in themes[], not in color/size
//   4. an inactive product is a truthy {is_inactive:true} shell
//   5. Latin queries are folded but never lower-cased, so a case-sensitive
//      includes() reported "galaxy s25" as unmatched
// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { commentsOf, toCard, variantsOf } from "../dist/project.js";
import { short, shortList } from "../dist/normalize.js";
import { searchConfidence } from "../dist/tools.js";

// --- 1. list-shaped free-text fields ----------------------------------------

test("shortList joins an array of points into one string", () => {
  assert.equal(shortList(["باطری خوب", "دوربین خوب"], 90), "باطری خوب، دوربین خوب");
});

test("shortList leaves a plain string alone", () => {
  assert.equal(shortList("یک رشته", 90), "یک رشته");
});

test("shortList returns null for an empty or missing list", () => {
  assert.equal(shortList([], 90), null);
  assert.equal(shortList(undefined, 90), null);
  assert.equal(shortList([null, ""], 90), null);
});

test("shortList keeps each item within the budget", () => {
  const out = shortList(["a".repeat(80), "b".repeat(80)], 90, "، ");
  assert.ok(out.includes("، "));
  assert.ok(out.length <= 90 * 2 + 2);
});

test("short still ignores non-strings, so string-only callers are unaffected", () => {
  assert.equal(short(["الف", "ب"]), null);
});

// --- commentsOf carries pros and cons that used to vanish -------------------

test("commentsOf keeps the pros and cons Digikala sends as arrays", () => {
  const rows = commentsOf(
    [
      {
        rate: 5,
        body: "خوب بود",
        is_buyer: true,
        relative_date: "دیروز",
        reactions: { likes: 2 },
        title: "خلاصه تجربه",
        advantages: ["باطری خوب", "دوربین خوب"],
        disadvantages: ["وزن زیاد"],
      },
    ],
    10
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "خلاصه تجربه");
  assert.ok(rows[0].advantage.includes("باطری خوب"));
  assert.ok(rows[0].advantage.includes("دوربین خوب"));
  assert.equal(rows[0].disadvantage, "وزن زیاد");
});

test("commentsOf still tolerates comments with no pros or cons at all", () => {
  const rows = commentsOf([{ rate: 4, body: "معمولی", is_buyer: false }], 10);
  assert.equal(rows[0].advantage, null);
  assert.equal(rows[0].disadvantage, null);
  assert.equal(rows[0].title, null);
});

// --- 2. a missing stock count is not an empty shelf ------------------------

const noStockVariant = {
  id: 7001,
  status: "marketable",
  color: { title: "مشکی" },
  price: { selling_price: 128900000, discount_percent: 0 },
  seller: { title: "Seller X" },
};

test("variantsOf treats a variant with no marketable_stock as available", () => {
  const rows = variantsOf({ variants: [noStockVariant] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].in_stock, true);
  assert.equal(rows[0].price_toman, 12890000);
});

test("variantsOf still reports a genuinely empty shelf as out of stock", () => {
  const rows = variantsOf({
    variants: [{ ...noStockVariant, price: { ...noStockVariant.price, marketable_stock: 0 } }],
  });
  assert.equal(rows[0].in_stock, false);
});

test("variantsOf keeps a zero-priced variant out of stock", () => {
  const rows = variantsOf({
    variants: [{ ...noStockVariant, price: { selling_price: 0, marketable_stock: 5 } }],
  });
  assert.equal(rows[0].in_stock, false);
});

test("variantsOf treats an explicit no-stock status as out of stock", () => {
  const rows = variantsOf({ variants: [{ ...noStockVariant, status: "marketable_no_stock" }] });
  assert.equal(rows[0].in_stock, false);
});

// --- 3. clothing keeps colour and size apart --------------------------------

const shirtVariant = {
  id: 52945080,
  status: "marketable",
  price: { selling_price: 128900000, discount_percent: 0 },
  themes: [
    { label: "سایز", type: "sized", value: { title: "XXL", nature: "alpha" } },
    {
      label: "رنگ",
      type: "colored",
      value: { title: "آبی دودی", nature: "color", hex_code: "#52798d" },
    },
  ],
  // Digikala leaves these absent on clothing, and crams both into size
  color: undefined,
  size: { title: "آبی دودی - XXL" },
};

test("variantsOf reads colour and size out of themes for clothing", () => {
  const rows = variantsOf({ variants: [shirtVariant] });
  assert.equal(rows[0].color, "آبی دودی");
  assert.equal(rows[0].size, "XXL");
});

test("variantsOf prefers a real color.title when upstream provides one", () => {
  const rows = variantsOf({
    variants: [{ ...shirtVariant, color: { title: "مشکی" }, size: null }],
  });
  assert.equal(rows[0].color, "مشکی");
});

test("variantsOf still works for electronics with no themes at all", () => {
  const rows = variantsOf({
    variants: [{ id: 1, status: "marketable", color: { title: "سرمه ای" }, size: null, price: { selling_price: 10000, marketable_stock: 2 } }],
  });
  assert.equal(rows[0].color, "سرمه ای");
  assert.equal(rows[0].size, null);
  assert.equal(rows[0].in_stock, true);
});

// --- 4. an inactive product is not a product with no price -------------------

test("toCard gives no id and no price for an inactive product shell", () => {
  const card = toCard({ is_inactive: true });
  assert.equal(card.id, 0);
  assert.equal(card.title, "");
  assert.equal(card.price_toman, null);
  assert.equal(card.in_stock, false);
});

// --- 5. confidence survives Latin casing ------------------------------------

test("searchConfidence does not call a Latin query unmatched because of case", () => {
  const items = [
    { title: "گوشی موبایل سامسونگ مدل Galaxy S25 FE" },
    { title: "گوشی موبایل سامسونگ مدل Galaxy S25 Ultra" },
  ];
  const out = searchConfidence("galaxy s25", items);
  assert.equal(out.low_confidence, undefined);
  assert.equal(out.unmatched_terms, undefined);
});

test("searchConfidence still flags a term that is in no title at all", () => {
  const items = [{ title: "گوشی موبایل سامسونگ مدل Galaxy S25" }];
  const out = searchConfidence("galaxy s25 قورون", items);
  assert.equal(out.low_confidence, true);
  assert.deepEqual(out.unmatched_terms, ["قورون"]);
});

test("searchConfidence reports how many items carry every term", () => {
  const items = [
    { title: "گوشی موبایل سامسونگ مدل Galaxy S25 FE" },
    { title: "قاب گوشی سامسونگ" },
  ];
  const out = searchConfidence("گوشی سامسونگ", items);
  assert.equal(out.items_with_all_terms, 2);
  // Both terms are present somewhere, so no low_confidence - but the count
  // is there so a caller can see how much of the page is a real match.
  assert.equal(out.low_confidence, undefined);
});

test("searchConfidence keeps a partial page visible without low_confidence", () => {
  const items = [
    { title: "گوشی موبایل سامسونگ مدل Galaxy S25 FE" },
    { title: "قاب گوشی" },
  ];
  const out = searchConfidence("گوشی سامسونگ", items);
  assert.equal(out.low_confidence, undefined);
  assert.equal(out.items_with_all_terms, 1);
  assert.ok(out.confidence_note.includes("1 of 2"));
  assert.equal(typeof out.confidence_note, "string");
});
