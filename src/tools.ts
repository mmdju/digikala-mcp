// One tool per user intent, compact responses, and every upstream quirk
// handled *here* instead of leaking into the agent's context.
//
// Error convention:
// - Usage errors (missing/conflicting args) -> throw UpstreamError("usage"),
//   surfaced as isError. The agent did something wrong and must know.
// - Empty results -> empty() envelope: the call worked, there is just nothing
//   to show, plus a concrete suggestion.
// - Upstream problems -> UpstreamError with an actionable message.
//
// Upstream behaviours this file absorbs:
// 1. Price bounds travel as price[min] / price[max] in Rials (the underscore
//    spellings are ignored), and each bound works on its own. filterCards
//    still re-checks whatever came back, and rating, stock and discount are
//    always page-local.
// 2. A category is scoped with categories[0], not category_id: the latter is
//    ignored outright and even a nonsense id returns the whole catalogue.
// 3. pager.total_items is an estimate that can drift between pages, so it is
//    reported as approximate and never as a promise; total_hits (when the
//    endpoint sends it) rides beside it.

import { ATTRIBUTION, DK_SITE, MIN_RATING_COUNT } from "./config.js";
import { UpstreamError } from "./http.js";
import { clampLimit, clampPage, faFold, faSearchVariants, imageUrl, num, pageClampNote, productUrl, short, shortList, stripHtml, str } from "./normalize.js";
import {
  amazingCarouselOf,
  amazingCategoriesRaw,
  amazingListingOf,
  amazingListingRaw,
  amazingSectionRaw,
  bestSellingRaw,
  brandMatches,
  cardsOf,
  categoryChildrenFromWidgets,
  categoryRaw,
  cheaperOfferOf,
  commentsOf,
  commentsRaw,
  deliveryOf,
  empty,
  facetsOf,
  listingProductsOf,
  offerCardsOf,
  pagerOf,
  priceChartRaw,
  productListingFromWidgets,
  productRaw,
  questionsRaw,
  quickFiltersOf,
  searchPage,
  sellerOf,
  sellersOfProduct,
  similarRaw,
  OFFER_SECTIONS,
  OFFER_SECTION_HELP,
  OFFER_SORTS,
  OFFER_SORT_HELP,
  SORT_HELP,
  sortId,
  specsOf,
  stockCountOf,
  suggestRaw,
  tagPageRaw,
  toCard,
  toToman,
  type Card,
  variantRowsOf,
  variantsOf,
} from "./project.js";

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

export const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

// Toman amounts straight from tool args (not Rial): just validate + round.
// Named roundToman (not toToman) on purpose — project.ts's toToman converts
// Rial→Toman, and the two were one wrong autocomplete apart.
export const roundToman = (v: unknown): number | null => {
  const n = num(v, 0);
  return n > 0 ? Math.round(n) : null;
};

// Price/rating/stock filters run on the fetched page. Sorting by price first
// is what makes a budget filter meaningful, so callers are nudged that way.
export function filterCards(items: Card[], a: Record<string, unknown>): Card[] {
  const min = roundToman(a.min_price_toman);
  const max = roundToman(a.max_price_toman);
  const minRating = num(a.min_rating, 0);
  const onlyMarketable = a.only_marketable !== false;
  const hasDiscount = a.has_discount === true;
  return items.filter((c) => {
    if (onlyMarketable && !c.in_stock) return false;
    if (min !== null && (c.price_toman ?? 0) < min) return false;
    if (max !== null && (c.price_toman ?? Number.MAX_SAFE_INTEGER) > max) return false;
    if (hasDiscount && !(c.discount_percent > 0)) return false;
    if (minRating > 0) {
      // The score is now reported for thin samples too (the site always did),
      // so the guard moved here: a two-vote 5.0 must not satisfy "at least 4
      // stars" any more than it did when stars was null.
      if (c.rating_low_sample === true || c.rating_stars === null || c.rating_stars < minRating) {
        return false;
      }
    }
    return true;
  });
}

export interface SpecDifference {
  group: string;
  attribute: string;
  values: Record<string, string>;
}

// Compare helper, exported for tests: align spec attributes across products by
// group + title and keep only the ones that actually differ. Keyed on group +
// title (not title alone) because two spec groups sometimes reuse one title
// (e.g. "وزن" under both dimensions and packaging) and merging them would mix
// unrelated rows.
export function specDifferences(
  raws: any[],
  ids: number[],
  opts: { specGroup?: string; specKeyword?: string } = {}
): SpecDifference[] {
  const matrix = new Map<string, { group: string; attribute: string; row: Record<string, string> }>();
  raws.forEach((raw, i) => {
    for (const group of specsOf(raw)) {
      for (const attr of group.attributes) {
        const key = `${group.group} › ${attr.title}`;
        const cell = matrix.get(key) ?? { group: group.group, attribute: attr.title, row: {} };
        cell.row[String(ids[i])] = attr.value;
        matrix.set(key, cell);
      }
    }
  });
  const groupFilter = faFold(opts.specGroup ?? "").toLowerCase();
  const keyword = faFold(opts.specKeyword ?? "").toLowerCase();
  const out: SpecDifference[] = [];
  for (const cell of matrix.values()) {
    const values = Object.values(cell.row);
    if (values.length < 2 || new Set(values).size < 2) continue;
    if (groupFilter && !`${cell.group} ${cell.attribute}`.toLowerCase().includes(groupFilter)) continue;
    if (keyword && !cell.attribute.toLowerCase().includes(keyword)) continue;
    out.push({ group: cell.group, attribute: cell.attribute, values: cell.row });
  }
  return out;
}

function readId(a: Record<string, unknown>, name = "id"): number {
  const id = Math.floor(num(a[name], 0));
  if (!(id > 0)) {
    throw new UpstreamError(
      `"${name}" must be a positive Digikala product id (the dkp- number). Get one from search_digikala, browse_category or best_selling first.`,
      "usage"
    );
  }
  return id;
}

// A removed product still answers 200, with a body that is truthy but empty:
// {"product":{"is_inactive":true}} and nothing else. A plain `if (!raw)`
// check lets that through, and the projection then invents a product with
// id 0, an empty title and no price (verified live 2026-09-24 on id 1). One
// guard for every product read: productOrThrow turns it into an error, the
// list tools (compare, batch) turn it into a missing id instead of a card.
function liveProduct(raw: any): any | null {
  return raw && !raw.is_inactive ? raw : null;
}

async function productOrThrow(id: number): Promise<any> {
  const raw = liveProduct((await productRaw(id))?.data?.product);
  if (!raw) {
    throw new UpstreamError(
      `Digikala returned no product body for id ${id}. The id may be wrong or the product removed - search for it again.`,
      "http"
    );
  }
  return raw;
}

// The range of the cards actually returned, never of the result set. The old
// key read as the range of everything that matched: on a category page the
// answer carries at most `limit` cards, and their range was about twice too
// narrow at both ends (laptop category, measured 109.6M-595M returned against
// 54.9M-1,354M in the category).
function priceNote(cards: Card[]) {
  const prices = cards.map((c) => c.price_toman).filter((p): p is number => p !== null);
  if (!prices.length) return {};
  return {
    returned_price_range_toman: { min: Math.min(...prices), max: Math.max(...prices) },
    price_range_note: "Range across the items returned here, not across everything that matches.",
    currency: "toman",
  };
}

// Search confidence (v0.6.2): Digikala's search is fuzzy - it ORs query tokens
// across the whole catalogue, so a query with no single exact match can still
// surface "relevant-ish" items (a gibberish or wildly multi-topic query returns
// books and oil lamps alongside the one token that matched anything). Detect
// the pure-OR case and say exactly which terms never co-occurred, so the agent
// can rephrase instead of quoting the result set as facts about the query.
export function searchConfidence(query: string, items: Card[]): Record<string, unknown> {
  const terms = faFold(query).split(/\s+/).filter(Boolean);
  if (terms.length < 2 || !items.length) return {};
  // faFold normalises Arabic letters but never lower-cases, and Digikala writes
  // model names in Latin capitals ("Galaxy S25"). Comparing case-sensitively
  // flagged "galaxy s25" as unmatched while 18 of 20 titles actually carried both
  // words (verified live 2026-09-24), so fold both sides.
  const hay = items.map((c) => c.title.toLowerCase());
  const missing = terms.filter((t) => !hay.some((title) => title.includes(t.toLowerCase())));
  const withAll = hay.filter((title) => terms.every((t) => title.includes(t.toLowerCase()))).length;
  if (!missing.length) {
    // Every term shows up somewhere, but "somewhere" is per-term: nine of
    // twenty "لپ تاپ سامسونگ" results were plain laptops with no Samsung in
    // them, which reads as a clean match unless the split is reported.
    return withAll < hay.length
      ? {
          items_with_all_terms: withAll,
          confidence_note:
            `Only ${withAll} of ${hay.length} results carry every query word. Digikala's search ORs ` +
            "tokens, so the rest are partial matches - check the title before quoting them as an answer.",
        }
      : { items_with_all_terms: withAll };
  }
  return {
    unmatched_terms: missing,
    low_confidence: true,
    items_with_all_terms: withAll,
    confidence_note:
      "Digikala's search ORs tokens across the catalogue and these words matched nothing in the " +
      "results at all (missing: " +
      missing.join("، ") +
      "). These results come from partial matches - rephrase the query before trusting them.",
  };
}

// Digikala's text search serves 50 pages and never more, so a pager that
// reports 50 is sitting on the cap: total_items is a ceiling, not a census.
// The page count is the reliable signal here. The old test also required
// total_items >= 950, which left a run of near-cap queries (895, 914, 933)
// silently unflagged while claiming to be a census - measured 2026-09-24, one
// query's count moved 788 -> 787 between two calls and then held steady, so
// the drift is small but the cap is real.
//
// The cap belongs to the endpoint, not to the flag: text search and the list
// endpoints serve 50 pages, categories serve 100, and sharing the search note
// with browse_category had it announce "text search caps at 50" on a category
// whose own cap is 100 - reproduced on a 51-page category, which was never
// capped at all.
export const PAGE_CAP = 50;
export const CATEGORY_PAGE_CAP = 100;

export function estimateFlag(
  pager: { total_items: number; total_pages: number },
  cap: number = PAGE_CAP,
  what: string = "text search"
): Record<string, unknown> {
  return pager.total_pages >= cap
    ? {
        estimate_capped: true,
        estimate_note:
          `Digikala caps ${what} at ${cap} pages, so this count is a floor, not a census - there may be more matches than it says.`,
      }
    : {};
}

// Spread next to the pager so a silently corrected page travels with the answer.
export { pageClampNote };

// Seller block for a card: Digikala grades the product's *default* service, not
// necessarily the one behind a picked price. When a variant with a different
// seller carries the card's price, the default-grade block would describe the
// wrong storefront - fall back to the search card, which is always the seller
// of the quoted price, and label whichever source won.
export function sellerForCard(raw: any, card: Card): { seller: unknown; source: "variant_match" | "product_default" | "search_card" } {
  // Cards carry the seller NAME, not its code, so match on the folded name.
  const wanted = faFold(card.seller ?? "").toLowerCase();
  const list = variantRowsOf(raw);
  // 1. A variant whose seller name AND exact quoted price both match the card
  //    is the storefront behind the pick - grade that one.
  if (wanted) {
    for (const v of list) {
      if (faFold(v?.seller?.title).toLowerCase() !== wanted) continue;
      if (toToman(v?.price?.selling_price) === card.price_toman) {
        const s = sellerOf({ default_variant: v });
        if (s) return { seller: s, source: "variant_match" };
      }
    }
  }
  // 2. No matching variant row: the default block is honest only when it IS
  //    the card's seller (by name or code); otherwise it grades some other
  //    storefront (verified live: two budget queries graded a seller absent
  //    from every pick).
  const def = sellerOf(raw);
  if (def && (!wanted || faFold(def.name).toLowerCase() === wanted)) {
    return { seller: def, source: "product_default" };
  }
  // 3. Degrade to the search card: the name is real, the grade honestly unknown.
  return {
    seller: { name: card.seller, code: null, url: null, grade: null, trusted: null, official: null, stars: null, rating_count: 0 },
    source: "search_card",
  };
}

// ---------------------------------------------------------------- 1. suggest

async function suggestImpl(a: Record<string, unknown>) {
  const query = str(a.query).trim();
  if (!query) {
    throw new UpstreamError('"query" is required, e.g. {"query": "لپ تاپ"}.', "usage");
  }
  const limit = clampLimit(a.limit, 10, 25);
  const data = (await suggestRaw(query))?.data ?? {};
  const keywords = (Array.isArray(data.auto_complete) ? data.auto_complete : [])
    .map((x: any) => str(x?.keyword))
    .filter(Boolean)
    .slice(0, limit);
  const categories = (Array.isArray(data.categories) ? data.categories : [])
    .map((x: any) => ({
      id: num(x?.category?.id, 0) || null,
      title: faFold(x?.category?.title_fa || x?.keyword),
      keyword: str(x?.keyword) || null,
    }))
    .filter((c: any) => c.title && c.id)
    .slice(0, limit);
  const trends = (Array.isArray(data.trends) ? data.trends : [])
    .map((x: any) => faFold(x?.keyword))
    .filter(Boolean)
    .slice(0, limit);
  return {
    query,
    keywords,
    categories,
    trends,
    returned: keywords.length + categories.length,
    ...(keywords.length || categories.length
      ? {}
      : { message: `Digikala suggests nothing for '${query}'. Try a shorter, more general phrase.` }),
    attribution: ATTRIBUTION,
  };
}

// ------------------------------------------------------- shared list logic

// A budget filter only means something on a price-sorted page, so it switches
// the sort to "cheapest" unless the caller asked for something else.
// `fallback` is the order used when the caller asked for none. Search keeps
// relevance, which is the discovery search's own default (sort.default = 22).
// Categories take
// "featured": the category page reported sort.default = 29 and the site
// showed it, so one shared default was handing out a first page that shared no
// products with the site at all (measured: page-1 ids were disjoint between
// sort 22 and sort 29 on the same category). The search fallback honours 29.
//
// A budget also picks the order, and which way depends on the bound: a ceiling
// needs the cheap end first (ascending), a floor on its own needs the expensive
// end (descending) - ascending plus a floor is how "everything above 200
// million" came back empty, because the page was full of the cheapest items
// and every one of them was below the floor.
type BudgetHint = "none" | "ceiling" | "floor";

function budgetHintOf(a: Record<string, unknown>): BudgetHint {
  if (roundToman(a.max_price_toman) !== null) return "ceiling";
  if (roundToman(a.min_price_toman) !== null) return "floor";
  return "none";
}

function resolveSort(a: Record<string, unknown>, budget: BudgetHint, fallback = "relevance") {
  const requested = str(a.sort).trim();
  if (requested) {
    const hit = sortId(requested);
    if (!hit) {
      throw new UpstreamError(`Unknown sort "${requested}". Valid values: ${SORT_HELP}.`, "usage");
    }
    return hit;
  }
  if (budget === "floor") return sortId("expensive")!;
  if (budget === "ceiling") return sortId("cheapest")!;
  return sortId(fallback)!;
}

// Bounded worker-pool map: `limit` tasks in flight at once, results in input
// order. Rejections propagate (Promise.all), so callers keep their exact
// error semantics — this only shortens the wall-clock, never the meaning.
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(limit, 1), items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

function listExtras(a: Record<string, unknown>) {
  const minPriceToman = roundToman(a.min_price_toman);
  const maxPriceToman = roundToman(a.max_price_toman);
  return {
    brandIds: (Array.isArray(a.brand_ids) ? a.brand_ids : [])
      .map((x) => Math.floor(num(x, 0)))
      .filter((x) => x > 0)
      .slice(0, 5),
    colorIds: (Array.isArray(a.color_ids) ? a.color_ids : [])
      .map((x) => Math.floor(num(x, 0)))
      .filter((x) => x > 0)
      .slice(0, 3),
    readyToShip: a.ready_to_ship === true,
    shipBySeller: a.ship_by_seller === true,
    fastDelivery: a.fast_delivery === true,
    offlineStock: a.offline_stock === true,
    sameDayDelivery: a.same_day_delivery === true,
    nextDayDelivery: a.next_day_delivery === true,
    attributeFilters: (Array.isArray(a.attribute_filters) ? a.attribute_filters : [])
      .map((f: any) => ({
        attributeId: Math.floor(num(f?.attribute_id, 0)),
        optionId: Math.floor(num(f?.option_id, 0)),
      }))
      .filter((f: any) => f.attributeId > 0 && f.optionId > 0)
      .slice(0, 6),
    sellerType: str(a.seller_type).trim() || undefined,
    // Whichever bound exists is handed over; each one reaches upstream on its
    // own and both together make a range.
    minPriceToman: minPriceToman ?? undefined,
    maxPriceToman: maxPriceToman ?? undefined,
  };
}

// Tells the agent which filters it asked for were applied by us rather than
// Digikala - otherwise "nothing under 5 million" reads as a fact about the
// market instead of a fact about this page.
//
// `matched` is counted BEFORE the result limit is applied and `returned`
// after it. `priceSent` must say whether this call actually forwarded a price
// bound upstream: only search/category/tag/the main deals list accept price
// parameters; best_selling, similar_products and the deals carousels filter
// the page they got, so claiming a bound was sent there would be false.
function filterNote(
  a: Record<string, unknown>,
  fetched: number,
  matched: number,
  returned: number,
  priceSent = false
) {
  const active: Record<string, unknown> = {};
  const min = roundToman(a.min_price_toman);
  const max = roundToman(a.max_price_toman);
  const priceAsked = min !== null || max !== null;
  if (min !== null) active.min_price_toman = min;
  if (max !== null) active.max_price_toman = max;
  if (num(a.min_rating, 0) > 0) active.min_rating = num(a.min_rating, 0);
  if (a.only_marketable !== false) active.only_marketable = true;
  if (a.has_discount === true) active.has_discount = true;
  if (!Object.keys(active).length) return {};
  return {
    filters_applied_to_this_page: active,
    price_filter_sent_upstream: priceSent,
    fetched_from_digikala: fetched,
    matched_on_page: matched,
    returned,
    ...(priceAsked
      ? {
          // Its own key: `note` is already how tools explain themselves, and
          // spreading this after theirs silently replaced that explanation.
          filters_note: priceSent
            ? min !== null && max !== null
              ? "The price range was sent to Digikala, so these results are scoped to it market-wide; " +
                "rating, stock and discount are re-checked on the page that came back."
              : max !== null
                ? "The ceiling was sent to Digikala, so every item on this page is under it; rating, stock " +
                  "and discount are re-checked on the page that came back."
                : "The floor was sent to Digikala, so every item on this page is above it; rating, stock " +
                  "and discount are re-checked on the page that came back."
            : "The price bound was not sent to Digikala here, so it only filters the page that was fetched.",
        }
      : {}),
  };
}

// Which calls forward a price bound upstream: the elastic ones whose query
// builders send price[min] and/or price[max].
const priceBoundSent = (a: Record<string, unknown>): boolean =>
  roundToman(a.min_price_toman) !== null || roundToman(a.max_price_toman) !== null;

// ------------------------------------------------------------- 2. search

async function searchImpl(a: Record<string, unknown>) {
  const query = faFold(a.query);
  const categoryId = Math.floor(num(a.category_id, 0)) || undefined;
  if (!query && !categoryId) {
    throw new UpstreamError(
      'Pass "query", "category_id", or both. Example: {"query": "هدفون بی سیم", "max_price_toman": 3000000}.',
      "usage"
    );
  }
  const sort = resolveSort(a, budgetHintOf(a));
  const page = clampPage(a.page, PAGE_CAP);
  const limit = clampLimit(a.limit, 10, 30);
  const data =
    (await searchPage({ query, categoryId, sort: sort.id, page, ...listExtras(a) }))?.data ?? {};
  let source = data;
  let all = cardsOf(data.products);
  // Persian compound words are written three ways ("لپ تاپ" / "لپ‌تاپ" /
  // "لپتاپ") and Digikala indexes only some of them. When a query comes back
  // empty, try the other spellings once before reporting "no results" - this
  // is the most common cause of a dead search in Persian.
  let retriedWith: string | null = null;
  if (!all.length && query) {
    // The variant list can put another spelling first (the spaced form even
    // when the query had a ZWNJ), so skip anything equal to the query itself.
    const alternatives = [...new Set(faSearchVariants(query))].filter((v) => v !== query);
    for (const variant of alternatives) {
      const alt =
        (await searchPage({ query: variant, categoryId, sort: sort.id, page, ...listExtras(a) }))?.data ?? {};
      if (Array.isArray(alt.products) && alt.products.length) {
        source = alt;
        all = cardsOf(alt.products);
        retriedWith = variant;
        break;
      }
    }
  }
  const matched = filterCards(all, a);
  const items = matched.slice(0, limit);
  const pager = pagerOf(source);
  const related = (Array.isArray(source.related_search_words) ? source.related_search_words : [])
    .map((w: unknown) => faFold(w))
    .filter(Boolean)
    .slice(0, 8);
  // did_you_mean used to be read off the first (empty) response while the
  // retried answer rode in `source` - both now come from `source`. The field
  // itself stopped shipping with the discovery move, as did
  // related_search_words, so both keys are spread only when present.
  const dym = source.did_you_mean;
  const didYouMean = faFold(typeof dym === "string" ? dym : dym?.text);
  // total_hits is the discovery search's own hit count - a real number where
  // the pager only carries Digikala's drifting estimate. Conditional: the
  // field is new and older cached bodies may not carry it.
  const totalHits = num(source.total_hits, -1);
  // query_attributes.category_ids is the category Digikala matched the query
  // to (هدفون -> 211, گوشی سامسونگ -> 11) - the honest answer to "which
  // category did this search actually mean", and a ready category_id for
  // browse_category.
  const queryCategoryIds = (
    Array.isArray(source.query_attributes?.category_ids) ? source.query_attributes.category_ids : []
  )
    .map((x: unknown) => Math.floor(num(x, 0)))
    .filter((x: number) => x > 0);

  if (!items.length) {
    return empty(
      `No product matched '${query || categoryId}' on page ${page} with those filters.`,
      all.length
        ? "The page did have products, so loosen the filters (raise max_price_toman, drop min_rating) or fetch another page."
        : `Digikala returned nothing for this query. Try related terms${
            related.length ? ` (${related.slice(0, 4).join("، ")})` : ""
          } or digikala_suggest.`,
      {
        query: query || null,
        sort: sort.label,
        page: pager.page,
        // The clamp note must ride the empty envelope too: page 50 of a capped
        // query often returns nothing at all, which is exactly when an agent
        // would otherwise mistake the clamp for a fact about the query.
        ...pageClampNote(a.page, PAGE_CAP),
        ...estimateFlag(pager, PAGE_CAP),
        ...priceNote(matched),
        // An empty page with filters on it must say so: "nothing under 5
        // million" is a fact about this page, not about the market.
        ...filterNote(a, all.length, matched.length, items.length, priceBoundSent(a)),
      }
    );
  }

  const confidence = searchConfidence(query, items);

  return {
    query: query || null,
    query_used: retriedWith ?? (query || null),
    category_id: categoryId ?? null,
    sort: sort.label,
    page: pager.page,
    total_pages: pager.total_pages,
    total_items_estimate: pager.total_items,
    ...(totalHits >= 0 ? { total_hits: totalHits } : {}),
    ...(queryCategoryIds.length ? { query_category_ids: queryCategoryIds } : {}),
    ...estimateFlag(pager, PAGE_CAP),
    ...pageClampNote(a.page, PAGE_CAP),
    items,
    returned: items.length,
    ...(didYouMean ? { did_you_mean: didYouMean } : {}),
    ...(related.length ? { related_searches: related } : {}),
    ...confidence,
    ...priceNote(items),
    currency: "toman",
    ...filterNote(a, all.length, matched.length, items.length, priceBoundSent(a)),
    attribution: ATTRIBUTION,
  };
}

// ------------------------------------------------- 3. browse a category

// The category page lives at /discovery/api/v1/category-container/{id} and
// answers with a widget envelope. A leaf category carries one
// vertical_product_listing widget (the same fields search returns); a landing
// page has no listing and carries child_categories instead, which we return as
// sub_categories with a suggestion to pick one.
async function browseCategoryImpl(a: Record<string, unknown>) {
  const categoryId = readId(a, "category_id");
  const sort = resolveSort(a, budgetHintOf(a), "featured");
  const page = clampPage(a.page, CATEGORY_PAGE_CAP);
  const limit = clampLimit(a.limit, 10, 30);
  const extras = listExtras(a);
  // Ask for the category bare first. The endpoint's own default for a leaf
  // listing is featured (29), and on a parent category extra parameters like
  // sort flip the response into a listing whose pager counts the whole
  // catalogue (5.5M on موبایل) instead of returning the landing page. The bare
  // call is what tells a real leaf listing apart from a landing page.
  let payload = (await categoryRaw(categoryId, {})) ?? {};
  let data = payload.data ?? {};
  let widgets: any[] = Array.isArray(data.widgets) ? data.widgets : [];
  let listing = productListingFromWidgets(widgets);
  let resolvedSort = sort;
  const hasFilters = Boolean(
    extras.brandIds.length ||
      extras.colorIds.length ||
      extras.attributeFilters.length ||
      extras.sellerType ||
      extras.readyToShip ||
      extras.shipBySeller ||
      extras.fastDelivery ||
      extras.offlineStock ||
      extras.sameDayDelivery ||
      extras.nextDayDelivery ||
      extras.minPriceToman != null ||
      extras.maxPriceToman != null
  );
  if (listing && (sort.id !== 29 || page > 1 || hasFilters)) {
    // A leaf category with an ordering, page or filter to apply: one more read
    // with the full parameters.
    payload = (await categoryRaw(categoryId, { sort: sort.id, page, ...extras })) ?? payload;
    const nextData = payload.data ?? {};
    const nextWidgets: any[] = Array.isArray(nextData.widgets) ? nextData.widgets : [];
    const nextListing = productListingFromWidgets(nextWidgets);
    if (nextListing) {
      data = nextData;
      widgets = nextWidgets;
      listing = nextListing;
    } else {
      resolvedSort = sortId("featured") ?? sort;
    }
  }
  const categoryTitle = faFold(data.category?.title_fa) || null;
  const dataCrumbs = (Array.isArray(data.breadcrumb) ? data.breadcrumb : [])
    .map((c: any) => ({
      title: faFold(c?.title),
      url: productUrl(typeof c?.url === "string" ? c.url : c?.url?.uri, DK_SITE),
    }))
    .filter((c: any) => c.title);

  if (!listing) {
    // A parent/landing category: no products of its own, only the shelves below it.
    const children = categoryChildrenFromWidgets(widgets);
    if (!children.length) {
      throw new UpstreamError(
        `Digikala returned a category page for ${categoryId} with neither a product listing nor sub-categories.`,
        "http"
      );
    }
    const subCategories = children.slice(0, 30);
    return empty(
      `Category ${categoryId}${categoryTitle ? ` (${categoryTitle})` : ""} is a landing page; pick one of its sub-categories to browse products.`,
      `Call browse_category with category_id ${subCategories[0].id} (${subCategories[0].title}) or another entry from sub_categories.`,
      {
        category_id: categoryId,
        category: categoryTitle,
        category_page_type: "landing",
        sub_categories: subCategories,
        ...(children.length > subCategories.length ? { sub_categories_truncated: true } : {}),
        ...(dataCrumbs.length ? { breadcrumb: dataCrumbs } : {}),
        ...(str(data.seo?.description) ? { page_description: str(data.seo.description) } : {}),
        ...(hasFilters || sort.id !== 29 || page > 1
          ? {
              filters_note:
                "This is a landing category page; sort, page, price and the other filters apply only after you pick a sub-category id.",
            }
          : {}),
      }
    );
  }

  const products = listingProductsOf(listing);
  const pager = pagerOf(listing);
  const matched = filterCards(cardsOf(products), a);
  const items = matched.slice(0, limit);
  const title = faFold(listing.category?.title_fa) || categoryTitle;
  const listingCrumbs = (Array.isArray(listing.breadcrumb) && listing.breadcrumb.length
    ? listing.breadcrumb
    : Array.isArray(data.breadcrumb)
      ? data.breadcrumb
      : []
  )
    .map((c: any) => ({
      title: faFold(c?.title),
      url: productUrl(typeof c?.url === "string" ? c.url : c?.url?.uri, DK_SITE),
    }))
    .filter((c: any) => c.title);

  // Sub-categories: the child_categories widget when present, plus the older
  // sub_categories_best_selling array if a payload still carries it.
  const fromWidgets = categoryChildrenFromWidgets(widgets);
  const legacy = (Array.isArray(listing.sub_categories_best_selling)
    ? listing.sub_categories_best_selling
    : []
  )
    .map((c: any) => ({
      id: num(c?.id, 0),
      title: faFold(c?.title_fa),
      url: productUrl(typeof c?.url === "string" ? c.url : c?.url?.uri, DK_SITE),
      image: str(c?.image) || null,
      ...(num(c?.products_count, 0) > 0 ? { products_count: num(c?.products_count, 0) } : {}),
    }))
    .filter((c: any) => c.id > 0 && c.title);
  const seen = new Set<number>();
  const allSubCategories = [...legacy, ...fromWidgets].filter((c: any) => {
    if (seen.has(c.id)) return false;
    seen.add(c.id);
    return true;
  });
  const subCategories = allSubCategories.slice(0, 30);

  const pageDescription = str(listing.seo?.description) || str(data.seo?.description) || null;
  const slots = listing.pager?.total_slots;
  const totalHits = num(listing.total_hits, -1);
  const pageContext = {
    ...(slots === undefined ? {} : { total_slots: num(slots, 0) }),
    ...(listingCrumbs.length ? { breadcrumb: listingCrumbs } : {}),
    ...(pageDescription ? { page_description: pageDescription } : {}),
  };
  const priceSent = priceBoundSent(a);

  if (!items.length) {
    return empty(
      `Category ${categoryId}${title ? ` (${title})` : ""} returned no products on page ${page} with those filters.`,
      subCategories.length
        ? `Narrow into a sub-category instead, e.g. category_id ${subCategories[0].id} = ${subCategories[0].title}.`
        : "Try another page, or search with a query scoped to this category.",
      {
        category_id: categoryId,
        category: title,
        page: pager.page,
        total_pages: pager.total_pages,
        total_items_estimate: pager.total_items,
        ...(totalHits >= 0 ? { total_hits: totalHits } : {}),
        ...pageContext,
        // Without these an out-of-range page reads as "this category is empty":
        // the clamp and the pager are exactly what explains it.
        ...pageClampNote(a.page, CATEGORY_PAGE_CAP),
        ...estimateFlag(pager, CATEGORY_PAGE_CAP, "category browsing"),
        ...priceNote(matched),
        ...filterNote(a, products.length, matched.length, items.length, priceSent),
      }
    );
  }

  return {
    category_id: categoryId,
    category: title,
    sort: resolvedSort.label,
    page: pager.page,
    total_pages: pager.total_pages,
    total_items_estimate: pager.total_items,
    ...(totalHits >= 0 ? { total_hits: totalHits } : {}),
    ...pageContext,
    ...estimateFlag(pager, CATEGORY_PAGE_CAP, "category browsing"),
    ...pageClampNote(a.page, CATEGORY_PAGE_CAP),
    sub_categories: subCategories,
    ...(allSubCategories.length > subCategories.length ? { sub_categories_truncated: true } : {}),
    items,
    returned: items.length,
    ...priceNote(items),
    currency: "toman",
    ...filterNote(a, products.length, matched.length, items.length, priceSent),
    attribution: ATTRIBUTION,
  };
}

// ---------------------------------------------------- 4. product details

async function productDetailsImpl(a: Record<string, unknown>) {
  const id = readId(a);
  const raw = await productOrThrow(id);
  const card = toCard(raw);
  const variant = (Array.isArray(raw.default_variant) ? raw.default_variant[0] : raw.default_variant) ?? {};
  const layer = raw.data_layer ?? {};
  const path = [layer.item_category2, layer.item_category3, layer.item_category4, layer.item_category5]
    .map((x) => faFold(x))
    .filter(Boolean);

  const specs = specsOf(raw, {
    group: str(a.spec_group) || undefined,
    keyword: str(a.spec_keyword) || undefined,
  });
  const includeSpecs = a.include_specs !== false;
  const specCount = specs.reduce((n, g) => n + g.attributes.length, 0);
  const MAX_ATTRS = 60;
  let trimmed = specs;
  let truncated = false;
  if (specCount > MAX_ATTRS) {
    truncated = true;
    let budget = MAX_ATTRS;
    trimmed = [];
    for (const g of specs) {
      if (budget <= 0) break;
      const attrs = g.attributes.slice(0, budget);
      budget -= attrs.length;
      trimmed.push({ group: g.group, attributes: attrs });
    }
  }

  const previewCount = Math.min(Math.max(Math.floor(num(a.include_comments, 0)), 0), 5);
  // The product/v1 payload no longer carries last_comments, so a preview is
  // one comments read (cached 6h, the same call product_reviews makes). It is
  // optional: a failed preview must not throw away the whole product answer.
  let comments: ReturnType<typeof commentsOf> = [];
  let commentsFailed = false;
  if (previewCount > 0) {
    try {
      const cdata = (await commentsRaw(id, { sort: "likes", page: 1 }))?.data ?? {};
      comments = commentsOf(cdata.comments, previewCount);
    } catch {
      commentsFailed = true;
    }
  }
  // Three things the product page prints that no tool returned: how it ships
  // and for what, whether another seller has it cheaper than the price above,
  // and what the cheapest month looked like.
  const cheaper = cheaperOfferOf(raw, card);
  const services = Array.isArray(raw?.digiplus?.services)
    ? raw.digiplus.services.map((s: unknown) => short(s, 80)).filter(Boolean).slice(0, 6)
    : [];

  return {
    id: card.id,
    title: card.title,
    title_en: short(raw.title_en, 120),
    url: card.url,
    image: imageUrl(raw.images),
    category: faFold(raw.category?.title_fa) || null,
    category_path: path,
    brand: faFold(layer.brand) || null,
    price_toman: card.price_toman,
    price_rial: card.price_rial,
    price_before_toman: card.price_before_toman,
    discount_percent: card.discount_percent,
    currency: "toman",
    in_stock: card.in_stock,
    stock_count: stockCountOf(raw),
    status: str(raw.status) || null,
    warranty: faFold(variant?.warranty?.title_fa) || null,
    rating_stars: card.rating_stars,
    rating_count: card.rating_count,
    comments_count: num(raw.comments_count, 0),
    questions_count: num(raw.questions_count, 0),
    seller: sellerOf(raw),
    badges: card.badges,
    colors: (Array.isArray(raw.colors) ? raw.colors : [])
      .slice(0, 8)
      .map((c: any) => ({ title: faFold(c?.title), hex: str(c?.hex_code) || null }))
      .filter((c: any) => c.title),
    variant_count: variantRowsOf(raw).length,
    delivery: deliveryOf(raw),
    ...(cheaper ? { cheaper_offer: cheaper } : {}),
    lowest_price_30d_toman: toToman(raw?.properties?.min_price_in_last_month),
    ...(services.length ? { digiplus_services: services } : {}),
    ...(includeSpecs
      ? {
          specs: trimmed,
          specs_attribute_count: specCount,
          ...(truncated
            ? {
                specs_truncated: true,
                specs_note: `Showing ${MAX_ATTRS} of ${specCount} specifications. Narrow with spec_group (e.g. "باتری") or spec_keyword (e.g. "حافظه").`,
              }
            : {}),
        }
      : {
          specs_note: "Specs omitted (include_specs: false). Re-call with include_specs true to fetch them.",
        }),
    expert_review: short(raw.review?.description, 600),
    // comments_overview is Digikala's own one-paragraph verdict on this product
    // plus its own short lists of what buyers liked and disliked. It sits right
    // here in the product payload, so it costs no extra request.
    ...(raw.comments_overview
      ? {
          buyer_summary: {
            overview: short(raw.comments_overview.overview, 700),
            advantages: shortList(raw.comments_overview.advantages, 300),
            disadvantages: shortList(raw.comments_overview.disadvantages, 300),
          },
        }
      : {}),
    ...(comments.length ? { recent_comments: comments } : {}),
    ...(commentsFailed
      ? { recent_comments_note: "Recent comments could not be fetched right now; the rest of this product read is complete." }
      : {}),
    attribution: ATTRIBUTION,
  };
}

// ---------------------------------------------------- 5. product reviews

// Digikala's sort used to decide whether a review carried its pros and cons:
// measured 2026-09-24 over 400 reviews per ordering, sort=newest returned them
// 0% of the time while sort=likes returned titles 26% and pros/cons ~12%.
// Re-measured 2026-10-04 over 180 reviews (three products x three orderings):
// zero rows carried a title, an advantage or a disadvantage, with or without
// X-Web-Optimize-Response - the per-review fields come back empty now. likes
// stays the default because it is the more useful ordering, but the answer to
// "what do buyers like and dislike" is the intent_data sentiment block below
// (and comments_overview in product_details), not these rows.

// data.intent_data is Digikala's own aspect-level sentiment: one row per topic
// (price, battery, build) with how many reviews mention it and the positive /
// neutral / negative split. It is the "what do people like and dislike" answer
// at product level, and it was the one block this projection never read.
function intentOf(data: any, max = 5) {
  const list = Array.isArray(data?.intent_data) ? data.intent_data : [];
  return list
    .map((r: any) => {
      const p = r?.tag_percentage ?? {};
      return {
        aspect: str(r?.title) || null,
        reviews: num(r?.number_of_comments, 0),
        positive: num(p?.positive, 0),
        neutral: num(p?.neutral, 0),
        negative: num(p?.negative, 0),
      };
    })
    .filter((r: any) => r.aspect)
    .slice(0, max);
}

async function productReviewsImpl(a: Record<string, unknown>) {
  const id = readId(a);
  const allowed: Record<string, string> = {
    newest: "جدیدترین",
    buyers: "دیدگاه خریداران",
    likes: "مفیدترین",
  };
  const sort = str(a.sort).trim().toLowerCase() || "likes";
  if (!Object.hasOwn(allowed, sort)) {
    throw new UpstreamError(
      `Unknown sort "${sort}". Valid values: ${Object.keys(allowed).join(", ")}.`,
      "usage"
    );
  }
  const page = clampPage(a.page, PAGE_CAP);
  const limit = clampLimit(a.limit, 10, 30);
  const data = (await commentsRaw(id, { sort, page }))?.data ?? {};
  const all = Array.isArray(data.comments) ? data.comments : [];
  const buyerOnly = a.buyer_only === true;
  const minRate = num(a.min_rate, 0);
  const picked = all.filter((c: any) => {
    if (buyerOnly && c?.is_buyer !== true) return false;
    if (minRate > 0 && num(c?.rate, 0) < minRate) return false;
    return true;
  });
  const pager = pagerOf(data);
  const items = commentsOf(picked, limit);
  const sentiment = intentOf(data);

  if (!items.length) {
    return empty(
      `No review of product ${id} matched on page ${page}${buyerOnly ? " (buyer reviews only)" : ""}.`,
      all.length
        ? "The page did have reviews, so drop buyer_only or min_rate, or fetch another page."
        : "This product has no written reviews yet. product_details still returns the rating and comments_count.",
      {
        id,
        page: pager.page,
        total_pages: pager.total_pages,
        total_items_estimate: pager.total_items,
        ...pageClampNote(a.page, PAGE_CAP),
      }
    );
  }

  return {
    id,
    page: pager.page,
    total_pages: pager.total_pages,
    total_items_estimate: pager.total_items,
    ...pageClampNote(a.page, PAGE_CAP),
    sort: allowed[sort],
    fetched: all.length,
    // Counted before the limit is applied, like every other tool's note - the
    // post-limit number used to make a forty-match page with a limit of ten
    // report "matched_on_page: 10".
    matched_on_page: picked.length,
    ...(buyerOnly || minRate > 0
      ? { filters_applied_to_this_page: { buyer_only: buyerOnly, min_rate: minRate || null } }
      : {}),
    items,
    ...(sentiment.length ? { sentiment } : {}),
    note:
      "Digikala's review endpoint has no rating histogram - call product_details for rating_stars. " +
      (sort === "newest"
        ? "Newest is the rawest ordering; per-review pros and cons often come back empty, so read sentiment below for what buyers like and dislike."
        : "sentiment is Digikala's own aspect-level verdict across all reviews: which topics people like and dislike, with the positive / neutral / negative split."),
    attribution: ATTRIBUTION,
  };
}

// ---------------------------------------------------- 6. product Q&A

// Questions live on /v1/product/{id}/questions/.
// Answers are not usually empty: measured live 2026-09-24 over 480 questions,
// 88.8% carry at least one and a quarter of all answers come from the seller,
// often with the one fact a shopper cannot get anywhere else (warranty start,
// which model fits, whether the cable is in the box). The old note claimed the
// opposite, so the rows now carry the answers themselves with their type.
const MAX_ANSWERS_PER_QUESTION = 2;

function answerOf(a: any) {
  return {
    text: short(stripHtml(a?.text, 300), 300),
    sender: faFold(a?.sender) || null,
    // user / buyer / seller - this is what tells an official reply from a fan.
    from: str(a?.type) || null,
    date: str(a?.created_at) || null,
    expert: str(a?.contribution_badge?.tooltip_text) || null,
  };
}

async function questionsImpl(a: Record<string, unknown>) {
  const id = readId(a);
  const page = clampPage(a.page, PAGE_CAP);
  const limit = clampLimit(a.limit, 10, 30);
  const data = (await questionsRaw(id, { page }))?.data ?? {};
  const all = Array.isArray(data.questions) ? data.questions : [];
  const pager = pagerOf(data);
  const items = all.slice(0, limit).map((q: any) => ({
    id: num(q?.id, 0) || null,
    text: faFold(q?.text),
    answer_count: num(q?.answer_count, 0),
    sender: faFold(q?.sender) || null,
    date: str(q?.created_at) || null,
    status: str(q?.status) || null,
    ...(() => {
      const answers = (Array.isArray(q?.answers) ? q.answers : [])
        .slice(0, MAX_ANSWERS_PER_QUESTION)
        .map(answerOf)
        .filter((x: any) => x.text);
      return answers.length ? { answers } : {};
    })(),
  })).filter((q: any) => q.text);
  if (!items.length) {
    return empty(
      `Product ${id} has no questions on page ${page}.`,
      "product_details still shows questions_count - the count can exist while nobody has asked anything yet.",
      {
        id,
        page: pager.page,
        total_pages: pager.total_pages,
        total_items_estimate: pager.total_items,
        ...pageClampNote(a.page, PAGE_CAP),
      }
    );
  }
  return {
    id,
    page: pager.page,
    total_pages: pager.total_pages,
    total_items_estimate: pager.total_items,
    ...pageClampNote(a.page, PAGE_CAP),
    items,
    returned: items.length,
    answered: items.filter((q: any) => q.answer_count > 0).length,
    note:
      "Each answer carries its from (seller / buyer / user) so an official reply is not read as word of mouth. " +
      `Up to ${MAX_ANSWERS_PER_QUESTION} answers per question; answer_count is the full count.`,
    attribution: ATTRIBUTION,
  };
}

// ------------------------------------------------- 7. compare products

// Comparing is what a shopper actually does and the API has no endpoint for
// it: fetch each product, align their attributes by title, and surface only
// the attributes whose values actually differ.
async function compareImpl(a: Record<string, unknown>) {
  const rawIds = Array.isArray(a.ids) ? a.ids : [];
  const ids = [...new Set(rawIds.map((x) => Math.floor(num(x, 0))).filter((x) => x > 0))];
  if (ids.length < 2) {
    throw new UpstreamError(
      'Give 2 to 5 product ids, e.g. {"ids": [12345, 67890]}. Get ids from search_digikala or product_details.',
      "usage"
    );
  }
  if (ids.length > 5) {
    throw new UpstreamError("Compare at most 5 products at once - each id is one upstream product read.", "usage");
  }

  // Fetches overlap 2 at a time (the pace() gate serializes the actual HTTP
  // anyway, so this only halves the wall-clock, never forms a burst).
  // Errors settle per-id, then the earliest-index failure decides: same
  // outcome as the old sequential loop, but deterministic under concurrency.
  const fetched = await mapLimit(ids, 2, async (id) => {
    try {
      const raw = liveProduct((await productRaw(id))?.data?.product);
      return { ok: true as const, id, raw };
    } catch (err) {
      // A dead id is skipped; anything else is recorded for the throw below.
      if (err instanceof UpstreamError && err.status === 404) return { ok: true as const, id, raw: null };
      return { ok: false as const, id, err };
    }
  });
  for (const f of fetched) {
    if (!f.ok) throw f.err; // compare has no partial mode: one sick id fails all
  }
  const products: Array<{ id: number; raw: any; card: Card }> = [];
  const skipped: number[] = [];
  for (const f of fetched) {
    if (f.raw) products.push({ id: f.id, raw: f.raw, card: toCard(f.raw) });
    else skipped.push(f.id);
  }
  if (!products.length) {
    throw new UpstreamError(`None of those ids resolved to a product: ${ids.join(", ")}.`, "http");
  }
  if (products.length < 2 && skipped.length) {
    throw new UpstreamError(
      `Only one of those ids resolved to a product (${products[0].id}); the rest did not: ${skipped.join(", ")}.`,
      "http"
    );
  }

  const differences = specDifferences(
    products.map((p) => p.raw),
    products.map((p) => p.id),
    { specGroup: str(a.spec_group), specKeyword: str(a.spec_keyword) }
  );
  const limited = differences.slice(0, 25);
  const prices = products.map((p) => p.card.price_toman).filter((p): p is number => p !== null);

  return {
    products: products.map((p) => ({
      ...p.card,
      seller_grade: sellerOf(p.raw)?.grade ?? null,
      seller_trusted: sellerOf(p.raw)?.trusted ?? null,
      stock_count: stockCountOf(p.raw),
      warranty:
        faFold(
          (Array.isArray(p.raw.default_variant) ? p.raw.default_variant[0] : p.raw.default_variant)?.warranty?.title_fa
        ) || null,
    })),
    spec_differences: limited,
    spec_differences_total: differences.length,
    // An empty difference list is a valid answer (variant/colour twins), but
    // without a note it reads as "the fetch returned no specs" (observed live
    // 2026-09-21 on two near-identical MacBook cards).
    ...(!differences.length
      ? { spec_differences_note: "No differing specifications found between these products - they are likely variant or colour twins." }
      : {}),
    ...(skipped.length
      ? { skipped_ids: skipped, skipped_note: "These ids resolved to nothing upstream - compared the rest." }
      : {}),
    ...(differences.length > limited.length
      ? { spec_note: `Showing 25 of ${differences.length} differing specifications - narrow with spec_group or spec_keyword.` }
      : {}),
    currency: "toman",
    ...(prices.length > 1
      ? {
          price_spread_toman: {
            cheapest: Math.min(...prices),
            most_expensive: Math.max(...prices),
            difference: Math.max(...prices) - Math.min(...prices),
          },
        }
      : {}),
    attribution: ATTRIBUTION,
  };
}

// -------------------------------------------------- 7. best value (workflow)

// Not an endpoint wrapper: this sorts by price, walks pages until the budget
// is exhausted, then ranks what is left by rating and discount. (A price
// range could go upstream as price[min]/price[max], but only as a pair, and a
// budget question is a ceiling, not a range - so the walk stays.) The top pick
// gets its seller graded (one extra request) because "who sells it" is what
// makes a cheap deal trustworthy.
async function bestValueImpl(a: Record<string, unknown>) {
  const query = faFold(a.query);
  if (!query) {
    throw new UpstreamError(
      'Pass "query", e.g. {"query": "گوشی سامسونگ", "budget_toman": 20000000}.',
      "usage"
    );
  }
  const budget = roundToman(a.budget_toman) ?? roundToman(a.max_price_toman);
  if (budget === null) {
    throw new UpstreamError(
      '"budget_toman" is required (in Toman, not Rial) - without it this is just a search, so use search_digikala instead.',
      "usage"
    );
  }
  const limit = clampLimit(a.limit, 3, 10);
  const minRating = num(a.min_rating, 0);
  const maxPages = Math.min(Math.max(Math.floor(num(a.pages, 1)), 1), 3);
  const cheapest = sortId("cheapest")!;

  const within: Card[] = [];
  let scanned = 0;
  let pagesFetched = 0;
  let partialScan: string | null = null;
  for (let page = 1; page <= maxPages; page++) {
    let cards: Card[];
    try {
      const data = (await searchPage({ query, sort: cheapest.id, page, ...listExtras(a) }))?.data ?? {};
      cards = cardsOf(data.products);
    } catch (err) {
      // A throttled later page must not erase the earlier pages' work: keep
      // the picks already in hand and say plainly the scan was cut short.
      if (within.length && err instanceof UpstreamError && err.kind !== "usage") {
        partialScan =
          `The scan stopped after ${pagesFetched} of up to ${maxPages} page(s) - Digikala's CDN ` +
          "started throttling. These picks are valid; re-run in a moment for wider coverage.";
        break;
      }
      throw err;
    }
    pagesFetched++;
    scanned += cards.length;
    for (const c of cards) {
      // only_marketable is the tool's own default (no parameter exposes it):
      // a cheapest-first page is full of priced-but-empty rows, and "best X
      // under Y" must not recommend one.
      if (c.in_stock && c.price_toman !== null && c.price_toman <= budget) within.push(c);
    }
    // Sorted by price ascending: once a whole page is over budget, later
    // pages can only be more expensive.
    if (cards.length && cards.every((c) => (c.price_toman ?? 0) > budget)) break;
    if (!cards.length) break;
  }

// A quality filter can wipe out the whole budget list: the cheapest page is
// exactly where 4-star products are least likely to be. One pass over
// "buyers' choice" (which surfaces well-reviewed products) rescues the most
// common question - "best X under Y" - without scanning everything.
  // min_rating uses the same honesty rule as filterCards: a thin sample
  // (rating_low_sample) never satisfies a minimum rating, even if its score is 5.
  const meetsRating = (c: Card) =>
    minRating <= 0 ||
    (c.rating_low_sample !== true && c.rating_stars !== null && c.rating_stars >= minRating);
  let candidates = within.filter(meetsRating);
  let rescuedBy: string | null = null;
  let rescueFailed: string | null = null;
  if (!candidates.length && minRating > 0) {
    const quality = sortId("buyers_choice")!;
    try {
      const alt = (await searchPage({ query, sort: quality.id, page: 1, ...listExtras(a) }))?.data ?? {};
      const altCards = cardsOf(alt.products);
      pagesFetched++;
      scanned += altCards.length;
      candidates = altCards.filter(
        (c) => c.in_stock && c.price_toman !== null && c.price_toman <= budget && meetsRating(c)
      );
      if (candidates.length) rescuedBy = quality.label;
    } catch (err) {
      // No picks exist yet - degrade to the graceful empty answer below
      // instead of throwing away the whole analysis.
      rescueFailed = `The quality-rescue pass also failed (${err instanceof Error ? err.message : String(err)}).`;
    }
  }
  if (!candidates.length) {
    return empty(
      `Nothing matched '${query}' under ${budget.toLocaleString("en-US")} Toman in the ${pagesFetched} page(s) scanned (${scanned} products).`,
      within.length
        ? `There were ${within.length} products in budget but none met min_rating ${minRating}, even after a second pass over "${sortId("buyers_choice")!.label}". ` +
          `Cheap items often carry too few reviews to earn an honest rating (under ${MIN_RATING_COUNT} reviews this server reports no stars rather than a misleading 5.0), so lower min_rating or raise budget_toman.`
        : "Raise budget_toman, drop filters, or search a broader phrase.",
      {
        query,
        budget_toman: budget,
        pages_scanned: pagesFetched,
        products_scanned: scanned,
        ...(rescueFailed ? { partial_note: rescueFailed } : {}),
        ...(partialScan ? { partial_scan_note: partialScan } : {}),
      }
    );
  }

  const ranked = candidates
    .sort(
      (x, y) =>
        (y.rating_stars ?? 0) - (x.rating_stars ?? 0) ||
        y.discount_percent - x.discount_percent ||
        (x.price_toman ?? 0) - (y.price_toman ?? 0)
    )
    .slice(0, limit);

  const top = ranked[0];
  // B2: hoisted once (was O(n²) inside the loop) and Infinity-safe:
  // when every price is null there is no "cheapest", full stop.
  const finitePrices = candidates
    .map((x) => x.price_toman)
    .filter((p): p is number => typeof p === "number" && Number.isFinite(p));
  const cheapestPrice = finitePrices.length ? Math.min(...finitePrices) : null;
  const picks = ranked.map((c) => {
    const reasons: string[] = [];
    if (cheapestPrice !== null && c.price_toman === cheapestPrice) {
      reasons.push("cheapest in budget");
    }
    if (c.discount_percent > 0) reasons.push(`${c.discount_percent}% off`);
    if (c.rating_stars !== null) reasons.push(`${c.rating_stars}/5 from ${c.rating_count} reviews`);
    if (c.badges.length) reasons.push(c.badges.join("، "));
    return { ...c, why: reasons };
  });

  // Seller grade + warranty for the top pick only: one request, big payoff.
  // Digikala grades the product's *default* service, which is not always the
  // one behind the picked price (verified live 2026-09-21: on two different
  // budget queries the graded storefront differed from every pick's seller).
  // sellerForCard matches the variant that carries the pick's exact price and
  // seller, and falls back honestly - with the source named either way.
  let topSeller: unknown = null;
  let topSellerSource: string | null = null;
  let topWarranty: string | null = null;
  try {
    const raw = (await productRaw(top.id))?.data?.product;
    if (raw) {
      const graded = sellerForCard(raw, top);
      topSeller = graded.seller;
      topSellerSource = graded.source;
      if (graded.source === "variant_match") {
        const wantedName = faFold(top.seller).toLowerCase();
        const list = variantRowsOf(raw);
        const match = list.find(
          (v) =>
            faFold(v?.seller?.title).toLowerCase() === wantedName &&
            toToman(v?.price?.selling_price) === top.price_toman
        );
        topWarranty = faFold(match?.warranty?.title_fa) || null;
      }
      if (!topWarranty) {
        const variant = Array.isArray(raw.default_variant) ? raw.default_variant[0] : raw.default_variant;
        topWarranty = faFold(variant?.warranty?.title_fa) || null;
      }
    }
  } catch {
    /* enrichment is optional - never fail a good answer over it */
  }

  return {
    query,
    budget_toman: budget,
    currency: "toman",
    pages_scanned: pagesFetched,
    products_scanned: scanned,
    in_budget: within.length,
    picks,
    returned: picks.length,
    ...(partialScan ? { partial_scan_note: partialScan } : {}),
    top_pick_seller: topSeller,
    top_pick_seller_source: topSellerSource,
    top_pick_warranty: topWarranty,
    ...(rescuedBy
      ? {
          rescued_by: rescuedBy,
          rescue_note: `The cheapest page(s) had nothing rated ${minRating}+ inside the budget, so one extra pass over "${rescuedBy}" was used.`,
        }
      : {}),
    note:
      "Ranked by rating, then discount, then price. Results come from the " +
      `${pagesFetched} price-sorted page(s) walked - a higher budget would widen the field.`,
    attribution: ATTRIBUTION,
  };
}

// ------------------------------------------------------ 8. incredible offers

// Digikala's deals page now reads the amazing API. The main list is a paged
// widget listing (`/amazing/v1/page/0`, up to 100 pages); the page's other
// shelves (running out, lightning, fresh, deal of the day, teasing, DigiPlus
// early access) are carousels under the same path, capped at about 20 cards
// each and not paged. Category tabs come from `/amazing/v1/categories`.
export const OFFERS_PAGE_CAP = 100;

type OfferCategory = { id: number; title: string; max_discount: number };

async function offerCategories(): Promise<OfferCategory[]> {
  try {
    const data = (await amazingCategoriesRaw())?.data;
    if (!Array.isArray(data)) return [];
    return data
      .map((c: any) => ({
        id: Math.floor(num(c?.id, -1)),
        title: faFold(c?.title),
        max_discount: num(c?.max_discount, 0),
      }))
      .filter((c) => c.id >= 0 && c.title);
  } catch {
    return []; // optional discovery aid; the listing itself must still answer
  }
}

async function offersImpl(a: Record<string, unknown>) {
  const limit = clampLimit(a.limit, 10, 30);
  const page = clampPage(a.page, OFFERS_PAGE_CAP);
  const minDiscount = num(a.min_discount, 0);

  const sectionName = str(a.section).trim().toLowerCase() || "incredible";
  if (!Object.hasOwn(OFFER_SECTIONS, sectionName)) {
    throw new UpstreamError(`Unknown section "${sectionName}". Valid values: ${OFFER_SECTION_HELP}.`, "usage");
  }
  const carousel = OFFER_SECTIONS[sectionName];

  const requestedSort = str(a.sort).trim().toLowerCase().replace(/[\s-]+/g, "_");
  let sort: { id: number; label: string } | null = null;
  if (requestedSort) {
    sort = Object.hasOwn(OFFER_SORTS, requestedSort) ? OFFER_SORTS[requestedSort] : null;
    if (!sort) {
      throw new UpstreamError(`Unknown sort "${requestedSort}". Valid values: ${OFFER_SORT_HELP}.`, "usage");
    }
  }

  const categories = await offerCategories();
  let categoryId: number | undefined;
  if (a.category_id !== undefined && a.category_id !== null && a.category_id !== "") {
    const wanted = Math.floor(num(a.category_id, -1));
    if (!(wanted >= 0)) {
      throw new UpstreamError(
        '"category_id" must be one of the amazing category ids' +
          (categories.length ? `: ${categories.map((c) => `${c.id} (${c.title})`).join(", ")}.` : "."),
        "usage"
      );
    }
    if (categories.length && !categories.some((c) => c.id === wanted)) {
      throw new UpstreamError(
        `Unknown category_id ${wanted}. Valid values: ${categories.map((c) => `${c.id} (${c.title})`).join(", ")}.`,
        "usage"
      );
    }
    if (wanted > 0) categoryId = wanted; // 0 is the "all deals" tab
  }
  const categoryTitle = categoryId ? categories.find((c) => c.id === categoryId)?.title ?? null : null;
  const categoryList = categories.length ? { categories } : {};
  const extras = listExtras(a);

  if (carousel) {
    // A shelf other than the main list: one carousel, client-side filters.
    const raw = await amazingSectionRaw(carousel);
    const { title, products } = amazingCarouselOf(raw);
    const all = offerCardsOf(products);
    const matched = filterCards(all, a).filter((c) => c.discount_percent >= minDiscount);
    const items = matched.slice(0, limit);
    const ignored =
      page > 1 ||
      !!sort ||
      a.only_fresh === true ||
      !!categoryId ||
      extras.brandIds.length > 0 ||
      extras.colorIds.length > 0 ||
      !!extras.sellerType ||
      extras.readyToShip ||
      extras.shipBySeller ||
      extras.fastDelivery ||
      extras.offlineStock ||
      extras.sameDayDelivery ||
      extras.nextDayDelivery ||
      extras.attributeFilters.length > 0;
    const sectionNote =
      "Sections other than the main list are carousels: Digikala sends at most about 20 deals per shelf and they are not paged. " +
      "page, sort, only_fresh, category_id, brand_ids, color_ids, seller_type, attribute_filters and the delivery switches apply only to the main list; " +
      "price, rating, stock and discount filters apply to these cards here.";
    if (!items.length) {
      return empty(
        all.length
          ? `The ${sectionName} section has ${all.length} deals, but none passed the filters here.`
          : `Digikala has no deals in the ${sectionName} section right now.`,
        all.length
          ? "Lower min_discount, set only_marketable false, or read the main list (section: incredible)."
          : "Try the main list (section: incredible), or check back when this shelf is running.",
        {
          section: sectionName,
          section_title: title,
          fetched_from_digikala: all.length,
          matched_on_page: matched.length,
          ...(ignored ? { section_filters_note: sectionNote } : {}),
          ...categoryList,
          ...priceNote(matched),
          ...filterNote(a, all.length, matched.length, items.length, false),
        }
      );
    }
    return {
      items,
      returned: items.length,
      section: sectionName,
      section_title: title,
      fetched: all.length,
      matched_on_page: matched.length,
      total_items_estimate: all.length,
      total_items_scope: "this section carousel",
      ...(ignored ? { section_filters_note: sectionNote } : {}),
      min_discount_filter: minDiscount || null,
      ...categoryList,
      ...priceNote(items),
      currency: "toman",
      ...filterNote(a, all.length, matched.length, items.length, false),
      note:
        "Section shelves are single carousels, not paged lists - this is every card Digikala ships for this shelf right now. " +
        "Cards carry ends_in_seconds while a deal counts down, and their badge tells شگفت‌انگیز from an ordinary discount.",
      attribution: ATTRIBUTION,
    };
  }

  // Main deals list: paged, sortable and filterable upstream.
  const data = amazingListingOf(
    await amazingListingRaw({
      page,
      sort: sort?.id,
      categoryId,
      brandIds: extras.brandIds,
      colorIds: extras.colorIds,
      sellerType: extras.sellerType,
      readyToShip: extras.readyToShip,
      shipBySeller: extras.shipBySeller,
      offlineStock: extras.offlineStock,
      onlyFresh: a.only_fresh === true,
      sameDayDelivery: extras.sameDayDelivery,
      nextDayDelivery: extras.nextDayDelivery,
      minPriceToman: extras.minPriceToman,
      maxPriceToman: extras.maxPriceToman,
    })
  );
  if (!data) {
    throw new UpstreamError(
      "Digikala's deals feed came back without a product listing - their page shape changed.",
      "http"
    );
  }
  const pager = pagerOf(data);
  const all = offerCardsOf(data.products ?? []);
  const matched = filterCards(all, a).filter((c) => c.discount_percent >= minDiscount);
  const items = matched.slice(0, limit);
  const priceSent = priceBoundSent(a);
  const totalHits = num(data.total_hits, -1);
  const sectionTitle = faFold(data.title) || "همه شگفت‌انگیزها";
  const deals = items.filter((c) => (c.badges ?? []).some((b) => b.includes("شگفت")));
  const endingSoon = items.filter(
    (c) => typeof c.ends_in_seconds === "number" && c.ends_in_seconds < 3600
  ).length;
  const scope = {
    section: sectionName,
    section_title: sectionTitle,
    ...(categoryId ? { category_id: categoryId, category: categoryTitle } : {}),
  };
  const pagerFields = {
    page: pager.page,
    total_pages: pager.total_pages,
    total_items_estimate: pager.total_items,
    ...(totalHits >= 0 ? { total_hits: totalHits } : {}),
    ...pageClampNote(a.page, OFFERS_PAGE_CAP),
    ...estimateFlag(pager, OFFERS_PAGE_CAP, "the deals feed"),
  };

  if (!items.length) {
    const filtered = all.length > 0;
    return empty(
      filtered
        ? `Digikala's deals list has ${all.length} deals on this page, but none passed the filters here.`
        : `Digikala has no deals on page ${page} with those filters.`,
      filtered
        ? "Lower min_discount, set only_marketable false, or fetch another page."
        : "Try another page, or clear the category/filters to check the whole deals feed.",
      {
        ...scope,
        ...pagerFields,
        fetched_from_digikala: all.length,
        matched_on_page: matched.length,
        min_discount_filter: minDiscount || null,
        ...categoryList,
        ...priceNote(matched),
        ...filterNote(a, all.length, matched.length, items.length, priceSent),
      }
    );
  }

  return {
    items,
    returned: items.length,
    ...scope,
    ...pagerFields,
    ...(sort ? { sort: sort.label } : {}),
    fetched: all.length,
    matched_on_page: matched.length,
    incredible_count: deals.length,
    ...(endingSoon ? { ending_soon: endingSoon } : {}),
    min_discount_filter: minDiscount || null,
    ...categoryList,
    ...priceNote(items),
    currency: "toman",
    ...filterNote(a, all.length, matched.length, items.length, priceSent),
    note:
      "This is the main deals list. Other shelves (running_out, lightening, fresh, deal_of_the_day, teasing, early_access) are separate carousels " +
      "via the section parameter. Cards carry ends_in_seconds while a deal counts down, and their badge tells شگفت‌انگیز from an ordinary discount. " +
      "Stock on deals moves fast.",
    attribution: ATTRIBUTION,
  };
}

// --------------------------------------------------------- 9. best selling

async function bestSellingImpl(a: Record<string, unknown>) {
  const limit = clampLimit(a.limit, 10, 30);
  const data = (await bestSellingRaw())?.data ?? {};
  const all = cardsOf(data.products ?? []);
  const matched = filterCards(all, a);
  const items = matched.slice(0, limit);
  // Digikala ships 18 of these and the tool cut them to 12 with no flag, so six
  // category ids the description promised for "going deeper" simply did not
  // exist for the caller. 18 rows are cheap - the cap is only there in case the
  // list grows, and the truncation is reported when it does.
  const CATEGORY_LIMIT = 30;
  const allCategories = (Array.isArray(data.categories) ? data.categories : [])
    .map((c: any) => ({ id: num(c?.id, 0) || null, title: faFold(c?.title_fa) }))
    .filter((c: any) => c.id && c.title);
  const categories = allCategories.slice(0, CATEGORY_LIMIT);

  if (!items.length) {
    // The list itself was there: blaming Digikala for a filter this call
    // applied would be a false statement about the market.
    return empty(
      all.length
        ? `Digikala's best-seller list has ${all.length} products, but none passed the filters on this page.`
        : "Digikala returned no best-selling products right now.",
      all.length
        ? "Loosen the filters (raise max_price_toman, drop min_rating) or set only_marketable false."
        : "Use search_digikala or browse_category instead.",
      {
        fetched_from_digikala: all.length,
        total_items_estimate: all.length,
        total_items_scope: "the whole bestseller list",
        ...filterNote(a, all.length, matched.length, items.length, false),
      }
    );
  }

  return {
    items,
    returned: items.length,
    categories,
    ...(allCategories.length > categories.length ? { categories_truncated: true } : {}),
    total_items_estimate: all.length,
    total_items_scope: "the whole bestseller list",
    ...priceNote(items),
    currency: "toman",
    note: "This is Digikala's site-wide bestseller list. For a category-specific ranking pass category_id on browse_category (digikala_suggest lists category ids).",
    ...filterNote(a, all.length, matched.length, items.length, false),
    attribution: ATTRIBUTION,
  };
}

// ---------------------------------------------------- 10. similar products

async function similarImpl(a: Record<string, unknown>) {
  const id = readId(a);
  const limit = clampLimit(a.limit, 10, 30);
  const data = (await similarRaw(id))?.data ?? {};
  const inner = data.data ?? {};
  const all = cardsOf(inner.products ?? []);
  const matched = filterCards(all, a);
  const items = matched.slice(0, limit);
  const label = faFold(inner.title) || "کالاهای مشابه";

  if (!items.length) {
    // Two different absences: a missing list, and a list the filters emptied.
    // Only the first is Digikala's.
    return empty(
      all.length
        ? `Digikala lists ${all.length} products like id ${id}, but none passed the filters on this page.`
        : `Digikala has no similar-product list for id ${id}.`,
      all.length
        ? "Loosen the filters (raise max_price_toman, drop min_rating) or set only_marketable false."
        : "Call product_details for this product, or search_digikala with its title keywords.",
      {
        fetched_from_digikala: all.length,
        ...filterNote(a, all.length, matched.length, items.length, false),
      }
    );
  }

  return {
    id,
    relationship: label,
    items,
    returned: items.length,
    ...priceNote(items),
    currency: "toman",
    ...filterNote(a, all.length, matched.length, items.length, false),
    attribution: ATTRIBUTION,
  };
}

// -------------------------------------------------- 12. price chart + batch

// The v1 price-chart endpoint returns a rolling window (verified live
// 2026-09-20: 30 daily points, not a week) of {selling_price, seller,
// warranty, day} points per variant - not a year of history, despite the
// name.
//
// Two things the raw payload forces, both confirmed live 2026-09-24:
//   1. each series carries a 0-based index in `id`, not a real variant id, so
//      it is reported as chart_index and never as variant_id (that id belongs
//      to a different endpoint and would not join back to product_variants).
//   2. the series are ordered by COLOUR, alphabetically - not by which variant
//      the product page defaults to. So the first series is not the current
//      price. The real current price is read from the product payload (already
//      cached 30min, and a failure here only drops the field, never the call).
//   3. a global cheapest across every colour is not a discount a shopper can
//      act on, so each series reports its own low.
async function priceChartImpl(a: Record<string, unknown>) {
  const id = readId(a);
  // Upstream answers 400 for this path from the worker's own egress (verified
  // live 2026-09-24: the same URL returns 200 from a workstation, and every
  // other product path on the worker is fine), so a refusal here is upstream
  // talking, not a bad id. Answer with the current price and say the history
  // is unavailable rather than failing the whole call - a shopper asking
  // "is now cheap?" still gets today's number.
  let data: any = {};
  let chartUnavailable = false;
  try {
    data = (await priceChartRaw(id))?.data ?? {};
  } catch (err) {
    if (err instanceof UpstreamError && err.kind === "usage") throw err;
    chartUnavailable = true;
  }
  const variants = Array.isArray(data.variants ?? data.price_chart) ? (data.variants ?? data.price_chart) : [];
  const today = str(data.today) || null;
  const series = variants
    .map((v: any, index: number) => {
      const points = (Array.isArray(v.history) ? v.history : [])
        .map((h: any) => ({
          day: str(h?.day) || null,
          price_toman: toToman(h?.selling_price),
          price_before_toman: toToman(h?.rrp_price),
          seller: faFold(h?.seller) || null,
          warranty: faFold(h?.product_warranty) || null,
          marketable: h?.is_marketable !== false,
        }))
        .filter((p: any) => p.day && p.price_toman !== null);
      if (!points.length) return null;
      const own = points
        .filter((p: any) => p.marketable)
        .map((p: any) => p.price_toman)
        .filter((p: number) => Number.isFinite(p));
      return {
        chart_index: index,
        variant_title: faFold(v?.title) || null,
        cheapest_in_window_toman: own.length ? Math.min(...own) : null,
        points,
      };
    })
    .filter(Boolean);
  if (!series.length) {
    // No history: still hand back today's price, because "is now cheap?" is
    // answerable without a chart - just not "was it cheaper last month?".
    let price: number | null = null;
    try {
      const raw = await productOrThrow(id);
      price = toCard(raw).price_toman;
    } catch {
      /* leave it null; the envelope already explains what is missing */
    }
    return empty(
      chartUnavailable
        ? `Digikala is not serving price history for product ${id} right now.`
        : `Digikala has no price history for product ${id} right now.`,
      chartUnavailable
        ? "The history endpoint is refusing requests from the server's network right now, so the trend is unknown. current_price_toman below is still today's real price - do not read a trend into it."
        : "current_price_toman below is today's price; without history there is nothing to compare it against.",
      { id, current_price_toman: price, history_available: false }
    );
  }
  // The chart's own series are colour-sorted, so the product's real current
  // price comes from the product payload instead of the first series.
  let current: number | null = null;
  try {
    current = toCard(await productOrThrow(id)).price_toman;
  } catch {
    /* the chart is still useful without it */
  }
  return {
    id,
    today,
    currency: "toman",
    current_price_toman: current,
    current_price_source: current === null ? null : "product_payload",
    history_available: true,
    window_days: Math.max(...series.map((s: any) => s.points.length)),
    variants: series,
    note:
      "A short rolling window (about 30 daily points), not full history. Each series is one colour or " +
      "size, so compare current_price_toman with that series' own cheapest_in_window_toman - a cheapest " +
      "across all series is a different variant's price, not a discount on this one.",
    attribution: ATTRIBUTION,
  };
}

// No upstream batch endpoint exists (verified: /v2/product/?ids= and
// /v1/products/?ids= both 404), so this loops productRaw - which is cached
// 30min, meaning repeats inside a shortlist cost one upstream read each at
// most. Keeps input order, reports misses honestly instead of failing all.
async function batchImpl(a: Record<string, unknown>) {
  const rawIds = Array.isArray(a.ids) ? a.ids : [];
  const ids = [...new Set(rawIds.map((x) => Math.floor(num(x, 0))).filter((x) => x > 0))];
  if (!ids.length) {
    throw new UpstreamError(
      'Give 1 to 10 product ids, e.g. {"ids": [12345, 67890]}. Get ids from search_digikala or best_selling first.',
      "usage"
    );
  }
  if (ids.length > 10) {
    throw new UpstreamError("Fetch at most 10 products at once - compare_products takes 2 to 5 of them next.", "usage");
  }
  // Same overlap as compare: 2 in flight. A throttle/network error degrades
  // to a note only when at least one id already resolved (a partial answer
  // beats no answer); with nothing resolved the error stays the response.
  const settled = await mapLimit(ids, 2, async (id) => {
    try {
      const raw = liveProduct((await productRaw(id))?.data?.product);
      if (raw) return { status: "ok" as const, card: toCard(raw) };
      return { status: "missing" as const };
    } catch (err) {
      // A dead id is a miss, not a failure: 404 goes to missing_ids.
      if (err instanceof UpstreamError && err.status === 404) return { status: "missing" as const };
      if (err instanceof UpstreamError && err.kind !== "usage")
        return { status: "failed" as const, message: `id ${id}: ${err.message}`, err };
      throw err;
    }
  });
  // A throttle/network failure degrades to a note only when at least one card
  // actually resolved: with zero cards the error itself is the honest answer.
  // Same rule as the old sequential loop, minus its input-order dependence
  // (a sick id after a healthy one used to degrade while a sick id first threw).
  const anyCard = settled.some((r) => r.status === "ok");
  const firstFailure = settled.find((r) => r.status === "failed");
  if (firstFailure && !anyCard) throw (firstFailure as { err: unknown }).err;
  const items: Card[] = [];
  const missing: number[] = [];
  const degraded: string[] = [];
  settled.forEach((r, i) => {
    if (r.status === "ok") items.push(r.card);
    else if (r.status === "missing") missing.push(ids[i]);
    else degraded.push(r.message);
  });
  if (!items.length) {
    throw new UpstreamError(`None of those ids resolved to a product: ${ids.join(", ")}.`, "http");
  }
  return {
    items,
    returned: items.length,
    ...(missing.length ? { missing_ids: missing, missing_note: "These ids resolved to nothing upstream - dropped, not guessed." } : {}),
    ...(degraded.length
      ? {
          partial_failures: degraded,
          partial_note:
            "Some ids could not be fetched right now (CDN throttle or network). The cards above are valid - retry the failed ids in a moment.",
        }
      : {}),
    ...priceNote(items),
    currency: "toman",
    attribution: ATTRIBUTION,
  };
}

// Every colour/size combo with its own price and seller. The product card
// only shows the default variant, which is often NOT the cheapest one.
async function productVariantsImpl(a: Record<string, unknown>) {
  const id = readId(a);
  const raw = await productOrThrow(id);
  const variants = variantsOf(raw);
  if (!variants.length) {
    return empty(
      `Product ${id} has no listed variants right now.`,
      `Use product_details for id ${id} to see what is available.`
    );
  }
  const prices = variants.map((v) => v.price_toman).filter((p): p is number => p !== null);
  const cheapest: number | null = prices.length ? Math.min(...prices) : null;
  // Identify the default variant by its id rather than assuming it is the first
  // row of the list.
  const def = Array.isArray(raw.default_variant) ? raw.default_variant[0] : raw.default_variant;
  const defId = num(def?.id, 0);
  const defRow = defId ? variants.find((v) => v.variant_id === defId) : variants[0];
  return {
    id,
    title: str(raw?.title_fa) || str(raw?.title_en) || null,
    variants,
    returned: variants.length,
    cheapest_variant_toman: cheapest,
    default_variant_cheapest:
      cheapest === null ? null : (defRow?.price_toman ?? null) === cheapest,
    currency: "toman",
    note: "Compare price_toman across variants - the default one is often not the cheapest. best_price_last_month is Digikala's own flag, shown as-is.",
    attribution: ATTRIBUTION,
  };
}

// Every storefront behind one product, with the performance numbers Digikala
// publishes per seller. No seller endpoint exists upstream (25 paths tried on
// both hosts, all 404) and the search endpoint ignores every seller filter
// spelling (verified live 2026-10-07 on /v1/search/, re-checked on the
// discovery path), so the per-product variant rows are the only
// source for this - and they carry the whole seller block on each row.
async function productSellersImpl(a: Record<string, unknown>) {
  const id = readId(a);
  const raw = await productOrThrow(id);
  const sellers = sellersOfProduct(raw);
  if (!sellers.length) {
    return empty(
      "This product has no seller rows Digikala is willing to share.",
      "Try product_details for the default offer.",
      { product: { id, title: faFold(raw?.title_fa), url: productUrl(raw?.url?.uri, DK_SITE) } }
    );
  }
  const cheapest = sellers.find((s) => s.cheapest_toman !== null);
  return {
    product: { id, title: faFold(raw?.title_fa), url: productUrl(raw?.url?.uri, DK_SITE) },
    sellers,
    returned: sellers.length,
    ...(cheapest ? { cheapest_seller: cheapest.name, cheapest_toman: cheapest.cheapest_toman } : {}),
    note:
      "Every seller Digikala lists for this product, cheapest offer first. commitment / no_return / " +
      "on_time_shipping are Digikala's own performance percentages for that storefront.",
    attribution: ATTRIBUTION,
  };
}

// A brand name (or part of one) to its Digikala id and code. Digikala removed
// its whole-catalogue /v1/brands/ endpoint on 2026-12, but a search for the
// brand name still ships its brand facet: options carry id, code, titles and
// the brand page URL. Exact titles rank before prefixes, then mid-string hits.
async function brandLookupImpl(a: Record<string, unknown>) {
  const query = str(a.query).trim();
  if (!query) throw new UpstreamError('"query" is required, e.g. {"query": "ایسوس"}.', "usage");
  const limit = clampLimit(a.limit, 20, 50);
  const raw = await searchPage({ query: faFold(query) });
  const options = raw?.data?.filters?.brands?.options;
  const brands = brandMatches(options, query, limit);
  if (!brands.length) {
    return empty(
      `No Digikala brand matches "${query}".`,
      "Try the other spelling (Persian vs English), or search_filters for the brands of a specific query.",
      { query }
    );
  }
  return {
    brands,
    returned: brands.length,
    total_matches: brandMatches(options, query, Infinity).length,
    note:
      "Feed any id into search_digikala's brand_ids (also accepted by browse_category and browse_tag). code and url are the brand page's slug and address, e.g. digikala.com/brand/samsung/. " +
      "Matches come from the brand facets Digikala returns for a search of this name.",
    attribution: ATTRIBUTION,
  };
}

// Search facets: brand/color/category ids, the real price range and the
// attribute groups (OS, storage...) for a query. This is what makes
// brand_ids on search_digikala usable for one query's own brands.
async function searchFiltersImpl(a: Record<string, unknown>) {
  const q = faFold(a.query);
  if (!q) {
    throw new UpstreamError(
      'search_filters needs a "query" (e.g. {"query": "گوشی"}). It mirrors search_digikala without returning products.',
      "usage"
    );
  }
  const raw = await searchPage({ query: q });
  const facets = facetsOf(raw?.data ?? raw);
  // The site's own narrowing chips (بی‌سیم، مناسب گیمینگ، a colour...). Each
  // row carries the exact argument the list tools accept, so this is also how
  // attribute_filters' ids reach an agent.
  const quickFilters = quickFiltersOf(raw?.data ?? raw);
  // Digikala pads the brand list with brands that matched nothing (their
  // catalogue rides along with the query). The raw facet does not always
  // carry a per-option count; without one, the ordering is unknown rather
  // than wrong, and the usage note says so - sorting on a guess would invent
  // a ranking the payload does not support.
  const countsKnown = facets.brands.some((b) => typeof b.match_count === "number");
  if (!countsKnown) {
    facets.brands = [...facets.brands].sort((a, b) => a.title_fa.localeCompare(b.title_fa, "fa"));
  }
  if (
    !facets.brands.length &&
    !facets.colors.length &&
    !facets.categories.length &&
    !facets.attributes.length
  ) {
    return empty(
      `No filters came back for "${short(q, 60)}".`,
      `Try digikala_suggest for "${short(q, 60)}" to find the wording Digikala indexes.`
    );
  }
  const switchHelp =
    "Each entry in switches is an on/off filter the search accepts; when it carries `parameter`, pass true for that parameter on the list tools (ready_to_ship, ship_by_seller, fast_delivery, offline_stock, same_day_delivery, next_day_delivery). Both price bounds reach Digikala on their own, and together they make a range.";
  return {
    query: q,
    currency: "toman",
    ...facets,
    ...(quickFilters.length ? { quick_filters: quickFilters } : {}),
    usage: countsKnown
      ? "Feed brand ids into search_digikala brand_ids, colour ids into color_ids, category ids into category_id, and attribute pairs into attribute_filters. quick_filters are the site's own suggested narrows - each carries a ready-made `use` object to copy into search_digikala. Brand match_count ranks real matches first - ignore match_count 0 brands. " +
        switchHelp
      : "Feed brand ids into search_digikala brand_ids, colour ids into color_ids, category ids into category_id, and attribute pairs into attribute_filters. quick_filters are the site's own suggested narrows - each carries a ready-made `use` object to copy into search_digikala. This query carries no per-brand counts upstream, so the list may include brands with zero real matches. " +
        switchHelp,
    attribution: ATTRIBUTION,
  };
}

// --------------------------------------------------------- 13. tag shelves

// Digikala's own tag shelves ("باب اسفنجی", "لپ تاپ گیمینگ"...). The tag index
// (/v1/tags/ and the /tags/ page) was removed on 2026-12, so a shelf is
// addressed by its code - the slug in digikala.com/tags/<code>/ - and the page
// lives at /discovery/api/v1/product-tags/{code}/products with the same flat
// listing shape as search (products, pager, filters, sort_options, tag).
// Tag pages are not capped at 50 like text search: spongebob reports 111 pages.
async function browseTagImpl(a: Record<string, unknown>) {
  const code = str(a.code).trim();
  if (!code) {
    throw new UpstreamError(
      'Pass a tag "code" - the slug in digikala.com/tags/<code>/ - e.g. {"code": "spongebob"}.' +
        (str(a.query).trim()
          ? " Digikala removed its tag index, so tag names can no longer be resolved to a code here; use search_digikala for the products instead."
          : ""),
      "usage"
    );
  }
  const limit = clampLimit(a.limit, 10, 30);
  const page = Math.max(1, Math.floor(num(a.page, 1)) || 1);
  // Same rule as search_digikala and browse_category: a budget only means
  // something on a price-sorted page, so the sort follows the budget.
  const sort = resolveSort(a, budgetHintOf(a));
  let data: any;
  try {
    data = (await tagPageRaw(code, { sort: sort.id, page, ...listExtras(a) }))?.data ?? {};
  } catch (err) {
    if (err instanceof UpstreamError && err.status === 404) {
      return empty(
        `No Digikala tag with code "${short(code, 60)}".`,
        "Use the slug from the tag page address (digikala.com/tags/<code>/) or search_digikala for the products directly.",
        { code }
      );
    }
    throw err;
  }
  const all = cardsOf(data.products ?? []);
  const matched = filterCards(all, a);
  const items = matched.slice(0, limit);
  const pager = pagerOf(data);
  const tagName = faFold(data?.tag?.title || data?.tag?.name) || null;
  const tag = {
    code,
    ...(tagName ? { title: tagName } : {}),
    url: `${DK_SITE}/tags/${encodeURIComponent(code)}/`,
  };
  const totalHits = num(data.total_hits, -1);
  const priceSent = priceBoundSent(a);
  const pagerFields = {
    page: pager.page,
    total_pages: pager.total_pages,
    total_items_estimate: pager.total_items,
    ...(totalHits >= 0 ? { total_hits: totalHits } : {}),
  };

  if (!items.length) {
    return empty(
      `Tag "${code}"${tagName ? ` (${tagName})` : ""} returned no products on page ${page} with those filters.`,
      "Try another page, drop the filters, or search_digikala for the products directly.",
      {
        tag,
        ...pagerFields,
        ...priceNote(matched),
        ...filterNote(a, all.length, matched.length, items.length, priceSent),
      }
    );
  }

  return {
    tag,
    sort: sort.label,
    ...pagerFields,
    fetched: all.length,
    matched_on_page: matched.length,
    items,
    returned: items.length,
    ...priceNote(items),
    currency: "toman",
    ...filterNote(a, all.length, matched.length, items.length, priceSent),
    attribution: ATTRIBUTION,
  };
}

// ---------------------------------------------------- 13. product url (thin)

// No id→URL endpoint exists upstream, so this is one cached productRaw
// returning {id, title, url}. Cheap (30min cache), not free — the schema
// says so out loud.
async function productUrlImpl(a: Record<string, unknown>) {
  const id = readId(a);
  const raw = await productOrThrow(id);
  const card = toCard(raw);
  return {
    id: card.id,
    title: card.title || null,
    url: card.url,
    ...(card.url
      ? {}
      : { message: "Product resolved but carries no URL upstream." }),
    attribution: ATTRIBUTION,
  };
}

// ------------------------------------------------------------- tool schemas

const SORT_PROP = {
  type: "string",
  enum: ["relevance", "popular", "newest", "best_selling", "cheapest", "expensive", "fastest", "buyers_choice", "featured"],
  description: `Result ordering: ${SORT_HELP}.`,
};

const FILTER_PROPS = {
  min_price_toman: {
    type: "number",
    description:
      "Minimum price in Toman (not Rial). Reaches Digikala on its own and scopes the whole market; asking for a floor auto-switches the sort to most expensive so matching items come first. Pair with max_price_toman for a range.",
  },
  max_price_toman: {
    type: "number",
    description:
      "Maximum price in Toman (not Rial). Reaches Digikala on its own and scopes the whole market; asking for a ceiling auto-switches the sort to cheapest so the cheapest candidates come first.",
  },
  min_rating: {
    type: "number",
    description:
      "Only products rated at least this many stars (0-5). Products with too few reviews to rate honestly are excluded rather than assumed.",
  },
  only_marketable: {
    type: "boolean",
    description: "Default true: hide out-of-stock products. Set false to include them.",
  },
  has_discount: {
    type: "boolean",
    description: "Only products with discount_percent > 0. Client-side (the API ignores it).",
  },
  brand_ids: {
    type: "array",
    items: { type: "number" },
    description: "Restrict to these brand ids (up to 5). Get them from brand_lookup (any brand name to its id) or search_filters (the brands of one query).",
  },
  color_ids: {
    type: "array",
    items: { type: "number" },
    description:
      "Restrict to these colour ids (up to 3). Get them from search_filters `colors` — upstream calls them color_palettes and honours them.",
  },
  seller_type: {
    type: "string",
    enum: ["trusted", "official", "digikala", "roosta"],
    description: "Restrict by seller type: trusted sellers, official brand stores, Digikala itself (digikala), or rural sellers (roosta).",
  },
  ready_to_ship: {
    type: "boolean",
    description: "Only products already in Digikala's own warehouse (upstream: has_ready_to_shipment).",
  },
  ship_by_seller: { type: "boolean", description: "Only products that ship from their own seller." },
  fast_delivery: {
    type: "boolean",
    description: "Only products Digikala ships quickly (upstream: has_jet_shipment_by_seller_or_digikala, the site's ارسال سریع).",
  },
  offline_stock: {
    type: "boolean",
    description: "Only products you can buy in person in Tehran (upstream: has_offline_shop_stock).",
  },
  attribute_filters: {
    type: "array",
    items: {
      type: "object",
      properties: {
        attribute_id: { type: "number", description: "The attribute facet id (the number in attribute_<id>)." },
        option_id: { type: "number", description: "The chosen option's id inside that facet." },
      },
      required: ["attribute_id", "option_id"],
    },
    description:
      "Narrow by an attribute facet (e.g. wireless, gaming-suitable). Get attribute_id + option_id pairs from search_filters - its quick_filters carry a ready-made `use` object to copy here, and its `attributes` groups list every option id. Up to 6; chips of one group OR together.",
  },
  same_day_delivery: {
    type: "boolean",
    description: "Only products with the site's تحویل ۳ ساعته (upstream: nearby_seller_shipment) - delivery within hours by nearby sellers.",
  },
  next_day_delivery: {
    type: "boolean",
    description: "Only products with the site's fast delivery by Digikala (upstream: has_jet_delivery, the تحویل سریع option in the delivery box).",
  },
};

// best_selling and similar_products take no upstream parameters: a price bound
// there filters the fetched list only, so their property copy must not promise
// a market-wide scope.
const PAGE_LOCAL_PRICE_PROPS = {
  min_price_toman: {
    type: "number",
    description: "Minimum price in Toman. This endpoint takes no price parameter, so the bound filters the fetched list here only.",
  },
  max_price_toman: {
    type: "number",
    description: "Maximum price in Toman. This endpoint takes no price parameter, so the bound filters the fetched list here only.",
  },
};

const OFFER_PRICE_PROPS = {
  min_price_toman: {
    ...FILTER_PROPS.min_price_toman,
    description:
      "Main list: minimum price in Toman (sent to Digikala, scopes the market; alone switches the sort to most expensive). On section carousels it only filters the cards returned here.",
  },
  max_price_toman: {
    ...FILTER_PROPS.max_price_toman,
    description:
      "Main list: maximum price in Toman (sent to Digikala, scopes the market; switches the sort to cheapest). On section carousels it only filters the cards returned here.",
  },
};

const PAGE_PROPS = {
  page: { type: "number", description: "1-based page number (Digikala's own page size, about 20-26 products). Text search caps at 50 pages, categories at 100 - higher pages are clamped and flagged." },
  limit: { type: "number", description: "How many items to return (default 10, max 30)." },
};

export const TOOLS: ToolDef[] = [
  {
    name: "digikala_suggest",
    description:
      "Turn a vague or misspelled Persian/English phrase into Digikala's own search terms, category ids and trending queries. " +
      "Call this first when you need a category_id for browse_category, when a search returned nothing, or when the user's wording " +
      "is colloquial. Cheap and cached for 6 hours.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: 'What the user typed, e.g. "لپ تاپ", "گوشی سامسونگ", "target".' },
        limit: { type: "number", description: "Max suggestions per bucket (default 10, max 25)." },
      },
      required: ["query"],
    },
    run: suggestImpl,
  },
  {
    name: "search_digikala",
    description:
      "Search Digikala products and get compact cards: price in Toman, discount, rating, stock, seller name, badges and a real product URL. " +
      "min_price_toman and max_price_toman each reach Digikala and scope the whole market (together they make a range; price_filter_sent_upstream says whether a bound was sent). " +
      "Rating, stock and discount are always page-local. " +
      "When you pass a ceiling the sort switches to cheapest automatically, and a floor switches to most expensive, so matching candidates come first. " +
      "total_items_estimate is Digikala's fuzzy count, not exact; estimate_capped:true means the count hit Digikala's ceiling, and total_hits (when present) is their own hit count for this query. " +
      "Digikala's search ORs tokens: when low_confidence is true the results only partially match the query - rephrase before trusting them. " +
      "Use it for browsing and price checks; use find_best_value for " +
      '"best X under Y toman" questions.',
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: 'Search phrase, Persian or English, e.g. "هدفون بی سیم", "iphone 15".' },
        category_id: { type: "number", description: "Optional category id to scope the search (from digikala_suggest, or the response's own query_category_ids)." },
        sort: SORT_PROP,
        ...PAGE_PROPS,
        ...FILTER_PROPS,
      },
    },
    run: searchImpl,
  },
  {
    name: "browse_category",
    description:
      "Browse one Digikala category by id and drill into it. A leaf category returns the same compact cards as search_digikala plus the category title and any " +
      "sub-categories (with ids you can browse next), the breadcrumb path back up, the page's own description, and total_slots - how many product " +
      "slots this page holds, which is not the same as how many cards came back. A parent/landing category returns no items: it lists its sub_categories " +
      "with a suggestion of which id to browse next. Get category ids from digikala_suggest, best_selling or search query_category_ids.",
    inputSchema: {
      type: "object",
      properties: {
        category_id: { type: "number", description: "Digikala category id, e.g. 11 (mobile phones)." },
        sort: SORT_PROP,
        page: { type: "number", description: "1-based page number; capped at 100, higher pages are clamped and flagged." },
        limit: { type: "number", description: "How many items to return (default 10, max 30)." },
        min_price_toman: FILTER_PROPS.min_price_toman,
        max_price_toman: FILTER_PROPS.max_price_toman,
        min_rating: FILTER_PROPS.min_rating,
        only_marketable: FILTER_PROPS.only_marketable,
        has_discount: FILTER_PROPS.has_discount,
        brand_ids: FILTER_PROPS.brand_ids,
        color_ids: FILTER_PROPS.color_ids,
        seller_type: FILTER_PROPS.seller_type,
        ready_to_ship: FILTER_PROPS.ready_to_ship,
        ship_by_seller: FILTER_PROPS.ship_by_seller,
        fast_delivery: FILTER_PROPS.fast_delivery,
        offline_stock: FILTER_PROPS.offline_stock,
        attribute_filters: FILTER_PROPS.attribute_filters,
        same_day_delivery: FILTER_PROPS.same_day_delivery,
        next_day_delivery: FILTER_PROPS.next_day_delivery,
      },
      required: ["category_id"],
    },
    run: browseCategoryImpl,
  },
  {
    name: "product_details",
    description:
      "Everything about one product: price and stock, seller name with grade and trust flags, warranty, rating, colours, grouped specifications, " +
      "the expert review and, when include_comments is set, recent comments. Specs are capped at 60 attributes to protect context - narrow them with spec_group " +
      '(e.g. "باتری") or spec_keyword (e.g. "حافظه") when the product is spec-heavy.',
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Digikala product id (the dkp- number)." },
        spec_group: { type: "string", description: 'Only this specification group, e.g. "صفحه نمایش".' },
        spec_keyword: { type: "string", description: 'Only specs whose name or value contains this text, e.g. "رم".' },
        include_comments: { type: "number", description: "Include this many recent comments (0-5, default 0). Costs one extra comments read when above 0." },
        include_specs: { type: "boolean", description: "Default true. Set false to omit specs and save context." },
      },
      required: ["id"],
    },
    run: productDetailsImpl,
  },
  {
    name: "product_reviews",
    description:
      "Written reviews for one product: rating, buyer flag and like/dislike counts, plus pros and cons " +
      "when Digikala supplies them (the per-review fields usually come back empty now - read the sentiment " +
      "block below, or buyer_summary in product_details, for that). " +
      "Default sort is most-liked; Digikala often strips the per-review pros and cons in every ordering, so read the sentiment block for that. " +
      "Use buyer_only to hear from people who actually bought it, min_rate 4 to see what convinced people rather than the " +
      "complaints, and the returned sentiment block for what buyers like and dislike about this product overall.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Digikala product id." },
        sort: {
          type: "string",
          enum: ["likes", "buyers", "newest"],
          description: "Review ordering (default likes - most useful first).",
        },
        page: { type: "number", description: "1-based page number (capped at 50; higher pages are clamped and flagged)." },
        limit: { type: "number", description: "How many reviews to return (default 10, max 30)." },
        buyer_only: { type: "boolean", description: "Only reviews from verified buyers." },
        min_rate: { type: "number", description: "Only reviews with at least this star rating (1-5)." },
      },
      required: ["id"],
    },
    run: productReviewsImpl,
  },
  {
    name: "product_questions",
    description:
      "Questions buyers asked about one product, with the answers themselves (text, who answered, date). " +
      "Most questions do get answered and sellers are a quarter of the replies, so each answer carries its " +
      "from (seller / buyer / user) and you can tell an official reply from word of mouth.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Digikala product id." },
        page: { type: "number", description: "1-based page number (capped at 50; higher pages are clamped and flagged)." },
        limit: { type: "number", description: "How many questions to return (default 10, max 30)." },
      },
      required: ["id"],
    },
    run: questionsImpl,
  },
  {
    name: "compare_products",
    description:
      "Compare 2-5 products side by side as a shopper would: price spread, rating, stock, seller grade, warranty, and only the specifications " +
      "whose values actually differ (identical attributes are dropped, since they do not help anyone choose). Pass ids from search_digikala.",
    inputSchema: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          items: { type: "number" },
          description: "2 to 5 Digikala product ids to compare.",
        },
        spec_group: { type: "string", description: "Only compare specifications containing this text." },
        spec_keyword: { type: "string", description: "Only compare specifications whose name contains this text." },
      },
      required: ["ids"],
    },
    run: compareImpl,
  },
  {
    name: "find_best_value",
    description:
      'Answer "what is the best X I can buy under Y toman?". Sorts by price, walks up to 3 pages until the budget is exhausted, keeps what ' +
      "fits, then ranks by rating and discount - and grades the seller of the top pick, because who sells it decides whether a cheap price is a " +
      "good deal. top_pick_seller_source names where the grade came from (variant_match / product_default / search_card); search_card means " +
      "Digikala had no grade for that storefront and only the name is known. Prefer this over search_digikala for any question that includes a " +
      "budget, a minimum rating, or the word 'best'.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: 'Product to shop for, e.g. "گوشی سامسونگ", "ماشین اصلاح".' },
        budget_toman: { type: "number", description: "Maximum price in Toman (not Rial)." },
        max_price_toman: { type: "number", description: "Alias for budget_toman, in Toman (not Rial), accepted for symmetry with search_digikala." },
        min_rating: { type: "number", description: "Minimum star rating (0-5)." },
        limit: { type: "number", description: "How many picks to return (default 3, max 10)." },
        pages: { type: "number", description: "How many price-sorted pages to scan (default 1, max 3). More pages = slower but wider coverage." },
        brand_ids: FILTER_PROPS.brand_ids,
        color_ids: FILTER_PROPS.color_ids,
        seller_type: FILTER_PROPS.seller_type,
        ready_to_ship: FILTER_PROPS.ready_to_ship,
        fast_delivery: FILTER_PROPS.fast_delivery,
        offline_stock: FILTER_PROPS.offline_stock,
        attribute_filters: FILTER_PROPS.attribute_filters,
        same_day_delivery: FILTER_PROPS.same_day_delivery,
        next_day_delivery: FILTER_PROPS.next_day_delivery,
      },
      required: ["query"],
      // budget_toman or its alias max_price_toman; the handler rejects both missing.
      anyOf: [{ required: ["budget_toman"] }, { required: ["max_price_toman"] }],
    },
    run: bestValueImpl,
  },
  {
    name: "incredible_offers",
    description:
      "Today's Digikala deals (شگفت‌انگیز and other promotions) with their discount percentages. The main list (section incredible, the default) is paged " +
      "up to ~100 pages and accepts sort, category_id and the filters listed in its schema; its response carries `categories` (the deals categories with ids and max_discount) " +
      "and total_items_estimate for the whole feed. The other sections (running_out, lightening, fresh, deal_of_the_day, teasing, early_access) are " +
      "single carousels of at most about 20 deals: they are not paged and page/sort/category_id/only_fresh apply only to the main list (price, rating " +
      "and discount filters still apply to their cards here). Cards carry their badge (شگفت‌انگیز vs an ordinary discount), ends_in_seconds while a deal " +
      "counts down, and sold_percent when Digikala publishes it. Stock on deals moves fast.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "How many deals to return (default 10, max 30)." },
        page: {
          type: "number",
          description: "1-based page of the main deals list (up to 100 pages). Ignored for section carousels.",
        },
        sort: {
          type: "string",
          enum: Object.keys(OFFER_SORTS),
          description: `Result ordering for the main list: ${OFFER_SORT_HELP}. Default is Digikala's own order.`,
        },
        section: {
          type: "string",
          enum: Object.keys(OFFER_SECTIONS),
          description:
            "Which shelf to read (default incredible = the main paginated list). The other shelves are single carousels, not paged lists.",
        },
        category_id: {
          type: "number",
          description:
            "Main list only: restrict deals to one deals category from the response's `categories` (e.g. 1 = موبایل, 5966 = کالای دیجیتال; 0 or omitted = all).",
        },
        min_discount: { type: "number", description: "Only deals at least this percent off." },
        only_marketable: { type: "boolean", description: "Default true: hide out-of-stock deals." },
        only_fresh: { type: "boolean", description: "Main list only: only newly added deals (an upstream filter)." },
        min_price_toman: OFFER_PRICE_PROPS.min_price_toman,
        max_price_toman: OFFER_PRICE_PROPS.max_price_toman,
        brand_ids: FILTER_PROPS.brand_ids,
        color_ids: FILTER_PROPS.color_ids,
        seller_type: FILTER_PROPS.seller_type,
        ready_to_ship: FILTER_PROPS.ready_to_ship,
        ship_by_seller: FILTER_PROPS.ship_by_seller,
        offline_stock: FILTER_PROPS.offline_stock,
        same_day_delivery: FILTER_PROPS.same_day_delivery,
        next_day_delivery: FILTER_PROPS.next_day_delivery,
      },
    },
    run: offersImpl,
  },
  {
    name: "best_selling",
    description:
      "Digikala's site-wide bestseller list, with the category ids needed to go deeper. Good for open-ended questions like " +
      '"what is popular in Iran right now" or as a fallback when a specific search finds nothing.',
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "How many products to return (default 10, max 30)." },
        min_price_toman: PAGE_LOCAL_PRICE_PROPS.min_price_toman,
        max_price_toman: PAGE_LOCAL_PRICE_PROPS.max_price_toman,
        min_rating: FILTER_PROPS.min_rating,
        only_marketable: FILTER_PROPS.only_marketable,
      },
    },
    run: bestSellingImpl,
  },
  {
    name: "similar_products",
    description:
      "What Digikala recommends alongside a given product (its کالاهای مشابه list). Useful to widen a shortlist after product_details, " +
      "or to find an alternative when something is out of stock. Always cheaper or better documented than guessing keywords.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Digikala product id." },
        limit: { type: "number", description: "How many recommendations to return (default 10, max 30)." },
        min_price_toman: PAGE_LOCAL_PRICE_PROPS.min_price_toman,
        max_price_toman: PAGE_LOCAL_PRICE_PROPS.max_price_toman,
        min_rating: FILTER_PROPS.min_rating,
        only_marketable: FILTER_PROPS.only_marketable,
      },
      required: ["id"],
    },
    run: similarImpl,
  },
  {
    name: "product_price_chart",
    description:
      "Short price history for one product: daily points with price in Toman, seller and warranty per point. " +
      "A rolling window of about 30 days, not full history. One series per colour or size, each with its own low for the " +
      "window - compare the current price against the same series, since another colour's low is a different price. " +
      "Empty products return a suggestion, not an error.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Digikala product id (the dkp- number)." },
      },
      required: ["id"],
    },
    run: priceChartImpl,
  },
  {
    name: "get_products_batch",
    description:
      "Cards for up to 10 product ids in one call - build a shortlist from search, then hand 2-5 of them to compare_products. " +
      "Cached 30min per product, so repeats are cheap. Unknown ids are reported in missing_ids, not silently dropped.",
    inputSchema: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          items: { type: "number" },
          description: "1 to 10 Digikala product ids.",
        },
      },
      required: ["ids"],
    },
    run: batchImpl,
  },
  {
    name: "product_url",
    description:
      "Turn a Digikala product id into its shareable URL + title. One cached read (30min cache), not a URL guess — slugs change. " +
      "Use when you already have an id and just need the link.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Digikala product id (the dkp- number)." },
      },
      required: ["id"],
    },
    run: productUrlImpl,
  },
  {
    name: "product_variants",
    description:
      "Every colour/size combo of one product with its own price, seller, grade, warranty and stock. " +
      "The card only shows the default variant, which is often not the cheapest - use this to answer " +
      '"which colour is cheapest?" or "who else sells it?". ' +
      "Each row also carries what the offer block ships when Digikala does: insurance (title, premium, covered parts), " +
      "the delivery providers and whether delivery is free, the per-order limit, instalments, Digiclub points and " +
      "Digikala's own satisfaction percentage for this offer's raters. Cheap: same cached product read as product_details.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Digikala product id (the dkp- number)." },
      },
      required: ["id"],
    },
    run: productVariantsImpl,
  },
  {
    name: "browse_tag",
    description:
      "Digikala's own tag shelves - the curated collections behind /tags/<code>/ (e.g. code \"spongebob\" is باب اسفنجی), not a text search. " +
      "Call it with the tag code to get the same compact cards as search_digikala, with the same filters, sorting and paging, plus the shelf's title " +
      "from the page itself. Digikala removed its tag index in 2026-12, so a tag name can no longer be resolved to a code here; " +
      "when you only have a name, use search_digikala for those products instead. Useful when a theme spans several categories and a keyword search " +
      "keeps mixing them up.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: 'Tag code from the tag page address digikala.com/tags/<code>/, e.g. "spongebob".' },
        sort: SORT_PROP,
        page: { type: "number", description: "1-based page number (no 50-page text-search cap applies to tag pages; the pager reports the real total)." },
        limit: PAGE_PROPS.limit,
        min_price_toman: FILTER_PROPS.min_price_toman,
        max_price_toman: FILTER_PROPS.max_price_toman,
        min_rating: FILTER_PROPS.min_rating,
        only_marketable: FILTER_PROPS.only_marketable,
        has_discount: FILTER_PROPS.has_discount,
        brand_ids: FILTER_PROPS.brand_ids,
        color_ids: FILTER_PROPS.color_ids,
        seller_type: FILTER_PROPS.seller_type,
        ready_to_ship: FILTER_PROPS.ready_to_ship,
        ship_by_seller: FILTER_PROPS.ship_by_seller,
        fast_delivery: FILTER_PROPS.fast_delivery,
        offline_stock: FILTER_PROPS.offline_stock,
        attribute_filters: FILTER_PROPS.attribute_filters,
        same_day_delivery: FILTER_PROPS.same_day_delivery,
        next_day_delivery: FILTER_PROPS.next_day_delivery,
      },
      required: ["code"],
    },
    run: browseTagImpl,
  },
  {
    name: "brand_lookup",
    description:
      "Resolve a brand name (Persian or English) to its Digikala brand id, code and brand page URL. Digikala removed its full brand catalogue " +
      "in 2026-12, so this reads the brand facets of a search for the name and matches them here: exact names rank before prefixes, which rank " +
      "before mid-string hits. Feed the id into search_digikala brand_ids (also accepted by browse_category and browse_tag); `code` is the slug in " +
      "digikala.com/brand/<code>/.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: 'Brand name or part of one, Persian or English, e.g. "ایسوس", "asus".' },
        limit: { type: "number", description: "How many brands to return (default 20, max 50)." },
      },
      required: ["query"],
    },
    run: brandLookupImpl,
  },
  {
    name: "product_sellers",
    description:
      "Every storefront selling one product, cheapest offer first, with Digikala's own performance numbers for each: grade, " +
      "trust and official flags, total_rate, commitment, no_return, on_time_shipping, rating count, how long the seller has been " +
      "registered, and how many of its offers are in stock. Digikala publishes no seller catalogue and its search ignores seller " +
      "filters, so this per-product view is the only way to answer \"who else sells it, at what price, and how reliable are they\". " +
      "Cheap: the same cached product read as product_details.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Digikala product id (the dkp- number)." },
      },
      required: ["id"],
    },
    run: productSellersImpl,
  },
  {
    name: "search_filters",
    description:
      "What can be filtered for a query: brand ids with Persian/English names, colour ids, category ids, " +
      "the real price range in Toman, seller types, attribute groups (OS, storage...) and the on/off filters that apply. " +
      "Call this for the brands of one query; use brand_lookup to resolve a brand name to its id from a dedicated search. " +
      "Each entry in `switches` carries the upstream key, its title and (when a tool parameter exists) the `parameter` name to pass true on the list tools. " +
      "Facets only, no products; cached 10min like a search.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: 'Search phrase, e.g. "گوشی", "لپ تاپ".' },
      },
      required: ["query"],
    },
    run: searchFiltersImpl,
  },
];