// Tools tests: filter honesty, ranking, validation, envelopes.
// Offline: pure logic + recorded fixtures, no network.
// Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { empty, facetsOf, pagerOf, sortId, stockCountOf, toCard, variantsOf } from "../dist/project.js";
import { clampLimit, clampPage } from "../dist/normalize.js";
import { estimateFlag, filterCards, searchConfidence, specDifferences } from "../dist/tools.js";
import { faFold } from "../dist/normalize.js";

// ---- fixtures: cards shaped exactly like toCard() output ----

const card = (over = {}) => ({
  id: 1,
  title: "X",
  price_toman: 10_000_000,
  price_before_toman: null,
  discount_percent: 0,
  rating_stars: 4.5,
  rating_count: 100,
  in_stock: true,
  seller: "S",
  badges: [],
  url: "https://www.digikala.com/product/dkp-1/x/",
  ...over,
});

// filterCards is imported from the real module (exported for tests), so the
// honesty tests below exercise production logic, never a copy.
const filterCardsLocal = filterCards;

test("null-star cards are excluded by min_rating, not assumed good", () => {
  const items = [
    card({ id: 1, rating_stars: null, rating_count: 2 }),
    card({ id: 2, rating_stars: 4.2, rating_count: 50 }),
  ];
  const kept = filterCardsLocal(items, { min_rating: 4 });
  assert.deepEqual(
    kept.map((c) => c.id),
    [2]
  );
});

test("min_rating still refuses a thin sample, even though its score is shown", () => {
  const items = [
    card({ id: 1, rating_stars: 5, rating_count: 2, rating_low_sample: true }),
    card({ id: 2, rating_stars: 4.2, rating_count: 50 }),
    card({ id: 3, rating_stars: 4.8, rating_count: 12 }),
  ];
  assert.deepEqual(
    filterCardsLocal(items, { min_rating: 4 }).map((c) => c.id),
    [2, 3],
    "a two-vote 5.0 is not a recommendation"
  );
  // Without a rating filter the thin sample is simply shown, like the site does.
  assert.equal(filterCardsLocal(items, {}).length, 3);
});

test("out-of-stock hidden by default, shown on opt-out", () => {
  const items = [card({ id: 1, in_stock: false, price_toman: null })];
  assert.equal(filterCardsLocal(items, {}).length, 0);
  assert.equal(filterCardsLocal(items, { only_marketable: false }).length, 1);
});

test("budget window filters on the page", () => {
  const items = [
    card({ id: 1, price_toman: 5_000_000 }),
    card({ id: 2, price_toman: 25_000_000 }),
  ];
  assert.deepEqual(
    filterCardsLocal(items, { max_price_toman: 10_000_000 }).map((c) => c.id),
    [1]
  );
  assert.deepEqual(
    filterCardsLocal(items, { min_price_toman: 10_000_000 }).map((c) => c.id),
    [2]
  );
});

test("has_discount keeps only discounted cards", () => {
  const items = [
    card({ id: 1, discount_percent: 0 }),
    card({ id: 2, discount_percent: 15 }),
  ];
  assert.deepEqual(
    filterCardsLocal(items, { has_discount: true }).map((c) => c.id),
    [2]
  );
  assert.equal(filterCardsLocal(items, {}).length, 2);
});

// The ranking used to be tested here by re-writing it inside the test - a copy
// that could not fail when the original did. It now runs through the real
// handler in tests/tool-runners.test.mjs (find_best_value ranks 302, 303, 301).

test("empty() envelope shape stays a success with next step", () => {
  const e = empty("nothing", "widen it", { pages_scanned: 2 });
  assert.deepEqual(e.items, []);
  assert.equal(e.returned, 0);
  assert.equal(e.suggestion, "widen it");
  assert.equal(e.pages_scanned, 2);
  assert.ok(e.attribution);
});

test("sort validation rejects unknown names", () => {
  assert.equal(sortId("bogus_sort"), null);
  assert.ok(sortId("cheapest"));
});

test("limits clamp hostile input", () => {
  assert.equal(clampLimit(99999), 30);
  assert.equal(clampLimit(-5), 1);
  assert.equal(clampPage(9999), 50);
});

test("cards carry price_rial alongside price_toman", () => {
  const c = toCard({
    id: 7,
    title_fa: "P",
    status: "marketable",
    rating: { rate: 90, count: 40 },
    default_variant: { price: { selling_price: 188000000 } },
  });
  assert.equal(c.price_toman, 18_800_000);
  assert.equal(c.price_rial, 188_000_000);
});

test("20-card payload stays under the 15KB context budget", () => {
  const items = Array.from({ length: 20 }, (_, i) => card({ id: i + 1 }));
  const bytes = Buffer.byteLength(JSON.stringify({ items }), "utf8");
  assert.ok(bytes < 15 * 1024, `payload ${bytes}B exceeds 15KB`);
});

test("pager stays an estimate, never a promise", () => {
  assert.deepEqual(
    pagerOf({ pager: { current_page: 2, total_pages: 5, total_items: 712 } }),
    { page: 2, total_pages: 5, total_items: 712 }
  );
});

// ---- price chart, batch and questions ----
//
// These three used to be tested by re-implementing the handler inside the test.
// The worst of them asserted a cap production does not have: it sliced the id
// list to 10, while get_products_batch rejects an 11th id outright. All three
// now run the real handlers in tests/tool-runners.test.mjs.

// ---- variants: per-variant price/seller, cheapest flags an empty page ----

const variantPayload = (over = {}) => ({
  id: 1,
  title_fa: "X",
  variants: [
    {
      id: 101,
      color: { title: "مشکی" },
      size: { title: "256GB" },
      price: { selling_price: 81000000, rrp_price: 90000000, discount_percent: 10, marketable_stock: 3 },
      status: "marketable",
      seller: { title: "S1", grade: { label: "عالی" }, properties: { is_trusted: true } },
      warranty: { title_fa: "W1" },
      lead_time: 0,
      has_best_price_in_last_month: true,
    },
    {
      id: 102,
      color: { title: "سفید" },
      price: { selling_price: 79000000, rrp_price: 79000000, discount_percent: 0, marketable_stock: 0 },
      status: "marketable_no_stock",
      seller: { title: "S2", grade: { label: "خوب" } },
      warranty: { title_fa: "W2" },
      lead_time: 1,
    },
  ],
  ...over,
});

test("variantsOf projects colour, seller and stock per variant", () => {
  const rows = variantsOf(variantPayload());
  assert.equal(rows.length, 2);
  assert.equal(rows[0].color, "مشکی");
  assert.equal(rows[0].size, "256GB");
  assert.equal(rows[0].price_toman, 8100000);
  assert.equal(rows[0].price_before_toman, 9000000);
  assert.equal(rows[0].discount_percent, 10);
  assert.equal(rows[0].seller, "S1");
  assert.equal(rows[0].seller_grade, "عالی");
  assert.equal(rows[0].seller_trusted, true);
  assert.equal(rows[0].best_price_last_month, true);
  assert.equal(rows[0].in_stock, true);
  // marketable_no_stock with zero stock is not sellable even with a price
  assert.equal(rows[1].in_stock, false);
  assert.equal(rows[1].best_price_last_month, false);
});

test("variantsOf tolerates object-shaped and missing variants", () => {
  const asObject = variantPayload({ variants: { 101: variantPayload().variants[0] } });
  assert.equal(variantsOf(asObject).length, 1);
  assert.deepEqual(variantsOf({ id: 9 }), []);
});

test("cheapest across variants reads off the projection", () => {
  const rows = variantsOf(variantPayload());
  const prices = rows.map((v) => v.price_toman).filter((p) => p !== null);
  assert.equal(Math.min(...prices), 7900000);
});

// The discovery search (2026-11-13) flattened the attribute facets into one
// node per attribute, keyed attribute_<id>, and moved variant stock onto the
// variant row. Both new shapes are read; the old ones above stay covered by
// the fixtures via the fallback paths.

test("facetsOf reads the flattened attribute_<id> facets", () => {
  const payload = facetPayload();
  delete payload.filters.attributes;
  payload.filters.attribute_2352 = {
    type: "checkbox",
    title: "نوع اتصال",
    options: [
      { id: 21576, title_fa: "بی‌سیم", title_en: "wireless" },
      { id: 0, title_fa: "bad" },
    ],
  };
  const f = facetsOf(payload);
  assert.equal(f.attributes[0].id, 2352, "the group id comes from the key's numeric suffix");
  assert.equal(f.attributes[0].title, "نوع اتصال");
  assert.deepEqual(
    f.attributes[0].options.map((o) => o.id),
    [21576]
  );
  assert.equal(f.attributes_truncated, undefined);
});

test("facetsOf reports the attribute cut instead of dropping groups silently", () => {
  const payload = facetPayload();
  delete payload.filters.attributes;
  for (let i = 1; i <= 21; i++) {
    payload.filters[`attribute_${i}`] = { title: `گروه ${i}`, options: [{ id: i, title_fa: "x" }] };
  }
  const f = facetsOf(payload);
  assert.equal(f.attributes.length, 20);
  assert.equal(f.total_attributes, 21);
  assert.equal(f.attributes_truncated, true);
});

test("stockCountOf reads variant-row stock, falling back to the price field", () => {
  // Discovery shape: stock rides on the variant row.
  const discovery = {
    default_variant: { marketable_stock: 7, price: { selling_price: 100_000 } },
    variants: [{ marketable_stock: 2, price: { selling_price: 90_000 } }],
  };
  assert.equal(stockCountOf(discovery), 7);
  // Old shape (offers, cached payloads): stock sits inside price.
  const legacy = {
    default_variant: { price: { selling_price: 100_000, marketable_stock: 4 } },
    variants: [],
  };
  assert.equal(stockCountOf(legacy), 4);
});

// ---- facets: filter discovery from a recorded search shape ----

const facetPayload = () => ({
  filters: {
    brands: {
      type: "checkbox",
      title: "برند",
      options: [
        { id: 8, title_fa: "آی بی ام", title_en: "IBM" },
        { id: 0, title_fa: "bad", title_en: "bad" },
      ],
    },
    color_palettes: {
      type: "checkbox",
      title: "رنگ",
      options: [{ id: 1, title: "صورتی", hex_code: "#ff69b4" }],
    },
    categories: {
      type: "category_list",
      title: "دسته‌بندی",
      options: [{ id: 11, title_fa: "گوشی موبایل", title_en: "mobile-phone" }],
    },
    price: { type: "slider", title: "محدوده قیمت", options: { min: 920000, max: 726460000 } },
    seller_types: {
      type: "checkbox",
      title: "نوع فروشنده",
      options: [
        { id: "trusted", title: "فروشنده برگزیده" },
        { id: "roosta", title: "کسب و کارهای بومی" },
      ],
    },
    attributes: {
      type: "nested_list",
      title: "ویژگی‌ها",
      options: [
        {
          type: "checkbox",
          title: "حافظه داخلی",
          id: 2251,
          options: [
            { id: 19460, title_fa: "128 گیگابایت" },
            { id: 0, title_fa: "bad" },
          ],
        },
      ],
    },
  },
});

test("facetsOf maps brands, colours, categories, price and attributes", () => {
  const f = facetsOf(facetPayload());
  assert.deepEqual(
    f.brands.map((b) => b.id),
    [8]
  );
  assert.equal(f.brands[0].title_en, "IBM");
  assert.equal(f.colors[0].hex, "#ff69b4");
  assert.equal(f.categories[0].title_fa, "گوشی موبایل");
  assert.equal(f.price_min_toman, 92000);
  assert.equal(f.price_max_toman, 72646000);
  assert.deepEqual(
    f.seller_types.map((s) => s.id),
    ["trusted", "roosta"]
  );
  assert.equal(f.attributes[0].title, "حافظه داخلی");
  assert.deepEqual(
    f.attributes[0].options.map((o) => o.id),
    [19460]
  );
});

test("facetsOf survives missing filters without crashing", () => {
  const f = facetsOf({});
  assert.deepEqual(f.brands, []);
  assert.equal(f.price_min_toman, null);
});

// v0.6.2: brand facets carry upstream match counts so zero-match brands are
// visible instead of masquerading as relevant ones.

test("facetsOf surfaces and ranks brand match counts", () => {
  const payload = facetPayload();
  payload.filters.brands.options.unshift(
    { id: 10, title_fa: "اپل", title_en: "Apple", product_count: 42 },
    { id: 11, title_fa: "بی برند", title_en: null, count: 0 }
  );
  const f = facetsOf(payload);
  assert.equal(f.brands[0].id, 10);
  assert.equal(f.brands[0].match_count, 42);
  // a confirmed zero outranks an unknown count
  assert.equal(f.brands[1].id, 11);
  assert.equal(f.brands[1].match_count, 0);
  assert.equal(f.brands[f.brands.length - 1].id, 8);
  assert.equal(f.brands[f.brands.length - 1].match_count, null);
});

test("facetsOf keeps counts null when upstream sends none", () => {
  const f = facetsOf(facetPayload());
  assert.deepEqual(
    f.brands.map((b) => b.match_count),
    [null]
  );
});

// v0.6.2: search confidence - Digikala ORs tokens, so a query with no exact
// match still returns "relevant-ish" items. Name the unmatched terms.

test("searchConfidence flags queries whose terms never co-occur", () => {
  const items = [
    card({ id: 1, title: "کتاب شوهر اهو خانم اثر علی محمد افغانی" }),
    card({ id: 2, title: "چراغ نفتی گرد سوز مدل 1025" }),
  ];
  const c = searchConfidence("قندانور ذغالی افغانی ناکجا", items);
  assert.equal(c.low_confidence, true);
  assert.deepEqual([...c.unmatched_terms].sort(), ["ذغالی", "قندانور", "ناکجا"]);
  assert.ok(c.confidence_note.includes("قندانور"));
  assert.ok(c.confidence_note.includes("partial matches"));
});

test("searchConfidence reports no flag when every result carries every term", () => {
  const items = [card({ id: 1, title: "هدفون بی سیم مدل x" })];
  const c = searchConfidence("هدفون بی سیم", items);
  assert.equal(c.low_confidence, undefined);
  assert.equal(c.unmatched_terms, undefined);
  assert.equal(c.confidence_note, undefined);
  assert.equal(c.items_with_all_terms, 1);
});

test("searchConfidence ignores single-term queries and empty lists", () => {
  assert.deepEqual(searchConfidence("هدفون", [card({ title: "قندانور" })]), {});
  assert.deepEqual(searchConfidence("هدفون بی سیم", []), {});
});

test("estimateFlag trips when the pager sits on the 50-page cap", () => {
  // The page count is the signal, not total_items: near-cap counts of 895-949
  // used to pass unflagged while the number was really a ceiling.
  assert.equal(estimateFlag({ total_items: 1000, total_pages: 50 }).estimate_capped, true);
  assert.equal(estimateFlag({ total_items: 914, total_pages: 46 }).estimate_capped, undefined);
  assert.deepEqual(estimateFlag({ total_items: 791, total_pages: 40 }), {});
  assert.deepEqual(estimateFlag({ total_items: 999, total_pages: 5 }), {});
});

// v0.6.2: seller grading must follow the storefront behind the quoted price,
// not Digikala's product-default service (live: two budget queries graded a
// seller absent from every pick).

import { sellerForCard } from "../dist/tools.js";

const rawWithVariants = (sellers) => ({
  id: 1,
  status: "marketable",
  default_variant: {
    price: { selling_price: 5_000_000 },
    seller: { title: sellers[0].name, code: sellers[0].code, grade: { label: "خیلی خوب" }, properties: { is_trusted: true } },
  },
  variants: sellers.map((s, i) => ({
    id: 100 + i,
    price: { selling_price: s.price_rial, marketable_stock: 3 },
    status: "marketable",
    seller: { title: s.name, code: s.code, grade: { label: s.grade }, properties: { is_trusted: true } },
    warranty: { title_fa: s.warranty ?? null },
  })),
});

test("sellerForCard grades the variant carrying the card's exact price", () => {
  const raw = rawWithVariants([
    { name: "پیشفرض", code: "DEF", grade: "عالی", price_rial: 5_000_000 },
    { name: "زاگرس", code: "ZGR", grade: "خوب", price_rial: 4_430_000, warranty: "گارانتی زاگرس" },
  ]);
  const card = { seller: "زاگرس", price_toman: 443_000 };
  const { seller, source } = sellerForCard(raw, card);
  assert.equal(source, "variant_match");
  assert.equal(seller.code, "ZGR");
  assert.equal(seller.grade, "خوب");
});

test("sellerForCard falls back to the product default when no variant row matches", () => {
  // The variants list carries no row for this seller/price pair, but the
  // default block IS the card's seller - its grade is honest to use.
  const raw = {
    id: 1,
    status: "marketable",
    default_variant: {
      price: { selling_price: 5_000_000 },
      seller: { title: "پیشفرض", code: "DEF", grade: { label: "عالی" }, properties: { is_trusted: true } },
    },
  };
  const card = { seller: "پیشفرض", price_toman: 500_000 };
  const { seller, source } = sellerForCard(raw, card);
  assert.equal(source, "product_default");
  assert.equal(seller.code, "DEF");
});

test("sellerForCard degrades to the search card when grades mismatch", () => {
  const raw = rawWithVariants([{ name: "دیگری", code: "OTH", grade: "عالی", price_rial: 9_000_000 }]);
  const card = { seller: "زاگرس", price_toman: 443_000 };
  const { seller, source } = sellerForCard(raw, card);
  assert.equal(source, "search_card");
  assert.equal(seller.name, "زاگرس");
  assert.equal(seller.grade, null);
});

// ---- specDifferences: group-scoped keys, identical attrs dropped ----

const specRaw = (groups) => ({
  specifications: groups.map(([title, attrs]) => ({
    title,
    attributes: attrs.map(([t, v]) => ({ title: t, values: [v] })),
  })),
});

test("specDifferences keeps identical attributes out", () => {
  const raws = [
    specRaw([["ابعاد", [["وزن", "200 گرم"], ["رنگ", "مشکی"]]]]),
    specRaw([["ابعاد", [["وزن", "200 گرم"], ["رنگ", "سفید"]]]]),
  ];
  const diffs = specDifferences(raws, [1, 2]);
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].attribute, "رنگ");
  assert.equal(diffs[0].group, faFold("ابعاد"));
});

test("specDifferences never merges same-titled attrs from different groups", () => {
  const raws = [
    specRaw([
      ["ابعاد", [["وزن", "200 گرم"]]],
      ["بسته‌بندی", [["وزن", "250 گرم"]]]]),
    specRaw([
      ["ابعاد", [["وزن", "210 گرم"]]],
      ["بسته‌بندی", [["وزن", "250 گرم"]]]])];
  const diffs = specDifferences(raws, [1, 2]);
  // Only the ابعاد/وزن row differs; the بسته‌بندی/وزن row is identical twice.
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].attribute, "وزن");
  assert.equal(diffs[0].group, faFold("ابعاد"));
});

test("specDifferences honours the group filter across group + title", () => {
  const raws = [
    specRaw([["باتری", [["ظرفیت", "5000"]]]]),
    specRaw([["باتری", [["ظرفیت", "6000"]]]]),
  ];
  assert.equal(specDifferences(raws, [1, 2], { specGroup: "نمایش" }).length, 0);
  assert.equal(specDifferences(raws, [1, 2], { specGroup: "باتری" }).length, 1);
});
