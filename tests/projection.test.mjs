// Projection tests against recorded payload shapes, not the live API.
// The three shapes below are the ones that actually bite:
//   1. a marketable product, where default_variant is an object with price
//   2. an out-of-stock product, where default_variant is an EMPTY ARRAY
//   3. a variant list, where default_variant is an array of variants
// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { brandMatches, cardsOf, empty, pagerOf, sellerOf, sellersOfProduct, sortId, toCard, variantsOf } from "../dist/project.js";

const ZWNJ = "\u200C";
const SITE = "https://www.digikala.com";

const marketable = {
  id: 123,
  title_fa: "Headphone A",
  status: "marketable",
  url: { uri: "/product/dkp-123/headphone-a/" },
  rating: { rate: 98.57, count: 14 },
  default_variant: {
    price: {
      selling_price: 188000000, // Rials
      rrp_price: 200000000,
      discount_percent: 6,
      marketable_stock: 3,
      is_incredible: true,
      badge: { title: "Fast" },
    },
    seller: {
      title: "Seller X",
      code: "sx",
      grade: { label: "Excellent" },
      properties: { is_trusted: true },
    },
    properties: { in_digikala_warehouse: true },
  },
};

// Out of stock: default_variant comes back as an empty array, not an object.
const outOfStock = {
  id: 9,
  title_fa: "Gone",
  status: "unavailable",
  url: { uri: "/product/dkp-9/gone/" },
  rating: { rate: 100, count: 1 },
  default_variant: [],
};

test("a marketable product projects to a compact card", () => {
  const card = toCard(marketable);
  assert.equal(card.id, 123);
  assert.equal(card.price_toman, 18_800_000); // Rials -> Toman
  assert.equal(card.price_before_toman, 20_000_000);
  assert.equal(card.discount_percent, 6);
  assert.equal(card.rating_stars, 4.9);
  assert.equal(card.rating_count, 14);
  assert.equal(card.in_stock, true);
  assert.equal(card.seller, "Seller X");
  assert.equal(card.url, `${SITE}/product/dkp-123/headphone-a/`);
  assert.deepEqual(card.badges, [
    "Fast",
    `شگفت${ZWNJ}انگیز`,
    `انبار دیجی${ZWNJ}کالا`,
    "فروشنده معتبر",
  ]);
});

test("the row's picture comes with the row", () => {
  /* The host already sizes it in the address — 300×300, which is exactly what a
     listing card wants — so all this does is pick which of the two it sends and
     refuse anything that is not an address. Before it, every card this server
     produced said it had no picture, and there was no way to tell that apart
     from a product with no photo. */
  const card = toCard({
    ...marketable,
    images: { main: { url: ["https://cdn.example/p.jpg"], webp_url: ["https://cdn.example/p.webp"] } },
  });
  assert.equal(card.image, "https://cdn.example/p.jpg");
  // A row the host sent no picture for is null, not absent.
  assert.equal(toCard(marketable).image, null);
  // …and a picture-shaped thing that is not an address is not handed on.
  assert.equal(toCard({ ...marketable, images: { main: { url: ["javascript:alert(1)"] } } }).image, null);
});

test("an out-of-stock item (empty default_variant array) degrades cleanly", () => {
  const card = toCard(outOfStock);
  assert.equal(card.price_toman, null);
  assert.equal(card.in_stock, false);
  // The site shows a number at one review, so the score is reported - but the
  // sample is flagged, and min_rating still refuses to act on it.
  assert.equal(card.rating_stars, 5);
  assert.equal(card.rating_low_sample, true);
  assert.equal(card.rating_count, 1);
  assert.equal(card.seller, null);
  assert.deepEqual(card.badges, []);
  assert.equal(card.url, `${SITE}/product/dkp-9/gone/`);
});

test("a default_variant that is a variant list still yields a price", () => {
  const card = toCard({
    id: 5,
    title_fa: "V",
    status: "marketable",
    rating: { rate: 90, count: 40 },
    default_variant: [{ price: { selling_price: 4950000 }, seller: { title: "S" } }],
  });
  assert.equal(card.price_toman, 495_000);
  assert.equal(card.in_stock, true);
  assert.equal(card.rating_stars, 4.5);
  assert.equal(card.seller, "S");
});

test("a crossed-out price is dropped when it is not actually higher", () => {
  const card = toCard({
    id: 1,
    title_fa: "P",
    status: "marketable",
    rating: { rate: 80, count: 20 },
    default_variant: { price: { selling_price: 1000, rrp_price: 900 } },
  });
  assert.equal(card.price_toman, 100);
  assert.equal(card.price_before_toman, null);
});

test("cardsOf ignores a non-list and skips junk entries", () => {
  assert.deepEqual(cardsOf(null), []);
  assert.deepEqual(cardsOf("nope"), []);
  assert.equal(cardsOf([null, marketable, 7, outOfStock]).length, 2);
});

test("seller details survive the projection", () => {
  const seller = sellerOf(marketable);
  assert.equal(seller.name, "Seller X");
  assert.equal(seller.grade, "Excellent");
  assert.equal(seller.trusted, true);
  assert.equal(seller.official, false);
  assert.equal(sellerOf(outOfStock), null);
});

test("sort names map to Digikala's numeric ids", () => {
  assert.equal(sortId("cheapest").id, 20);
  assert.equal(sortId("buyers_choice").id, 27);
  assert.equal(sortId("BUYERS CHOICE").id, 27); // case and spaces normalise
  assert.equal(sortId("bogus"), null);
  assert.equal(sortId("constructor"), null, "prototype keys are not sort names");
});

test("the pager is flattened and stays an estimate", () => {
  assert.deepEqual(pagerOf({ pager: { current_page: 2, total_pages: 5, total_items: 712 } }), {
    page: 2,
    total_pages: 5,
    total_items: 712,
  });
  assert.deepEqual(pagerOf({}), { page: 1, total_pages: 1, total_items: 0 });
});

test("an empty result is still a success envelope with a next step", () => {
  const envelope = empty("nothing found", "widen the query", { pages_scanned: 2 });
  assert.deepEqual(envelope.items, []);
  assert.equal(envelope.returned, 0);
  assert.equal(envelope.message, "nothing found");
  assert.equal(envelope.suggestion, "widen the query");
  assert.equal(envelope.pages_scanned, 2);
  assert.equal(empty("nothing found").suggestion, undefined);
});

// T006: price_rial rides alongside price_toman on every card

test("price_rial mirrors selling price in Rials", () => {
  const card = toCard({
    id: 21,
    title_fa: "R",
    status: "marketable",
    rating: { rate: 90, count: 40 },
    default_variant: { price: { selling_price: 4950000 } },
  });
  assert.equal(card.price_toman, 495_000);
  assert.equal(card.price_rial, 4_950_000);
});

test("price_rial is null when the product has no price", () => {
  const card = toCard({ id: 9, title_fa: "Gone", status: "unavailable", default_variant: [] });
  assert.equal(card.price_toman, null);
  assert.equal(card.price_rial, null);
});

// Brand name to id/code (brand_lookup): options are the brand facet rows a
// search returns (id, code, titles, url, optional product_count).

const brandOptions = [
  { id: 4, code: "asus", title_fa: "ایسوس", title_en: "ASUS", is_premium: false, url: { uri: "/brand/asus/" }, product_count: 12 },
  { id: 5, code: "apple", title_fa: "اپل", title_en: "Apple", is_premium: true, url: { uri: "/brand/apple/" } },
  { id: 6, code: "acer", title_fa: "ایسر", title_en: "Acer", is_premium: false, url: { uri: "/brand/acer/" } },
  { id: 0, title_fa: "بدون شناسه" },
];

test("brandMatches folds Persian and matches both titles", () => {
  const hits = brandMatches(brandOptions, "ایسوس");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 4);
  assert.equal(hits[0].code, "asus");
  assert.equal(hits[0].title_en, "ASUS");
  assert.equal(hits[0].url, "https://www.digikala.com/brand/asus/");
  assert.equal(hits[0].match_count, 12);
  assert.deepEqual(brandMatches(brandOptions, "asus").map((b) => b.id), [4], "English works too");
  assert.deepEqual(brandMatches(brandOptions, "ap").map((b) => b.id), [5]);
});

test("brandMatches ranks exact before prefix before mid-string", () => {
  // "ای" prefixes ایسوس and ایسر; اپل shares no letters and must not appear.
  assert.deepEqual(brandMatches(brandOptions, "ای").map((b) => b.id), [4, 6]);
  assert.deepEqual(brandMatches(brandOptions, "سر").map((b) => b.id), [6], "mid-string still matches");
  assert.equal(brandMatches(brandOptions, "ای", 1).length, 1, "the limit is honoured");
  assert.equal(brandMatches(brandOptions, "ایسوس")[0].premium, false);
  assert.equal(brandMatches(brandOptions, "اپل")[0].premium, true);
  assert.equal(brandMatches(brandOptions, "اپل")[0].match_count, null);
});

test("brandMatches survives an empty or malformed payload", () => {
  assert.deepEqual(brandMatches(undefined, "x"), []);
  assert.deepEqual(brandMatches([], "x"), []);
  assert.deepEqual(brandMatches(brandOptions, "  "), []);
});

// T007: every storefront behind one product (product_sellers)

const sellerRow = (id, title, price, extra = {}) => ({
  id: id * 100,
  price: { selling_price: price },
  seller: {
    id,
    title,
    code: `code${id}`,
    url: `https://www.digikala.com/seller/code${id}/`,
    grade: { label: "عالی" },
    properties: { is_trusted: true, is_official: false },
    stars: 5,
    rating: {
      total_rate: 88,
      total_count: 2384,
      commitment: 99.5,
      no_return: 100,
      on_time_shipping: 98.7,
    },
    registration_date: "5 سال و 2 ماه",
  },
  status: "marketable",
  color: { title: "مشکی" },
  ...extra,
});

test("sellersOfProduct groups the variant rows by seller and sorts cheapest first", () => {
  const raw = {
    variants: [
      sellerRow(2, "فروشنده دو", 1_000_000),
      sellerRow(1, "دیجی‌کالا", 900_000),
      sellerRow(1, "دیجی‌کالا", 1_200_000, { status: "marketable_no_stock" }),
    ],
  };
  const out = sellersOfProduct(raw);
  assert.equal(out.length, 2);
  assert.equal(out[0].id, 1); // cheapest offer wins the sort
  assert.equal(out[0].offers, 2);
  assert.equal(out[0].cheapest_toman, 90_000);
  assert.equal(out[0].in_stock_offers, 1, "the no-stock row does not count as buyable");
  assert.equal(out[0].commitment, 99.5);
  assert.equal(out[0].registration, "5 سال و 2 ماه");
  assert.deepEqual(out[0].colours, ["مشکی"]);
  assert.equal(out[1].cheapest_toman, 100_000);
});

// T008: the rich offer fields the variant payload already carries

test("variantsOf surfaces the rich offer fields when the payload carries them", () => {
  const raw = {
    variants: [
      {
        id: 1,
        status: "marketable",
        lead_time: 1,
        color: { title: "مشکی" },
        price: { selling_price: 996_000_000, order_limit: 5, bnpl_active: true },
        insurance: { title: "بیمه شکست شیشه", total_premium: 1_200_000, covers: ["شیشه", "صفحه"] },
        shipment_methods: {
          providers: [
            { title: "ارسال سریع", price: { is_free: true } },
            { title: "پست" },
          ],
        },
        digiclub: { point: 120 },
        // The real shape: one object per bucket, plus Digikala's own aggregate.
        statistics: {
          totally_satisfied: { rate_count: 70, rate: 35 },
          satisfied: { rate_count: 110, rate: 55 },
          neutral: { rate_count: 15, rate: 7.5 },
          dissatisfied: { rate_count: 3, rate: 1.5 },
          totally_dissatisfied: { rate_count: 2, rate: 1 },
          total_count: 200,
          total_rate: 94.2,
        },
        seller: { id: 9, title: "x" },
      },
    ],
  };
  const row = variantsOf(raw)[0];
  assert.equal(row.price_toman, 99_600_000);
  assert.equal(row.insurance_title, "بیمه شکست شیشه");
  assert.equal(row.insurance_premium_toman, 120_000);
  assert.equal(row.insurance_covers_count, 2);
  assert.deepEqual(row.delivery_providers, ["ارسال سریع", "پست"]);
  assert.equal(row.delivery_free, true);
  assert.equal(row.order_limit, 5);
  assert.equal(row.installments, true);
  assert.equal(row.digiclub_points, 120);
  assert.equal(row.satisfied_percent, 94.2, "upstream's own total_rate, not our arithmetic");
});

test("variantsOf omits the rich fields when the payload has none of them", () => {
  const row = variantsOf({ variants: [{ id: 2, price: { selling_price: 1 }, seller: { id: 1, title: "s" } }] })[0];
  assert.equal("insurance_title" in row, false);
  assert.equal("satisfied_percent" in row, false);
  assert.equal("installments" in row, false);
  assert.equal("order_limit" in row, false);
  assert.equal("delivery_providers" in row, false);
  const partial = variantsOf({ variants: [{ id: 3, price: { selling_price: 1 }, statistics: { total_count: 10 } }] })[0];
  assert.equal("satisfied_percent" in partial, false, "a count without a rate is no percentage");
});

test("sellersOfProduct skips rows without a seller and keeps a priceless one honestly", () => {
  const out = sellersOfProduct({ variants: [{ price: { selling_price: 1 } }, { seller: { id: 3, title: "x" } }] });
  assert.equal(out.length, 1, "a row with no seller block is not a storefront");
  assert.equal(out[0].id, 3);
  assert.equal(out[0].cheapest_toman, null);
  assert.equal(out[0].in_stock_offers, 0);
  assert.deepEqual(sellersOfProduct({}), []);
});
