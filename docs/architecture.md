# Architecture

How one MCP call becomes a small JSON answer, and what the hosted service keeps along the way. No user data is stored anywhere in this path.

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

1. **MCP endpoint.** `POST /mcp` is stateless Streamable HTTP. Every request is self-contained: one JSON-RPC message (`initialize`, `tools/list`, `tools/call` and so on) in, one answer out. There are no sessions, accounts or caller cookies. `GET /mcp` answers 405 unless the client asked for `text/html`, in which case it serves the short guide page.
2. **Rate limit.** `POST /mcp` uses Cloudflare's rate limiting binding: 20 requests per 60 seconds per IP, shared across the serving edge location. Over the budget returns HTTP 429 with `retry-after: 60`. The check fails open when the binding is unavailable.
3. **Tool run.** Each tool validates its arguments, reads the relevant Digikala endpoint, and projects the raw payload into compact cards or focused objects. Usage mistakes come back as errors with a fix; empty results are successful envelopes with a message and usually a suggestion.
4. **Upstream call.** Digikala requests pass through a single Durable Object gate (at most two calls in flight, 500ms apart, with a cooldown after a block). The server solves Digikala's CDN cookie challenge by resending once with the cookie, retries network and 5xx failures up to three times, and keeps each tool call inside a 20 second budget (15 seconds per fetch).
5. **Response.** The tool returns a JSON object as text content in the MCP result. List responses carry the attribution string reminding callers to confirm prices on digikala.com.

## What is stored

| Store | Contents | Lifetime |
|---|---|---|
| Cache API: cookie | Solved `digicdn_cookie` value for the serving data centre | 10 minutes |
| Cache API: responses | Raw upstream JSON bodies keyed by URL | 5 minutes for deals, 10 for search and similar, 30 for products and categories, 6 hours for suggestions and reviews |
| Isolate memory | Parsed upstream responses and in-flight request coalescing | Same TTLs, capped at 48 entries |
| D1 `error_logs` | One row per upstream failure: tool, error kind, HTTP status, upstream path, product id, timestamp | Pruned after 30 days |
| Durable Object memory | Gate counters only: held slots, last slot time, cooldown deadline, block streak | Life of the instance |

No query text, IP address, product title or caller identity is written to D1. The rate limiter's counter lives inside Cloudflare's own binding.

## Reliability rules

- **The gate is fail-open.** A slow, missing or broken gate means the call goes ahead with local pacing; it can add latency, never take the service down.
- **Slots cannot leak.** Each held slot has a 40 second deadline; a lost completion report is reclaimed and starts no cooldown.
- **Cooldown ladder.** After a real block the gate pauses the whole service for 10 seconds, then 20, then 30 for consecutive blocks, resetting on a clean answer.
- **A call cannot outlive its budget.** Queue waits, retries and fetches share one 20 second window per tool call, so a blocked call fails on time with a retry hint.
- **Honest projections.** Cards never invent a price, seller or stock count. Fields that are absent stay absent or null, `price_filter_sent_upstream` says whether a price bound really went upstream, page clamps are flagged, and counts on a page ceiling are marked as floors. Sponsored rows (`properties.is_ad`) are dropped from list results.
- **No credentials.** The service holds no Digikala account, API key or user token.

## Upstream endpoints (verified 2026-12-18)

| Data | Endpoint |
|---|---|
| Search | `/discovery/api/v2/search` (widget envelope; `q`, `page`, `sort`, brand/colour/category/attribute/delivery and price parameters) |
| Category | `/discovery/api/v1/category-container/{id}` (leaf listing or landing page with `child_categories`) |
| Product | `/product/v1/products/{id}/` |
| Deals | `/amazing/v1/page/0` (`no_widgets=1` for the main list, `carousel=<name>` for shelves) and `/amazing/v1/categories` |
| Tag shelf | `/discovery/api/v1/product-tags/{code}/products` |
| Comments, questions, price chart, similar | `/v1/product/{id}/comments/`, `/questions/`, `/price-chart/`, `/recommendation/` |
| Best sellers, suggestions | `/v1/best-selling/`, `/discovery/api/v1/autocomplete` |

Digikala's API is undocumented and changes without notice. The retired addresses (`/v2/product/{id}/`, `/v2/category/{id}/`, `/v1/search/`, `/v1/incredible-offers/`, `/v1/brands/`, `/v1/tags/...`) no longer answer; version 0.10.0 moved the server onto the current ones.

## Verify the hosted service

`node scripts/verify-live.mjs` checks the live endpoint over MCP: handshake, version against [CHANGELOG](../CHANGELOG.md), the 19-tool list, a real search, product details and variants, deals, a category, a brand lookup, a tag shelf, and the error paths. It runs hourly in CI. Full parameter reference: [tools.md](tools.md).

## Not affiliated with Digikala

This project is independent and not endorsed by Digikala.
