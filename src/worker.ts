// digikala-mcp (Cloudflare Workers): stateless Streamable HTTP at /mcp.
// caches.default carries the two short-lived things this server has: the solved
// CDN challenge cookie and the JSON responses behind it, both scoped to the data
// centre serving the request. No KV binding. A temporary D1 table records
// upstream failures only (tool name, error kind, status, path - no user data).
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { buildServer, VERSION } from "./server.js";
import { CookieStore, ResponseCache, setCookieStore, setGateSource, setResponseCache } from "./http.js";
import { makeGate } from "./gate.js";
import { GATE_NAME } from "./config.js";
import { LANDING, MCP_PAGE } from "./landing.js";
import { OG_IMAGE } from "./og-image.js";
import { FONT_BIN } from "./fonts.js";

// The runtime builds this class from the module it deploys, so it has to be
// exported from the entry - the binding in wrangler.toml names it.
export { Gatekeeper } from "./gate.js";

interface D1Database {
  prepare(query: string): { bind(...values: unknown[]): { run(): Promise<unknown> } };
}

// The global gate is one Durable Object instance (see gate.ts); this is the
// sliver of the Durable Objects API the worker actually touches, typed locally
// so the module still needs no @cloudflare/workers-types.
interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(req: Request): Promise<Response> };
}

interface Env {
  // Rate limiting binding from wrangler.toml (20 requests / 60 s per IP, one
  // counter per edge location). Absent entirely in local runs, hence optional.
  MCP_RATE_LIMITER?: { limit(key: { key: string }): Promise<{ success: boolean }> };
  // Temporary upstream-failure log. Absent in local runs, hence optional.
  ERROR_DB?: D1Database;
  // The one line every upstream call passes through. Absent in local runs, so
  // the worker falls back to its per-isolate pacing, hence optional.
  GATE?: DurableObjectNamespace;
}

// The execution context Workers passes as fetch's third argument. Typed
// locally so this module keeps needing no @cloudflare/workers-types.
interface ExecutionCtx {
  waitUntil(promise: Promise<unknown>): void;
}

// The solved CDN challenge cookie, kept in the Cache API. TTL 10 minutes: a stale
// cookie only costs one fresh challenge, and a live one spares every isolate in
// this data centre. It used to live in KV, which has a hard write quota (1,000 per
// day on the free plan) and the CDN re-challenges often enough to burn it: writes
// ran ~1,100/day, and once the quota was gone every tool call failed with
// "KV put() limit exceeded for the day" until UTC midnight. The Cache API has no
// per-day write quota, so the same sharing costs nothing.
const COOKIE_CACHE_URL = "https://digicdn-cookie.internal/digicdn_cookie";
const COOKIE_TTL_SECONDS = 600;

function cacheCookieStore(cache: Cache): CookieStore {
  const key = new Request(COOKIE_CACHE_URL);
  return {
    get: async () => {
      const hit = await cache.match(key);
      return hit ? (await hit.text()) || null : null;
    },
    set: (value: string) =>
      cache.put(
        key,
        new Response(value, {
          headers: { "content-type": "text/plain", "cache-control": `public, max-age=${COOKIE_TTL_SECONDS}` },
        })
      ),
    clear: async () => {
      try {
        await cache.delete(key);
      } catch {
        /* best effort - a leftover cookie just costs one challenge */
      }
    },
  };
}

// Cache-API-backed response store: keyed by upstream URL, TTL via
// cache-control max-age. Every failure is best effort - the in-memory
// per-isolate cache in cache.ts already coalesces, this just widens it.
function cacheApiStore(cache: Cache): ResponseCache {
  const stored = (body: string, ttlSeconds: number) =>
    new Response(body, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": `public, max-age=${ttlSeconds}`,
      },
    });
  return {
    get: async (url) => {
      const hit = await cache.match(url);
      if (!hit) return undefined;
      const text = await hit.text();
      try {
        return JSON.parse(text);
      } catch {
        return undefined; // a corrupt entry behaves like a miss
      }
    },
    put: async (url, value, ttlSeconds) => {
      await cache.put(url, stored(JSON.stringify(value), ttlSeconds));
    },
    // The body upstream sent, byte for byte: one less full serialize of a
    // 0.5-1.4MB payload per cache write (see ResponseCache in http.ts).
    putText: async (url, text, ttlSeconds) => {
      await cache.put(url, stored(text, ttlSeconds));
    },
  };
}

// Browser-based MCP clients (WebMCP, web agents) cannot POST /mcp at all
// without CORS. POST-only + explicit allow headers keeps the surface small.
const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, GET, OPTIONS",
  "access-control-allow-headers": "content-type, mcp-session-id, mcp-protocol-version, authorization",
  "access-control-expose-headers": "mcp-session-id",
};

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, headers });
}

// Per-IP throttle for POST /mcp via the platform's Rate Limiting binding: the
// counter is shared across every isolate in the serving location, so a single
// client actually reaches the budget - the per-isolate counter this replaces
// could not (measured back then: 150 requests in a minute, zero 429s).
// Fail-open on purpose: if the binding is missing (local runs, `wrangler dev`)
// or the check itself throws, the request proceeds. Rate limiting is abuse
// protection, not an availability dependency - a broken limiter must never
// break the tools. Limits are per-location, so one IP gets the budget again
// at each data centre; a single user never notices, floods do not get far.
// No exemptions: every client spends the same budget, so the limiter is the
// one number that explains a refusal - and there is no list to leak.

async function rateLimited(req: Request, env: Env): Promise<boolean> {
  const limiter = env?.MCP_RATE_LIMITER;
  if (!limiter) return false;
  try {
    const ip = req.headers.get("cf-connecting-ip") || "unknown";
    const { success } = await limiter.limit({ key: ip });
    return !success;
  } catch {
    return false;
  }
}

// No in-Worker counter left: the binding above is the whole throttle story.
// Cloudflare's platform limits (Workers request quota) remain on top.
export default {
  async fetch(req: Request, env: Env, ctx?: ExecutionCtx): Promise<Response> {
    const cache = typeof caches !== "undefined" ? ((caches as any).default as Cache) : null;
    setCookieStore(cache ? cacheCookieStore(cache) : null);
    setResponseCache(cache ? cacheApiStore(cache) : null);
    // One named instance for the whole service, in every data centre: a Durable
    // Object is the only place a global limit can live. The stub is built by
    // this factory at call time, inside whichever request is using it - a stub
    // made here and reused by the next request is an I/O object out of its
    // context, which workerd rejects (see setGateSource in http.ts).
    const gateNs = env?.GATE;
    setGateSource(gateNs ? () => makeGate(gateNs.get(gateNs.idFromName(GATE_NAME))) : null);
    const url = new URL(req.url);
    if (url.pathname === "/mcp") {
      if (req.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: { ...CORS_HEADERS, "access-control-max-age": "86400" },
        });
      }
      if (req.method === "POST") {
        if (await rateLimited(req, env)) {
          return withCors(
            new Response(JSON.stringify({ error: "rate_limited", message: "20 requests per minute per IP. Retry in a minute." }), {
              status: 429,
              headers: { "content-type": "application/json", "retry-after": "60" },
            })
          );
        }
        const server = buildServer();
        // Temporary failure log: one best-effort D1 row per upstream failure,
        // so repeated timeouts can be diagnosed without user reports. Only
        // the tool name, error kind, status and request path are stored -
        // never user queries or IPs. A failing insert must never break the
        // response, and rows older than 30 days are pruned on a best-effort
        // basis (one delete per request at most).
        const report = (server as unknown as { reportFailure?: (fn: (r: Record<string, unknown>) => void) => void }).reportFailure;
        if (typeof report === "function" && env?.ERROR_DB) {
          const db = env.ERROR_DB;
          report((r) => {
            const run = (async () => {
              try {
                await db
                  .prepare(
                    "INSERT INTO error_logs (tool, kind, status, upstream_path, product_id, created_at) VALUES (?, ?, ?, ?, ?, ?)"
                  )
                  .bind(
                    String(r.tool ?? ""),
                    String(r.kind ?? ""),
                    typeof r.status === "number" ? r.status : null,
                    typeof r.upstreamPath === "string" ? r.upstreamPath.slice(0, 200) : null,
                    typeof r.productId === "number" ? r.productId : null,
                    Date.now()
                  )
                  .run();
              } catch {
                /* a failed log write is not a failed request */
              }
              try {
                await db
                  .prepare("DELETE FROM error_logs WHERE created_at < ?")
                  .bind(Date.now() - 30 * 24 * 3600 * 1000)
                  .run();
              } catch {
                /* pruning is best effort */
              }
            })();
            // Register the write with the execution context so the isolate
            // stays alive until the row lands. This used to look for a global
            // executionCtx, which Workers does not have - and an async write
            // that is neither awaited nor registered gets cancelled the moment
            // the response goes out (measured live 2026-09-30: four confirmed
            // blocks, zero rows). Runtimes without ctx keep the old
            // fire-and-forget behaviour, so the write never delays a response.
            try {
              if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(run);
            } catch {
              /* ignore */
            }
          });
        }
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        try {
          await server.connect(transport);
          const res = await transport.handleRequest(req);
          // Plain text/event-stream decodes as latin-1 in naive clients
          // (PowerShell included) - the charset keeps Persian titles intact.
          const ct = res.headers.get("content-type") || "";
          if (ct.includes("text/event-stream") && !ct.includes("charset")) {
            const headers = new Headers(res.headers);
            headers.set("content-type", `${ct}; charset=utf-8`);
            return withCors(new Response(res.body, { status: res.status, headers }));
          }
          return withCors(res);
        } catch (err) {
          // B3 parity: SDK parses the body itself; surface the cause in
          // logs (Workers-safe: no node: imports) and always close both.
          console.error("digikala-mcp /mcp error:", err instanceof Error ? err.message : String(err));
          try { await transport.close(); } catch { /* ignore */ }
          try { await server.close(); } catch { /* ignore */ }
          return withCors(new Response("Bad request", { status: 400 }));
        }
      }
    }
    if (req.method === "GET" && url.pathname === "/mcp") {
      // The transport rule: GET on the MCP endpoint either streams
      // `text/event-stream` or answers 405 - anything else is wrong
      // (modelcontextprotocol.io, "Listening for Messages from the Server").
      //
      // This used to be 200 + HTML, which a client does not read as an error -
      // it reads it as a stream that opened and immediately ended. The official
      // TypeScript SDK takes 200 as success, hands the HTML to an SSE parser
      // that discards every line, watches the reader finish, and schedules a
      // reconnect with its attempt counter hard-coded to 0 - so `maxRetries: 2`
      // never applies. One GET a second per client session, for as long as the
      // process lives: 193,770 requests on 2026-10-04, 99.8% of this account's
      // 100,000/day, which is about 2.3 sessions open at once. Caching never
      // could have helped - there is no edge cache in front of workers.dev, and
      // a cache hit would have been billed anyway. Every known client stops
      // cleanly on 405; the SDK handles it with `return` and the comment
      // "This is an expected case that should not trigger an error".
      //
      // A browser is the one client that asks for text/html, and it still gets
      // the page.
      const accept = (req.headers.get("accept") || "").toLowerCase();
      if (accept.includes("text/html") && !accept.includes("text/event-stream")) {
        return new Response(MCP_PAGE, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "public, max-age=300",
          },
        });
      }
      return new Response("Method Not Allowed: this server is stateless, POST to /mcp.", {
        status: 405,
        headers: {
          allow: "POST",
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }
    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, service: "digikala-mcp", version: VERSION });
    }
    if (req.method === "GET" && url.pathname === "/og.png") {
      return withCors(new Response(OG_IMAGE.buffer as ArrayBuffer, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } }));
    }
    var font = url.pathname.match(/^\/vazirmatn-(\d{3})\.woff2$/);
    if (req.method === "GET" && font && FONT_BIN[Number(font[1])]) {
      return withCors(new Response(FONT_BIN[Number(font[1])].buffer as ArrayBuffer, { headers: { "content-type": "font/woff2", "cache-control": "public, max-age=31536000, immutable" } }));
    }
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "")) {
      return new Response(LANDING, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });
    }
    return new Response("Not found. POST /mcp for MCP.", { status: 404 });
  },
};