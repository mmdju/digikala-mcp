# Digikala MCP

![Digikala MCP banner](assets/digikala-mcp.png)

[![CI](https://github.com/mmdju/digikala-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/mmdju/digikala-mcp/actions/workflows/ci.yml)
[![Live verify](https://github.com/mmdju/digikala-mcp/actions/workflows/verify.yml/badge.svg)](https://github.com/mmdju/digikala-mcp/actions/workflows/verify.yml)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)
![19 tools](https://img.shields.io/badge/tools-19-blue)
![read-only](https://img.shields.io/badge/access-read--only-brightgreen)
![no API key](https://img.shields.io/badge/API%20key-not%20needed-lightgrey)

An open-source MCP server for Digikala, Iran's largest online marketplace: product search, prices in Toman, discounts, ratings, sellers, reviews, deals and bestsellers. It is read-only and needs no API key.

Live endpoint: `https://digikala-mcp.mmdju.workers.dev/mcp` (Streamable HTTP)

[نسخه فارسی](README_FA.md) · [Examples](examples/sample-calls.md) · [Tool reference](docs/tools.md) · [Architecture](docs/architecture.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md)

## Connect

Any Streamable HTTP MCP client, one URL. Cline, Cursor, Claude Desktop (`mcp.json` style):

```json
{
  "mcpServers": {
    "digikala": { "url": "https://digikala-mcp.mmdju.workers.dev/mcp" }
  }
}
```

Then ask in plain language: "best Samsung phone under 100 million Toman", "is this laptop any good?", "what is on deal today?", "what is popular in Iran right now?".

Without an MCP client, the whole protocol is one POST:

```bash
curl -sS https://digikala-mcp.mmdju.workers.dev/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_digikala","arguments":{"query":"هدفون بی سیم","limit":2}}}'
```

Example answer, trimmed to its bones (prices are Toman numbers):

```json
{
  "query": "هدفون بی سیم",
  "returned": 2,
  "items": [
    { "id": 5112620, "title": "هدفون بی سیم مدل P47 5.0+EDR", "price_toman": 800000, "rating_stars": 3.7, "url": "https://www.digikala.com/product/dkp-5112620/" },
    { "id": 19019009, "title": "هدفون بلوتوثی مدل P9 V5.3 ...", "price_toman": 900000, "rating_stars": 3, "url": "https://www.digikala.com/product/dkp-19019009/" }
  ]
}
```

### Run it locally

Needs Node.js 22 or newer.

```bash
npm install
npm run build
node dist/index.js        # stdio
npm run serve             # Streamable HTTP on http://localhost:3000/mcp (+ /health)
```

Local stdio config after building:

```json
{
  "mcpServers": {
    "digikala": { "command": "node", "args": ["path/to/digikala-mcp/dist/index.js"] }
  }
}
```

Useful checks:

```bash
npm test                  # offline unit tests
npm run fuzz              # offline invalid-argument matrix
npm run test:runtime      # boots workerd and checks the real Durable Object gate
npm run test:live         # live smoke test over every tool
npm run probe             # prints current and retired endpoint shapes
npm run verify:truth      # live comparison of tool output with upstream payloads
npm run verify:live       # checks the hosted endpoint over MCP
```

Deploying to Cloudflare Workers (account `mmdju`): check `npx wrangler whoami` first, then `npm run build && npx wrangler deploy --profile mmdju`.

## 19 tools, grouped by the question

**Find it**

| Tool | What it answers |
|---|---|
| `digikala_suggest` | Vague wording to **real search terms, category ids, trends** |
| `search_digikala` | "Show me X" - filters, sorting, paging |
| `browse_category` | Browse a category by id; a landing category lists its **sub-categories** |
| `browse_tag` | Walk a Digikala **tag shelf** by its code, like a search |
| `search_filters` | "Which brands exist for X?" - **brand / colour / category / attribute ids, price range and delivery switches** |
| `brand_lookup` | Brand name to its **id, code and brand page**, Persian or English |

**Know one product**

| Tool | What it answers |
|---|---|
| `product_details` | Everything about one product: **price, seller, warranty, specs, delivery** |
| `product_url` | Product id to **shareable URL** + title |
| `product_variants` | "Which colour is cheapest?" - **every variant with its own price and seller**, plus insurance, delivery and instalments |
| `product_sellers` | "Who else sells it, and are they reliable?" - **every storefront behind one product**, with Digikala's own performance numbers |
| `product_price_chart` | "Is now cheap?" - **short price history with seller per point** |
| `product_reviews` | "Is it any good?" - **buyer-only** and min-rating filters, plus aspect sentiment |
| `product_questions` | "What did buyers ask?" - questions with their answers, tagged seller / buyer / user |

**Decide**

| Tool | What it answers |
|---|---|
| `compare_products` | "Which of these?" - **only the specs that actually differ** |
| `find_best_value` | "Best X under Y Toman" - **ranked picks, seller grade on the top pick** |
| `get_products_batch` | Shortlist cards for **up to 10 ids** - feeds `compare_products` |
| `similar_products` | "What else is like this?" - Digikala's own recommendations |

**What is hot**

| Tool | What it answers |
|---|---|
| `incredible_offers` | **Today's deals**: the main list with **categories and filters**, or one of the six **section carousels** (`running_out`, `lightening`, `fresh`, `deal_of_the_day`, `teasing`, `early_access`) |
| `best_selling` | Site-wide bestsellers, with category ids to go deeper |

### Using it well

- **All prices are in Toman** (1 Toman = 10 Rial). Prices, stock and discounts **move constantly** - always link the product URL so the user can confirm before buying.
- Start vague queries with **`digikala_suggest`** to get real search terms and a `category_id`; get `brand_ids` from **`search_filters`** or **`brand_lookup`**.
- Anything with a **budget** or the word **"best"** goes to **`find_best_value`** - plain search only sees one page. A brand word in `query` is **not** a filter - picks come from a price-sorted page - so pin the brand with `brand_ids` from `brand_lookup`.
- **Price bounds both work upstream:** `min_price_toman` and `max_price_toman` each reach Digikala on their own and scope the market; a ceiling sorts cheapest first, a floor sorts most expensive first. `min_rating`, `only_marketable` and `has_discount` are page-local and the response says so.
- **Sponsored rows are dropped** from list results, so a cheapest-sorted page stays sorted.
- Digikala's search **ORs its tokens**: results that only partially match come back flagged `low_confidence` with the exact `unmatched_terms`, and clamped pages report `page_clamped` instead of silently correcting.
- **Tag shelves and brands moved to code-based pages.** `browse_tag` takes a tag code (the slug in `digikala.com/tags/<code>/`); `brand_lookup` matches the brand facets of a search for the name and returns the brand code and page URL.
- Results are **capped** (default 10, max 30) to protect agent context; specs are capped at 60 attributes unless narrowed.
- Product counts are **Digikala's own estimates** and drift between pages - treat them as approximate.
- **[examples/sample-calls.md](examples/sample-calls.md)** has nine copy-paste conversation flows; **[docs/tools.md](docs/tools.md)** is the full parameter reference.
- Persian queries are normalized with [fa-text-utils](https://github.com/mmdju/fa-text-utils) (yeh/kaf folding, Persian digits, ZWNJ variants).

## Reliability and limits

- **Free public service** on Cloudflare Workers. **20 requests per minute per IP** on POST /mcp (HTTP 429 + `retry-after`; the counter is Cloudflare's, per data centre). A full agent session - handshake, a search, a few detail reads, one comparison - measures at roughly 15-20 POSTs, so ordinary use never comes close.
- **A block is a wait, not a failure.** Digikala's CDN challenges some regions; the server waits it out with backoff instead of retrying in a burst. Short blocks turn into real answers; a block that outlasts the window returns one honest message asking for a retry in 15-30 seconds.
- **Polite pacing to Digikala:** one shared gate across every instance - at most **two upstream calls in flight, half a second apart**.
- **Nothing to sign up for.** No accounts, no sessions, no API keys, and nothing about you stored. What the server does keep: a short-lived **response cache** (Cloudflare's Cache API - minutes for prices, hours for reads that barely move), Digikala's own **bot-check cookie** (10 minutes, so one solved challenge covers every instance in the same data centre), and a temporary **failure log** (tool, error kind, status, request path, product id - never your query, your IP or a title; rows are pruned after 30 days).
- **Undocumented upstream.** Digikala's public API can change without notice - this service tracks it and adapts, which is why the [verify script](scripts/verify-live.mjs) runs hourly and covers product, deals, category, brand and tag reads as well as search.

## How it works

```mermaid
flowchart LR
    subgraph you [Your machine]
        agent[AI agent<br/>Cline / Cursor / Claude]
    end
    subgraph cf [Cloudflare Workers]
        worker[digikala-mcp<br/>read-only, no accounts]
    end
    dk[(Digikala public web API<br/>api.digikala.com)]

    agent -->|POST /mcp<br/>Streamable HTTP, no key| worker
    worker -->|HTTPS + polite pacing<br/>reads only| dk
    dk -->|compact JSON| worker
    worker -->|small cards<br/>toman, rating, URL| agent
```

One request in, one answer out - and nothing in that path stores who you are. The full picture is in [docs/architecture.md](docs/architecture.md).

## Verify the live service

```bash
node scripts/verify-live.mjs   # needs Node.js 18+, nothing to install
```

It checks the handshake, the live release against this repo's CHANGELOG, the tool list, a real search with details and variants, deals, a category, a brand lookup, a tag shelf and the two error paths. The same script runs hourly in CI ([![Live verify](https://github.com/mmdju/digikala-mcp/actions/workflows/verify.yml/badge.svg)](https://github.com/mmdju/digikala-mcp/actions/workflows/verify.yml)): if the endpoint or Digikala's API drifts, the badge goes red. [examples/python.py](examples/python.py) is a copy-paste client (standard library only).

## Project layout

```
src/config.ts       endpoints, pacing, cache TTLs, attribution, limits
src/http.ts         serialized fetch, digicdn_cookie challenge, retries, shared cache
src/gate.ts         Durable Object gate state machine and client
src/normalize.ts    Persian folding, Toman/Rial, stars, image URL hygiene
src/project.ts      raw JSON to compact cards; endpoint wrappers and caches
src/tools.ts        19 tools: schemas, descriptions, workflow logic
src/server.ts       shared MCP server factory and instructions
src/index.ts        Node entry: stdio and Streamable HTTP
src/worker.ts       Cloudflare Workers entry
src/cache.ts        per-isolate TTL cache with in-flight coalescing
src/landing.ts      generated landing pages
src/fonts.ts        generated Vazirmatn font assets
src/og-image.ts     generated share card
landing/*.html      page sources; edit, then run scripts/gen-landing.mjs
tests/              offline tests (node:test)
scripts/            probes, live checks, generators, runtime gate harness
```

## Data source

Digikala's public web API (**undocumented, may change without notice**). This project is **not affiliated with or endorsed by Digikala**.

## License

MIT, see [LICENSE](LICENSE). Security notes are in [SECURITY.md](SECURITY.md). Persian version: [README_FA.md](README_FA.md). The landing fonts are Vazirmatn under the SIL Open Font License ([assets/OFL-Vazirmatn.txt](assets/OFL-Vazirmatn.txt)).
