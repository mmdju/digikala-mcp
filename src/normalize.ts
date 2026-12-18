// Pure helpers: Digikala-shaped numbers and the coercions the projection
// layer needs. Persian/Arabic folding itself is imported from fa-text-utils.
import { ZWNJ, faFold, faSearchVariants } from "fa-text-utils";
//
// Why folding matters: Iranian keyboards produce both the Arabic yeh/kaf
// (ي U+064A, ك U+0643) and the Persian ones (ی U+06CC, ک U+06A9), plus
// Arabic-Indic digits. Two spellings of one word are two different queries
// upstream, and titles that look identical to a human compare as different
// strings to code.

// Re-exported so the rest of the server can keep importing them from here.
export { ZWNJ, faFold, faSearchVariants };

export function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

export function num(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : parseFloat(str(v));
  return Number.isFinite(n) ? n : fallback;
}

export function short(s: unknown, n = 220): string | null {
  const t = str(s).replace(/\s+/g, " ").trim();
  if (!t) return null;
  return t.length > n ? t.slice(0, n - 1) + "..." : t;
}

// Digikala sends a review's pros and cons as a LIST of short strings, not as
// one block of text (verified live 2026-09-24). short() only accepts strings,
// so it turned every one of them into null and the review looked bare. Kept
// separate from short() so string-only callers keep their exact shape.
export function shortList(v: unknown, n = 220, sep = "، "): string | null {
  if (Array.isArray(v)) {
    const parts = v.map((x) => short(x, n)).filter(Boolean);
    return parts.length ? parts.join(sep) : null;
  }
  return short(v, n);
}

export function stripHtml(s: unknown, n = 220): string | null {
  const t = str(s)
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  return short(t, n);
}

export function clampLimit(v: unknown, def = 10, max = 30): number {
  return Math.min(Math.max(Math.floor(num(v, def)) || def, 1), max);
}

export function clampPage(v: unknown, max = 50): number {
  return Math.min(Math.max(Math.floor(num(v, 1)) || 1, 1), max);
}

// Clamp used to correct silently: an agent asking for page 999 got page 50
// back with no hint, and could quote the wrong page as fact. Tool responses
// spread this next to the pager so the correction travels with the answer.
export function pageClampNote(v: unknown, max = 50): Record<string, unknown> {
  const requested = Math.floor(num(v, 1)) || 1;
  if (requested <= max) return {};
  return {
    page_clamped: true,
    page_requested: requested,
    page_note: `Digikala serves up to ${max} pages for this endpoint; page ${requested} was clamped to ${max}.`,
  };
}

// Digikala reports ratings as a 0-100 score with a review count.
//
// The score is now reported whatever the count, because the site does: a
// product with three reviews shows "4.7 (3)" there while this returned null,
// so a whole class of products came back unrated for no gain the caller could
// act on. What the sample size buys is `lowSample` - below minCount the score
// is thin, and min_rating still refuses to treat a two-vote 5.0 as a
// recommendation. The number travels; the doubt travels with it.
export function stars(rate: unknown, count: unknown, minCount: number): {
  stars: number | null;
  count: number;
  lowSample: boolean;
} {
  const n = Math.max(0, Math.round(num(count, 0)));
  const r = num(rate, 0);
  const lowSample = n < minCount;
  if (n === 0 || r <= 0) return { stars: null, count: n, lowSample };
  return { stars: Math.round((r / 20) * 10) / 10, count: n, lowSample };
}

// Absolute product URL. The API returns url.uri as a site-relative path.
export function productUrl(uri: unknown, site: string): string | null {
  const u = str(uri);
  if (!u) return null;
  return u.startsWith("http") ? u : `${site}${u}`;
}

// First usable image from a Digikala images block (main.url / main.webp_url).
// Only http(s) addresses are handed on; a javascript: or data: string is not
// a picture and must not reach a client that would open it.
export function imageUrl(images: unknown): string | null {
  const main = (images as any)?.main;
  for (const key of ["url", "webp_url"]) {
    const list = main?.[key];
    if (Array.isArray(list) && typeof list[0] === "string" && /^https?:\/\//.test(list[0])) return list[0];
  }
  return null;
}