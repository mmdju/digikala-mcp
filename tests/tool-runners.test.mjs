// Every tool handler, executed end to end.
//
// Before this file, `npm test` reached 2 of the 16 handlers: the rest of
// src/tools.ts - the retry, the widget fallback, the quality rescue, the
// partial-failure degradation, every empty envelope - ran only against the live
// API, i.e. never in CI. The payloads below are recorded shapes of what
// api.digikala.com actually returns for each endpoint, so this stays offline
// and deterministic.
// Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { TOOLS } from "../dist/tools.js";
import { setBlockedBudgetForTests, setPaceForTests, setRetryDelayForTests } from "../dist/http.js";

// No real pacing gaps, no real backoff: every call here is served by a stub.
setRetryDelayForTests(5);
setPaceForTests(0);
setBlockedBudgetForTests(1000);

const SITE = "https://www.digikala.com";
const tool = (name) => TOOLS.find((t) => t.name === name);
const run = (name, args = {}) => tool(name).run(args);
// `DK_API + path` is exactly what http.ts fetches, query string included.
const API = "https://api.digikala.com";

// ---------------------------------------------------------------- payloads

function makeProduct(id, title, priceRial, extra = {}) {
  // The discovery payloads (2026-11-13) carry stock on the variant row, not
  // inside price - this fixture records that shape.
  const base = {
    marketable_stock: 3,
    price: {
      selling_price: priceRial,
      rrp_price: priceRial,
      discount_percent: 0,
    },
    seller: {
      title: "فروشنده نمونه",
      code: "sn",
      grade: { label: "عالی" },
      properties: { is_trusted: true, is_official: false },
      rating: { total_count: 40 },
    },
    warranty: { title_fa: "گارانتی ۱۸ ماهه" },
    properties: { in_digikala_warehouse: true },
    // The delivery block the product page prints under "روش‌ها و هزینه‌های تحویل".
    shipment_methods: {
      description: "موجود در انبار دیجی‌کالا",
      has_lead_time: true,
      providers: [
        {
          type: "digikala",
          title: "ارسال دیجی‌کالا",
          label: { title: "توسط دیجی‌کالا" },
          price: { text: "وابسته به سبد", is_free: false },
          delivery_day: "today",
          description: "این کالا در انبار دیجی‌کالا موجود است.",
        },
        {
          type: "jet",
          title: "ارسال سریع دیجی‌کالا (تهران و کرج)",
          label: { title: "ارسال سریع دیجی‌کالا" },
          price: { text: "رایگان", is_free: true },
          delivery_day: "tomorrow",
          description: "سفارش قبل از ساعت ۶ عصر، همان روز ارسال می‌شود.",
        },
      ],
    },
    variant_badges: [{ type: "simple", payload: { text: "تنها ۱ عدد در انبار باقی مانده" } }],
  };
  return {
    id,
    title_fa: title,
    title_en: "English title",
    status: "marketable",
    url: { uri: `/product/dkp-${id}/x/` },
    rating: { rate: 84.57, count: 210 },
    comments_count: 210,
    questions_count: 4,
    category: { title_fa: "لپ تاپ و الترابوک" },
    colors: [{ title: "مشکی", hex_code: "#000000" }],
    data_layer: {
      brand: "لنوو",
      item_category2: "کالای دیجیتال",
      item_category3: "لپ تاپ",
      item_category4: "لپ تاپ و الترابوک",
    },
    digiplus: {
      is_jet_eligible: false,
      services: ["ارسال رایگان دیجیکالا", "پشتیبانی اختصاصی"],
    },
    properties: {
      min_price_in_last_month: Math.round(priceRial * 0.9),
      free_shipping_badge: true,
      has_gift: false,
    },
    images: { main: { url: [`https://dk.test/${id}.jpg`] } },
    default_variant: base,
    variants: [
      { id: id * 10, ...base },
      // A second storefront listing the same product for less - the site turns
      // this into "این کالا را ... ارزان‌تر بخرید".
      {
        id: id * 10 + 1,
        ...base,
        price: { ...base.price, selling_price: priceRial - 50_000 },
        seller: { ...base.seller, title: "فروشنده دیگر", code: "od" },
      },
    ],
    specifications: [
      { title: "باتری", attributes: [{ title: "ظرفیت باتری", values: ["۵۰ وات‌ساعت"] }] },
      { title: "حافظه", attributes: [{ title: "رم", values: ["۸ گیگابایت"] }] },
    ],
    review: { description: "بررسی تخصصی این محصول." },
    comments_overview: {
      overview: "جمع‌بندی دیدگاه‌ها.",
      advantages: ["سبک"],
      disadvantages: ["باتری کوتاه"],
    },
    // The product/v1 payload no longer carries last_comments; include_comments
    // now reads the comments endpoint separately.
    ...extra,
  };
}

// Ranking for find_best_value: rating desc, then discount desc, then price asc.
// Prices are Rials: 1 Toman = 10 Rials, which is the whole conversion the
// projection does - so these read as real toman figures once divided.
const CHEAP = makeProduct(301, "لپ تاپ ارزان", 100_000_000, { rating: { rate: 60, count: 100 } });
const DEAR = makeProduct(303, "لپ تاپ گران", 150_000_000, { rating: { rate: 90, count: 100 } });
const DEAL = makeProduct(302, "لپ تاپ با تخفیف", 200_000_000, { rating: { rate: 90, count: 100 } });
DEAL.default_variant.price.discount_percent = 10;

// product_sellers: three rows across two storefronts, the second one cheaper.
// The seller block is the whole point here, so it carries the full performance
// set Digikala publishes on a variant row.
const MULTI_SELLER = makeProduct(555, "گوشی چند فروشنده", 200_000_000);
MULTI_SELLER.variants = [
  {
    id: 5551,
    status: "marketable",
    color: { title: "مشکی" },
    marketable_stock: 2,
    price: { selling_price: 200_000_000, rrp_price: 200_000_000 },
    seller: {
      id: 900,
      title: "دیجی‌کالا",
      code: "dk",
      url: "https://www.digikala.com/seller/dk/",
      grade: { label: "عالی" },
      properties: { is_trusted: true, is_official: false },
      stars: 5,
      rating: { total_rate: 90, total_count: 5000, commitment: 99.5, no_return: 100, on_time_shipping: 98.1 },
      registration_date: "10 سال",
    },
  },
  {
    id: 5552,
    status: "marketable",
    color: { title: "مشکی" },
    marketable_stock: 1,
    price: { selling_price: 198_000_000, rrp_price: 200_000_000 },
    seller: {
      id: 901,
      title: "فروشنده ارزان",
      code: "ch",
      url: "https://www.digikala.com/seller/ch/",
      grade: { label: "خوب" },
      properties: { is_trusted: false, is_official: false },
      stars: 4,
      rating: { total_rate: 80, total_count: 300, commitment: 90, no_return: 95, on_time_shipping: 88 },
      registration_date: "2 سال",
    },
  },
  {
    id: 5553,
    status: "marketable_no_stock",
    color: { title: "سفید" },
    marketable_stock: 0,
    price: { selling_price: 205_000_000, rrp_price: 210_000_000 },
    seller: {
      id: 900,
      title: "دیجی‌کالا",
      code: "dk",
      url: "https://www.digikala.com/seller/dk/",
      grade: { label: "عالی" },
      properties: { is_trusted: true, is_official: false },
      stars: 5,
      rating: { total_rate: 90, total_count: 5000, commitment: 99.5, no_return: 100, on_time_shipping: 98.1 },
      registration_date: "10 سال",
    },
  },
];

const PRODUCTS = {
  123: makeProduct(123, "لپ تاپ لنوو مدل V15", 955_000_000),
  456: makeProduct(456, "لپ تاپ ایسوس Vivobook", 930_000_000),
  555: MULTI_SELLER,
  777: { is_inactive: true }, // what Digikala puts in data.product for a removed product
  301: CHEAP,
  302: DEAL,
  303: DEAR,
};

// product_variants: the second row of 123 carries the rich offer block (the
// first stays plain, which is what most rows look like).
Object.assign(PRODUCTS[123].variants[1], {
  insurance: {
    title: "بیمه شکست صفحه نمایش",
    total_premium: 1_200_000,
    covers: ["صفحه نمایش", "پشت کالا"],
  },
  digiclub: { point: 120 },
  statistics: {
    totally_satisfied: { rate_count: 70, rate: 35 },
    satisfied: { rate_count: 110, rate: 55 },
    neutral: { rate_count: 15, rate: 7.5 },
    dissatisfied: { rate_count: 3, rate: 1.5 },
    totally_dissatisfied: { rate_count: 2, rate: 1 },
    total_count: 200,
    total_rate: 90,
  },
});
PRODUCTS[123].variants[1].price.order_limit = 5;
PRODUCTS[123].variants[1].price.bnpl_active = true;

const SEARCH_RESULTS = {
  "گوشی سامسونگ": [
    makeProduct(101, "گوشی سامسونگ گلکسی A55", 12_000_000),
    makeProduct(102, "گوشی سامسونگ گلکسی S24", 450_000_000),
    makeProduct(103, "گوشی سامسونگ A15", 65_000_000),
  ],
  "بهترین لپ تاپ": [CHEAP, DEAR, DEAL],
};

// Digikala's own filters node, in the shape search_filters reads. Mirrors the
// live discovery v2 payload: three top-level switches plus the newer
// shipment_methods switch-box whose options carry their own keys.
const SEARCH_FILTERS = {
  brands: {
    type: "checkbox",
    options: [
      { id: 18, title_fa: "سامسونگ", title_en: "Samsung", product_count: 500 },
      { id: 19, title_fa: "شیائومی" },
    ],
  },
  color_palettes: { type: "checkbox", options: [{ id: 7, title: "مشکی", hex_code: "#000000" }] },
  categories: { type: "checkbox", options: [{ id: 11, title_fa: "گوشی موبایل", title_en: "Mobile" }] },
  price: { type: "range", options: { min: 1_000_000, max: 900_000_000_00 } },
  seller_types: { type: "checkbox", options: [{ id: "trusted", title: "فروشنده معتبر" }] },
  attributes: {
    type: "nested_list",
    options: [{ id: 5, title: "حافظه", options: [{ id: 7, title_fa: "۲۵۶ گیگابایت" }] }],
  },
  has_ship_by_seller: { type: "switch", title: "ارسال فروشنده" },
  has_ready_to_shipment: { type: "switch", title: "فقط کالاهای موجود در انبار دیجی‌کالا" },
  has_offline_shop_stock: { type: "switch", title: "خرید حضوری در تهران" },
  shipment_methods: {
    type: "switch-box",
    title: "تحویل سریع",
    options: [
      { type: "checkbox", key: "nearby_seller_shipment", title: "تحویل ۳ ساعته", options: { id: 0, title_fa: "تحویل ۳ ساعته" } },
      { type: "checkbox", key: "has_jet_delivery", title: "تحویل سریع امروز", options: { id: 0, title_fa: "تحویل سریع امروز" } },
      { type: "checkbox", key: "jet_sbs_city_ids", title: "ارسال سریع فروشنده", options: { id: 0, title_fa: "ارسال سریع فروشنده" } },
    ],
  },
};

// The brand facet rows a search for a brand name returns; brand_lookup reads
// id, code, titles and the brand page URL from here.
const BRAND_OPTIONS = [
  { id: 4, code: "asus", title_fa: "ایسوس", title_en: "ASUS", is_premium: false, url: { uri: "/brand/asus/" } },
  { id: 5, code: "apple", title_fa: "اپل", title_en: "Apple", is_premium: true, url: { uri: "/brand/apple/" } },
  { id: 6, code: "acer", title_fa: "ایسر", title_en: "Acer", is_premium: false, url: { uri: "/brand/acer/" } },
];
const BRAND_QUERIES = new Set(["ایسوس", "ای", "برند بی وجود", "اپل", "asus"]);

// One tag page: the flat listing shape /discovery/api/v1/product-tags/{code}/products
// returns (tag node, breadcrumb, products, pager, filters). Tag pages are not
// capped at 50 like text search: this fixture mirrors a 111-page shelf.
function tagBody(page) {
  return {
    data: {
      tag: { id: 1, title: "باب اسفنجی", code: "spongebob" },
      breadcrumb: [
        { title: "فروشگاه اینترنتی دیجی‌کالا", url: { uri: "/" } },
        { title: "باب اسفنجی", url: { uri: "/tags/spongebob/" } },
      ],
      products:
        page > 111
          ? []
          : [
              makeProduct(123, "کیف باب اسفنجی", 500_000_000),
              makeProduct(456, "ماگ باب اسفنجی", 300_000_000),
            ],
      pager: { current_page: page, total_pages: 111, total_items: 2215 },
      total_hits: 2215,
      sort_options: [{ id: 22, title_fa: "مرتبط‌ترین" }],
      filters: SEARCH_FILTERS,
    },
  };
}

// Discovery v2 and category-container wrap a flat listing inside a widget
// envelope: data.widgets[0].data = { ...listing, widgets: [{type:"product", data}] }.
function v2Envelope(data) {
  const { products = [], ...listing } = data;
  return {
    data: {
      widgets: [
        {
          type: "vertical_product_listing",
          data: { ...listing, widgets: products.map((p, i) => ({ type: "product", data: p, index: i })) },
        },
      ],
    },
  };
}

function searchData(q) {
  // A phrase Digikala only indexes under another spelling: the ZWNJ and spaced
  // forms come back empty and the joined form matches, so the retry test can
  // check which spellings were actually requested and in what order.
  const products =
    q === "عبارت بی نتیجه" || q === "لپ‌تاپ" || q === "لپ تاپ"
      ? []
      : q === "لپتاپ"
        ? SEARCH_RESULTS["گوشی سامسونگ"]
        : SEARCH_RESULTS[q] ?? SEARCH_RESULTS["گوشی سامسونگ"];
  const filters = BRAND_QUERIES.has(q)
    ? { ...SEARCH_FILTERS, brands: { ...SEARCH_FILTERS.brands, options: BRAND_OPTIONS } }
    : SEARCH_FILTERS;
  return {
    products,
    pager: { current_page: 1, total_pages: 34, total_items: 665 },
    total_hits: 665,
    query_attributes: { category_ids: [211] },
    quick_filters: [
      { label: "بی‌سیم", type: "single", filter_name: "attribute_2352", filter_value: 21576 },
      { label: "مشکی", type: "single", filter_name: "color_palettes", filter_value: 8 },
      { label: "جعبه", type: "single", filter_name: "some_unknown_node", filter_value: 5 },
      { label: "", type: "single", filter_name: "attribute_9", filter_value: 0 },
    ],
    filters,
    sort_options: [{ id: 22, title_fa: "مرتبط‌ترین" }],
    related_search_words: ["لپ تاپ گیمینگ"],
    did_you_mean: { text: "لپ‌تاپ" },
  };
}

function categoryBody(page) {
  const category = { id: 11, code: "mobile-phone", title_fa: "گوشی موبایل", title_en: "گوشی موبایل" };
  const breadcrumb = [
    { title: "فروشگاه اینترنتی دیجی‌کالا", url: { uri: "/" } },
    { title: "موبایل", url: { uri: "/main/mobile/" } },
    { title: "گوشی موبایل", url: { uri: "/search/category-mobile-phone/" } },
  ];
  const seo = { title: "خرید گوشی موبایل", description: "خرید گوشی موبایل از دیجی کالا." };
  return {
    data: {
      category,
      breadcrumb,
      seo,
      widgets: [
        {
          type: "vertical_product_listing",
          data: {
            category,
            breadcrumb,
            seo,
            pager: { current_page: page, total_pages: 100, total_items: 5428, total_slots: 24 },
            total_hits: 5428,
            filters: SEARCH_FILTERS,
            sort: { default: 29 },
            // Older field the projection still reads when present; new pages use child_categories.
            sub_categories_best_selling: [
              { id: 12, title_fa: "زیردسته", products_count: 4953, url: "/search/sub/" },
            ],
            widgets:
              page >= 100
                ? []
                : [
                    { type: "product", data: PRODUCTS[123] },
                    { type: "product", data: PRODUCTS[456] },
                  ],
          },
        },
      ],
    },
  };
}

// A parent/landing category: no product listing, only child_categories.
function landingCategoryBody() {
  return {
    data: {
      category: { id: 1, code: "mobile", title_fa: "موبایل", title_en: "موبایل" },
      breadcrumb: [
        { title: "فروشگاه اینترنتی دیجی‌کالا", url: { uri: "/" } },
        { title: "موبایل", url: { uri: "/main/mobile/" } },
      ],
      seo: { title: "موبایل", description: "همه کالاهای موبایل." },
      widgets: [
        {
          type: "child_categories",
          data: {
            title: "دسته‌بندی‌های مرتبط",
            type: "simple",
            categories: [
              {
                id: 77,
                name: "کیف و کاور گوشی",
                image: "https://dk.test/cat-77.jpg",
                url: { url: "https://www.digikala.com/search/category-cell-phone-pouch-cover/" },
              },
              {
                id: 76,
                name: "محافظ صفحه نمایش گوشی",
                url: { url: "https://www.digikala.com/search/category-cell-phone-screen-guard/" },
              },
            ],
          },
        },
      ],
    },
  };
}

const COMMENTS = {
  data: {
    comments: [
      {
        id: 1,
        body: "خرید خوبی بود.",
        rate: 5,
        is_buyer: true,
        relative_date: "دیروز",
        reactions: { likes: 9, dislikes: 1 },
        title: ["عالی"],
        advantages: ["قیمت"],
        disadvantages: [],
        files: [{ storage_ids: ["s1"], url: ["https://dk.test/review-1.jpg"] }],
      },
      {
        id: 2,
        body: "بدون خرید.",
        rate: 2,
        is_buyer: false,
        relative_date: "هفته پیش",
        reactions: { likes: 1, dislikes: 4 },
      },
    ],
    sort_options: [
      { id: "newest", title: "جدیدترین" },
      { id: "buyers", title: "دیدگاه خریداران" },
      { id: "likes", title: "مفیدترین" },
    ],
    pager: { current_page: 1, total_pages: 3, total_items: 56 },
    intent_data: [
      { title: "قیمت", number_of_comments: 10, tag_percentage: { positive: 70, neutral: 20, negative: 10 } },
    ],
  },
};

const QUESTIONS = {
  data: {
    questions: [
      {
        id: 10,
        status: "accepted",
        text: "گارانتی چند ماه است؟",
        answer_count: 2,
        sender: "علی",
        created_at: "۱ مهر ۱۴۰۵",
        answers: [{ text: "۱۸ ماه", sender: "فروشنده", type: "seller", created_at: "۲ مهر ۱۴۰۵" }],
      },
    ],
    pager: { current_page: 1, total_pages: 1, total_items: 4 },
  },
};

const PRICE_CHART = {
  data: {
    today: "۱ مهر ۱۴۰۵",
    variants: [
      {
        title: "مشکی",
        history: [
          { day: "۳۰ شهریور", selling_price: 900_000_000, rrp_price: 955_000_000, seller: "فروشنده", product_warranty: "گارانتی", is_marketable: true },
          { day: "۱ مهر", selling_price: 955_000_000, seller: "فروشنده", product_warranty: "گارانتی", is_marketable: true },
        ],
      },
    ],
  },
};

// Amazing product widget shape: price{} instead of default_variant.price, an
// image string, main/sub badges and url.uri. The main deals list is a widget
// envelope; every other shelf is a carousel on the same path (?carousel=name).
const makeOfferProduct = (id, title, priceRial, extra = {}) => {
  const { price: priceExtra = {}, ...rest } = extra;
  return {
    id,
    title,
    title_fa: title,
    status: "marketable",
    show_add_to_cart: true,
    default_variant_id: id * 10,
    image: `https://dk.test/${id}.jpg`,
    media: [],
    price: {
      selling_price: priceRial,
      rrp_price: Math.round(priceRial * 1.25),
      discount_percent: 20,
      discount_timer: 0,
      is_incredible: true,
      sold_percentage: 3,
      ...priceExtra,
    },
    rating: { rate: 80, count: 30 },
    main_badges: [{ title: "شگفت‌انگیز", type: "is_incredible" }],
    sub_badges: [],
    url: { uri: `/product/dkp-${id}/x/` },
    ...rest,
  };
};

const DEAL_PRODUCT = makeOfferProduct(601, "کالای شگفت‌انگیز", 10_000_000, {
  price: { discount_timer: 45, sold_percentage: 60 },
});

const AMAZING_CATEGORIES = [
  { id: 0, image: "", title: "همه", max_discount: 89 },
  { id: 1, image: "", title: "موبایل", max_discount: 5 },
  { id: 5966, image: "", title: "کالای دیجیتال", max_discount: 77 },
];

function offerListingBody(page) {
  return {
    data: {
      widgets: [
        {
          type: "vertical_product_listing",
          data: {
            title: "همه شگفت‌انگیزها",
            total_hits: 2345,
            pager: { current_page: page, total_pages: 100, total_items: 2345, total_slots: 20 },
            filters: { brands: { options: [] }, price: { options: { min: 1_000_000, max: 9_000_000_000 } } },
            sort_options: [{ id: 26, title: "بیشترین تخفیف" }],
            sort: { default: 7 },
            category: { id: 0, title_fa: "", title_en: "" },
            widgets: [{ type: "product", data: DEAL_PRODUCT }],
          },
        },
      ],
    },
  };
}

const CAROUSELS = {
  running_out_incredible_products: {
    title: "شگفت‌انگیزهای رو به اتمام",
    products: [makeOfferProduct(602, "رو به اتمام", 8_000_000)],
  },
  deal_of_the_day_products: { title: "شگفت‌انگیز روز", products: [] },
  lightening_deal_products: { title: "شگفت‌انگیز سفارشی", products: [] },
  fresh_incredible_products: { title: "شگفت‌انگیز سوپرمارکتی", products: [] },
  digiplus_incredible_products: {
    title: "دسترسی زودتر و تخفیف بیشتر",
    products: [makeOfferProduct(603, "دسترسی زودتر", 9_000_000)],
  },
  // Empty data object: the shelf is not running right now.
  teasing_incredible_standalone: {},
};

function offerCarouselBody(carousel) {
  return { data: { type: "horizontal_products", data: CAROUSELS[carousel] ?? {} } };
}

const BEST_SELLING = {
  data: {
    products: [
      makeProduct(701, "پرفروش اول", 20_000_000),
      makeProduct(702, "پرفروش دوم", 50_000_000),
    ],
    categories: Array.from({ length: 18 }, (_, i) => ({ id: i + 1, title_fa: `دسته ${i + 1}` })),
  },
};

// ---------------------------------------------------------------- stub

const realFetch = globalThis.fetch;
const requested = [];
// Routes a single test wants to see die: empty for every other test.
const failPaths = new Set();
// Routes a single test wants to see answer 404 (a removed endpoint) instead
// of a block page: empty for every other test.
const missingPaths = new Set();

function respond(urlStr) {
  const u = new URL(urlStr);
  requested.push(u.pathname + u.search);
  const p = u.pathname;
  const json = (body) => ({ status: 200, ok: true, headers: new Headers({}), text: async () => JSON.stringify(body) });
  const missing = () => ({ status: 404, ok: false, headers: new Headers({}), text: async () => "{}" });
  // The CDN's challenge page: a 200 carrying HTML instead of JSON. That is the
  // shape a block really takes here, so the classifiers treat it as blocked.
  if (failPaths.has(p)) {
    return { status: 200, ok: true, headers: new Headers({}), text: async () => "<!doctype html><html>challenge</html>" };
  }
  if (missingPaths.has(p)) return missing();

  if (p === "/discovery/api/v1/autocomplete") {
    return json({
      data: {
        auto_complete: [{ keyword: "لپ تاپ" }, { keyword: "لپ تاپ گیمینگ" }],
        categories: [{ category: { id: 18, title_fa: "لپ تاپ و الترابوک" }, keyword: "لپ تاپ" }],
        trends: [{ keyword: "لپ تاپ ارزان" }],
      },
    });
  }
  if (p === "/discovery/api/v2/search") {
    return json(v2Envelope(searchData(u.searchParams.get("q") || "")));
  }
  if (p === "/amazing/v1/categories") return json({ data: AMAZING_CATEGORIES });
  if (p === "/amazing/v1/page/0") {
    const carousel = u.searchParams.get("carousel");
    if (carousel) return json(offerCarouselBody(carousel));
    return json(offerListingBody(Number(u.searchParams.get("page") || 1)));
  }
  if (p === "/v1/best-selling/") return json(BEST_SELLING);

  let m = p.match(/^\/discovery\/api\/v1\/category-container\/(\d+)$/);
  if (m) {
    const id = Number(m[1]);
    if (id === 1) return json(landingCategoryBody());
    return json(categoryBody(Number(u.searchParams.get("page") || 1)));
  }

  m = p.match(/^\/product\/v1\/products\/(\d+)\/$/);
  if (m) {
    const body = PRODUCTS[Number(m[1])];
    // The payload is always { data: { product: ... } } - a removed product is
    // the same shape with nothing but is_inactive in it.
    return body ? json({ data: { product: body } }) : missing();
  }

  m = p.match(/^\/discovery\/api\/v1\/product-tags\/([^/]+)\/products$/);
  if (m) {
    const code = decodeURIComponent(m[1]);
    if (code === "nope") return missing();
    return json(tagBody(Number(u.searchParams.get("page") || 1)));
  }

  m = p.match(/^\/v1\/product\/(\d+)\/(comments|questions|recommendation|price-chart)\/$/);
  if (m) {
    const [, id, kind] = m;
    if (!PRODUCTS[Number(id)]) return missing();
    if (kind === "comments") return json(COMMENTS);
    if (kind === "questions") {
      return json(id === "456" ? { data: { questions: [], pager: { current_page: 1, total_pages: 1, total_items: 0 } } } : QUESTIONS);
    }
    if (kind === "recommendation") return json({ data: { data: { title: "کالاهای مشابه", products: [PRODUCTS[456]] } } });
    return json(id === "456" ? { data: { variants: [] } } : PRICE_CHART);
  }
  return missing();
}

globalThis.fetch = async (url) => respond(String(url));
test.after(() => {
  globalThis.fetch = realFetch;
});
test.beforeEach(() => {
  requested.length = 0;
  failPaths.clear();
  missingPaths.clear();
});

// ---------------------------------------------------------------- the 16

test("digikala_suggest turns wording into terms, categories and trends", async () => {
  const out = await run("digikala_suggest", { query: "لپ تاپ", limit: 3 });
  assert.deepEqual(out.keywords, ["لپ تاپ", "لپ تاپ گیمینگ"]);
  assert.equal(out.categories[0].id, 18);
  assert.deepEqual(out.trends, ["لپ تاپ ارزان"]);
  assert.equal(out.returned, 3);
  assert.ok(out.attribution);
});

test("digikala_suggest refuses an empty query", async () => {
  await assert.rejects(run("digikala_suggest", { query: "  " }), (e) => e.kind === "usage");
});

test("search_digikala returns compact cards with a Toman price", async () => {
  const out = await run("search_digikala", { query: "گوشی سامسونگ", limit: 2 });
  assert.equal(out.items.length, 2);
  assert.equal(out.items[0].price_toman, 1_200_000);
  assert.equal(out.items[0].price_rial, 12_000_000);
  assert.equal(out.items[0].url, `${SITE}/product/dkp-101/x/`);
  assert.equal(out.currency, "toman");
  assert.equal(out.total_items_estimate, 665);
  assert.equal(out.total_hits, 665, "the discovery search's own hit count rides beside the estimate");
  assert.deepEqual(
    out.query_category_ids,
    [211],
    "the category Digikala matched the query to travels with the answer"
  );
  assert.equal(out.matched_on_page, 3, "matched is counted before the limit is applied");
  assert.equal(out.fetched_from_digikala, 3);
  assert.equal(out.did_you_mean, "لپ‌تاپ");
  assert.deepEqual(out.related_searches, ["لپ تاپ گیمینگ"]);
});

test("search_digikala retries an empty result with each other spelling once", async () => {
  const out = await run("search_digikala", { query: "لپ‌تاپ", limit: 3 });
  assert.ok(out.items.length, "the retry should have found products under another spelling");
  assert.equal(out.query_used, "لپتاپ");
  assert.equal(out.query, "لپ‌تاپ");
  const qs = requested
    .filter((c) => c.startsWith("/discovery/api/v2/search"))
    .map((c) => new URL(`${API}${c}`).searchParams.get("q"));
  assert.deepEqual(qs, ["لپ‌تاپ", "لپ تاپ", "لپتاپ"], "the query itself is not retried again");
});

test("both price bounds reach Digikala on their own and as a pair", async () => {
  const withMax = await run("search_digikala", { query: "گوشی سامسونگ", max_price_toman: 1 });
  const maxCall = requested.find((c) => c.startsWith("/discovery/api/v2/search"));
  const maxParams = new URL(`${API}${maxCall}`).searchParams;
  assert.equal(maxParams.get("price[max]"), "10", "1 Toman = 10 Rials");
  assert.equal(maxParams.get("price[min]"), null);
  assert.equal(maxParams.get("sort"), "20", "a ceiling needs the cheap end first");
  assert.equal(maxParams.get("columns_per_page"), "2", "the v2 search request matches the site's own shape");
  assert.equal(withMax.price_filter_sent_upstream, true);
  assert.match(withMax.filters_note, /ceiling was sent/);
  assert.equal(withMax.returned, 0, "everything on the page is above 1 Toman");
  assert.equal(withMax.fetched_from_digikala, 3);
  assert.equal(withMax.matched_on_page, 0);
  assert.equal(withMax.returned_price_range_toman, undefined, "no returned range is reported on an empty answer");
  assert.ok(withMax.attribution, "an empty answer still carries the attribution");

  requested.length = 0;
  const withMin = await run("search_digikala", { query: "گوشی سامسونگ", min_price_toman: 2_000_000 });
  const minCall = requested.find((c) => c.startsWith("/discovery/api/v2/search"));
  const minParams = new URL(`${API}${minCall}`).searchParams;
  assert.equal(minParams.get("price[min]"), "20000000", "a lone floor reaches Digikala too");
  assert.equal(minParams.get("price[max]"), null);
  assert.equal(minParams.get("sort"), "21", "a floor on its own needs the expensive end first");
  assert.equal(withMin.price_filter_sent_upstream, true);
  assert.match(withMin.filters_note, /floor was sent/);
  assert.equal(withMin.returned, 2, "the floor filters this page");

  requested.length = 0;
  const pair = await run("search_digikala", {
    query: "گوشی سامسونگ",
    min_price_toman: 2_000_000,
    max_price_toman: 300_000_000,
  });
  const pairCall = requested.find((c) => c.startsWith("/discovery/api/v2/search"));
  const pairParams = new URL(`${API}${pairCall}`).searchParams;
  assert.equal(pairParams.get("price[min]"), "20000000");
  assert.equal(pairParams.get("price[max]"), "3000000000");
  assert.equal(pairParams.get("sort"), "20", "a ceiling picks the cheap end first even in a range");
  assert.equal(pair.price_filter_sent_upstream, true);
  assert.match(pair.filters_note, /price range was sent/);
});

test("colour ids and the delivery switches reach Digikala", async () => {
  await run("search_digikala", { query: "گوشی سامسونگ", color_ids: [7, 12], fast_delivery: true, offline_stock: true });
  const call = requested.find((c) => c.startsWith("/discovery/api/v2/search"));
  const params = new URL(`${API}${call}`).searchParams;
  assert.equal(params.get("color_palettes[0]"), "7", "colour used to be advertised and then dropped");
  assert.equal(params.get("color_palettes[1]"), "12");
  assert.equal(params.get("has_jet_shipment_by_seller_or_digikala"), "1");
  assert.equal(params.get("has_offline_shop_stock"), "1");
});

test("search_digikala sends a full price range upstream", async () => {
  await run("search_digikala", { query: "گوشی سامسونگ", min_price_toman: 100_000, max_price_toman: 200_000_000 });
  const call = requested.find((c) => c.startsWith("/discovery/api/v2/search"));
  const params = new URL(`${API}${call}`).searchParams;
  assert.equal(params.get("price[min]"), "1000000", "the pair travels in Rials");
  assert.equal(params.get("price[max]"), "2000000000");
  assert.equal(params.get("price_min"), null, "the underscore spellings are ignored upstream");
});

test("search_digikala scopes to a category the way Digikala accepts it", async () => {
  await run("search_digikala", { query: "گوشی", category_id: 11 });
  const call = requested.find((c) => c.startsWith("/discovery/api/v2/search"));
  const params = new URL(`${API}${call}`).searchParams;
  assert.equal(params.get("categories[0]"), "11");
  assert.equal(params.get("category_id"), null, "a bare category_id is ignored upstream");
});

test("search_digikala rejects an unknown sort with the valid ones", async () => {
  await assert.rejects(run("search_digikala", { query: "x", sort: "bogus_sort" }), (e) =>
    /Valid values/.test(e.message)
  );
});

test("search_digikala needs a query or a category", async () => {
  await assert.rejects(run("search_digikala", {}), (e) => e.kind === "usage");
});

test("browse_category unwraps the widgets and keeps the pager", async () => {
  const out = await run("browse_category", { category_id: 11, limit: 5 });
  assert.equal(out.category, "گوشی موبایل");
  assert.equal(out.items.length, 2);
  assert.equal(out.total_items_estimate, 5428);
  assert.equal(out.total_pages, 100);
  assert.equal(out.total_hits, 5428);
  assert.equal(out.sub_categories[0].id, 12);
  assert.equal(out.sub_categories[0].products_count, 4953, "the size of each sub-category is kept");
  assert.equal(out.sub_categories[0].url, `${SITE}/search/sub/`);
  assert.equal(out.sub_categories_truncated, undefined);
  assert.equal(out.sort, "منتخب", "categories default to the order the category page shows");
  assert.equal(out.estimate_capped, true, "100 pages is the category cap, so the count is a ceiling");
  assert.equal(out.total_slots, 24, "24 slots on a page that returned 2 cards");
  assert.equal(out.page_description, "خرید گوشی موبایل از دیجی کالا.");
  assert.deepEqual(
    out.breadcrumb.map((c) => c.title),
    ["فروشگاه اینترنتی دیجی‌کالا", "موبایل", "گوشی موبایل"],
    "the whole path, with each crumb's link"
  );
  assert.equal(out.breadcrumb[2].url, `${SITE}/search/category-mobile-phone/`);
});

test("browse_category's empty page still reports the clamp and the pager", async () => {
  const out = await run("browse_category", { category_id: 11, page: 999 });
  assert.equal(out.returned, 0);
  assert.equal(out.page_clamped, true, "page 999 was cut to the 100-page cap");
  assert.equal(out.page_requested, 999);
  assert.equal(out.page, 100);
  assert.equal(typeof out.total_pages, "number", "an empty answer still says how far it goes");
  assert.equal(out.total_slots, 24, "an empty answer still says how full the page was");
  assert.equal(out.breadcrumb.length, 3, "the path up comes back either way");
  assert.equal(out.items_from_search, undefined, "there is no search fallback any more");
  assert.match(out.message, /returned no products/);
});

test("browse_category sends its filters upstream instead of dropping them", async () => {
  await run("browse_category", {
    category_id: 11,
    brand_ids: [18],
    seller_type: "trusted",
    ready_to_ship: true,
    max_price_toman: 2_000_000,
    limit: 1,
  });
  const calls = requested.filter((c) => c.startsWith("/discovery/api/v1/category-container/11"));
  assert.ok(calls.length >= 1, "the filtered read must be the one asked");
  const call = calls[calls.length - 1];
  const params = new URL(`${API}${call}`).searchParams;
  assert.equal(params.get("brands[0]"), "18");
  assert.equal(params.get("seller_types[0]"), "trusted");
  assert.equal(params.get("has_ready_to_shipment"), "1");
  assert.equal(params.get("price[max]"), "20000000", "the ceiling reaches the category endpoint too");
  assert.equal(params.get("columns_per_page"), "2");
  assert.equal(params.get("page"), null, "page 1 is not sent");
});

test("browse_category reads a leaf category twice only when a non-default sort is wanted", async () => {
  const out = await run("browse_category", { category_id: 99, sort: "cheapest", limit: 2 });
  assert.equal(out.sort, "ارزان‌ترین");
  const calls = requested.filter((c) => c.startsWith("/discovery/api/v1/category-container/99"));
  assert.equal(calls.length, 2, "bare detection call, then the sorted read");
  assert.equal(new URL(`${API}${calls[0]}`).searchParams.get("sort"), null);
  assert.equal(new URL(`${API}${calls[1]}`).searchParams.get("sort"), "20");
});

test("browse_category's default featured read is a single bare request", async () => {
  requested.length = 0;
  const out = await run("browse_category", { category_id: 98, limit: 2 });
  assert.equal(out.sort, "منتخب");
  const calls = requested.filter((c) => c.startsWith("/discovery/api/v1/category-container/98"));
  assert.equal(calls.length, 1, "no second read when no ordering, page or filter is asked");
  assert.equal(new URL(`${API}${calls[0]}`).searchParams.get("sort"), null);
});

test("browse_category returns sub-categories for a landing category", async () => {
  const out = await run("browse_category", { category_id: 1 });
  assert.equal(out.category, "موبایل");
  assert.equal(out.category_page_type, "landing");
  assert.deepEqual(out.items, []);
  assert.equal(out.returned, 0);
  assert.equal(out.sub_categories.length, 2);
  assert.equal(out.sub_categories[0].id, 77);
  assert.equal(out.sub_categories[0].title, "کیف و کاور گوشی");
  assert.equal(out.sub_categories[0].image, "https://dk.test/cat-77.jpg");
  assert.equal(
    out.sub_categories[0].url,
    "https://www.digikala.com/search/category-cell-phone-pouch-cover/"
  );
  assert.equal(out.sub_categories[1].image, null);
  assert.match(out.suggestion, /category_id 77/);
  assert.equal(out.breadcrumb.length, 2);
  assert.equal(out.page_description, "همه کالاهای موبایل.");
  assert.ok(out.attribution);
});

test("product_details carries price, seller, specs and the buyer summary", async () => {
  const out = await run("product_details", { id: 123, include_comments: 1 });
  assert.equal(out.id, 123);
  assert.equal(out.price_toman, 95_500_000);
  assert.equal(out.price_rial, 955_000_000);
  assert.equal(out.rating_count, 210);
  assert.equal(out.seller.name, "فروشنده نمونه");
  assert.equal(out.seller.grade, "عالی");
  assert.equal(out.seller.trusted, true);
  assert.equal(out.warranty, "گارانتی 18 ماهه", "product_details folds Persian digits");
  assert.equal(out.category_path[0], "کالای دیجیتال");
  assert.equal(out.specs_attribute_count, 2);
  assert.equal(out.buyer_summary.overview, "جمع‌بندی دیدگاه‌ها.");
  assert.equal(out.recent_comments.length, 1);
  assert.equal(out.variant_count, 2);
  assert.equal(out.comments_count, 210);
  assert.ok(out.url.startsWith(SITE));
  assert.ok(out.badges.includes("انبار دیجی‌کالا"));
});

test("product_details carries delivery, the cheaper shop and the 30-day low", async () => {
  const out = await run("product_details", { id: 123 });
  // What the site prints under "روش‌ها و هزینه‌های تحویل".
  assert.equal(out.delivery.length, 2);
  assert.equal(out.delivery[0].carrier, "ارسال دیجی‌کالا");
  assert.equal(out.delivery[0].price, "وابسته به سبد");
  assert.equal(out.delivery[1].free, true);
  assert.equal(out.delivery[1].arrives, "tomorrow");
  assert.match(out.delivery[1].note, /ارسال/);
  // "این کالا را ... ارزان‌تر بخرید" - another storefront, same product.
  assert.equal(out.cheaper_offer.price_toman, 95_495_000);
  assert.equal(out.cheaper_offer.saves_toman, 5_000);
  assert.equal(out.cheaper_offer.seller, "فروشنده دیگر");
  // properties.min_price_in_last_month, which nothing read before.
  assert.equal(out.lowest_price_30d_toman, 85_950_000);
  assert.deepEqual(out.digiplus_services, ["ارسال رایگان دیجیکالا", "پشتیبانی اختصاصی"]);
  assert.ok(out.badges.includes("ارسال رایگان"), "free shipping was a badge the site shows");
  assert.ok(
    out.badges.some((b) => b.includes("انبار باقی مانده")),
    "the urgency line the site prints on the card"
  );
});

test("no cheaper offer means no cheaper_offer field", async () => {
  const one = makeProduct(888, "تک‌فروشنده", 5_000_000_00);
  one.variants = [{ id: 8880, ...one.default_variant }];
  one.variants[0].price = { ...one.default_variant.price };
  PRODUCTS[888] = one;
  const out = await run("product_details", { id: 888 });
  assert.equal(out.cheaper_offer, undefined, "absent beats a null the agent must skip");
  delete PRODUCTS[888];
});

test("product_details with include_specs false omits them and says so", async () => {
  const out = await run("product_details", { id: 123, include_specs: false });
  assert.equal(out.specs, undefined);
  assert.match(out.specs_note, /include_specs/);
});

test("product_details refuses an id Digikala reports as removed", async () => {
  // 777 answers 200 with {"product":{"is_inactive":true}} and nothing else.
  await assert.rejects(run("product_details", { id: 777 }), (e) => /no product body/.test(e.message));
});

test("product_details refuses an id that does not exist", async () => {
  await assert.rejects(run("product_details", { id: 999_999_999 }), (e) => e.status === 404);
});

test("product_reviews filters to verified buyers and keeps the sentiment", async () => {
  const out = await run("product_reviews", { id: 123, buyer_only: true });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].buyer, true);
  assert.equal(out.items[0].advantage, "قیمت");
  assert.equal(out.sentiment[0].aspect, "قیمت");
  assert.equal(out.total_items_estimate, 56);
  const all = await run("product_reviews", { id: 123 });
  assert.equal(all.items.length, 2);
  assert.equal(all.items[1].likes, 1);
  assert.equal(all.items[1].dislikes, 4, "the site shows both counts on every review");
  assert.deepEqual(all.items[0].photos, ["https://dk.test/review-1.jpg"], "buyer photos were dropped");
  assert.equal(all.items[1].photos, undefined, "absent beats an empty list");
});

test("product_questions with none to show is a suggestion, not an error", async () => {
  const out = await run("product_questions", { id: 456 });
  assert.equal(out.returned, 0);
  assert.ok(out.suggestion);
  assert.equal(out.attribution !== undefined, true);
});

test("product_reviews rejects an unknown sort", async () => {
  await assert.rejects(run("product_reviews", { id: 123, sort: "oldest" }), (e) => e.kind === "usage");
});

test("product_questions carries the answers and who gave them", async () => {
  const out = await run("product_questions", { id: 123, limit: 5 });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].answer_count, 2);
  assert.equal(out.items[0].answers[0].from, "seller");
  assert.equal(out.answered, 1);
});

test("compare_products keeps only the specs that differ", async () => {
  const out = await run("compare_products", { ids: [123, 456] });
  assert.equal(out.products.length, 2);
  assert.equal(out.spec_differences_total, 0, "the two fixtures are spec twins");
  assert.match(out.spec_differences_note, /variant or colour twins/);
  assert.ok(out.price_spread_toman.difference >= 0);
  assert.equal(out.currency, "toman");
});

test("compare_products reports an id that resolved to nothing", async () => {
  const out = await run("compare_products", { ids: [123, 456, 999_999_999] });
  assert.equal(out.products.length, 2);
  assert.deepEqual(out.skipped_ids, [999_999_999]);
});

test("compare_products refuses fewer than two real products", async () => {
  await assert.rejects(run("compare_products", { ids: [123] }), (e) => e.kind === "usage");
  // A removed product must not become a fabricated card with id 0.
  await assert.rejects(run("compare_products", { ids: [123, 777] }), (e) => /Only one/.test(e.message));
});

test("find_best_value ranks by rating, then discount, then price", async () => {
  const out = await run("find_best_value", { query: "بهترین لپ تاپ", budget_toman: 30_000_000, limit: 3 });
  assert.deepEqual(
    out.picks.map((p) => p.id),
    [302, 303, 301],
    "discount breaks the tie between the two 4.5-rated picks"
  );
  assert.equal(out.top_pick_seller.name, "فروشنده نمونه");
  assert.ok(["variant_match", "product_default", "search_card"].includes(out.top_pick_seller_source));
  assert.ok(out.picks[0].why.length > 0, "each pick says why it was picked");
  assert.equal(out.currency, "toman");
});

test("find_best_value needs a budget", async () => {
  await assert.rejects(run("find_best_value", { query: "لپ تاپ" }), (e) => /budget_toman/.test(e.message));
  assert.equal(
    tool("find_best_value").inputSchema.anyOf.length,
    2,
    "the schema accepts budget_toman or its max_price_toman alias"
  );
});

test("find_best_value's min_rating refuses thin samples like filterCards does", async () => {
  PRODUCTS[901] = makeProduct(901, "لپ تاپ کم‌نظر", 50_000_000, { rating: { rate: 100, count: 2 } });
  SEARCH_RESULTS["لپ تاپ کم‌نظر"] = [PRODUCTS[901]];
  try {
    const out = await run("find_best_value", { query: "لپ تاپ کم‌نظر", budget_toman: 10_000_000, min_rating: 4 });
    assert.equal(out.returned, 0, "a two-review 5.0 must not satisfy min_rating");
    assert.match(out.message, /Nothing matched|none met min_rating/);
  } finally {
    delete PRODUCTS[901];
    delete SEARCH_RESULTS["لپ تاپ کم‌نظر"];
  }
});

test("review and offers tables reject prototype-chain names as values", async () => {
  await assert.rejects(run("product_reviews", { id: 123, sort: "constructor" }), (e) => e.kind === "usage");
  await assert.rejects(run("incredible_offers", { section: "constructor" }), (e) => e.kind === "usage");
  await assert.rejects(run("incredible_offers", { sort: "toString" }), (e) => e.kind === "usage");
  await assert.rejects(run("search_digikala", { query: "x", sort: "constructor" }), (e) => e.kind === "usage");
});

test("incredible_offers reads the main deals list and its categories", async () => {
  const out = await run("incredible_offers", { limit: 5, min_discount: 0 });
  assert.equal(out.items.length, 1);
  assert.equal(out.fetched, 1);
  assert.equal(out.section, "incredible");
  assert.equal(out.section_title, "همه شگفت‌انگیزها");
  assert.equal(out.total_items_estimate, 2345, "the feed size is reported");
  assert.equal(out.total_pages, 100);
  assert.equal(out.total_hits, 2345);
  assert.deepEqual(out.categories.map((c) => c.id), [0, 1, 5966]);
  assert.equal(out.categories[2].max_discount, 77);
  assert.equal(out.currency, "toman");
  assert.ok(out.attribution);
  const call = requested.find((c) => c.startsWith("/amazing/v1/page/0") && !c.includes("carousel="));
  assert.ok(call, "the amazing listing is the one asked");
  const params = new URL(`${API}${call}`).searchParams;
  assert.equal(params.get("no_widgets"), "1");
  assert.equal(params.get("page"), null, "page 1 is not sent");
});

test("incredible_offers can read another shelf carousel", async () => {
  const out = await run("incredible_offers", { section: "running_out" });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].id, 602);
  assert.equal(out.section, "running_out");
  assert.equal(out.section_title, "شگفت‌انگیزهای رو به اتمام");
  assert.match(out.total_items_scope, /carousel/, "a shelf is a carousel, not the paged main list");
  const call = requested.find((c) => c.includes("carousel=running_out_incredible_products"));
  assert.ok(call, "the carousel name is sent on the amazing path");
  assert.equal(new URL(`${API}${call}`).pathname, "/amazing/v1/page/0");
});

test("incredible_offers forwards page, sort, category and the feed's own filters", async () => {
  await run("incredible_offers", {
    page: 3,
    sort: "biggest_discount",
    category_id: 5966,
    brand_ids: [18],
    only_fresh: true,
    ready_to_ship: true,
    min_price_toman: 100_000,
    max_price_toman: 2_000_000,
  });
  const call = requested.find((c) => c.startsWith("/amazing/v1/page/0") && !c.includes("carousel="));
  assert.ok(call, "the amazing listing must be the one asked");
  const params = new URL(`${API}${call}`).searchParams;
  assert.equal(params.get("page"), "3");
  assert.equal(params.get("sort"), "26", "biggest_discount");
  assert.equal(params.get("category_ids"), "5966");
  assert.equal(params.get("brands[0]"), "18");
  assert.equal(params.get("only_fresh"), "1");
  assert.equal(params.get("has_ready_to_shipment"), "1");
  assert.equal(params.get("price[min]"), "1000000", "bounds travel in Rials");
  assert.equal(params.get("price[max]"), "20000000");
  assert.equal(params.get("no_widgets"), "1");
});

test("incredible_offers validates category_id against the deals categories", async () => {
  await assert.rejects(run("incredible_offers", { category_id: 999 }), (e) => /Unknown category_id/.test(e.message));
  await assert.rejects(run("incredible_offers", { category_id: -5 }), (e) => e.kind === "usage");
  const all = await run("incredible_offers", { category_id: 0 });
  assert.equal(all.returned, 1, "0 is the all-deals tab");
  const call = requested.find((c) => c.startsWith("/amazing/v1/page/0") && !c.includes("carousel="));
  assert.equal(new URL(`${API}${call}`).searchParams.get("category_ids"), null, "category 0 sends no filter");
});

test("a deal that is counting down says so", async () => {
  const out = await run("incredible_offers", { limit: 5 });
  const card = out.items[0];
  assert.equal(card.ends_in_seconds, 45);
  assert.equal(card.sold_percent, 60);
  assert.equal(out.ending_soon, 1);
  assert.equal(card.price_toman, 1_000_000);
  assert.equal(card.price_before_toman, 1_250_000);
  assert.equal(card.discount_percent, 20);
  assert.equal(card.image, "https://dk.test/601.jpg");
  assert.ok(card.badges.includes("شگفت‌انگیز"));
  assert.equal(card.seller, null, "the amazing card carries no seller block");
});

test("an ordinary search card carries no countdown", async () => {
  const out = await run("search_digikala", { query: "گوشی سامسونگ", limit: 1 });
  assert.equal(out.items[0].ends_in_seconds, undefined, "absent beats null on cards that have no deal");
  assert.equal(out.items[0].sold_percent, undefined);
});

test("incredible_offers accepts every amazing sort and rejects unknown ones", async () => {
  await assert.rejects(run("incredible_offers", { section: "nope" }), (e) => /Valid values/.test(e.message));
  await assert.rejects(run("incredible_offers", { sort: "bogus_sort" }), (e) => /Valid values/.test(e.message));
  const out = await run("incredible_offers", { sort: "relevance" });
  assert.equal(out.sort, "مرتبط‌ترین", "relevance is one of the amazing listing's own sorts");
  const call = requested.find((c) => c.startsWith("/amazing/v1/page/0") && c.includes("sort=22"));
  assert.ok(call);
});

test("incredible_offers reads the early_access shelf", async () => {
  const out = await run("incredible_offers", { section: "early_access", limit: 5 });
  assert.equal(out.returned, 1);
  assert.equal(out.section, "early_access");
  assert.equal(out.items[0].id, 603);
  assert.match(out.section_title, /دسترسی زودتر/);
});

test("an empty shelf says it has no deals right now", async () => {
  const out = await run("incredible_offers", { section: "teasing" });
  assert.equal(out.returned, 0);
  assert.equal(out.section, "teasing");
  assert.match(out.message, /no deals in the teasing section/);
  assert.ok(out.suggestion);
  assert.ok(out.attribution);
});

test("main-only filters on a shelf carousel are called out as ignored", async () => {
  const out = await run("incredible_offers", { section: "fresh", page: 2, sort: "cheapest", category_id: 5966 });
  assert.equal(out.section, "fresh");
  assert.equal(out.returned, 0);
  assert.match(out.section_filters_note, /only_fresh, category_id.*apply only to the main list/);
  const brandOut = await run("incredible_offers", { section: "running_out", brand_ids: [18] });
  assert.equal(brandOut.returned, 1, "brand_ids is not applied client-side on a carousel");
  assert.match(brandOut.section_filters_note, /brand_ids/);
});

test("best_selling returns the site-wide list, its total and every category", async () => {
  const out = await run("best_selling", { limit: 5 });
  assert.equal(out.items.length, 2);
  assert.equal(out.categories.length, 18, "six category ids used to be dropped with no flag");
  assert.equal(out.categories_truncated, undefined);
  assert.equal(out.total_items_estimate, 2, "the whole list, not this page");
  assert.equal(out.total_items_scope, "the whole bestseller list");
  assert.ok(out.note.includes("bestseller"));
});

test("best_selling blames its own filters, not Digikala, when they empty the page", async () => {
  const out = await run("best_selling", { max_price_toman: 1 });
  assert.equal(out.returned, 0);
  assert.match(out.message, /has 2 products, but none passed the filters/);
  assert.equal(out.fetched_from_digikala, 2);
  assert.equal(out.matched_on_page, 0);
  assert.equal(out.price_filter_sent_upstream, false, "the bestseller endpoint takes no price parameter");
  assert.match(out.filters_note, /not sent to Digikala here/);
  assert.equal(out.filters_applied_to_this_page.max_price_toman, 1);
});

test("similar_products returns the recommendation list", async () => {
  const out = await run("similar_products", { id: 123, limit: 5 });
  assert.equal(out.relationship, "کالاهای مشابه");
  assert.equal(out.items.length, 1);
  assert.equal(out.returned, 1);
});

test("product_price_chart reads the current price off the product, not the series", async () => {
  const out = await run("product_price_chart", { id: 123 });
  assert.equal(out.history_available, true);
  assert.equal(out.current_price_toman, 95_500_000);
  assert.equal(out.current_price_source, "product_payload");
  assert.equal(out.window_days, 2);
  assert.equal(out.variants[0].cheapest_in_window_toman, 90_000_000);
  assert.equal(out.variants[0].points[0].price_toman, 90_000_000);
  assert.equal(out.variants[0].chart_index, 0);
});

test("product_price_chart with no history suggests rather than failing", async () => {
  const out = await run("product_price_chart", { id: 456 });
  assert.equal(out.returned, 0);
  assert.equal(out.history_available, false);
  assert.equal(out.current_price_toman, 93_000_000);
  assert.ok(out.suggestion);
});

test("get_products_batch keeps order and reports the misses", async () => {
  const out = await run("get_products_batch", { ids: [456, 123, 999_999_999, 777] });
  assert.deepEqual(
    out.items.map((i) => i.id),
    [456, 123],
    "input order, and neither a missing nor a removed id becomes a card"
  );
  assert.deepEqual(out.missing_ids, [999_999_999, 777]);
  assert.equal(out.returned, 2);
});

test("get_products_batch refuses more than 10 ids and dedupes first", async () => {
  await assert.rejects(run("get_products_batch", { ids: Array.from({ length: 11 }, (_, i) => i + 1) }), (e) =>
    /at most 10/.test(e.message)
  );
  await assert.rejects(run("get_products_batch", { ids: [] }), (e) => e.kind === "usage");
  const out = await run("get_products_batch", { ids: [123, 123, 123] });
  assert.equal(out.items.length, 1, "duplicates collapse before the cap");
});

test("product_url resolves an id to a real link", async () => {
  const out = await run("product_url", { id: 123 });
  assert.equal(out.url, `${SITE}/product/dkp-123/x/`);
  assert.ok(out.title);
});

test("product_variants prices every colour/seller row", async () => {
  const out = await run("product_variants", { id: 123 });
  assert.equal(out.variants.length, 2);
  assert.equal(out.cheapest_variant_toman, 95_495_000);
  assert.equal(out.default_variant_cheapest, false, "the second row is cheaper");
  assert.equal(out.variants[0].seller, "فروشنده نمونه");
  assert.equal(out.variants[0].warranty, "گارانتی ۱۸ ماهه");
  assert.equal(out.currency, "toman");
});

test("product_variants carries the offer extras the payload ships", async () => {
  const out = await run("product_variants", { id: 123 });
  const rich = out.variants[1];
  assert.equal(rich.insurance_title, "بیمه شکست صفحه نمایش");
  assert.equal(rich.insurance_premium_toman, 120_000);
  assert.equal(rich.insurance_covers_count, 2);
  assert.deepEqual(rich.delivery_providers, ["ارسال دیجی‌کالا", "ارسال سریع دیجی‌کالا (تهران و کرج)"]);
  assert.equal(rich.delivery_free, true);
  assert.equal(rich.order_limit, 5);
  assert.equal(rich.installments, true);
  assert.equal(rich.digiclub_points, 120);
  assert.equal(rich.satisfied_percent, 90, "Digikala's own total_rate");
  const plain = out.variants[0];
  assert.equal("insurance_title" in plain, false, "absent beats null on rows without the block");
  assert.equal("satisfied_percent" in plain, false);
  assert.equal("order_limit" in plain, false);
  assert.equal("installments" in plain, false);
});

test("browse_tag returns the shelf cards and title from the tag code", async () => {
  const out = await run("browse_tag", { code: "spongebob", limit: 5 });
  assert.equal(out.tag.code, "spongebob");
  assert.equal(out.tag.title, "باب اسفنجی");
  assert.equal(out.tag.url, `${SITE}/tags/spongebob/`);
  assert.ok(out.items.length >= 1);
  assert.ok(out.items[0].price_toman > 0);
  assert.equal(out.currency, "toman");
  assert.equal(out.total_items_estimate, 2215);
  assert.equal(out.total_pages, 111);
  assert.equal(out.total_hits, 2215);
  assert.ok(out.sort, "the default ordering is named");
  const call = requested.find((c) => c.startsWith("/discovery/api/v1/product-tags/spongebob/products"));
  assert.ok(call, "the new tag products endpoint is the one asked");
});

test("browse_tag forwards the page, the sort and the filters upstream", async () => {
  await run("browse_tag", {
    code: "spongebob",
    page: 2,
    sort: "cheapest",
    brand_ids: [18],
    ready_to_ship: true,
  });
  const call = requested.find(
    (c) => c.startsWith("/discovery/api/v1/product-tags/spongebob/products") && c.includes("page=2")
  );
  assert.ok(call, "the tag page is the one asked");
  const params = new URL(`${API}${call}`).searchParams;
  assert.equal(params.get("page"), "2");
  assert.equal(params.get("sort"), "20", "cheapest");
  assert.equal(params.get("brands[0]"), "18");
  assert.equal(params.get("has_ready_to_shipment"), "1");
});

test("browse_tag pages past 50 are not clamped like text search", async () => {
  const out = await run("browse_tag", { code: "spongebob", page: 60, sort: "newest" });
  assert.equal(out.page, 60, "tag shelves serve more than 50 pages");
  assert.equal(out.page_clamped, undefined);
  assert.equal(out.total_pages, 111);
  assert.ok(out.items.length >= 1);
  const call = requested.find(
    (c) => c.startsWith("/discovery/api/v1/product-tags/spongebob/products") && c.includes("page=60")
  );
  assert.ok(call);
});

test("browse_tag reports an empty page with the pager and a suggestion", async () => {
  const out = await run("browse_tag", { code: "spongebob", page: 112, sort: "featured" });
  assert.equal(out.returned, 0);
  assert.ok(out.suggestion);
  assert.equal(out.tag.code, "spongebob");
  assert.equal(out.page, 112);
  assert.equal(out.total_pages, 111);
  assert.ok(out.attribution);
});

test("browse_tag without a code is a usage error, even with a query", async () => {
  await assert.rejects(run("browse_tag", {}), (e) => e.kind === "usage");
  await assert.rejects(run("browse_tag", { query: "باب اسفنجی" }), (e) => /tag index/.test(e.message));
});

test("browse_tag answers an unknown code with an empty envelope", async () => {
  const out = await run("browse_tag", { code: "nope" });
  assert.equal(out.returned, 0);
  assert.equal(out.code, "nope");
  assert.match(out.message, /No Digikala tag/);
  assert.ok(out.suggestion);
});

test("browse_tag surfaces an upstream block as an error", async () => {
  failPaths.add("/discovery/api/v1/product-tags/spongebob/products");
  // "popular" was not cached by the earlier calls, so the blocked fetch really runs.
  await assert.rejects(run("browse_tag", { code: "spongebob", sort: "popular" }), (e) => e.kind === "blocked");
});

test("brand_lookup resolves a brand name to its id, code and page URL", async () => {
  const out = await run("brand_lookup", { query: "ایسوس" });
  assert.equal(out.returned, 1);
  assert.equal(out.brands[0].id, 4);
  assert.equal(out.brands[0].code, "asus");
  assert.equal(out.brands[0].title_en, "ASUS");
  assert.equal(out.brands[0].url, `${SITE}/brand/asus/`);
  assert.equal(out.total_matches, 1);
  assert.match(out.note, /brand_ids/);
  assert.match(out.note, /brand\//);
  assert.ok(out.attribution);
  const call = requested.find((c) => c.startsWith("/discovery/api/v2/search"));
  assert.ok(call, "the search endpoint supplies the brand facet");
  assert.equal(new URL(`${API}${call}`).searchParams.get("q"), "ایسوس");
});

test("brand_lookup counts matches past the limit and caches the search", async () => {
  const out = await run("brand_lookup", { query: "ای", limit: 1 });
  assert.equal(out.returned, 1);
  assert.equal(out.total_matches, 2, "two brands share the prefix");
  assert.equal(out.brands[0].id, 4, "id order inside the prefix band");
  const callsAfterFirst = requested.length;
  const again = await run("brand_lookup", { query: "ای", limit: 5 });
  assert.equal(again.returned, 2);
  assert.equal(requested.length, callsAfterFirst, "an identical query is served from the search cache");
});

test("brand_lookup suggests instead of failing on a brand it does not know", async () => {
  const out = await run("brand_lookup", { query: "برند بی وجود" });
  assert.equal(out.returned, 0);
  assert.ok(out.suggestion);
  assert.equal(out.query, "برند بی وجود");
});

test("brand_lookup refuses an empty query", async () => {
  await assert.rejects(run("brand_lookup", { query: "   " }), (e) => e.kind === "usage");
});

test("product_sellers groups sellers with their verified performance numbers", async () => {
  const out = await run("product_sellers", { id: 555 });
  assert.equal(out.returned, 2, "three rows, two storefronts");
  assert.equal(out.sellers[0].name, "فروشنده ارزان", "cheapest offer first");
  assert.equal(out.sellers[0].cheapest_toman, 19_800_000);
  assert.equal(out.sellers[0].grade, "خوب");
  assert.equal(out.sellers[1].name, "دیجی‌کالا");
  assert.equal(out.sellers[1].offers, 2);
  assert.equal(out.sellers[1].in_stock_offers, 1, "the no-stock row is not buyable");
  assert.equal(out.sellers[1].commitment, 99.5);
  assert.equal(out.sellers[1].on_time_shipping, 98.1);
  assert.equal(out.sellers[1].trusted, true);
  assert.deepEqual(out.sellers[1].colours, ["مشکی", "سفید"]);
  assert.equal(out.cheapest_seller, "فروشنده ارزان");
  assert.ok(out.product.url.includes("dkp-555"));
  assert.ok(out.attribution.length > 50);
});

test("product_sellers rejects a missing id as a usage error", async () => {
  await assert.rejects(run("product_sellers", {}), (e) => e.kind === "usage");
});

test("product_sellers suggests product_details when no seller rows come back", async () => {
  // Fixture 123's rows carry seller names but no seller ids, which is what a
  // payload with no shareable seller block looks like to the projection.
  const out = await run("product_sellers", { id: 123 });
  assert.equal(out.returned, 0);
  assert.ok(out.suggestion);
  assert.ok(out.attribution);
});

test("search_filters exposes brand, colour, category, price and attribute ids", async () => {
  const out = await run("search_filters", { query: "گوشی" });
  assert.equal(out.query, "گوشی");
  assert.equal(out.brands.length, 2);
  assert.equal(out.brands[0].id, 18, "real match counts rank first");
  assert.equal(out.colors[0].id, 7);
  assert.equal(out.categories[0].id, 11);
  assert.equal(out.price_min_toman, 100_000);
  assert.equal(out.price_max_toman, 9_000_000_000);
  assert.equal(out.attributes[0].title, "حافظه");
  assert.deepEqual(
    out.switches.map((s) => ({ key: s.key, parameter: s.parameter })),
    [
      { key: "has_ship_by_seller", parameter: "ship_by_seller" },
      { key: "has_ready_to_shipment", parameter: "ready_to_ship" },
      { key: "has_offline_shop_stock", parameter: "offline_stock" },
      { key: "nearby_seller_shipment", parameter: "same_day_delivery" },
      { key: "has_jet_delivery", parameter: "next_day_delivery" },
    ],
    "both switch shapes are read, the city-scoped option is skipped, and each maps to its tool parameter"
  );
  assert.match(out.usage, /fast_delivery/);
  // The site's own narrowing chips, each one ready to copy into search_digikala.
  assert.deepEqual(
    out.quick_filters.map((q) => q.label),
    ["بی‌سیم", "مشکی"],
    "unknown facet families and empty rows are dropped, known ones keep their use object"
  );
  assert.deepEqual(out.quick_filters[0].use, {
    attribute_filters: [{ attribute_id: 2352, option_id: 21576 }],
  });
  assert.deepEqual(out.quick_filters[1].use, { color_ids: [8] });
});

test("search_digikala passes attribute and delivery narrows upstream", async () => {
  await run("search_digikala", {
    query: "گوشی سامسونگ",
    attribute_filters: [
      { attribute_id: 2352, option_id: 21576 },
      { attribute_id: 2352, option_id: 31584 },
      { attribute_id: 0, option_id: 5 },
      { attribute_id: 2847, option_id: 22958 },
    ],
    same_day_delivery: true,
    next_day_delivery: true,
    limit: 1,
  });
  const call = requested.find((c) => c.startsWith("/discovery/api/v2/search"));
  const params = new URL(`${API}${call}`).searchParams;
  assert.deepEqual(
    params.getAll("attribute_2352"),
    ["21576", "31584"],
    "two chips of one group repeat the attribute_<id> key so upstream ORs them (the old loop overwrote the first)"
  );
  assert.equal(params.get("attribute_2847"), "22958");
  assert.equal(params.get("nearby_seller_shipment"), "1", "تحویل ۳ ساعته");
  assert.equal(params.get("has_jet_delivery"), "1", "fast delivery by Digikala");
  assert.equal(params.get("has_jet_shipment_by_seller_or_digikala"), null, "fast_delivery was not asked for");
});

test("search_filters refuses an empty query", async () => {
  await assert.rejects(run("search_filters", { query: "" }), (e) => e.kind === "usage");
});

// ---------------------------------------------- coverage of the whole array

test("every tool in TOOLS is exercised by this file", () => {
  // Not a substitute for running them - a guard so a newly added tool cannot
  // skip this harness without the manifest noticing.
  const exercised = new Set([
    "digikala_suggest",
    "search_digikala",
    "browse_category",
    "product_details",
    "product_reviews",
    "product_questions",
    "compare_products",
    "find_best_value",
    "incredible_offers",
    "best_selling",
    "similar_products",
    "product_price_chart",
    "get_products_batch",
    "product_url",
    "product_variants",
    "product_sellers",
    "browse_tag",
    "brand_lookup",
    "search_filters",
  ]);
  assert.deepEqual(
    TOOLS.map((t) => t.name).filter((n) => !exercised.has(n)),
    []
  );
});
