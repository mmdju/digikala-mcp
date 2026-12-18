// Parsers for the 2026-12 Digikala API shapes: the widget envelopes of
// discovery v2 / category-container, the amazing deals listing and carousels,
// category child shelves, and the brand facet rows brand_lookup reads.
// Offline fixtures only.
import test from "node:test";
import assert from "node:assert/strict";
import {
  amazingCarouselOf,
  amazingListingOf,
  brandMatches,
  cardsOf,
  categoryChildrenFromWidgets,
  cheaperOfferOf,
  listingProductsOf,
  normalizeSearchPayload,
  offerCardsOf,
  productListingFromWidgets,
  sellersOfProduct,
  toCard,
  toOfferCard,
  variantsOf,
} from "../dist/project.js";

const ZWNJ = "\u200C";

test("normalizeSearchPayload unwraps a discovery v2 widget envelope", () => {
  const payload = {
    data: {
      widgets: [
        {
          type: "vertical_product_listing",
          data: {
            total_hits: 665,
            pager: { current_page: 1, total_pages: 34, total_items: 665, total_slots: 26 },
            widgets: [
              { type: "product", data: { id: 1, title_fa: "A" }, index: 0 },
              { type: "banner", data: { id: 9 } },
              { type: "product", data: { id: 2, title_fa: "B" }, index: 1 },
            ],
          },
        },
      ],
    },
  };
  const out = normalizeSearchPayload(payload);
  assert.equal(out.data.total_hits, 665);
  assert.equal(out.data.pager.total_slots, 26);
  assert.deepEqual(out.data.products.map((p) => p.id), [1, 2]);
  assert.equal(out.data.widgets.length, 3, "raw widget list stays available for debugging");
});

test("cardsOf drops sponsored rows so a sorted list stays sorted", () => {
  const ad = { id: 1, title_fa: "Ad", status: "marketable", default_variant: { price: { selling_price: 9_000_000 } }, properties: { is_ad: true } };
  const organic = { id: 2, title_fa: "Real", status: "marketable", default_variant: { price: { selling_price: 1_000_000 } }, properties: { is_ad: false } };
  const flaggedTopLevel = { ...organic, id: 3, is_ad: true };
  assert.deepEqual(cardsOf([ad, organic, flaggedTopLevel, null]).map((c) => c.id), [2]);
});

test("normalizeSearchPayload passes an already-flat payload through untouched", () => {
  const flat = { data: { products: [{ id: 5 }], pager: { total_pages: 1 } } };
  assert.equal(normalizeSearchPayload(flat), flat);
  assert.equal(normalizeSearchPayload(null), null);
  assert.equal(normalizeSearchPayload({ data: { widgets: [] } }).data.widgets.length, 0);
});

test("productListingFromWidgets finds the listing, listingProductsOf reads only product widgets", () => {
  const listing = {
    pager: { current_page: 2 },
    widgets: [
      { type: "product", data: { id: 7 } },
      { type: "ad", data: { id: 8 } },
      { type: "product", data: null },
    ],
  };
  const widgets = [{ type: "banner", data: {} }, { type: "vertical_product_listing", data: listing }];
  assert.equal(productListingFromWidgets(widgets), listing);
  assert.deepEqual(listingProductsOf(listing), [{ id: 7 }]);
  assert.equal(productListingFromWidgets([{ type: "vertical_product_listing" }]), null);
  assert.equal(productListingFromWidgets(null), null);
});

test("categoryChildrenFromWidgets reads child_categories shelves and dedupes", () => {
  const widgets = [
    {
      type: "child_categories",
      data: {
        categories: [
          { id: 77, name: "کیف و کاور گوشی", image: "https://cdn/77.jpg", url: { url: "https://www.digikala.com/search/a/" } },
          { id: 76, name: "محافظ صفحه", url: { url: "https://www.digikala.com/search/b/" } },
          { id: 0, name: "بی‌شناسه" },
          { id: 77, name: "تکراری" },
        ],
      },
    },
    { type: "banner", data: {} },
  ];
  const out = categoryChildrenFromWidgets(widgets);
  assert.deepEqual(out, [
    { id: 77, title: "کیف و کاور گوشی", url: "https://www.digikala.com/search/a/", image: "https://cdn/77.jpg" },
    { id: 76, title: "محافظ صفحه", url: "https://www.digikala.com/search/b/", image: null },
  ]);
  assert.deepEqual(categoryChildrenFromWidgets(null), []);
});

test("amazingListingOf unwraps the main deals widget listing", () => {
  const payload = {
    data: {
      widgets: [
        {
          type: "vertical_product_listing",
          data: {
            title: "همه شگفت‌انگیزها",
            total_hits: 2345,
            pager: { current_page: 1, total_pages: 100, total_items: 2345, total_slots: 20 },
            widgets: [{ type: "product", data: { id: 10 } }, { type: "product", data: { id: 11 } }],
          },
        },
      ],
    },
  };
  const listing = amazingListingOf(payload);
  assert.equal(listing.title, "همه شگفت‌انگیزها");
  assert.equal(listing.pager.total_pages, 100);
  assert.deepEqual(listing.products.map((p) => p.id), [10, 11]);
  assert.equal(amazingListingOf({ data: { widgets: [] } }), null);
});

test("amazingCarouselOf reads a shelf carousel and tolerates an empty shelf", () => {
  const carousel = { data: { type: "horizontal_products", data: { title: "شگفت‌انگیزهای رو به اتمام", products: [{ id: 1 }] } } };
  assert.deepEqual(amazingCarouselOf(carousel), { title: "شگفت‌انگیزهای رو به اتمام", products: [{ id: 1 }] });
  assert.deepEqual(amazingCarouselOf({ data: { type: "horizontal_products", data: {} } }), { title: null, products: [] });
  assert.deepEqual(amazingCarouselOf(null), { title: null, products: [] });
});

test("toOfferCard maps an amazing product widget to the shared Card shape", () => {
  const raw = {
    id: 581829,
    title: "ریمل حجم دهنده",
    title_fa: "ریمل حجم دهنده",
    status: "marketable",
    show_add_to_cart: true,
    image: "https://cdn.example/p.jpg",
    media: [],
    price: {
      selling_price: 7_578_600,
      rrp_price: 12_631_100,
      discount_percent: 40,
      discount_timer: 76_865,
      is_incredible: true,
      sold_percentage: 3,
    },
    rating: { rate: 84.62, count: 21_235 },
    main_badges: [{ title: "۹۷٪ مانده تا ۲۱ ساعت", type: "is_incredible" }],
    sub_badges: [{ title: "ارسال سریع دیجی‌کالا", type: "is_fast_shipping" }],
    url: { uri: "/product/dkp-581829/x/" },
  };
  const card = toOfferCard(raw);
  assert.equal(card.id, 581829);
  assert.equal(card.price_toman, 757_860);
  assert.equal(card.price_rial, 7_578_600);
  assert.equal(card.price_before_toman, 1_263_110);
  assert.equal(card.discount_percent, 40);
  assert.equal(card.rating_stars, 4.2);
  assert.equal(card.rating_count, 21_235);
  assert.equal(card.in_stock, true);
  assert.equal(card.seller, null);
  assert.equal(card.url, "https://www.digikala.com/product/dkp-581829/x/");
  assert.equal(card.image, "https://cdn.example/p.jpg");
  assert.equal(card.discount_percent, 40);
  assert.ok(card.badges.includes(`شگفت${ZWNJ}انگیز`));
  assert.ok(card.badges.includes("ارسال سریع دیجی‌کالا"));
  assert.equal(card.ends_in_seconds, 76_865);
  assert.equal(card.sold_percent, 3);
});

test("toOfferCard handles missing extras, media images and out-of-stock rows", () => {
  const raw = {
    id: 2,
    title: "x",
    status: "marketable",
    show_add_to_cart: false,
    media: [{ src: "not-a-url" }, { src: "https://cdn.example/m.jpg" }],
    price: { selling_price: 1_000_000, rrp_price: 900_000, discount_percent: 0, sold_percentage: 0 },
    rating: { rate: 100, count: 3 },
    url: { uri: "/product/dkp-2/x/" },
  };
  const card = toOfferCard(raw);
  assert.equal(card.price_before_toman, null, "a crossed-out price below selling is dropped");
  assert.equal(card.in_stock, false, "show_add_to_cart false is not buyable");
  assert.equal(card.image, "https://cdn.example/m.jpg");
  assert.equal(card.ends_in_seconds, undefined);
  assert.equal(card.ends_at, undefined);
  assert.equal(card.rating_low_sample, true);
  assert.equal(card.sold_percent, 0);
  assert.deepEqual(offerCardsOf([raw, null, "junk"]).map((c) => c.id), [2]);
  const sponsored = { ...raw, id: 3, properties: { is_ad: true } };
  assert.deepEqual(offerCardsOf([raw, sponsored]).map((c) => c.id), [2], "sponsored deal rows are dropped too");
});

test("object-shaped variants are read everywhere a variant list is walked", () => {
  const raw = {
    id: 9,
    title_fa: "Object variants",
    status: "marketable",
    default_variant: { price: { selling_price: 10_000 }, seller: { id: 1, title: "S" }, status: "marketable" },
    variants: {
      a: { id: 1, status: "marketable", price: { selling_price: 10_000 }, seller: { id: 1, title: "S" } },
      b: { id: 2, status: "marketable", price: { selling_price: 8_000 }, seller: { id: 2, title: "T" } },
    },
  };
  assert.equal(variantsOf(raw).length, 2);
  assert.deepEqual(sellersOfProduct(raw).map((s) => s.name), ["T", "S"]);
});

test("a cheaper variant that cannot be bought is not reported as a cheaper offer", () => {
  const raw = {
    id: 10,
    title_fa: "Stock",
    status: "marketable",
    rating: { rate: 80, count: 20 },
    default_variant: { price: { selling_price: 10_000 }, seller: { title: "S" }, status: "marketable" },
    variants: [
      { id: 1, status: "marketable_no_stock", price: { selling_price: 7_000 }, seller: { title: "Soldout" } },
      { id: 2, status: "marketable", price: { selling_price: 8_000 }, seller: { title: "Other" } },
    ],
  };
  const card = toCard(raw);
  assert.equal(cheaperOfferOf(raw, card).price_toman, 800);
  assert.equal(cheaperOfferOf(raw, card).seller, "Other");
});

test("brandMatches accepts the option rows a search returns, with codes and counts", () => {
  const options = [
    { id: 18, code: "samsung", title_fa: "سامسونگ", title_en: "Samsung", is_premium: false, url: { uri: "/brand/samsung/" }, product_count: 500 },
    { id: 51247, code: "samsung-body-care", title_fa: "سامسونگ بادی کر", title_en: "SAMSUNG BODY CARE", url: { uri: "/brand/samsung-body-care/" } },
  ];
  const hits = brandMatches(options, "سامسونگ");
  assert.equal(hits.length, 2);
  assert.equal(hits[0].id, 18, "exact title ranks first even though the longer id sorts later");
  assert.equal(hits[0].code, "samsung");
  assert.equal(hits[0].match_count, 500);
  assert.equal(hits[1].match_count, null);
  assert.equal(brandMatches(options, "SAMSUNG").length, 2, "English matching is case-insensitive");
});
