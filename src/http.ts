// One polite HTTP entry point for the whole server.
//
// The thing that shapes this file: Digikala's CDN does not throttle with
// HTTP 429. When it wants you to prove you are a normal client it answers
// 307, pointing at the exact same URL, with Set-Cookie: digicdn_cookie=...
// and an empty HTML body. A cookie-less client (undici included) follows
// the redirect into itself and dies with "redirect count exceeded".
//
// So: keep the cookie, resend once, and cache it for later requests.

import {
  BLOCKED_MSG,
  BLOCKED_RETRY_AFTER_MS,
  DK_API,
  FETCH_TIMEOUT_MS,
  GATE_MIN_GAP_MS,
  MAX_BLOCKED_BACKOFF_MS,
  MAX_RETRIES,
  MIN_GAP_MS,
  RETRY_DELAY_MS,
  UPSTREAM_BUDGET_MS,
  UA,
  gateWaitMsg,
} from "./config.js";
import type { Gate, GateDecision, GateOutcome } from "./gate.js";

// Tests stub fetch with fake HTML-block pages; waiting 2s x N retries per
// test would make the suite take 20s+. Tests set this to a few ms.
// (A setter because ESM live bindings are read-only to importers.)
let testRetryDelay: number | null = null;
export function setRetryDelayForTests(ms: number | null): void {
  testRetryDelay = ms;
}
const retryDelay = (attempt: number) =>
  testRetryDelay ?? RETRY_DELAY_MS * (attempt + 1);

// Blocked-class failures get an exponential backoff with jitter: the CDN's
// challenge window usually outlives a linear retry budget, and jitter keeps
// several isolates from retrying in lockstep and re-forming a burst.
const blockedBackoff = (attempt: number) =>
  testRetryDelay ??
  Math.min(
    MAX_BLOCKED_BACKOFF_MS,
    Math.round(RETRY_DELAY_MS * 2 ** attempt * (0.5 + Math.random()))
  );

// Blocked-class failures are bounded by wall-clock time, not by an attempt
// count: a live block lasts 15-30s, so a couple of retries quit on the CDN
// while it is still refusing. Tests shrink the window the same way they shrink
// the sleeps above.
let testBlockedBudgetMs: number | null = null;
export function setBlockedBudgetForTests(ms: number | null): void {
  testBlockedBudgetMs = ms;
}
const blockedBudget = () => testBlockedBudgetMs ?? UPSTREAM_BUDGET_MS;
// How to say it. Sub-second budgets are normal - the tests run the whole thing
// in 80ms - and rounding those to "0s" makes the one message a caller reads on
// a slow call say nothing at all.
const budgetLabel = () => {
  const ms = Math.round(blockedBudget());
  return ms < 1000 ? `${ms}ms` : `${Math.round(ms / 1000)}s`;
};

// Waits out one retry gap, but never past the end of the call's budget: the
// budget is what the caller was promised, so no wait may overshoot it. False
// means the budget is spent and the caller is done.
async function waitWithin(ms: number, budgetEndsAt: number): Promise<boolean> {
  const left = budgetEndsAt - Date.now();
  if (left <= 0) return false;
  await sleep(Math.min(ms, left));
  return true;
}

// Tests also shrink the pacing gap (real MIN_GAP_MS would make a blocked
// retry loop take seconds even with 5ms backoff sleeps).
let testGapMs: number | null = null;
export function setPaceForTests(ms: number | null): void {
  testGapMs = ms;
}

export class UpstreamError extends Error {
  // "wait" is the gate's own refusal: the request never reached Digikala, so
  // the log keeps it apart from a block we actually saw.
  kind: "blocked" | "http" | "network" | "usage" | "wait";
  status?: number;
  retryAfterMs?: number;
  constructor(
    message: string,
    kind: UpstreamError["kind"],
    opts?: { status?: number; retryAfterMs?: number }
  ) {
    super(message);
    this.kind = kind;
    if (opts?.status !== undefined) this.status = opts.status;
    if (opts?.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Serialized pacing: every call waits its turn and then holds the slot, so
// parallel tool calls cannot produce a burst even if the agent fires many.
//
// The wait is drawn from the caller's own budget. It used to sleep whatever the
// gap demanded and then start one more fetch, so a call promised 20s could run
// about 16s longer than that (two sleeps plus a 15s timeout after the last
// check). False means the budget ran out while waiting: no request goes out.
//
// A slot is only kept when the wait it was bought for actually happened. The
// cursor used to advance even on the bail-out path, so every failed attempt left
// the next caller that much further behind - a shared cursor that only ever
// moves forward is how a 50ms test budget ends up starving a happy-path call.
let nextSlot = 0;
async function pace(budgetEndsAt?: number): Promise<boolean> {
  const now = Date.now();
  const gap = testGapMs ?? MIN_GAP_MS;
  const wait = Math.max(0, nextSlot - now);
  if (budgetEndsAt !== undefined && budgetEndsAt - now <= 0) return false;
  // Remember the reservation we are about to replace: a caller that gives up
  // must restore that exact value, not rewind to "now" (which could erase a
  // gap another caller is still owed).
  const reservedBefore = nextSlot;
  nextSlot = Math.max(now, nextSlot) + gap;
  if (wait > 0) await sleep(budgetEndsAt === undefined ? wait : Math.min(wait, budgetEndsAt - now));
  if (budgetEndsAt === undefined) return true;
  if (Date.now() >= budgetEndsAt) {
    nextSlot = reservedBefore;
    return false;
  }
  return true;
}

// --------------------------------------------------------------- global gate
//
// worker.ts injects a factory, not a ready-made gate, and Node runs and tests
// simply inject none. The factory matters: a Durable Object stub is an I/O
// object belonging to the request that created it, so one stored in module
// state gets used by the next request, and workerd refuses that outright -
// "Cannot perform I/O on behalf of a different request" (measured locally,
// 2026-09-30: four parallel tool calls, three failed gate calls, every one of
// them failing open, i.e. a gate that silently did nothing). Building the stub
// inside the request that will use it is what keeps the line real.
//
// While a gate is answering it also owns pacing - the gap and the cap are one
// service-wide number there, and stacking the per-isolate gap on top of it
// would only add delay.
let gateSource: (() => Gate) | null = null;
export function setGateSource(source: (() => Gate) | null): void {
  gateSource = source;
}

function gateRefusedError(waitMs: number | undefined): UpstreamError {
  const retrySeconds = Math.max(1, Math.round((waitMs ?? BLOCKED_RETRY_AFTER_MS) / 1000));
  return new UpstreamError(gateWaitMsg(retrySeconds), "wait", { retryAfterMs: retrySeconds * 1000 });
}

type Turn =
  | { kind: "holding" } // a slot on the global line is ours until releaseGate
  | { kind: "unpaced" } // the gate could not answer: go ahead, locally paced
  | { kind: "refused"; error: UpstreamError }; // the budget ended while queued

// Asks the gate for a turn and waits out its refusals, drawing the patience
// from the call's own budget: queueing may not push a caller past the delay the
// rest of the call already promised.
async function takeTurn(gate: Gate, budgetEndsAt: number): Promise<Turn> {
  for (;;) {
    let decision: GateDecision;
    try {
      decision = await gate.acquire();
    } catch (err) {
      // makeGate fails open by itself; a gate we cannot even ask is one we go
      // without - the local gap is what keeps us polite then.
      console.warn("gate acquire threw - going ahead locally paced:", errText(err));
      return { kind: "unpaced" };
    }
    if (decision.allow) return decision.degraded ? { kind: "unpaced" } : { kind: "holding" };
    const left = budgetEndsAt - Date.now();
    if (left <= 0) return { kind: "refused", error: gateRefusedError(decision.waitMs) };
    // A little jitter, so everyone woken by the same cooldown does not ask the
    // gate again in the same millisecond.
    await sleep(Math.min((decision.waitMs ?? GATE_MIN_GAP_MS) + Math.random() * 100, left));
  }
}

// Gives the slot back. A gate that cannot take the answer must not break a call
// that already succeeded - it only costs throughput.
async function releaseGate(gate: Gate, outcome: GateOutcome): Promise<void> {
  try {
    await gate.done(outcome);
  } catch (err) {
    console.warn("gate done threw:", errText(err));
  }
}

// ------------------------------------------------------------- cookie store
//
// The challenge cookie must outlive a single isolate: on Workers, worker.ts
// injects a Cache-API-backed store, so one isolate solving the challenge spares
// every later isolate in the same data centre. Node and tests fall back to plain
// module state.
export interface CookieStore {
  get(): Promise<string | null>;
  set(value: string): Promise<void>;
  clear(): Promise<void>;
}

let memoryCookie: string | null = null;
let cookieStore: CookieStore | null = null;

export function setCookieStore(store: CookieStore | null): void {
  cookieStore = store;
}

// The store is a cache, so a store that cannot be written is not an error: this
// isolate keeps its own copy of the cookie and the worst case is one more
// challenge round-trip. It used to be a hard failure, which turned an exhausted
// store - Workers KV allows 1,000 writes per day on the free plan - into "every
// tool call fails until midnight" (live, 2026-09-20). Failures are logged for the
// operator and swallowed for the caller.
async function getCookie(): Promise<string | null> {
  if (cookieStore) {
    try {
      const stored = await cookieStore.get();
      if (stored) return stored;
    } catch (err) {
      console.warn("cookie store read failed:", errText(err));
    }
  }
  return memoryCookie;
}

async function saveCookie(value: string): Promise<void> {
  memoryCookie = value; // warm local copy even when the store is slow
  if (!cookieStore) return;
  try {
    await cookieStore.set(value);
  } catch (err) {
    console.warn("cookie store write failed - the challenge will be solved again:", errText(err));
  }
}

async function dropCookie(): Promise<void> {
  memoryCookie = null;
  if (!cookieStore) return;
  try {
    await cookieStore.clear();
  } catch (err) {
    console.warn("cookie store clear failed:", errText(err));
  }
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// ------------------------------------------------------------ response cache
//
// The in-memory `cached()` in cache.ts is per-isolate; on Workers every
// isolate re-fetches Digikala for the same popular call (best-selling,
// offers). worker.ts injects a Cache-API-backed store so one fetch serves
// the whole PoP. JSON objects in / out; http.ts stays runtime-agnostic.
export interface ResponseCache {
  get(url: string): Promise<unknown | undefined>;
  put(url: string, value: unknown, ttlSeconds: number): Promise<void>;
  // Optional, and the good path when the store offers it: write the exact body
  // upstream sent. It was being re-encoded with JSON.stringify right after
  // being parsed, and on live payloads that is 2.9ms (645KB search page), 3.9ms
  // (574KB brand catalogue) to 7ms (1.37MB deals feed) of pure CPU - a Workers
  // free plan gives a request 10ms in total. The reader parses the body back
  // either way, so the shape it sees is identical: a body is only written after
  // it has parsed successfully.
  putText?(url: string, text: string, ttlSeconds: number): Promise<void>;
}

let responseCache: ResponseCache | null = null;

export function setResponseCache(cache: ResponseCache | null): void {
  responseCache = cache;
}

function webHeaders(cookie?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": UA,
    Accept: "application/json",
    "Accept-Language": "fa-IR,fa;q=0.9,en;q=0.8",
    Referer: "https://www.digikala.com/",
    "X-Web-Client-Id": "web",
    "X-Web-Client": "desktop",
    // Trims the tracking/SEO blocks Digikala ships in web responses.
    "X-Web-Optimize-Response": "1",
  };
  if (cookie) headers.Cookie = `digicdn_cookie=${cookie}`;
  return headers;
}

// Returns the challenge cookie value when the response carried one.
// B4: undici joins multiple Set-Cookie into one comma-joined string via
// get("set-cookie"), which breaks naive matching when our cookie is not
// first. getSetCookie() (undici + Workers) keeps them separate.
function extractCookie(res: Response): string | null {
  const all: string[] =
    typeof (res.headers as any).getSetCookie === "function"
      ? (res.headers as any).getSetCookie()
      : [res.headers.get("set-cookie") || ""];
  for (const raw of all) {
    const match = raw.match(/digicdn_cookie=([^;\s]+)/);
    if (match) return match[1];
  }
  return null;
}

export function buildUrl(path: string, params: Record<string, unknown> = {}): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    // Array values repeat the same key (attribute_<id>=a&attribute_<id>=b), which
    // is how Digikala ORs two chips of one attribute group.
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item === undefined || item === null || item === "") continue;
        qs.append(k, String(item));
      }
    } else {
      qs.set(k, String(v));
    }
  }
  const query = qs.toString();
  return `${DK_API}${path}${query ? `?${query}` : ""}`;
}

// Digikala sometimes hands back an HTML block page with a 200.
function looksLikeHtml(text: string): boolean {
  return /^\s*<(!doctype|html)/i.test(text);
}

export async function dkJson(
  path: string,
  params: Record<string, unknown> = {},
  ttlMs?: number
): Promise<any> {
  const url = buildUrl(path, params);
  // Shared cache only for cacheable reads (project.ts passes a TTL). A miss
  // or even a cache error just falls through to the normal upstream path.
  const cacheable = responseCache !== null && typeof ttlMs === "number" && ttlMs > 0;
  if (cacheable) {
    try {
      const hit = await responseCache!.get(url);
      if (hit !== undefined) return hit;
    } catch {
      /* cache read failure must never break a request */
    }
  }
  let lastError: UpstreamError | null = null;
  // One allowance for the whole call, and one deadline to measure it against:
  // network/5xx failures keep their short attempt count, blocked-class failures
  // get a wall-clock window (a block outlives any small number of retries), and
  // waiting for a turn on the gate draws on the same window - so the gate
  // cannot make a caller wait longer than it already could.
  const budgetEndsAt = Date.now() + blockedBudget();
  let httpAttempts = 0;
  let blockedAttempts = 0;

  while (httpAttempts <= MAX_RETRIES && budgetEndsAt - Date.now() > 0) {
    // The gate owns pacing while it answers. Without one - Node runs, the tests,
    // a gate that just failed - the per-isolate gap is all we have left.
    let holding = false;
    // Built here, in this request's own context - see setGateSource.
    const gate = gateSource ? gateSource() : null;
    if (gate) {
      const turn = await takeTurn(gate, budgetEndsAt);
      if (turn.kind === "refused") {
        // A failure we already saw says more than "the queue was full".
        lastError ??= turn.error;
        break;
      }
      holding = turn.kind === "holding";
    }
    if (!holding && !(await pace(budgetEndsAt))) {
      // Out of budget waiting for a turn: the error already in hand is the
      // honest answer, and no request goes out behind it.
      break;
    }

    // What the gate is told about this attempt. The slot covers the attempt and
    // its challenge resend: they are sequential, so Digikala never sees more
    // than the cap in flight at once.
    let outcome: GateOutcome = "ok";
    try {
      // Checked again here, inside the block whose finally releases the gate:
      // the fetches are bounded by the budget too (see budgetSignal below), but
      // not starting one at all is cheaper than aborting it.
      if (Date.now() >= budgetEndsAt) {
        outcome = "error";
        lastError ??= new UpstreamError(
          `Digikala did not answer within this call's ${budgetLabel()} budget. Retry the same call.`,
          "network"
        );
        break;
      }
      let res: Response;
      // Whichever runs out first: the per-fetch timeout, or the budget this call
      // promised. Both fetches used to ignore the budget entirely, so an attempt
      // starting just before the deadline could still run its full 15s - a call
      // that promised 20s was measured at 21.1s in the 2026-10-05 soak, and at
      // ~16s over before the loop guard was added.
      const budgetSignal = () =>
        AbortSignal.timeout(Math.min(FETCH_TIMEOUT_MS, Math.max(1, budgetEndsAt - Date.now())));
      try {
        const cookie = await getCookie();
        res = await fetch(url, {
          headers: webHeaders(cookie),
          redirect: "manual",
          signal: budgetSignal(),
        });
      } catch (err) {
        httpAttempts++;
        outcome = "error";
        // An abort we caused ourselves is the budget being spent, not Digikala
        // being unreachable - say the true thing.
        if (Date.now() >= budgetEndsAt) {
          lastError ??= new UpstreamError(
            `Digikala did not answer within this call's ${budgetLabel()} budget. Retry the same call.`,
            "network"
          );
        } else {
          lastError = new UpstreamError(
            `Could not reach Digikala (${err instanceof Error ? err.message : String(err)}). ` +
              "Retry the same call in about a minute. The failure was recorded for the service owner.",
            "network"
          );
        }
        // Only wait when there is another attempt to wait for: the loop stops
        // at MAX_RETRIES, and the last backoff was pure delay before an error
        // the caller was getting anyway (measured: 8s of the 20.5s a 5xx storm
        // took was the retry gap after the final attempt).
        if (httpAttempts <= MAX_RETRIES) await waitWithin(retryDelay(httpAttempts - 1), budgetEndsAt);
        continue;
      }

      // The cookie challenge: resend once, with the cookie it just handed us.
      if (res.status === 307 || res.status === 308) {
        const fresh = extractCookie(res);
        if (fresh) {
          await saveCookie(fresh);
          // Resending is one more fetch. If the budget cannot afford waiting for
          // a turn, it is skipped and the status check below reports the
          // challenge - the honest answer when there is no time left to solve it.
          const mayResend = holding || (await pace(budgetEndsAt));
          if (mayResend) {
            try {
              const cookie = await getCookie();
              res = await fetch(url, {
                headers: webHeaders(cookie),
                redirect: "manual",
                signal: budgetSignal(),
              });
            } catch {
              /* the status check below reports it */
            }
          }
        }
        if (res.status === 307 || res.status === 308) {
          await dropCookie(); // stale by now - ask for a fresh challenge
          blockedAttempts++;
          outcome = "blocked";
          lastError = new UpstreamError(BLOCKED_MSG, "blocked", {
            status: res.status,
            retryAfterMs: BLOCKED_RETRY_AFTER_MS,
          });
          if (!(await waitWithin(blockedBackoff(blockedAttempts - 1), budgetEndsAt))) break;
          continue;
        }
      }

      if (res.status === 429) {
        const retry = parseFloat(res.headers.get("retry-after") || "") || 0;
        blockedAttempts++;
        outcome = "blocked";
        // An explicit Retry-After is upstream's own advice; without one, fall
        // back on the same curve as the other blocked-class failures.
        const wait = retry * 1000 || blockedBackoff(blockedAttempts - 1);
        lastError = new UpstreamError(BLOCKED_MSG, "blocked", {
          status: 429,
          retryAfterMs: wait,
        });
        if (!(await waitWithin(wait, budgetEndsAt))) break;
        continue;
      }

      if (res.status >= 500) {
        httpAttempts++;
        outcome = "error";
        lastError = new UpstreamError(
          `Digikala returned HTTP ${res.status}. That is on their side - retry the same call in about a minute. ` +
            "The failure was recorded for the service owner.",
          "http",
          { status: res.status }
        );
        if (httpAttempts <= MAX_RETRIES) await waitWithin(retryDelay(httpAttempts - 1), budgetEndsAt);
        continue;
      }

      if (res.status === 404) {
        outcome = "error";
        throw new UpstreamError(
          `Not found upstream (404) for ${path}. The id is probably wrong - check "search_digikala" first.`,
          "http",
          { status: 404 }
        );
      }

      if (!res.ok) {
        outcome = "error";
        throw new UpstreamError(
          `Digikala rejected the request with HTTP ${res.status}. Rephrase or narrow the query, and do not repeat it as-is.`,
          "http",
          { status: res.status }
        );
      }

      const text = await res.text();
      if (looksLikeHtml(text)) {
        blockedAttempts++;
        outcome = "blocked";
        lastError = new UpstreamError(
          "Digikala answered with an HTML page instead of JSON (temporary block on their side). " +
            "Retry the same call in about 15-30 seconds. The failure was recorded for the service owner.",
          "blocked",
          { status: res.status, retryAfterMs: BLOCKED_RETRY_AFTER_MS }
        );
        if (!(await waitWithin(blockedBackoff(blockedAttempts - 1), budgetEndsAt))) break;
        continue;
      }

      try {
        const parsed = JSON.parse(text);
        if (cacheable) {
          try {
            // Only successful reads are cached - blocked/empty/error bodies
            // must never outlive the request they ruined.
            const ttlSeconds = Math.max(60, Math.round(ttlMs! / 1000));
            if (responseCache!.putText) await responseCache!.putText(url, text, ttlSeconds);
            else await responseCache!.put(url, parsed, ttlSeconds);
          } catch {
            /* best effort - a cache write failure costs one extra fetch */
          }
        }
        return parsed;
      } catch (err) {
        if (err instanceof UpstreamError) throw err;
        outcome = "error";
        throw new UpstreamError(
          "Digikala returned a body that is not JSON. This usually means the endpoint changed - tell the server owner to run 'npm run probe'.",
          "http"
        );
      }
    } finally {
      // Runs on every exit from the attempt - success, retry, or throw - so a
      // slot can never be left behind.
      if (holding && gate) await releaseGate(gate, outcome);
    }
  }

  // Reportable failures (blocked / wait / network / upstream 5xx) carry what the
  // worker needs to record them: the request path and the HTTP status that
  // caused the failure. Usage errors (bad id, bad args) are the caller's own
  // mistake and are never recorded.
  if (lastError && lastError.kind !== "usage") {
    (lastError as UpstreamError & { upstreamPath?: string }).upstreamPath = path;
  }
  throw lastError ?? new UpstreamError("Digikala request failed for an unknown reason.", "network");
}