// Projection layer: raw Digikala JSON -> small, high-signal objects.
//
// This is the whole point of the server. One search page is ~700KB of
// tracking blobs, SEO text and widget wrappers; a category page is ~350KB
// and the offers page ~1.5MB. An agent cannot afford any of that, so every
// tool returns compact records built here and nothing else.
//
// Field paths were verified against the live API (scripts/probe-api.mjs plus
// a field-mapping pass): price lives on default_variant.price and the seller
// on default_variant.seller. default_variant is an object for a marketable
// product and an empty array for one that is out of stock - both shapes show
// up in the same payload, which is why variantOf() exists.

import { ATTRIBUTION, DK_SITE, MIN_RATING_COUNT, RIAL_PER_TOMAN, TTL } from "./config.js";
import { cached } from "./cache.js";
import { UpstreamError, dkJson } from "./http.js";
import { faFold, imageUrl, num, productUrl, short, shortList, stars, str } from "./normalize.js";

export interface Card {
  id: number;
  title: string;
  price_toman: number | null;
  price_rial: number | null;
  price_before_toman: number | null;
  discount_percent: number;
  rating_stars: number | null;
  rating_count: number;
  in_stock: boolean;
  seller: string | null;
  badges: string[];
  url: string | null;
  /** The row's own picture, already sized by the host: the query on the address
   *  asks for 300×300, which is what a listing card wants. `null` rather than
   *  absent, so a caller can tell "this row has no picture" from "this
   *  projection carries no pictures at all" — which is what every card out of
   *  this server was until now. */
  image: string | null;
  /** Deal deadline, when the payload carries one - absent on every ordinary card. */
  ends_at?: string | null;
  /** Seconds left on that deal (the site's countdown, in seconds). */
  ends_in_seconds?: number | null;
  /** How much of the batch is already sold, when Digikala publishes it. */
  sold_percent?: number | null;
  /** Fewer reviews than MIN_RATING_COUNT: the score is real, the sample is thin. */
  rating_low_sample?: true;
}

export const toToman = (rial: unknown): number | null => {
  const r = num(rial, 0);
  return r > 0 ? Math.round(r / RIAL_PER_TOMAN) : null;
};

const toRial = (rial: unknown): number | null => {
  const r = num(rial, 0);
  return r > 0 ? Math.round(r) : null;
};

// Variants arrive as an array on current payloads and as an object map on some
// older/alternate shapes. One reader for every place that walks the list keeps
// product_variants, product_sellers, cheaper_offer and the seller grade in
// agreement about what rows exist.
export function variantRowsOf(raw: any): any[] {
  const v = raw?.variants;
  if (Array.isArray(v)) return v;
  if (v && typeof v === "object") return Object.values(v);
  return [];
}

function variantOf(raw: any): any {
  const dv = raw?.default_variant;
  if (Array.isArray(dv)) return dv[0] ?? variantRowsOf(raw)[0] ?? {};
  return dv ?? variantRowsOf(raw)[0] ?? {};
}

function priceOf(raw: any) {
  const v = variantOf(raw);
  const p = v?.price ?? {};
  const selling = toToman(p?.selling_price);
  const before = toToman(p?.rrp_price);
  const timer = num(p?.timer, 0);
  const sold = num(p?.sold_percentage, -1);
  // Stock moved in the discovery payloads (2026-11-13): it rides on the
  // variant row now, with the old price-level field still there on some
  // rows. Prefer the new spot, fall back to the old one; absence stays
  // "unknown", never zero.
  const rawStock = v?.marketable_stock ?? p?.marketable_stock;
  return {
    selling,
    sellingRial: toRial(p?.selling_price),
    before: before && selling && before > selling ? before : null,
    discount: num(p?.discount_percent, 0),
    stock_count: rawStock === undefined || rawStock === null ? 0 : num(rawStock, 0),
    is_incredible: p?.is_incredible === true,
    badge: str(p?.badge?.title) || null,
    // The deals feed counts down: `timer` is seconds left, `time` is when it
    // runs out. The site prints both on every deal card and no code path read
    // them - a deal that ends in 45 seconds looked identical to one with a day.
    endsAt: str(p?.time) || null,
    endsInSeconds: timer > 0 ? timer : null,
    soldPercent: sold >= 0 ? sold : null,
    bnpl: p?.bnpl_active === true,
  };
}

export function sellerOf(raw: any) {
  const s = variantOf(raw)?.seller;
  if (!s) return null;
  return {
    name: str(s?.title) || null,
    code: str(s?.code) || null,
    url: str(s?.url) || null,
    grade: str(s?.grade?.label) || null,
    trusted: s?.properties?.is_trusted === true,
    official: s?.properties?.is_official === true,
    stars: num(s?.stars, 0) || null,
    rating_count: num(s?.rating?.total_count, 0),
  };
}

// Badges are the fastest way for an agent to explain "why this one".
function badgesOf(raw: any): string[] {
  const price = priceOf(raw);
  const v = variantOf(raw);
  const out: string[] = [];
  if (price.badge) out.push(price.badge);
  if (price.is_incredible) out.push("شگفت‌انگیز");
  if (raw?.digiplus?.is_jet_eligible === true) out.push("ارسال سریع دیجی‌کالا");
  if (v?.properties?.in_digikala_warehouse === true) out.push("انبار دیجی‌کالا");
  if (v?.properties?.is_ship_by_seller === true) out.push("ارسال توسط فروشنده");
  if (sellerOf(raw)?.trusted) out.push("فروشنده معتبر");
  // The site prints these on every card and the projection dropped them: the
  // urgency line ("تنها 1 عدد در انبار باقی مانده"), free shipping, a gift and
  // instalments are all decisions a shopper makes on.
  const productProps = raw?.properties ?? {};
  if (productProps.free_shipping_badge === true) out.push("ارسال رایگان");
  if (productProps.has_gift === true) out.push("دارای هدیه");
  if (price.bnpl === true) out.push("امکان خرید اقساطی");
  for (const b of Array.isArray(v?.variant_badges) ? v.variant_badges : []) {
    const text = short(str(b?.payload?.text), 60);
    if (text) out.push(text);
  }
  return [...new Set(out)];
}

export function stockCountOf(raw: any): number {
  const variants = variantRowsOf(raw);
  // Discovery payloads carry stock on the variant row (price-level survives on
  // some rows) - read the new spot first, the old one as the fallback.
  return Math.max(
    priceOf(raw).stock_count,
    ...variants.map((v: any) => {
      const rawStock = v?.marketable_stock ?? v?.price?.marketable_stock;
      return rawStock === undefined || rawStock === null ? 0 : num(rawStock, 0);
    }),
    0
  );
}

export interface DeliveryLine {
  carrier: string | null;
  label: string | null;
  price: string | null;
  free: boolean;
  arrives: string | null;
  note: string | null;
}

// What the site prints under "روش‌ها و هزینه‌های تحویل": one row per carrier,
// with the cost as Digikala words it ("وابسته به سبد", "رایگان") and when it
// arrives. No tool returned any of it - the ETA and the price of delivery are
// half of why someone picks one offer over another.
export function deliveryOf(raw: any): DeliveryLine[] {
  const providers = Array.isArray(variantOf(raw)?.shipment_methods?.providers)
    ? variantOf(raw).shipment_methods.providers
    : [];
  return providers
    .map((p: any) => ({
      carrier: str(p?.title) || str(p?.type) || null,
      label: str(p?.label?.title) || null,
      price: str(p?.price?.text) || null,
      free: p?.price?.is_free === true,
      arrives: str(p?.delivery_day) || null,
      note: short(str(p?.description), 200),
    }))
    .filter((d: DeliveryLine) => d.carrier || d.label);
}

// The site says "این کالا را ... ارزان‌تر بخرید" when another seller lists the
// same product for less. product_details quoted the higher price with nothing
// pointing at the cheaper one; only product_variants could show it.
export function cheaperOfferOf(raw: any, card: Card): Record<string, unknown> | null {
  const list = variantRowsOf(raw);
  if (card.price_toman === null) return null;
  let best: any = null;
  for (const v of list) {
    const price = toToman(v?.price?.selling_price);
    const status = str(v?.status);
    const rawStock = v?.marketable_stock ?? v?.price?.marketable_stock;
    // A cheaper row that cannot be bought is not a cheaper offer.
    if (price === null || price >= card.price_toman) continue;
    if (status === "marketable_no_stock" || rawStock === 0) continue;
    if (!best || price < toToman(best.price?.selling_price)!) best = v;
  }
  if (!best) return null;
  const seller = str(best?.seller?.title);
  // A cheaper row under the same storefront is just another variant, not a
  // different shop to switch to - say nothing rather than manufacture a tip.
  if (seller && faFold(seller) === faFold(card.seller ?? "")) return null;
  const cheaper = toToman(best.price?.selling_price)!;
  return {
    price_toman: cheaper,
    seller: seller || null,
    saves_toman: card.price_toman - cheaper,
    variant_id: num(best.id, 0) || null,
  };
}

export interface VariantRow {
  variant_id: number;
  color: string | null;
  size: string | null;
  price_toman: number | null;
  price_before_toman: number | null;
  discount_percent: number;
  in_stock: boolean;
  seller: string | null;
  seller_grade: string | null;
  seller_trusted: boolean;
  warranty: string | null;
  lead_days: number | null;
  best_price_last_month: boolean;
  /** Offer extras the payload carries only sometimes - each one conditional. */
  insurance_title?: string;
  insurance_premium_toman?: number;
  insurance_covers_count?: number;
  delivery_providers?: string[];
  delivery_free?: true;
  order_limit?: number;
  installments?: true;
  digiclub_points?: number;
  /** Digikala's own satisfaction percentage for this offer's raters. */
  satisfied_percent?: number;
}

// Digikala is not consistent about where a variant's colour and size live.
// Electronics carry them in color / size, but clothing carries neither: both
// live in themes[] as {label, type, value:{title, nature}}, with nature
// "color" for a colour and "alpha" for a size. Verified live 2026-09-24 on a
// 62-variant t-shirt where color was absent on every variant and size read
// "سبز آبی - 3XL" - colour and size glued together in one string. So the flat
// fields are tried first, then themes.
function variantTheme(v: any, nature: "color" | "alpha"): any {
  const themes = Array.isArray(v?.themes) ? v.themes : [];
  const hit = themes.find((t: any) => t?.value?.nature === nature);
  return hit?.value ?? null;
}

export function variantsOf(raw: any): VariantRow[] {
  const list = variantRowsOf(raw);
  return list.map((v: any) => {
    const price = toToman(v?.price?.selling_price);
    const before = toToman(v?.price?.rrp_price);
    const status = str(v?.status);
    // A missing marketable_stock is not a zero. Measured live 2026-09-24: it
    // is absent on 56 of 62 variants of one t-shirt and never actually 0, so
    // treating absence as empty reported a fully buyable product as sold out.
    // Only an explicit 0, a blocking status or a missing price means "no".
    // The discovery payloads moved the field to the variant row (2026-11-13);
    // the price-level spot survives on some rows and stays the fallback.
    const rawStock = v?.marketable_stock ?? v?.price?.marketable_stock;
    const stock = rawStock === undefined || rawStock === null ? null : num(rawStock, 0);
    // The offer block rides on the same variant row and carries decisions a
    // shopper makes on: insurance, who can deliver it, how many you may order,
    // instalments, club points and the satisfaction split. Verified live
    // 2026-10-07 on a Galaxy A36 - present on every row, read by nobody.
    const stats = v?.statistics ?? {};
    const statTotal = num(stats?.total_count, 0);
    // Each bucket is an object ({rate_count, rate}), not a count, and Digikala
    // already aggregates them in total_rate (measured live 2026-10-07: 94.2 over
    // 286 raters) - so the percentage published here is upstream's own number,
    // not arithmetic of ours.
    const statRate = num(stats?.total_rate, -1);
    const providers: any[] = Array.isArray(v?.shipment_methods?.providers)
      ? v.shipment_methods.providers
      : [];
    const deliveryProviders = [
      ...new Set(providers.map((p: any) => str(p?.title)).filter(Boolean)),
    ].slice(0, 3);
    const insurancePremium = toToman(v?.insurance?.total_premium);
    const covers: any[] = Array.isArray(v?.insurance?.covers) ? v.insurance.covers : [];
    const orderLimit = num(v?.price?.order_limit, 0);
    const clubPoints = num(v?.digiclub?.point, 0);
    return {
      variant_id: num(v?.id, 0),
      // color.title is authoritative when it is there. Only size prefers the
      // theme, because clothing glues colour and size into size.title
      // ("سبز آبی - 3XL") while the theme holds the clean "3XL".
      color: str(v?.color?.title) || str(variantTheme(v, "color")?.title) || null,
      size: str(variantTheme(v, "alpha")?.title) || str(v?.size?.title) || null,
      price_toman: price,
      price_before_toman: before && price && before > price ? before : null,
      discount_percent: num(v?.price?.discount_percent, 0),
      in_stock: price !== null && stock !== 0 && status !== "marketable_no_stock",
      seller: str(v?.seller?.title) || null,
      seller_grade: str(v?.seller?.grade?.label) || null,
      seller_trusted: v?.seller?.properties?.is_trusted === true,
      warranty: str(v?.warranty?.title_fa) || null,
      lead_days: v?.lead_time === undefined || v?.lead_time === null ? null : num(v.lead_time, 0),
      // Upstream's own flag, surfaced as-is. Mostly false - a badge, never a score.
      best_price_last_month: v?.has_best_price_in_last_month === true,
      ...(str(v?.insurance?.title) ? { insurance_title: str(v?.insurance?.title) } : {}),
      ...(insurancePremium ? { insurance_premium_toman: insurancePremium } : {}),
      ...(covers.length ? { insurance_covers_count: covers.length } : {}),
      ...(deliveryProviders.length ? { delivery_providers: deliveryProviders } : {}),
      ...(providers.some((p: any) => p?.price?.is_free === true) ? { delivery_free: true as const } : {}),
      ...(orderLimit > 0 ? { order_limit: orderLimit } : {}),
      ...(v?.price?.bnpl_active === true ? { installments: true as const } : {}),
      ...(clubPoints > 0 ? { digiclub_points: clubPoints } : {}),
      ...(statTotal > 0 && statRate >= 0 ? { satisfied_percent: statRate } : {}),
    };
  });
}

export interface ProductSeller {
  id: number;
  name: string;
  code: string | null;
  url: string | null;
  grade: string | null;
  trusted: boolean;
  official: boolean;
  stars: number | null;
  rating_count: number;
  total_rate: number | null;
  commitment: number | null;
  no_return: number | null;
  on_time_shipping: number | null;
  registration: string | null;
  offers: number;
  in_stock_offers: number;
  cheapest_toman: number | null;
  colours: string[];
}

// One product can carry a dozen offers from several storefronts (measured live
// 2026-10-07: 14 rows from 8 sellers on one Galaxy A36). The seller block rides
// on every row, so grouping the rows answers "who sells this and how reliable
// are they" without any seller endpoint - which Digikala does not publish.
export function sellersOfProduct(raw: any): ProductSeller[] {
  const rows = variantRowsOf(raw);
  const byId = new Map<number, { seller: any; rows: any[] }>();
  for (const v of rows) {
    const s = v?.seller;
    const id = num(s?.id, 0);
    if (!id || !str(s?.title)) continue;
    const entry = byId.get(id) ?? { seller: s, rows: [] };
    entry.rows.push(v);
    byId.set(id, entry);
  }
  const out: ProductSeller[] = [];
  for (const [id, { seller: s, rows: vs }] of byId) {
    const prices = vs
      .map((v) => toToman(v?.price?.selling_price))
      .filter((p): p is number => p !== null);
    const inStock = (v: any) => {
      const rawStock = v?.marketable_stock ?? v?.price?.marketable_stock;
      return (
        toToman(v?.price?.selling_price) !== null &&
        rawStock !== 0 &&
        str(v?.status) !== "marketable_no_stock"
      );
    };
    out.push({
      id,
      name: str(s?.title) || `seller ${id}`,
      code: str(s?.code) || null,
      url: str(s?.url) || null,
      grade: str(s?.grade?.label) || null,
      trusted: s?.properties?.is_trusted === true,
      official: s?.properties?.is_official === true,
      stars: num(s?.stars, 0) || null,
      rating_count: num(s?.rating?.total_count, 0),
      total_rate: num(s?.rating?.total_rate, -1) >= 0 ? num(s?.rating?.total_rate, 0) : null,
      commitment: num(s?.rating?.commitment, -1) >= 0 ? num(s?.rating?.commitment, 0) : null,
      no_return: num(s?.rating?.no_return, -1) >= 0 ? num(s?.rating?.no_return, 0) : null,
      on_time_shipping:
        num(s?.rating?.on_time_shipping, -1) >= 0 ? num(s?.rating?.on_time_shipping, 0) : null,
      registration: str(s?.registration_date) || null,
      offers: vs.length,
      in_stock_offers: vs.filter(inStock).length,
      cheapest_toman: prices.length ? Math.min(...prices) : null,
      colours: [
        ...new Set(
          vs
            .map((v) => str(v?.color?.title) || str(variantTheme(v, "color")?.title) || "")
            .filter(Boolean)
        ),
      ].slice(0, 6),
    });
  }
  // Cheapest offer first, so the answer opens with the price a shopper would pay.
  return out.sort((a, b) => {
    if (a.cheapest_toman === null && b.cheapest_toman === null) return b.rating_count - a.rating_count;
    if (a.cheapest_toman === null) return 1;
    if (b.cheapest_toman === null) return -1;
    return a.cheapest_toman - b.cheapest_toman || b.rating_count - a.rating_count;
  });
}

export interface FilterFacets {
  brands: { id: number; title_fa: string; title_en: string | null; match_count: number | null }[];
  total_brands?: number;
  brands_truncated?: boolean;
  colors: { id: number; title: string; hex: string | null }[];
  categories: { id: number; title_fa: string; title_en: string | null }[];
  price_min_toman: number | null;
  price_max_toman: number | null;
  seller_types: { id: string; title: string }[];
  attributes: { id: number; title: string; options: { id: number; title: string }[] }[];
  /** More attribute groups than the 20-group cap, when that happens. */
  total_attributes?: number;
  attributes_truncated?: boolean;
  /** The on/off filters upstream offers for this query, by its own key and title. */
  switches: { key: string; title: string; parameter?: string }[];
}

// Upstream switch keys mapped to the tool parameter that turns each one on.
// The three top-level switches and the two delivery options of the "shipment
// methods" box are the six flags the list tools accept.
const SWITCH_PARAMS: Record<string, string> = {
  has_ready_to_shipment: "ready_to_ship",
  has_ship_by_seller: "ship_by_seller",
  has_offline_shop_stock: "offline_stock",
  has_jet_shipment_by_seller_or_digikala: "fast_delivery",
  nearby_seller_shipment: "same_day_delivery",
  has_jet_delivery: "next_day_delivery",
};
// City-scoped and meaningless as a plain boolean flag, so it has no parameter.
const UNEXPOSED_SWITCHES = new Set(["jet_sbs_city_ids"]);

// Facet shapes verified live: every filter node is {type, title, options}.
// "options" is an array for checkbox/category/switch lists, an object with
// min/max for the price slider, and the attributes node is a nested_list of
// checkbox groups. Anything else is skipped, never crashed on.
export function facetsOf(data: any): FilterFacets {
  const f = data?.filters ?? {};
  const optList = (node: any): any[] => (Array.isArray(node?.options) ? node.options : []);
  // Facet options carry a per-option result count under several key spellings
  // (product_count, products_count, count) depending on facet type. Surfacing
  // it makes brand lists self-ranking: Digikala pads the list with brands that
  // matched nothing (their catalogue rides along with the query), and without
  // the count nothing in the payload warns about it.
  const optionCount = (o: any): number | null => {
    for (const k of ["product_count", "products_count", "count"]) {
      const v = num(o?.[k], -1);
      if (v >= 0) return v;
    }
    return null;
  };
  const allBrands = optList(f.brands)
    .filter((o: any) => num(o?.id, 0) > 0)
    .map((o: any) => ({
      id: num(o.id, 0),
      title_fa: str(o.title_fa) || str(o.title) || "",
      title_en: str(o.title_en) || null,
      match_count: optionCount(o),
    }));
  // Real matches first, then confirmed zeros, then unknowns - a stable sort
  // keeps the upstream order inside each band.
  const ranked = [...allBrands].sort((a: any, b: any) => (b.match_count ?? -1) - (a.match_count ?? -1));
  // Upstream ships every brand of a query's whole catalogue, not just the ones
  // that matched: 63 brands for "گوشی موبایل", of which Nokia and Motorola have
  // nothing to do with phones. Cutting the list to 30 after alphabetising (which
  // is the only order available, since no per-brand count ever arrives) threw
  // away Samsung - the brand with the most results. Report the cut instead.
  const BRAND_LIMIT = 60;
  const brands = ranked.slice(0, BRAND_LIMIT);
  const colors = optList(f.color_palettes)
    .filter((o: any) => num(o?.id, 0) > 0)
    .map((o: any) => ({ id: num(o.id, 0), title: str(o.title) || "", hex: str(o.hex_code) || null }))
    .slice(0, 30);
  const categories = optList(f.categories)
    .filter((o: any) => num(o?.id, 0) > 0)
    .map((o: any) => ({
      id: num(o.id, 0),
      title_fa: str(o.title_fa) || "",
      title_en: str(o.title_en) || null,
    }))
    .slice(0, 30);
  const priceOpts = f?.price?.options ?? {};
  const sellerTypes = optList(f.seller_types)
    .filter((o: any) => str(o?.id))
    .map((o: any) => ({ id: str(o.id), title: str(o.title) || "" }))
    .slice(0, 10);
  // The attribute facets arrived flattened in the discovery payloads
  // (2026-11-13): one node per attribute under its own attribute_<id> key,
  // instead of a nested attributes group. Both shapes are read - the flat
  // node's id comes from the key's numeric suffix. A text query can ship 28
  // of these, more than the 20-group cap, so the cut is reported.
  const flatAttrGroups = Object.entries(f)
    .filter(([key, v]: [string, any]) => /^attribute_\d+$/.test(key) && Array.isArray(v?.options))
    .map(([key, v]: [string, any]) => ({
      id: num(key.slice("attribute_".length), 0),
      title: str(v?.title) || "",
      options: v.options,
    }));
  const nestedAttrGroups: any[] = Array.isArray(f?.attributes?.options)
    ? f.attributes.options
    : Array.isArray(f?.attributes)
      ? f.attributes
      : [];
  const allAttributes = [...flatAttrGroups, ...nestedAttrGroups]
    .filter((g: any) => num(g?.id, 0) > 0 && Array.isArray(g?.options) && g.options.length)
    .map((g: any) => ({
      id: num(g.id, 0),
      title: str(g.title) || "",
      options: g.options
        .filter((o: any) => num(o?.id, 0) > 0)
        .map((o: any) => ({ id: num(o.id, 0), title: str(o.title_fa) || str(o.title) || "" }))
        .slice(0, 30),
    }));
  const attributes = allAttributes.slice(0, 20);
  // The on/off filters arrive in two shapes: top-level switch nodes
  // (has_ready_to_shipment, has_ship_by_seller, has_offline_shop_stock) and the
  // newer "shipment_methods" switch-box whose options carry their own key
  // (nearby_seller_shipment, has_jet_delivery, ...). Read both, skip the
  // city-scoped option that has no boolean tool parameter, and name the tool
  // parameter for each switch so an agent can pass it straight through.
  const switches: { key: string; title: string; parameter?: string }[] = Object.entries(f)
    .filter(([, v]: [string, any]) => v?.type === "switch")
    .map(([key, v]: [string, any]) => ({
      key,
      title: str(v?.title) || key,
      ...(SWITCH_PARAMS[key] ? { parameter: SWITCH_PARAMS[key] } : {}),
    }))
    .filter((s) => s.title);
  for (const opt of optList(f.shipment_methods)) {
    const key = str(opt?.key);
    if (!key || UNEXPOSED_SWITCHES.has(key)) continue;
    const title = str(opt?.title) || str(opt?.options?.title_fa) || key;
    switches.push({
      key,
      title,
      ...(SWITCH_PARAMS[key] ? { parameter: SWITCH_PARAMS[key] } : {}),
    });
  }

  return {
    brands,
    ...(allBrands.length > brands.length
      ? { total_brands: allBrands.length, brands_truncated: true }
      : {}),
    colors,
    categories,
    price_min_toman: toToman(priceOpts?.min),
    price_max_toman: toToman(priceOpts?.max),
    seller_types: sellerTypes,
    attributes,
    ...(allAttributes.length > attributes.length
      ? { total_attributes: allAttributes.length, attributes_truncated: true }
      : {}),
    switches,
  };
}

// The discovery search ships `quick_filters`: the narrowing chips the site
// prints above the results, each one a ready-made facet pair under its own
// key spelling (attribute_<id>, color_palettes, brands...). Each row is
// translated to the exact argument the list tools accept, so an agent can
// feed `use` straight back into search_digikala instead of hand-building a
// filter. Colour chips ride the existing color_ids, brand chips brand_ids,
// attribute chips the new attribute_filters.
export function quickFiltersOf(data: any, max = 10): Array<Record<string, unknown>> {
  const rows = Array.isArray(data?.quick_filters) ? data.quick_filters : [];
  const out: Array<Record<string, unknown>> = [];
  for (const r of rows) {
    const label = faFold(r?.label);
    const name = str(r?.filter_name);
    const value = num(r?.filter_value, 0);
    if (!label || !name || !(value > 0)) continue;
    if (name === "color_palettes") {
      out.push({ label, use: { color_ids: [value] } });
    } else if (name === "brands") {
      out.push({ label, use: { brand_ids: [value] } });
    } else {
      const m = name.match(/^attribute_(\d+)$/);
      if (!m) continue;
      const attributeId = num(m[1], 0);
      if (!(attributeId > 0)) continue;
      out.push({
        label,
        attribute_id: attributeId,
        option_id: value,
        use: { attribute_filters: [{ attribute_id: attributeId, option_id: value }] },
      });
    }
    if (out.length >= max) break;
  }
  return out;
}

export function toCard(raw: any): Card {
  const price = priceOf(raw);
  const rating = stars(raw?.rating?.rate, raw?.rating?.count, MIN_RATING_COUNT);
  return {
    id: num(raw?.id, 0),
    title: faFold(raw?.title_fa),
    price_toman: price.selling,
    price_rial: price.sellingRial,
    price_before_toman: price.before,
    discount_percent: price.discount,
    rating_stars: rating.stars,
    rating_count: rating.count,
    ...(rating.lowSample ? { rating_low_sample: true as const } : {}),
    in_stock: str(raw?.status) === "marketable" && (price.selling ?? 0) > 0,
    seller: sellerOf(raw)?.name ?? null,
    badges: badgesOf(raw),
    url: productUrl(raw?.url?.uri, DK_SITE),
    image: imageUrl(raw?.images),
    // Only when the payload carries them: an ordinary search card has no
    // countdown, and two null fields on all 20 of them would be pure noise.
    ...(price.endsAt || price.endsInSeconds !== null
      ? { ends_at: price.endsAt, ends_in_seconds: price.endsInSeconds }
      : {}),
    ...(price.soldPercent !== null ? { sold_percent: price.soldPercent } : {}),
  };
}

// Sponsored rows (properties.is_ad) are mixed into discovery v2 listings and
// ignore the chosen ordering - a price-sorted page opens with high-priced ad
// cards. They are not organic results, so the list projection drops them
// instead of letting a "cheapest" answer start with the most expensive item.
export function isAdProduct(raw: any): boolean {
  return raw?.properties?.is_ad === true || raw?.is_ad === true;
}

export function cardsOf(list: unknown): Card[] {
  if (!Array.isArray(list)) return [];
  return list.filter((p) => p && typeof p === "object" && !isAdProduct(p)).map(toCard);
}


// Products carry 60-120 specs; a shopper compares a handful of them, so the
// caller can narrow by group (e.g. "باتری") and/or a keyword ("ظرفیت").
export function specsOf(
  raw: any,
  opts: { group?: string; keyword?: string; maxGroups?: number } = {}
): Array<{ group: string; attributes: Array<{ title: string; value: string }> }> {
  const groups: any[] = Array.isArray(raw?.specifications) ? raw.specifications : [];
  const wantGroup = faFold(opts.group ?? "").toLowerCase();
  const wantKeyword = faFold(opts.keyword ?? "").toLowerCase();
  const out: Array<{ group: string; attributes: Array<{ title: string; value: string }> }> = [];
  for (const g of groups) {
    const title = faFold(g?.title);
    if (wantGroup && !title.toLowerCase().includes(wantGroup)) continue;
    const attributes: Array<{ title: string; value: string }> = [];
    for (const a of g?.attributes ?? []) {
      const name = faFold(a?.title);
      const value = (Array.isArray(a?.values) ? a.values : [])
        .map((v: unknown) => str(v).trim())
        .filter(Boolean)
        .join("، ");
      if (!name || !value) continue;
      const hay = `${name} ${value}`.toLowerCase();
      if (wantKeyword && !hay.includes(wantKeyword)) continue;
      attributes.push({ title: name, value });
    }
    if (attributes.length) out.push({ group: title, attributes });
  }
  return opts.maxGroups ? out.slice(0, opts.maxGroups) : out;
}

// Photos a buyer attached. They arrive under files[] as {storage_ids, url[]},
// and the site shows them right on the review; the projection read neither the
// key nor the sibling media_comments block.
function photoUrlsOf(c: any): string[] {
  const out: string[] = [];
  for (const f of Array.isArray(c?.files) ? c.files : []) {
    for (const u of Array.isArray(f?.url) ? f.url : []) {
      if (typeof u === "string" && u.startsWith("http")) out.push(u);
    }
  }
  return [...new Set(out)].slice(0, 6);
}

export function commentsOf(list: unknown, limit: number) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, limit).map((c: any) => {
    const photos = photoUrlsOf(c);
    return {
      rate: num(c?.rate, 0) || null,
      // A review's title, pros and cons arrive as lists upstream, so all three
      // go through shortList - short() alone turned the pros and cons into null.
      title: shortList(c?.title, 90),
      body: short(c?.body, 400),
      buyer: c?.is_buyer === true,
      date: str(c?.relative_date || c?.created_at) || null,
      likes: num(c?.reactions?.likes, 0),
      // The site shows both counts on every review; only likes was read.
      dislikes: num(c?.reactions?.dislikes, 0),
      advantage: shortList(c?.advantages, 120),
      disadvantage: shortList(c?.disadvantages, 120),
      ...(photos.length ? { photos } : {}),
    };
  });
}

// Sort ids are stable but meaningless to read; agents get names instead.
const SORTS: Record<string, { id: number; label: string }> = {
  relevance: { id: 22, label: "مرتبط‌ترین" },
  popular: { id: 4, label: "پربازدیدترین" },
  newest: { id: 1, label: "جدیدترین" },
  best_selling: { id: 7, label: "پرفروشترین" },
  cheapest: { id: 20, label: "ارزان‌ترین" },
  expensive: { id: 21, label: "گران‌ترین" },
  fastest: { id: 25, label: "سریع‌ترین ارسال" },
  buyers_choice: { id: 27, label: "پیشنهاد خریداران" },
  featured: { id: 29, label: "منتخب" },
};

export function sortId(name: unknown): { id: number; label: string } | null {
  const key = str(name).trim().toLowerCase().replace(/[\s-]+/g, "_");
  // Own keys only: a lookup like "constructor" must not find Object.prototype.
  return Object.hasOwn(SORTS, key) ? SORTS[key] : null;
}

// The deals feed advertises all nine search orderings plus biggest-discount.
export const OFFER_SORTS: Record<string, { id: number; label: string }> = {
  ...SORTS,
  biggest_discount: { id: 26, label: "بیشترین تخفیف" },
};

export const OFFER_SORT_HELP = Object.entries(OFFER_SORTS)
  .map(([k, v]) => `${k} (${v.label})`)
  .join(", ");

// The sections the deals page renders. The main list is a paginated listing;
// every other section is a carousel requested with `carousel=<name>`.
export const OFFER_SECTIONS: Record<string, string | null> = {
  incredible: null,
  running_out: "running_out_incredible_products",
  lightening: "lightening_deal_products",
  fresh: "fresh_incredible_products",
  deal_of_the_day: "deal_of_the_day_products",
  teasing: "teasing_incredible_standalone",
  early_access: "digiplus_incredible_products",
};
export const OFFER_SECTION_HELP = Object.keys(OFFER_SECTIONS).join(", ");

export const SORT_HELP = Object.entries(SORTS)
  .map(([k, v]) => `${k} (${v.label})`)
  .join(", ");

export function pagerOf(data: any) {
  const p = data?.pager ?? {};
  return {
    page: num(p?.current_page, 1),
    total_pages: num(p?.total_pages, 1),
    total_items: num(p?.total_items, 0),
    // `total_slots` sits on the same pager object and says how many product
    // slots the page actually holds - on a category page it was 24 while the
    // projection returned 20 cards, i.e. slots the response had no widgets for.
    // Conditional: search and offers send no such key, and the pager shape is
    // deepEqual-asserted in tests/projection.test.mjs.
    ...(p?.total_slots === undefined ? {} : { total_slots: num(p.total_slots, 0) }),
  };
}

// "Nothing found" is a successful call with an empty list and a next step -
// never a bare upstream error, which teaches the agent nothing.
export function empty(message: string, suggestion?: string, extra: Record<string, unknown> = {}) {
  return {
    items: [],
    returned: 0,
    message,
    ...(suggestion ? { suggestion } : {}),
    ...extra,
    attribution: ATTRIBUTION,
  };
}

// ------------------------------------------------------- cached endpoints

export interface SearchOpts {
  query?: string;
  categoryId?: number;
  sort?: number;
  page?: number;
  brandIds?: number[];
  colorIds?: number[];
  sellerType?: string;
  readyToShip?: boolean;
  shipBySeller?: boolean;
  fastDelivery?: boolean;
  offlineStock?: boolean;
  /** One attribute facet narrowing per entry, upstream `attribute_<id>=<option>`.
   *  Verified live 2026-11-13: 873 -> 852 for one chip, two chips of one group OR. */
  attributeFilters?: { attributeId: number; optionId: number }[];
  /** Upstream `nearby_seller_shipment` - the site's تحویل ۳ ساعته (873 -> 819). */
  sameDayDelivery?: boolean;
  /** Upstream `has_jet_delivery` - the site's تحویل سریع فردا (873 -> 751). */
  nextDayDelivery?: boolean;
  minPriceToman?: number;
  maxPriceToman?: number;
}

// The filter half of a list request - everything except the query and the
// category scope - shared by search, category browsing and tag shelves. Every
// key here is read from the live endpoints' own filters nodes and re-checked
// against discovery v2 search, category-container and the tag listing; each
// price bound and each delivery switch narrows results on its own.
function filterParams(opts: SearchOpts): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  if (opts.sort) params.sort = opts.sort;
  if (opts.page && opts.page > 1) params.page = opts.page;
  if (opts.readyToShip) params.has_ready_to_shipment = 1;
  if (opts.shipBySeller) params.has_ship_by_seller = 1;
  if (opts.fastDelivery) params.has_jet_shipment_by_seller_or_digikala = 1;
  if (opts.offlineStock) params.has_offline_shop_stock = 1;
  // The two delivery toggles of the site's "تحویل سریع" box (2026-11-13).
  // A third option, jet_sbs_city_ids, is city-scoped and answers nothing as a
  // plain flag - it stays unexposed.
  if (opts.sameDayDelivery) params.nearby_seller_shipment = 1;
  if (opts.nextDayDelivery) params.has_jet_delivery = 1;
  if (opts.sellerType) params["seller_types[0]"] = opts.sellerType;
  // Attribute narrows: two chips of one group OR together, which upstream
  // expects as one repeated attribute_<id> key per option. Grouping before
  // assigning is what makes a plain object carry both values (buildUrl appends
  // array values); the old loop overwrote the first option with the second.
  const attrGroups = new Map<number, number[]>();
  for (const f of (opts.attributeFilters ?? []).slice(0, 6)) {
    if (!(f.attributeId > 0 && f.optionId > 0)) continue;
    const values = attrGroups.get(f.attributeId) ?? [];
    if (!values.includes(f.optionId)) values.push(f.optionId);
    attrGroups.set(f.attributeId, values);
  }
  for (const [id, values] of attrGroups) {
    params[`attribute_${id}`] = values.length === 1 ? values[0] : values;
  }
  (opts.brandIds ?? []).forEach((id, i) => (params[`brands[${i}]`] = id));
  (opts.colorIds ?? []).forEach((id, i) => (params[`color_palettes[${i}]`] = id));
  // price[min] / price[max] in RIALS (the underscore spellings are ignored).
  // Checked live on 2026-12-18 against discovery v2 search, category-container
  // and the amazing deals list: each bound is honoured on its own and as a pair.
  if (opts.minPriceToman != null) {
    params["price[min]"] = Math.round(opts.minPriceToman * RIAL_PER_TOMAN);
  }
  if (opts.maxPriceToman != null) {
    params["price[max]"] = Math.round(opts.maxPriceToman * RIAL_PER_TOMAN);
  }
  return params;
}

// The widget-shaped list endpoints (discovery v2 search, category-container,
// amazing deals) put the listing one level deeper: data.widgets[] holds a
// vertical_product_listing widget whose data carries pager, filters and the
// product rows as inner widgets of type "product". These helpers flatten that
// back to the shapes the rest of the projection already understands.
export function productListingFromWidgets(widgets: unknown): any | null {
  if (!Array.isArray(widgets)) return null;
  const listing = widgets.find((w: any) => w?.type === "vertical_product_listing" && w?.data);
  if (listing) return listing.data;
  const fallback = widgets.find((w: any) => w?.data && w.data.pager && Array.isArray(w.data.widgets));
  return fallback ? fallback.data : null;
}

export function listingProductsOf(listing: any): any[] {
  return (Array.isArray(listing?.widgets) ? listing.widgets : [])
    .filter((w: any) => w?.type === "product" && w?.data)
    .map((w: any) => w.data);
}

// Landing/parent category pages have no product listing; they carry one or
// more child_categories widgets whose rows are {id, name, image, url}. The
// url is already absolute on this endpoint, but productUrl accepts both.
export function categoryChildrenFromWidgets(widgets: unknown): Array<{
  id: number;
  title: string;
  url: string | null;
  image: string | null;
}> {
  const out: Array<{ id: number; title: string; url: string | null; image: string | null }> = [];
  const seen = new Set<number>();
  for (const w of Array.isArray(widgets) ? widgets : []) {
    if ((w as any)?.type !== "child_categories") continue;
    const cats = (w as any)?.data?.categories;
    for (const c of Array.isArray(cats) ? cats : []) {
      const id = num(c?.id, 0);
      const title = faFold(c?.name) || faFold(c?.title);
      if (!(id > 0) || !title || seen.has(id)) continue;
      seen.add(id);
      const rawUrl = typeof c?.url === "string" ? c.url : c?.url?.url ?? c?.url?.uri;
      out.push({ id, title, url: productUrl(rawUrl, DK_SITE), image: str(c?.image) || null });
    }
  }
  return out;
}

// Discovery v2 search wraps the same fields the v1 search returned flat
// (`products`, `pager`, `filters`...) in that widget envelope. Unwrap it to
// `{ data: { ...listing, products } }` so every caller keeps reading one shape
// and a flat payload still passes through untouched.
export function normalizeSearchPayload(payload: any): any {
  const data = payload?.data;
  if (!data || !Array.isArray(data.widgets)) return payload;
  const listing = productListingFromWidgets(data.widgets);
  if (!listing) return payload;
  return { ...payload, data: { ...data, ...listing, products: listingProductsOf(listing) } };
}

export function searchPage(opts: SearchOpts): Promise<any> {
  if (!opts.query && !opts.categoryId) {
    throw new UpstreamError(
      'A search needs a "query", a "category_id", or both. Use digikala_suggest first if you only have a vague idea.',
      "usage"
    );
  }
  const params: Record<string, unknown> = { columns_per_page: 2 };
  if (opts.query) params.q = opts.query;
  // categories[0], not category_id: verified live, a bare category_id is
  // ignored outright - even a nonsense one returns the whole catalogue.
  if (opts.categoryId) params["categories[0]"] = opts.categoryId;
  Object.assign(params, filterParams(opts));

  // Discovery search v2 is what Digikala's own search page calls; v1 still
  // answers (the site's fallback) but returns the older 20-row flat shape.
  const key = `search:${JSON.stringify(params)}`;
  return cached(key, TTL.search, async () =>
    normalizeSearchPayload(await dkJson("/discovery/api/v2/search", params, TTL.search))
  );
}

export function productRaw(id: number): Promise<any> {
  // The old /v2/product/{id}/ now answers 403 HTML from Digikala; the product
  // page moved to the product/v1 namespace on 2026-12 and returns the same
  // { data: { product } } shape.
  return cached(`product:${id}`, TTL.product, () => dkJson(`/product/v1/products/${id}/`, {}, TTL.product));
}

export function categoryRaw(id: number, opts: SearchOpts = {}): Promise<any> {
  // The category page now lives at category-container/{id} (numeric id or
  // English slug) and answers with the same widget envelope as search v2: a
  // leaf category returns one vertical_product_listing widget, a landing
  // category returns child_categories and other widgets instead.
  const params = { columns_per_page: 2, ...filterParams(opts) };
  const key = `category:${id}:${JSON.stringify(params)}`;
  return cached(key, TTL.category, () =>
    dkJson(`/discovery/api/v1/category-container/${id}`, params, TTL.category)
  );
}

export function commentsRaw(id: number, opts: { sort?: string; page?: number } = {}): Promise<any> {
  const params: Record<string, unknown> = {};
  if (opts.sort) params.sort = opts.sort;
  if (opts.page && opts.page > 1) params.page = opts.page;
  const key = `comments:${id}:${JSON.stringify(params)}`;
  return cached(key, TTL.comments, () => dkJson(`/v1/product/${id}/comments/`, params, TTL.comments));
}

export function questionsRaw(id: number, opts: { page?: number } = {}): Promise<any> {
  const params: Record<string, unknown> = {};
  if (opts.page && opts.page > 1) params.page = opts.page;
  const key = `questions:${id}:${JSON.stringify(params)}`;
  return cached(key, TTL.comments, () => dkJson(`/v1/product/${id}/questions/`, params, TTL.comments));
}

export function similarRaw(id: number): Promise<any> {
  return cached(`similar:${id}`, TTL.search, () => dkJson(`/v1/product/${id}/recommendation/`, {}, TTL.search));
}

// The deals feed moved to the amazing API on 2026-12 (the old
// /v1/incredible-offers/ now answers {"data":[]}). Its main list is a
// paginated widget listing at /amazing/v1/page/0; the page's other sections
// are carousels on the same path (`carousel=<name>`) and the category tabs
// come from /amazing/v1/categories. Every filter key below is read from the
// listing's own filters node and was checked against the live endpoint.
export interface OfferOpts {
  page?: number;
  sort?: number;
  categoryId?: number;
  brandIds?: number[];
  colorIds?: number[];
  sellerType?: string;
  readyToShip?: boolean;
  shipBySeller?: boolean;
  offlineStock?: boolean;
  onlyFresh?: boolean;
  sameDayDelivery?: boolean;
  nextDayDelivery?: boolean;
  minPriceToman?: number;
  maxPriceToman?: number;
}

function offerFilterParams(opts: OfferOpts): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  if (opts.sort) params.sort = opts.sort;
  if (opts.page && opts.page > 1) params.page = opts.page;
  if (opts.categoryId) params.category_ids = opts.categoryId;
  if (opts.readyToShip) params.has_ready_to_shipment = 1;
  if (opts.shipBySeller) params.has_ship_by_seller = 1;
  if (opts.offlineStock) params.has_offline_shop_stock = 1;
  if (opts.onlyFresh) params.only_fresh = 1;
  if (opts.sameDayDelivery) params.nearby_seller_shipment = 1;
  if (opts.nextDayDelivery) params.has_jet_delivery = 1;
  if (opts.sellerType) params["seller_types[0]"] = opts.sellerType;
  (opts.brandIds ?? []).forEach((id, i) => (params[`brands[${i}]`] = id));
  (opts.colorIds ?? []).forEach((id, i) => (params[`color_palettes[${i}]`] = id));
  if (opts.minPriceToman != null) {
    params["price[min]"] = Math.round(opts.minPriceToman * RIAL_PER_TOMAN);
  }
  if (opts.maxPriceToman != null) {
    params["price[max]"] = Math.round(opts.maxPriceToman * RIAL_PER_TOMAN);
  }
  return params;
}

export function amazingListingRaw(opts: OfferOpts = {}): Promise<any> {
  const params = { no_widgets: 1, ...offerFilterParams(opts) };
  const key = `amazing:list:${JSON.stringify(params)}`;
  return cached(key, TTL.offers, () => dkJson("/amazing/v1/page/0", params, TTL.offers));
}

export function amazingSectionRaw(carousel: string): Promise<any> {
  return cached(`amazing:section:${carousel}`, TTL.offers, () =>
    dkJson("/amazing/v1/page/0", { carousel }, TTL.offers)
  );
}

export function amazingCategoriesRaw(): Promise<any> {
  return cached("amazing:categories", TTL.category, () =>
    dkJson("/amazing/v1/categories", {}, TTL.category)
  );
}

// The main deals listing hides its rows inside data.widgets[0].data.widgets.
export function amazingListingOf(payload: any): any | null {
  const widgets = payload?.data?.widgets;
  if (!Array.isArray(widgets)) return null;
  const listing = widgets.find((w: any) => w?.type === "vertical_product_listing" && w?.data)?.data;
  if (!listing) return null;
  return { ...listing, products: listingProductsOf(listing) };
}

// A section carousel: data.data = { title, products } (an empty object when
// the section is not running right now).
export function amazingCarouselOf(payload: any): { title: string | null; products: any[] } {
  const d = payload?.data?.data;
  if (!d || typeof d !== "object") return { title: null, products: [] };
  return {
    title: faFold(d.title) || null,
    products: Array.isArray(d.products) ? d.products : [],
  };
}

const httpImage = (u: unknown): string | null =>
  typeof u === "string" && /^https?:\/\//.test(u) ? u : null;

// Amazing product widgets carry the same facts under different keys than a
// search row: price{...} instead of default_variant.price, an image string
// instead of images.main.url, main_badges/sub_badges and no seller block.
// Project them to the same compact Card so every list tool returns one shape.
export function toOfferCard(raw: any): Card {
  const p = raw?.price ?? {};
  const selling = toToman(p?.selling_price);
  const before = toToman(p?.rrp_price);
  const rating = stars(raw?.rating?.rate, raw?.rating?.count, MIN_RATING_COUNT);
  const timer = num(p?.discount_timer, 0);
  const sold = num(p?.sold_percentage, -1);
  const badgeTitles = [
    ...(Array.isArray(raw?.main_badges) ? raw.main_badges : []),
    ...(Array.isArray(raw?.sub_badges) ? raw.sub_badges : []),
  ]
    .map((b: any) => short(str(b?.title), 60))
    .filter((t: string | null): t is string => !!t);
  const badges = [
    ...new Set([...(p?.is_incredible === true ? ["شگفت‌انگیز"] : []), ...badgeTitles]),
  ];
  const mediaImage = (Array.isArray(raw?.media) ? raw.media : [])
    .map((m: any) => httpImage(m?.src))
    .find(Boolean) ?? null;
  const imageRaw = typeof raw?.image === "string" ? raw.image : Array.isArray(raw?.image) ? raw.image[0] : null;
  return {
    id: num(raw?.id, 0),
    title: faFold(raw?.title_fa || raw?.title),
    price_toman: selling,
    price_rial: toRial(p?.selling_price),
    price_before_toman: before && selling && before > selling ? before : null,
    discount_percent: num(p?.discount_percent, 0),
    rating_stars: rating.stars,
    rating_count: rating.count,
    ...(rating.lowSample ? { rating_low_sample: true as const } : {}),
    in_stock:
      str(raw?.status) === "marketable" && (selling ?? 0) > 0 && raw?.show_add_to_cart !== false,
    seller: null,
    badges,
    url: productUrl(raw?.url?.uri, DK_SITE),
    image: httpImage(imageRaw) ?? mediaImage,
    ...(timer > 0 ? { ends_in_seconds: timer } : {}),
    ...(sold >= 0 ? { sold_percent: sold } : {}),
  };
}

export function offerCardsOf(list: unknown): Card[] {
  if (!Array.isArray(list)) return [];
  return list.filter((p) => p && typeof p === "object" && !isAdProduct(p)).map(toOfferCard);
}

export function priceChartRaw(id: number): Promise<any> {
  return cached(`price-chart:${id}`, TTL.product, () => dkJson(`/v1/product/${id}/price-chart/`, {}, TTL.product));
}

export function bestSellingRaw(): Promise<any> {
  return cached("best-selling", TTL.category, () => dkJson("/v1/best-selling/", {}, TTL.category));
}

// Brand name lookup now reads the brands facet of a search for that name:
// Digikala removed its whole-catalogue /v1/brands/ endpoint and the all-brands
// page on 2026-12, but the search filters still carry id, code, titles and brand
// page URL for every brand of the query. Exact titles rank before prefixes,
// which rank before mid-string hits.
export interface BrandHit {
  id: number;
  code: string | null;
  title_fa: string;
  title_en: string | null;
  premium: boolean;
  url: string | null;
  match_count: number | null;
}

export function brandMatches(options: unknown, query: string, limit = 30): BrandHit[] {
  const list = Array.isArray(options) ? options : [];
  const want = faFold(query).toLowerCase().trim();
  if (!want) return [];
  const out: (BrandHit & { hit: number })[] = [];
  for (const b of list as any[]) {
    const foldedFa = faFold(str(b?.title_fa) || str(b?.title)).toLowerCase();
    const foldedEn = str(b?.title_en).toLowerCase();
    if (!foldedFa && !foldedEn) continue;
    if (!foldedFa.includes(want) && !foldedEn.includes(want)) continue;
    const hit =
      foldedFa === want || foldedEn === want
        ? 0
        : foldedFa.startsWith(want) || foldedEn.startsWith(want)
          ? 1
          : 2;
    const id = num(b?.id, 0);
    if (!(id > 0)) continue;
    const rawCount = b?.product_count ?? b?.products_count ?? b?.count;
    const count = rawCount === undefined || rawCount === null ? -1 : num(rawCount, -1);
    out.push({
      id,
      code: str(b?.code) || null,
      title_fa: faFold(str(b?.title_fa) || str(b?.title)),
      title_en: str(b?.title_en) || null,
      premium: b?.is_premium === true,
      url: productUrl(b?.url?.uri, DK_SITE),
      match_count: count >= 0 ? count : null,
      hit,
    });
  }
  return out
    .sort((a, b) => a.hit - b.hit || a.id - b.id)
    .slice(0, limit)
    .map(({ hit: _hit, ...b }) => b);
}

// Tag pages live at /discovery/api/v1/product-tags/{code}/products and return
// the flat listing shape (products, pager, filters, sort_options, tag,
// breadcrumb). Digikala removed the tag index (/v1/tags/ and the /tags/ page)
// in 2026-12, so browsing works by code only. TTL is the category one (30min):
// these shelves move slowly.
export function tagPageRaw(code: string, opts: SearchOpts = {}): Promise<any> {
  const params = filterParams(opts);
  const key = `tag:${code}:${JSON.stringify(params)}`;
  return cached(key, TTL.category, () =>
    dkJson(`/discovery/api/v1/product-tags/${encodeURIComponent(code)}/products`, params, TTL.category)
  );
}

export function suggestRaw(query: string): Promise<any> {
  // /v1/autocomplete/ died with the search move (2026-11-13); the same
  // categories / auto_complete / trends payload is served at the discovery
  // path now.
  return cached(`suggest:${faFold(query)}`, TTL.autocomplete, () =>
    dkJson("/discovery/api/v1/autocomplete", { q: query }, TTL.autocomplete)
  );
}