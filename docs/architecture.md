# Architecture

How one MCP call becomes a small JSON answer, and what the service keeps along the way. No user data is stored anywhere in this path.

```mermaid
flowchart LR
    subgraph you [Your machine]
        agent[AI agent<br/>Cline / Cursor / Claude]
    end
    subgraph cf [Cloudflare Workers]
        worker[digikala-mcp<br/>stateless /mcp]
        gate[[Gatekeeper<br/>one Durable Object]]
        cache[(Cache API<br/>cookie + response cache)]
        log[(D1 failure log)]
    end
    dk[(Digikala public web API<br/>api.digikala.com)]

    agent -->|POST /mcp<br/>Streamable HTTP, no key| worker
    worker --> gate
    gate -->|max 2 in flight, 500ms gap| dk
    worker --> cache
    worker --> log
    dk -->|compact JSON| worker
    worker -->|small cards| agent
```

## Request path

1. **MCP endpoint.** `POST /mcp` is stateless Streamable HTTP. Every request builds a fresh MCP server and transport, runs one JSON-RPC message (`initialize`, `tools/list`, `tools/call` and so on) and closes. There are no sessions, accounts or cookies for callers. `GET /mcp` answers 405 unless the client asked for `text/html`, in which case it serves the short guide page; browsers are the only clients that want HTML there.
2. **Rate limit.** `POST /mcp` calls Cloudflare's rate limiting binding (`MCP_RATE_LIMITER`, 20 requests per 60 seconds per IP, shared across the serving edge location). Over the budget returns HTTP 429 with `retry-after: 60`. The check fails open when the binding is missing (local runs) or throws.
3. **Tool run.** Each tool validates its arguments, calls the endpoint wrappers in `src/project.ts`, and projects the raw payload through `src/project.ts` into compact cards or focused objects. Usage mistakes are errors with a fix; empty results are successful envelopes with a suggestion.
4. **Upstream call.** `src/http.ts` is the only place that talks to Digikala:
   - it asks the Durable Object gate for a turn (at most **2 calls in flight**, **500ms** apart, plus a cooldown after a block);
   - it sends browser-shaped headers and solves the CDN cookie challenge (`307` to the same URL plus `Set-Cookie: digicdn_cookie=...`) by resending once with the cookie;
   - it retries network and 5xx failures up to 3 times, and time-bounds blocked-class failures (cookie challenge, 429, HTML block page) inside a single **20 second** budget per tool call;
   - each fetch aborts at 15 seconds or at the remaining budget, whichever comes first;
   - parsed JSON is cached in memory (per isolate) and in the Cache API (shared across the location).
5. **Response.** The tool returns a JSON object serialised as text content in the MCP result. List responses carry the attribution string reminding callers to confirm prices on digikala.com.

Local Node runs (`src/index.ts`) reuse the same server, tools and HTTP client without the Cloudflare bindings: no gate, no rate limiter and no shared cache, so pacing falls back to the per-isolate gap and everything else behaves the same.

## What is stored

| Store | Contents | Lifetime |
|---|---|---|
| Cache API: cookie | Solved `digicdn_cookie` value for the data centre | 10 minutes, refreshed when re-challenged |
| Cache API: responses | Raw upstream JSON bodies keyed by URL | TTL per read type: search and similar 10 minutes, products and categories 30 minutes, deals 5 minutes, suggestions and reviews 6 hours |
| Isolate memory | Parsed upstream responses, coalesced in-flight requests | Same TTLs; capped at 48 entries with expired entries evicted first |
| D1 `error_logs` | One row per upstream failure: tool, error kind, HTTP status, upstream path, product id, timestamp | Pruned after 30 days; best-effort write via `waitUntil` |
| Durable Object memory | Gate counters: held slots, last slot time, cooldown deadline, block streak | Life of the instance |

No query text, IP address, product title or caller identity is written to D1. The rate limiter's counter lives inside Cloudflare's own binding.

## Reliability rules

- **The gate is fail-open.** A missing binding, a timeout (1 second RPC), an exception or a nonsense answer means the call goes ahead with local pacing. A gate can add latency, never take the service down.
- **Slots cannot leak.** Each held slot has a 40 second deadline; a lost `done` report is reclaimed and starts no cooldown.
- **Cooldown ladder.** After a real block (challenge page, HTML block, 429) the gate pauses the whole service for 10 seconds, then 20, then 30 for consecutive blocks, resetting on a clean answer.
- **A call cannot outlive its budget.** Queue waits, retries and the fetches themselves all draw on the same 20 second window, so a blocked call fails on time with a retry hint instead of hanging.
- **Honest projections.** Cards never invent a price, seller or stock count. Absent fields stay absent or null, `price_filter_sent_upstream` says whether a price bound really went upstream, page clamps are flagged, and counts on a page ceiling are marked as estimates. Sponsored rows (`properties.is_ad`) are dropped from list projections.
- **No credentials.** The service holds no Digikala account, API key or user token. Digikala's public web API needs none.

## Upstream endpoints (verified 2026-12-18)

| Data | Endpoint |
|---|---|
| Search | `/discovery/api/v2/search` with `q`, `page`, `sort`, `categories[0]`, `brands[i]`, `color_palettes[i]`, `seller_types[0]`, `price[min]` / `price[max]`, attribute and delivery keys; the payload is a widget envelope flattened by `normalizeSearchPayload` |
| Category | `/discovery/api/v1/category-container/{id}`: leaf categories carry a `vertical_product_listing` widget; landing categories carry `child_categories` |
| Product | `/product/v1/products/{id}/` |
| Deals | `/amazing/v1/page/0` (`no_widgets=1` for the main listing, `carousel=<name>` for shelves) and `/amazing/v1/categories` |
| Tag shelf | `/discovery/api/v1/product-tags/{code}/products` |
| Comments, questions, price chart, similar | `/v1/product/{id}/comments/`, `/questions/`, `/price-chart/`, `/recommendation/` |
| Best sellers | `/v1/best-selling/` |
| Suggestions | `/discovery/api/v1/autocomplete` |

The retired endpoints (`/v2/product/{id}/`, `/v2/category/{id}/`, `/v1/search/`, `/v1/autocomplete/`, `/v1/incredible-offers/`, `/v1/brands/`, `/v1/tags/...`) are kept in `scripts/probe-api.mjs` so `npm run probe` shows both the working set and whether any old address ever returns. `npm test` is offline; `npm run verify:truth` compares tool answers with live upstream payloads; `npm run verify:live` checks the hosted endpoint over MCP; `npm run test:runtime` boots workerd and drives the real Durable Object gate.

## Configuration

| Setting | Value | Where |
|---|---|---|
| Rate limit | 20 requests / 60 s per IP | `wrangler.toml` (`ratelimits`) |
| Gate | max 2 in flight, 500ms gap, cooldowns 10/20/30 s, slot TTL 40 s | `src/config.ts` |
| Upstream budget | 20 s per call, 15 s per fetch | `src/config.ts` |
| Cache TTLs | see table above | `src/config.ts` |
| Request body cap | 1 MB (Node HTTP entry) | `src/config.ts` |
| Failure log | D1 database `digikala-mcp-errors`, migration `migrations/0001_error_logs.sql` | `wrangler.toml` |

## Not affiliated with Digikala

Digikala's public API is undocumented and can change without notice. This project is independent and not endorsed by Digikala.
