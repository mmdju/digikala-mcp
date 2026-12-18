// Live truth check. Every price, stock flag, discount, rating and URL this
// server publishes is compared against the upstream payload it was projected
// from, and the tools are compared against each other. That is where the
// expensive bugs live: Rial read as Toman, a card showing one variant while the
// detail page shows another, a filter that leaks rows outside its range.
//
// Run: npm run verify:truth   (needs network, ~1 minute)
//
// Output is ASCII-only on purpose: terminals mangle Persian, and a check that
// cannot be read is not a check.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const HOSTED = "https://digikala-mcp.mmdju.workers.dev/mcp";

let pass = 0;
const failures = [];
const notes = [];
const check = (label, ok, detail = "") => {
  if (ok) pass++;
  else failures.push(`${label}${detail ? " | " + detail : ""}`);
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? " | " + detail : ""}`);
};
const note = (text) => {
  notes.push(text);
  console.log(`NOTE ${text}`);
};

// --------------------------------------------------------------- raw upstream
// Deliberately NOT reusing src/http.ts: an independent fetch with its own
// headers is the point of the comparison.
let rawCookie = null;
const rawJson = async (url) => {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const baseHeaders = {
        "user-agent": UA,
        accept: "application/json",
        "accept-language": "fa-IR,fa;q=0.9,en;q=0.8",
        referer: "https://www.digikala.com/",
        "x-web-client-id": "web",
        "x-web-client": "desktop",
        "x-web-optimize-response": "1",
      };
      const withCookie = () => ({ ...baseHeaders, ...(rawCookie ? { cookie: `digicdn_cookie=${rawCookie}` } : {}) });
      let res = await fetch(url, { headers: withCookie(), redirect: "manual", signal: AbortSignal.timeout(20_000) });
      if (res.status === 307 || res.status === 308) {
        const m = (res.headers.get("set-cookie") || "").match(/digicdn_cookie=([^;\s]+)/);
        if (m) {
          rawCookie = m[1];
          res = await fetch(url, { headers: withCookie(), redirect: "manual", signal: AbortSignal.timeout(20_000) });
        }
      }
      if (res.status !== 200) return null;
      return await res.json();
    } catch {
      if (attempt === 4) return null;
      await new Promise((r) => setTimeout(r, 700));
    }
  }
  return null;
};
const rawProduct = async (id) => (await rawJson(`https://api.digikala.com/product/v1/products/${id}/`))?.data?.product ?? null;
// Same sort id our default uses (relevance = 22), so the rows line up one to
// one. Discovery v2 wraps the listing in a widget envelope; flatten its
// products back to the flat shape the checks below read.
const rawSearch = async (q, page = 1, sort = 22) => {
  const url = `https://api.digikala.com/discovery/api/v2/search?columns_per_page=2&q=${encodeURIComponent(q)}&page=${page}&sort=${sort}`;
  const data = (await rawJson(url))?.data ?? null;
  if (!data) return null;
  const listing = data.widgets?.find((w) => w?.type === "vertical_product_listing")?.data;
  if (!listing) return data;
  const products = (listing.widgets ?? []).filter((w) => w?.type === "product" && w?.data).map((w) => w.data);
  return { ...listing, products };
};
const toman = (rial) => (typeof rial === "number" && rial > 0 ? Math.round(rial / 10) : null);
const variantOf = (p) => (Array.isArray(p?.default_variant) ? p.default_variant[0] : p?.default_variant) ?? p?.variants?.[0] ?? {};

// What the card for a raw row has to say, derived only from the payload.
function expectCard(raw) {
  const price = variantOf(raw)?.price ?? {};
  const toman = typeof price.selling_price === "number" && price.selling_price > 0 ? Math.round(price.selling_price / 10) : null;
  const rrp = typeof price.rrp_price === "number" && price.rrp_price > 0 ? Math.round(price.rrp_price / 10) : null;
  const count = Math.max(0, Math.round(raw?.rating?.count ?? 0));
  const rate = raw?.rating?.rate ?? 0;
  return {
    toman,
    rial: typeof price.selling_price === "number" && price.selling_price > 0 ? price.selling_price : null,
    before: rrp && toman && rrp > toman ? rrp : null,
    discount: price.discount_percent ?? 0,
    // The score is reported whatever the count, like the site does; below 10
    // reviews the card also carries rating_low_sample: true.
    stars: count === 0 || rate <= 0 ? null : Math.round((rate / 20) * 10) / 10,
    lowSample: count < 10,
    count,
    inStock: raw?.status === "marketable" && (toman ?? 0) > 0,
    status: raw?.status ?? null,
    // product_details reports the deepest stock it can see: the default variant
    // or the best-stocked one, never a sum. Discovery payloads carry stock on
    // the variant row, the old price-level field stays the fallback.
    stock: Math.max(
      variantOf(raw)?.marketable_stock ?? price.marketable_stock ?? 0,
      ...(Array.isArray(raw?.variants) ? raw.variants : []).map((v) => v?.marketable_stock ?? v?.price?.marketable_stock ?? 0),
      0
    ),
    title: String(raw?.title_fa ?? ""),
  };
}

const norm = (s) => String(s ?? "").replace(/ي/g, "ی").replace(/ك/g, "ک").replace(/\u200c/g, "").replace(/\s+/g, " ").trim();

// --------------------------------------------------------------- MCP surface
const transport = new StdioClientTransport({ command: "node", args: ["dist/index.js"] });
const client = new Client({ name: "verify-truth", version: "0.1.0" }, { capabilities: {} });
await client.connect(transport);

const timings = {};
async function call(name, args) {
  const started = Date.now();
  const res = await client.callTool({ name, arguments: args });
  const ms = Date.now() - started;
  (timings[name] ??= []).push(ms);
  const text = res.content?.[0]?.text ?? "";
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* error text */
  }
  return { isError: !!res.isError, json, text, ms };
}

const { tools } = await client.listTools();
check("the surface lists 19 tools", tools.length === 19, `got ${tools.length}`);
check(
  "every tool has a description an agent can act on",
  tools.every((t) => (t.description ?? "").length > 40),
  tools.filter((t) => (t.description ?? "").length <= 40).map((t) => t.name).join(", ")
);

// ------------------------------------- 1. search cards vs the search payload
const QUERIES = ["لپ تاپ", "گوشی موبایل", "هدفون بلوتوثی", "کفش ورزشی"];
const seen = new Map();
const cardFaults = { price: 0, rial: 0, before: 0, discount: 0, stars: 0, stock: 0, title: 0, url: 0 };
let compared = 0;
let pagerMismatch = 0;
let marketableNoStock = 0;

for (const q of QUERIES) {
  const [ours, raw] = await Promise.all([call("search_digikala", { query: q, limit: 5 }), rawSearch(q)]);
  const items = ours.json?.items ?? [];
  check(`search "${q}" answers`, !ours.isError && items.length > 0, `items=${items.length}`);
  const rawById = new Map((raw?.products ?? []).map((p) => [p.id, p]));

  if (raw?.pager) {
    const pagesOk = ours.json?.total_pages === raw.pager.total_pages;
    const itemsOk = Math.abs((ours.json?.total_items_estimate ?? 0) - raw.pager.total_items) <= 2;
    if (!pagesOk || !itemsOk) {
      pagerMismatch++;
      note(`pager "${q}": ours ${ours.json?.total_pages} pages / ${ours.json?.total_items_estimate} items, upstream ${raw.pager.total_pages} / ${raw.pager.total_items}`);
    }
  }

  for (const card of items) {
    const rawRow = rawById.get(card.id);
    if (!rawRow) {
      note(`card ${card.id} from "${q}" is not on upstream page 1 (ad slot or reorder); skipped`);
      continue;
    }
    seen.set(card.id, card);
    compared++;
    const want = expectCard(rawRow);
    if (card.price_toman !== want.toman) cardFaults.price++;
    if (card.price_rial !== want.rial) cardFaults.rial++;
    if (card.price_before_toman !== want.before) cardFaults.before++;
    if (card.discount_percent !== want.discount) cardFaults.discount++;
    if (card.rating_stars !== want.stars) cardFaults.stars++;
    if (card.in_stock !== want.inStock) cardFaults.stock++;
    if (!norm(card.title).startsWith(norm(want.title).slice(0, 14))) {
      cardFaults.title++;
      note(`title ${card.id}: ours "${card.title.slice(0, 40)}" upstream "${want.title.slice(0, 40)}"`);
    }
    if (!String(card.url ?? "").startsWith(`https://www.digikala.com/product/dkp-${card.id}/`)) cardFaults.url++;
    // Search rows carry no stock field at all, so a card cannot know it: the
    // published flag is "marketable and priced", and details carries the depth.
    if (rawRow.default_variant?.price?.marketable_stock !== undefined) marketableNoStock++;
  }
}

check("price_toman equals upstream selling_price / 10", cardFaults.price === 0, `mismatches=${cardFaults.price}/${compared}`);
check("price_rial is the untouched upstream value", cardFaults.rial === 0, `mismatches=${cardFaults.rial}/${compared}`);
check("discount_percent is upstream's own number", cardFaults.discount === 0, `mismatches=${cardFaults.discount}`);
check("price_before_toman is null unless rrp really is higher", cardFaults.before === 0, `mismatches=${cardFaults.before}`);
check("rating_stars is rate/20 with the min-count rule", cardFaults.stars === 0, `mismatches=${cardFaults.stars}`);
check("in_stock matches upstream status + price", cardFaults.stock === 0, `mismatches=${cardFaults.stock}`);
check("titles are upstream title_fa, not a rewrite", cardFaults.title === 0, `mismatches=${cardFaults.title}`);
check("every card links to its own dkp-<id> page", cardFaults.url === 0, `mismatches=${cardFaults.url}`);
check("search pagination mirrors upstream pager", pagerMismatch === 0, `queries off=${pagerMismatch}`);
if (marketableNoStock === 0) note("search rows carry no stock field, so in_stock means \"marketable and actually priced\" - details carries stock_count");

const sample = [...seen.values()].slice(0, 3);
let liveUrlOk = 0;
for (const card of sample) {
  const res = await fetch(card.url, { headers: { "user-agent": UA } });
  if (res.status === 200) liveUrlOk++;
}
check("the links actually resolve on digikala.com", liveUrlOk === sample.length, `ok=${liveUrlOk}/${sample.length}`);

// ------------------------------------- 2. details vs the product payload
const focus = [...seen.keys()][0];
const focusCard = seen.get(focus);
const focusRaw = await rawProduct(focus);
const focusWant = expectCard(focusRaw ?? {});
const details = await call("product_details", { id: focus });
const dj = details.json ?? {};
check("details answers", !details.isError, details.text.slice(0, 80));
check("details price equals the product payload", dj.price_toman === focusWant.toman, `ours=${dj.price_toman} upstream=${focusWant.toman}`);
check("details price equals the search card for the same id", dj.price_toman === focusCard?.price_toman, `details=${dj.price_toman} card=${focusCard?.price_toman}`);
check("details rial field is upstream's own", dj.price_rial === focusWant.rial, `ours=${dj.price_rial} upstream=${focusWant.rial}`);
check("details discount matches upstream", dj.discount_percent === focusWant.discount);
check("details rating matches upstream", dj.rating_stars === focusWant.stars && dj.rating_count === focusWant.count, `stars=${dj.rating_stars} count=${dj.rating_count}`);
check("details status/stock are the raw values, not guesses", dj.status === focusWant.status && dj.stock_count === focusWant.stock, `status=${dj.status} stock=${dj.stock_count}`);
check("details does not guess a currency", dj.currency === "toman");
check("details says which seller stands behind the price", typeof dj.seller?.name === "string" && dj.seller.name.length > 0, JSON.stringify(dj.seller ?? null).slice(0, 80));
check(
  "details specs are non-empty and countable",
  Array.isArray(dj.specs) && dj.specs.length > 0 && dj.specs_attribute_count >= dj.specs.length,
  `groups=${dj.specs?.length ?? 0} attrs=${dj.specs_attribute_count}`
);

const variants = await call("product_variants", { id: focus });
const vLows = (variants.json?.variants ?? []).map((v) => v.price_toman).filter((p) => typeof p === "number");
check(
  "variant list is priced and its cheapest equals the smallest variant price",
  vLows.length === 0 || variants.json.cheapest_variant_toman === Math.min(...vLows),
  `cheapest=${variants.json?.cheapest_variant_toman}`
);
check(
  "the default variant (what the card quotes) is inside the variant list",
  vLows.length === 0 || vLows.includes(focusCard.price_toman),
  `card=${focusCard.price_toman} variants=${vLows.join(",")}`
);
const rawVariantCount = Array.isArray(focusRaw?.variants) ? focusRaw.variants.length : 1;
check("variant count is not invented", (variants.json?.variants?.length ?? 0) <= rawVariantCount, `ours=${variants.json?.variants?.length ?? 0} upstream=${rawVariantCount}`);

// ------------------- 2b. the storefront, brand and tag tools vs the payloads
const sellerRows = Array.isArray(focusRaw?.variants) ? focusRaw.variants : [];
const rawSellerIds = [...new Set(sellerRows.map((v) => String(v?.seller?.id ?? "")).filter((x) => x && x !== "0"))];
const sellerTool = await call("product_sellers", { id: focus });
const ourSellers = sellerTool.json?.sellers ?? [];
check(
  "product_sellers lists exactly the storefronts the payload carries",
  !sellerTool.isError && ourSellers.length === rawSellerIds.length,
  `ours=${ourSellers.length} upstream=${rawSellerIds.length}`
);
const sellerFaults = ourSellers.filter((s) => {
  const rows = sellerRows.filter((v) => String(v?.seller?.id ?? "") === String(s.id));
  const prices = rows.map((v) => toman(v?.price?.selling_price)).filter((p) => typeof p === "number");
  const cheapest = prices.length ? Math.min(...prices) : null;
  const raw = rows[0]?.seller ?? {};
  const same = (ours, upstream) => (upstream === undefined || upstream === null ? ours === null : ours === upstream);
  return (
    s.offers !== rows.length ||
    s.cheapest_toman !== cheapest ||
    !same(s.commitment, raw?.rating?.commitment) ||
    !same(s.on_time_shipping, raw?.rating?.on_time_shipping) ||
    !same(s.total_rate, raw?.rating?.total_rate) ||
    s.grade !== (raw?.grade?.label ?? null)
  );
});
check(
  "every seller's offer count, cheapest price and performance numbers are the payload's own",
  sellerFaults.length === 0,
  sellerFaults.map((s) => s.name).join(", ")
);
check(
  "product_sellers orders cheapest offer first",
  ourSellers.every((s, i) => i === 0 || (ourSellers[i - 1].cheapest_toman ?? Infinity) <= (s.cheapest_toman ?? Infinity)),
  ourSellers.map((s) => s.cheapest_toman).join(",")
);
const variantStrays = (variants.json?.variants ?? []).filter((row) => {
  const raw = sellerRows.find((v) => v?.id === row.variant_id) ?? {};
  const stats = raw?.statistics ?? {};
  // total_rate is Digikala's own aggregate; the buckets are objects, not counts.
  const want = (stats.total_count ?? 0) > 0 && stats.total_rate !== undefined ? stats.total_rate : undefined;
  return (
    row.satisfied_percent !== want ||
    row.insurance_title !== (raw?.insurance?.title ?? undefined) ||
    (row.insurance_premium_toman ?? null) !== toman(raw?.insurance?.total_premium)
  );
});
check(
  "variant offer extras (satisfaction, insurance) are the payload's own",
  variantStrays.length === 0,
  `${variantStrays.length} of ${variants.json?.variants?.length ?? 0} rows differ`
);

const brandTool = await call("brand_lookup", { query: "سامسونگ", limit: 5 });
const brandSearch = await rawSearch("سامسونگ");
const upstreamBrands = brandSearch?.filters?.brands?.options ?? [];
const topBrand = brandTool.json?.brands?.[0];
check(
  "brand_lookup's first hit is the search facet's own row",
  !!topBrand && upstreamBrands.some((b) => b.id === topBrand.id && norm(b.title_fa) === norm(topBrand.title_fa)),
  `ours=${topBrand?.id}:${topBrand?.title_fa} facet=${upstreamBrands.length}`
);
check(
  "brand_lookup never invents a brand id and carries its code",
  !brandTool.isError &&
    (brandTool.json?.brands ?? []).every((b) => upstreamBrands.some((c) => c.id === b.id && c.code === b.code)),
  `brands=${(brandTool.json?.brands ?? []).length}`
);

const tagCode = "spongebob";
const tagPage = await call("browse_tag", { code: tagCode, limit: 5 });
const rawTag =
  (await rawJson(`https://api.digikala.com/discovery/api/v1/product-tags/${tagCode}/products?page=1`))?.data ?? {};
check(
  "browse_tag returns the tag page's own products and pager",
  !tagPage.isError &&
    (tagPage.json?.items ?? []).length === Math.min(5, (rawTag.products ?? []).length) &&
    tagPage.json?.total_items_estimate === rawTag?.pager?.total_items &&
    tagPage.json?.items?.[0]?.id === rawTag?.products?.[0]?.id &&
    norm(tagPage.json?.tag?.title) === norm(rawTag?.tag?.title),
  `ours=${tagPage.json?.items?.length} upstream=${(rawTag.products ?? []).length} tag=${tagCode}`
);

// ------------------------------------- 3. tools agree with each other
const ids = [...seen.keys()];
const batch = await call("get_products_batch", { ids: ids.slice(0, 4) });
const batchItems = batch.json?.items ?? [];
check("batch returns every live id", batchItems.length === Math.min(4, ids.length), `items=${batchItems.length}`);
check(
  "batch prices equal search prices for the same ids",
  batchItems.every((item) => seen.get(item.id)?.price_toman === item.price_toman),
  batchItems.map((i) => `${i.id}:${i.price_toman}`).join(" ")
);
check(
  "batch reports the dead ids separately",
  (await call("get_products_batch", { ids: [ids[0], 999999999] })).json?.items?.length === 1,
  "mix of live + dead id"
);

const priceChart = await call("product_price_chart", { id: focus });
const series = priceChart.json?.variants ?? [];
const allPoints = series.flatMap((s) => s.points ?? []);
const chartPrices = allPoints.map((p) => p.price_toman).filter((p) => typeof p === "number");
check(
  "price history returns dated points",
  !priceChart.isError && allPoints.length > 1 && allPoints.every((p) => typeof p.day === "string" && p.day.length > 0),
  `points=${allPoints.length} variants=${series.length}`
);
check(
  "current_price_toman comes from the product payload, not a chart series",
  priceChart.json?.current_price_toman === dj.price_toman && priceChart.json?.current_price_source === "product_payload",
  `current=${priceChart.json?.current_price_toman} product=${dj.price_toman} source=${priceChart.json?.current_price_source}`
);
check(
  "each series' cheapest_in_window_toman is its own window minimum",
  series.every((s) => {
    const prices = (s.points ?? []).filter((p) => p.marketable !== false).map((p) => p.price_toman).filter((p) => typeof p === "number");
    return prices.length === 0 || s.cheapest_in_window_toman === Math.min(...prices);
  }),
  series.map((s) => `${s.chart_index}:${s.cheapest_in_window_toman}`).join(" ")
);
check(
  "every history point is a plausible price for this product",
  chartPrices.every((p) => p > 0 && p <= focusCard.price_toman * 3),
  `min=${Math.min(...chartPrices)} max=${Math.max(...chartPrices)}`
);
const daysUniquePerSeries = series.every((s) => {
  const days = (s.points ?? []).map((p) => p.day);
  return new Set(days).size === days.length;
});
check(
  "history days are unique within each series",
  daysUniquePerSeries,
  series.map((s) => `${s.chart_index}:${(s.points ?? []).length}`).join(" ")
);
if (chartPrices.length) {
  const swing = Math.round(((Math.max(...chartPrices) - Math.min(...chartPrices)) / Math.min(...chartPrices)) * 100);
  note(`price history for ${focus}: ${chartPrices.length} points, ${Math.min(...chartPrices)} to ${Math.max(...chartPrices)} Toman (${swing}% swing), current ${priceChart.json?.current_price_toman}`);
}

const reviews = await call("product_reviews", { id: focus, limit: 3 });
// product_reviews defaults to sort=likes, so ask upstream for the same ordering.
const rawComments = (await rawJson(`https://api.digikala.com/v1/product/${focus}/comments/?page=1&sort=likes`))?.data?.comments ?? [];
check(
  "reviews return real text rows",
  !reviews.isError &&
    (reviews.json?.items ?? []).length > 0 &&
    (reviews.json?.items ?? []).every((r) => typeof r.body === "string" && r.body.length > 0),
  `items=${reviews.json?.items?.length ?? 0}`
);
// Review bodies are capped at 400 characters (plus "...") in the projection,
// so compare the prefix against upstream's full text.
const ourReviewPrefix = norm(reviews.json?.items?.[0]?.body ?? "").replace(/\.\.\.$/, "");
check(
  "the reviews we show are upstream's own reviews, verbatim",
  rawComments.length === 0 ||
    (ourReviewPrefix.length > 0 && rawComments.some((rc) => norm(rc.body).startsWith(ourReviewPrefix))),
  `upstream=${rawComments.length} ours=${reviews.json?.items?.length ?? 0}`
);
const questions = await call("product_questions", { id: focus, limit: 3 });
check(
  "questions return real text rows",
  !questions.isError && (questions.json?.items ?? []).every((x) => typeof x.text === "string" && x.text.length > 0),
  `items=${questions.json?.items?.length ?? 0}`
);

// ------------------------------------- 4. outside reference for scale
// A price comparison site is a different pipeline from our own: if a number is
// off by a factor, this is what catches it. Only the scale is compared, since
// Torob lists grey-market shops too.
let torobChecked = 0;
let torobScaleOk = 0;
for (const card of sample) {
  const torob = await rawJson(`https://api.torob.com/v4/base-product/search/?q=${encodeURIComponent(card.title.slice(0, 40))}&page=0`);
  const best = Array.isArray(torob?.results) ? torob.results.find((r) => typeof r.price === "number" && r.price > 0)?.price : null;
  if (!best || !card.price_toman) continue;
  torobChecked++;
  const ratio = card.price_toman / best;
  if (ratio > 0.2 && ratio < 5) torobScaleOk++;
  else note(`torob scale for ${card.id}: ours ${card.price_toman} vs cheapest-anywhere ${best} (ratio ${ratio.toFixed(2)})`);
}
check("our toman price is the same order of magnitude as an outside price index", torobChecked === 0 || torobScaleOk === torobChecked, `ok=${torobScaleOk}/${torobChecked}`);

// ------------------------------------- 5. filters, sorts, paging
const cheap = await call("search_digikala", { query: "هدفون", sort: "cheapest", limit: 6 });
const cheapPrices = (cheap.json?.items ?? []).map((c) => c.price_toman).filter((p) => typeof p === "number");
check(
  "sort=cheapest returns ascending prices",
  cheapPrices.length > 1 && cheapPrices.every((p, i) => i === 0 || cheapPrices[i - 1] <= p),
  cheapPrices.join(",")
);
const rawCheapest = (await rawSearch("هدفون", 1, 20))?.products ?? [];
const rawCheapestMin = Math.min(...rawCheapest.map((p) => expectCard(p).toman).filter((p) => p !== null));
check(
  "the cheapest row matches upstream's own cheapest sort (id 20)",
  !Number.isFinite(rawCheapestMin) || cheapPrices[0] === rawCheapestMin,
  `ours=${cheapPrices[0]} upstream=${rawCheapestMin}`
);

const capped = await call("search_digikala", { query: "گوشی", max_price_toman: 5_000_000, limit: 8 });
const cappedPrices = (capped.json?.items ?? []).map((c) => c.price_toman).filter((p) => typeof p === "number");
check("max_price_toman is never violated by the rows it returns", cappedPrices.every((p) => p <= 5_000_000), `rows=${cappedPrices.length} max=${Math.max(0, ...cappedPrices)}`);
if (cappedPrices.length === 0) note(`max_price_toman=5,000,000 for "گوشی" returns nothing: ${String(capped.json?.message ?? "").slice(0, 130)}`);

const rated = await call("search_digikala", { query: "هدفون", min_rating: 4.5, limit: 8 });
check("min_rating is never violated", (rated.json?.items ?? []).every((c) => c.rating_stars === null || c.rating_stars >= 4.5), (rated.json?.items ?? []).map((c) => c.rating_stars).join(","));
check("has_discount only returns discounted rows", !(await call("search_digikala", { query: "کتاب", has_discount: true, limit: 8 })).json?.items?.some((c) => c.discount_percent <= 0));

const p1 = await call("search_digikala", { query: "هدفون", page: 1, limit: 10 });
const p2 = await call("search_digikala", { query: "هدفون", page: 2, limit: 10 });
const ids1 = new Set((p1.json?.items ?? []).map((c) => c.id));
check("page 2 is a different page, not a copy of page 1", !(p2.json?.items ?? []).some((c) => ids1.has(c.id)), `overlap=${(p2.json?.items ?? []).filter((c) => ids1.has(c.id)).length}`);
check(
  "pagination numbers agree between pages",
  p1.json?.total_pages === p2.json?.total_pages && p1.json?.total_items_estimate === p2.json?.total_items_estimate,
  `${p1.json?.total_pages}/${p2.json?.total_pages} ${p1.json?.total_items_estimate}/${p2.json?.total_items_estimate}`
);

const filters = await call("search_filters", { query: "گوشی" });
check(
  "search_filters reports a price range and brands",
  typeof filters.json?.price_min_toman === "number" && typeof filters.json?.price_max_toman === "number" && (filters.json?.brands?.length ?? 0) > 0,
  `${filters.json?.price_min_toman}..${filters.json?.price_max_toman} brands=${filters.json?.brands?.length ?? 0}`
);
if (Array.isArray(filters.json?.brands) && filters.json.brands.length) {
  const brandId = filters.json.brands[0].id;
  const branded = await call("search_digikala", { query: "گوشی", brand_ids: [brandId], limit: 5 });
  check("brand_ids is accepted and answered", !branded.isError && (branded.json?.items?.length ?? 0) > 0, `id=${brandId} items=${branded.json?.items?.length ?? 0}`);
}

const cat = await call("browse_category", { category_id: 22, limit: 5 });
check("browse_category answers with rows for a real category", !cat.isError && (cat.json?.items?.length ?? 0) > 0, `items=${cat.json?.items?.length ?? 0}`);
check(
  "browse_category honours a budget too",
  !(await call("browse_category", { category_id: 22, max_price_toman: 2_000_000, limit: 5 })).json?.items?.some((c) => c.price_toman > 2_000_000)
);

// ------------------------------------- 6. find_best_value honesty
const budget = 80_000_000;
const best = await call("find_best_value", { query: "لپ تاپ", budget_toman: budget, limit: 5, pages: 2 });
const picks = best.json?.picks ?? [];
check("find_best_value answers with picks inside a reachable budget", !best.isError && picks.length > 0, `picks=${picks.length}`);
if (picks.length) {
  check("no pick breaks the budget", picks.every((p) => p.price_toman <= budget), picks.map((p) => p.price_toman).join(","));
  check("every pick explains itself", picks.every((p) => Array.isArray(p.why) && p.why.length > 0), picks.map((p) => (p.why ?? []).length).join(","));
}

// The strongest price check available: whatever number we publish has to exist
// as a real variant price on the product. Digikala's own search rows pick a
// different variant depending on the sort, so equality with one endpoint is not
// the right test - membership in the variant list is.
const publishedPrices = [
  ...[...seen.values()].slice(0, 4).map((c) => ({ id: c.id, price: c.price_toman, from: "search" })),
  ...picks.slice(0, 3).map((p) => ({ id: p.id, price: p.price_toman, from: "best_value" })),
  ...(details.json?.price_toman ? [{ id: focus, price: details.json.price_toman, from: "details" }] : []),
];
let realPriceOk = 0;
for (const item of publishedPrices) {
  const raw = await rawProduct(item.id);
  if (!raw) continue;
  const prices = [variantOf(raw)?.price?.selling_price, ...(Array.isArray(raw.variants) ? raw.variants : []).map((v) => v?.price?.selling_price)]
    .filter((p) => typeof p === "number" && p > 0)
    .map((p) => Math.round(p / 10));
  if (prices.includes(item.price)) realPriceOk++;
  else note(`${item.from} price ${item.price} for ${item.id} is not any upstream variant price (${prices.join(",")})`);
}
check(
  "every published price is a real upstream variant price, not an invented one",
  realPriceOk === publishedPrices.length,
  `ok=${realPriceOk}/${publishedPrices.length}`
);
// find_best_value ranks the cheapest-sorted rows, so its number has to be the
// number Digikala's own cheapest-sorted row carries - the same row the sorting
// came from. A pick that was priced off some other sort would be a price we
// made up, even if it happens to be a real variant price somewhere.
const cheapestRows = new Map();
for (const page of [1, 2]) {
  const raw = await rawSearch("لپ تاپ", page, 20);
  for (const row of raw?.products ?? []) {
    const p = toman(row?.default_variant?.price?.selling_price);
    if (p !== null) cheapestRows.set(row.id, p);
  }
}
const priced = picks.filter((p) => cheapestRows.has(p.id));
let pickPriceOk = 0;
for (const p of priced) {
  if (p.price_toman === cheapestRows.get(p.id)) pickPriceOk++;
  else note(`pick #${p.id} says ${p.price_toman}, the cheapest-sorted upstream row says ${cheapestRows.get(p.id)}`);
}
check(
  "every best-value pick quotes the price of Digikala's own cheapest-sorted row",
  priced.length > 0 && pickPriceOk === priced.length,
  `ok=${pickPriceOk}/${priced.length} (of ${picks.length} picks)`
);
const impossible = await call("find_best_value", { query: "لپ تاپ", budget_toman: 500_000, limit: 3 });
const badMsg = String(impossible.json?.message ?? "");
check(
  "an impossible budget says so instead of inventing picks",
  !impossible.isError && ((impossible.json?.items?.length ?? 0) === 0 || badMsg.length > 0),
  `items=${impossible.json?.items?.length ?? 0} message=${badMsg.slice(0, 90)}`
);
check(
  "the impossible-budget message carries the real floor, not a shrug",
  /\d/.test(badMsg) && badMsg.length > 40,
  badMsg.slice(0, 130)
);

// ------------------------------------- 7. offers, best sellers, similar
const offers = await call("incredible_offers", { limit: 6, min_discount: 20 });
check(
  "incredible_offers honours its own min_discount",
  !offers.isError && (offers.json?.items ?? []).every((c) => c.discount_percent >= 20),
  (offers.json?.items ?? []).map((c) => c.discount_percent).join(",")
);
check("best_selling answers with real rows", (await call("best_selling", { limit: 5 })).json?.items?.length > 0);
check("similar_products excludes the seed product itself", !(await call("similar_products", { id: focus, limit: 5 })).json?.items?.some((c) => c.id === focus));

// ------------------------------------- 7b. the two lookup-only tools
// They touch no prices, so nothing above exercises them - but an agent leans on
// them to decide where to look next, and a suggestion that upstream does not
// return is a wrong turn the caller cannot detect.
const suggest = await call("digikala_suggest", { query: "لپ تاپ" });
const upstreamSuggest = (await rawJson(`https://api.digikala.com/discovery/api/v1/autocomplete?q=${encodeURIComponent("لپ تاپ")}`))?.data ?? {};
const upstreamKeywords = (upstreamSuggest.auto_complete ?? []).map((x) => norm(x?.keyword)).filter(Boolean);
const oursKeywords = (suggest.json?.keywords ?? []).map(norm);
check(
  "digikala_suggest returns keywords upstream really returns, verbatim and in order",
  oursKeywords.every((k, i) => k === upstreamKeywords[i]) &&
    (oursKeywords.length > 0 || (suggest.json?.categories?.length ?? 0) > 0),
  `ours=${oursKeywords.length} upstream=${upstreamKeywords.length}`
);
const upstreamCategoryIds = (upstreamSuggest.categories ?? []).map((x) => x?.category?.id).filter(Boolean);
const oursCategoryIds = (suggest.json?.categories ?? []).map((c) => c.id);
check(
  "suggested category ids are upstream's own, not invented",
  oursCategoryIds.length > 0 && oursCategoryIds.every((id) => upstreamCategoryIds.includes(id)),
  `ours=${oursCategoryIds.join(",")} upstream=${upstreamCategoryIds.join(",")}`
);
const suggestedCategory = oursCategoryIds[0];
if (suggestedCategory) {
  const viaCategory = await call("search_digikala", { category_id: suggestedCategory, limit: 3 });
  check(
    "a suggested category id actually finds products when you use it",
    !viaCategory.isError && (viaCategory.json?.items?.length ?? 0) > 0,
    `id=${suggestedCategory} items=${viaCategory.json?.items?.length ?? 0}`
  );
}

const urlTool = await call("product_url", { id: focus });
const ourUrl = String(urlTool.json?.url ?? "");
const upstreamUrl = String(focusRaw?.url?.uri ?? "");
check(
  "product_url returns the same URL upstream carries for that id",
  ourUrl.length > 0 && (upstreamUrl ? norm(ourUrl).endsWith(norm(upstreamUrl)) : ourUrl.includes(`/dkp-${focus}/`)),
  ourUrl.slice(0, 80)
);
const urlRes = await fetch(ourUrl, { headers: { "user-agent": UA }, redirect: "follow" }).catch(() => null);
check(
  "that URL really opens on digikala.com",
  urlRes?.status === 200 && urlRes.url.includes(`/dkp-${focus}/`),
  `status=${urlRes?.status} landed=${String(urlRes?.url ?? "").slice(0, 70)}`
);
check(
  "product_url refuses a dead id instead of returning a broken link",
  (await call("product_url", { id: 999999999 })).isError
);

// ------------------------------------- 8. error semantics
const dead = await call("product_details", { id: 999999999 });
check("a dead id is an error, not an empty product", dead.isError && /404|not found/i.test(dead.text), dead.text.slice(0, 70));
const badSort = await call("search_digikala", { query: "هدفون", sort: "nope" });
check("an invalid sort is rejected with the valid list", badSort.isError && /valid values/i.test(badSort.text), badSort.text.slice(0, 70));
const badCount = await call("compare_products", { ids: [focus] });
check("comparing one product is refused with usage text", badCount.isError && /2 to 5/.test(badCount.text), badCount.text.slice(0, 70));

// ------------------------------------- 8b. an unmatched query
// A query Digikala cannot match is not an error there: its own search falls back
// to loosely matched products (checked: "qwertyuiop" comes back with a mouse
// "Q5" and a pillow "Super Wave"). So the honest answer is upstream's fallback,
// not a nicer-looking empty list and not a list of our own - the rows have to be
// upstream's rows, id for id and price for price. The same check run the other
// way would also catch a projected fallback that upstream never sent.
const gibberish = "qwertyuiop";
const gib = await call("search_digikala", { query: gibberish, limit: 5 });
const gibRaw = await rawSearch(gibberish, 1, 22);
// The tool drops sponsored rows (properties.is_ad), so compare organic rows.
const gibUpstream = (gibRaw?.products ?? [])
  .filter((p) => p?.properties?.is_ad !== true && p?.is_ad !== true)
  .slice(0, 5);
const gibMismatch = gibUpstream.filter((row) => {
  const ours = (gib.json?.items ?? []).find((c) => c.id === row.id);
  return !ours || ours.price_toman !== toman(variantOf(row)?.price?.selling_price);
});
check(
  "an unmatched query returns Digikala's own fallback rows, not a list of ours",
  gibUpstream.length > 0 && gibMismatch.length === 0,
  `rows=${gibUpstream.length} mismatched=${gibMismatch.length}`
);

// ------------------------------------- 9. hosted service parity
const hostedCall = async (params) => {
  const res = await fetch(HOSTED, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
  });
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data: ")) ?? text;
  try {
    return JSON.parse(line.replace(/^data: /, ""));
  } catch {
    return null;
  }
};
const hostedSearch = await hostedCall({ name: "search_digikala", arguments: { query: "هدفون", limit: 5 } });
const hostedItems = JSON.parse(hostedSearch?.result?.content?.[0]?.text ?? "{}")?.items ?? [];
const localItems = p1.json?.items ?? [];
const hostedAgree = hostedItems.filter((item) => localItems.find((c) => c.id === item.id && c.price_toman === item.price_toman)).length;
check(
  "the hosted service serves the same prices as the local build",
  hostedItems.length > 0 && hostedAgree === hostedItems.length,
  `agree=${hostedAgree}/${hostedItems.length}`
);

const timing = Object.entries(timings)
  .map(([name, list]) => `${name} ${Math.round(list.reduce((a, b) => a + b, 0) / list.length)}ms`)
  .join(", ");
note(`latency: ${timing}`);

await client.close();

console.log(`\n${pass} checks passed, ${failures.length} failed`);
if (failures.length) {
  console.log("FAILURES:");
  failures.forEach((f) => console.log("  - " + f));
  process.exit(1);
}
