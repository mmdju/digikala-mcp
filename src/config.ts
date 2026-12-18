// Endpoints, pacing and cache lifetimes. Everything here was verified
// against the live API with scripts/probe-api.mjs.

import { HOUR, MIN } from "./cache.js";

export const PORT = 3000;

export const DK_API = "https://api.digikala.com";
export const DK_SITE = "https://www.digikala.com";

// A real Chrome UA. The edge is measurably friendlier to browser-shaped
// requests than to a bare node-fetch one.
export const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

// Cap for inbound MCP-over-HTTP bodies (B1). 1MB is ~60x a normal
// tools/call payload; anything bigger is a mistake or an attack.
export const MAX_BODY_BYTES = 1_000_000;

// Digikala's CDN does not answer bursts with HTTP 429. It answers with a
// 307 back to the same URL plus Set-Cookie: digicdn_cookie=... - a cookie
// challenge, not a redirect (the body is literally an empty HTML page).
// http.ts solves that challenge; this gap just keeps us from inviting one.
export const MIN_GAP_MS = 500;
export const MAX_RETRIES = 3;
export const RETRY_DELAY_MS = 2000;

// Blocked-class failures (cookie challenge, 429, HTML bot pages) get a time
// budget of their own, not an attempt count. Measured live 2026-09-30: a
// block lasts about 15-30 seconds from the burst that invites it, so the whole
// budget is spent waiting inside one tool call - the caller sees nothing until
// there is data or the window runs out. 20s is the middle: it gives up 5s
// earlier than the original 25 while still covering most of that window.
// BLOCKED_RETRY_AFTER_MS is the honest wait to hand a caller whose budget ran
// out anyway.
export const UPSTREAM_BUDGET_MS = 20_000;
export const BLOCKED_RETRY_AFTER_MS = 15_000;
export const MAX_BLOCKED_BACKOFF_MS = 8_000;

// The global gate (gate.ts): one Durable Object instance every isolate in
// every data centre passes through before it calls Digikala. A per-isolate
// limit cannot see the other isolates, and that is exactly the failure that
// was measured on 2026-09-30: two parallel calls are fine, six trip the CDN's
// challenge - so the cap, the gap and the cooldown are one global number now.
export const GATE_NAME = "digikala-global";
export const GATE_MIN_GAP_MS = 500;
export const GATE_MAX_INFLIGHT = 2;
// After a block the gate makes the whole service wait before the next call.
// A second block in a row means the first pause was not enough: 10s, then 20s,
// then 30s for as long as they keep coming.
export const GATE_COOLDOWN_MS = [10_000, 20_000, 30_000];
// A gate that does not answer this fast is treated as absent (fail-open) -
// a gate must never be able to hold a tool call open.
export const GATE_RPC_TIMEOUT_MS = 1_000;

// A slot handed out by the gate is given back either by /done or, if that call
// never arrives (a lost or hanging Durable Object RPC), by this deadline. One
// attempt holds a slot for at most two sequential fetches of FETCH_TIMEOUT_MS;
// the slack covers the cookie read and the body parse on top. Without it a
// single lost /done left a slot busy forever and the second one did the same -
// fail-open in the comments, fail-closed in production.
export const GATE_SLOT_TTL_MS = 40_000;

// One upstream request may hang at most this long. A dead connection must
// not hold a tool call open until the platform's own timeout kicks in -
// a network error that retried 3x beats an hour of silence.
export const FETCH_TIMEOUT_MS = 15_000;

// Prices in the API are Rials; Iranians quote Tomans (1 Toman = 10 Rials).
export const RIAL_PER_TOMAN = 10;

// Ratings arrive as a 0-100 score. Below this many reviews a score is
// noise, so we report null instead of a confident-looking star value.
export const MIN_RATING_COUNT = 10;

export const TTL = {
  autocomplete: 6 * HOUR, // suggestions barely move
  search: 10 * MIN, // prices move, result sets do not
  category: 30 * MIN,
  product: 30 * MIN,
  comments: 6 * HOUR,
  offers: 5 * MIN, // discount windows are the volatile part
};

export const ATTRIBUTION =
  "Data comes from Digikala's public web API. Prices, stock and discounts change " +
  "constantly - always confirm on digikala.com before buying. This server is not " +
  "affiliated with or endorsed by Digikala.";

export const BLOCKED_MSG =
  "Digikala is temporarily not serving data (rate-limited on their side). " +
  "Retry the same call in about 15-30 seconds. The failure was recorded for " +
  "the service owner - no need to report it.";

// A caller the gate could not fit in before its budget ran out. Kept apart
// from BLOCKED_MSG on purpose: this request never reached Digikala, it is the
// queue handing the caller back, and the log says "wait" instead of "blocked"
// so the block count stays a count of real blocks.
export const gateWaitMsg = (retrySeconds: number) =>
  "Digikala is temporarily limiting how fast we may call it, so this request " +
  `could not get its turn in time. Retry the same call in about ${retrySeconds} seconds.`;

