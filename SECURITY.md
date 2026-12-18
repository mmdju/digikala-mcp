# Security Policy

Digikala MCP is a read-only service. There is nothing to sign in to, no API key to use, and no user data is stored.

## What the service keeps

- **Nothing about callers.** No accounts, no sessions, no request logs, no IP records. The one per-client counter is Cloudflare's rate limiting binding (20 requests per minute per IP on `POST /mcp`), kept by Cloudflare per edge location.
- **Short-lived caches.** Digikala's own CDN challenge cookie (10 minutes) and recent upstream JSON responses (minutes, hours for things that barely move) live in Cloudflare's Cache API for the serving data centre, plus a small in-memory cache per isolate. Both are best effort: a failed cache read or write never fails a call.
- **Upstream failure log.** One small D1 table records failures from Digikala only: tool, error kind, HTTP status, request path and product id. It never stores a query, an IP, a product title or any caller detail, and rows are deleted after 30 days.
- **No credentials.** The service holds no Digikala account, payment detail or user token. Every tool is read-only (`readOnlyHint: true`) and cannot change, delete or order anything.

## Rate limits and abuse

- `POST /mcp` allows 20 requests per 60 seconds per IP via Cloudflare's rate limiting binding, returning HTTP 429 with `retry-after: 60`. The check fails open when the binding is absent locally; it is abuse protection, not an availability dependency.
- Upstream calls pass through one Durable Object gate: at most two requests in flight, 500ms apart, with a cooldown after a block.
- If you self-host a public instance, put a real rate limit in front of it: an open endpoint can be abused to send traffic to Digikala from your egress.

## Data source

Data comes from Digikala's public web API, which is undocumented and can change without notice. This project is not affiliated with or endorsed by Digikala.

## Reporting a Vulnerability

Please do not open a public issue. Report privately through the repository's
[Security tab](../../security/advisories/new)
(Advisories, then Report a vulnerability), or open a minimal issue asking for a private channel if advisories are unavailable.
