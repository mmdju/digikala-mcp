# Tool reference

Input and output reference for all **19 tools**. Every tool is read-only, needs no credentials, and returns compact JSON cards. For conversation flows see [examples/sample-calls.md](../examples/sample-calls.md).

## Shared conventions

- **Prices** are in **Toman** (1 Toman = 10 Rial). Cards carry `price_toman`, `price_rial` and `price_before_toman` (the crossed-out price, only when it is really higher than the selling price).
- **Cards** share this shape: `id`, `title`, `price_toman`, `price_rial`, `price_before_toman`, `discount_percent`, `rating_stars`, `rating_count`, `in_stock`, `seller`, `badges`, `url`, `image`. Deal cards can also carry `ends_in_seconds` and `sold_percent`; `ends_at` appears only when the payload carries an explicit deadline. See [card.d.ts](card.d.ts).
- **Limits.** `limit` defaults to 10 and caps at 30, except `find_best_value` (default 3, max 10), `digikala_suggest` (default 10, max 25) and `brand_lookup` (default 20, max 50).
- **Paging.** `page` is 1-based. Page size is Digikala's own (about 20 cards for v1-shaped listings, about 26 for discovery v2 search). Text search serves 50 pages, category browsing 100, the main deals list 100; pages beyond are clamped and flagged with `page_clamped: true` + `page_requested`. Tag pages are not clamped (the pager reports the real total). `total_items_estimate` is Digikala's drifting count; `total_hits` (when present) is the endpoint's own hit count; `estimate_capped: true` means `total_pages` sits on the endpoint's page ceiling, so the count is a floor: there may be more matches than it says.
- **Price filters.** `min_price_toman` and `max_price_toman` each reach Digikala as `price[min]` / `price[max]` in Rials and scope the whole market; passing both makes a range. A ceiling auto-switches the sort to `cheapest`, a floor on its own to `expensive` unless you pass `sort`. Endpoints that take no price parameter (`best_selling`, `similar_products`, deals carousels) apply the bounds to the fetched page only, and say so: `price_filter_sent_upstream: false`.
- **Page-local filters.** `min_rating`, `only_marketable` (default true), `has_discount` and `min_discount` are applied to the fetched page. Responses report `filters_applied_to_this_page`, `price_filter_sent_upstream` and `filters_note` (plus `fetched_from_digikala`, `matched_on_page` and `returned` on list tools) so a caller can tell a market-wide filter from a page-local one; `has_discount` and `min_discount` filter the page's cards without appearing in `filters_applied_to_this_page`.
- **Ratings.** Digikala scores 0 to 100; cards report stars out of 5. Below 10 reviews the score still comes back, with `rating_low_sample: true`, and `min_rating` refuses to count a thin sample as a match.
- **Sponsored rows.** Cards marked `properties.is_ad` in Digikala's listings are dropped from list projections, so a price-sorted page stays sorted.
- **Empty results** are successful responses with `items: []`, a `message`, attribution and usually a `suggestion` (a few carry only the message and the pager). Usage mistakes and upstream failures come back as errors with an actionable message.
- **Total budget.** A call that hits a Digikala CDN block waits inside a 20 second window; if the block outlasts it, the error asks the caller to retry in 15 to 30 seconds.
- **Filters object (`search_filters`).** `switches` lists the on/off filters Digikala offers for the query, each with upstream `key`, `title` and, when a tool parameter exists, `parameter`. `fast_delivery` maps to `has_jet_shipment_by_seller_or_digikala`, `ready_to_ship` to `has_ready_to_shipment`, `ship_by_seller` to `has_ship_by_seller`, `offline_stock` to `has_offline_shop_stock`, `same_day_delivery` to `nearby_seller_shipment`, `next_day_delivery` to `has_jet_delivery`. Seller types are `trusted`, `official`, `digikala`, `roosta`. The city-scoped shipment option has no boolean parameter and is not listed.

## Discovery

### `digikala_suggest`

Turns colloquial or misspelled wording into Digikala's own search terms, matching category ids and current trends.

| Param | Type | Required | Notes |
|---|---|---|---|
| `query` | string | yes | What the user typed, e.g. `لپ تاپ`, `گوشی سامسونگ` |
| `limit` | number | no | Max items per bucket (default 10, max 25) |

Returns `keywords`, `categories` (`id`, `title`, `keyword`) and `trends`.

### `search_digikala`

Search products with compact cards, filters, sorting and paging.

| Param | Type | Required | Notes |
|---|---|---|---|
| `query` | string | one of query/category_id | Persian or English; folded for yeh/kaf, digits and ZWNJ variants |
| `category_id` | number | no | Scope the search to a category |
| `sort` | string | no | `relevance` · `popular` · `newest` · `best_selling` · `cheapest` · `expensive` · `fastest` · `buyers_choice` · `featured` |
| `page` | number | no | 1-based, capped at 50 |
| `limit` | number | no | Default 10, max 30 |
| `min_price_toman` / `max_price_toman` | number | no | Each reaches Digikala on its own; pair for a range |
| `min_rating` | number | no | 0 to 5; thin samples excluded |
| `only_marketable` | boolean | no | Default true |
| `has_discount` | boolean | no | Only `discount_percent > 0` (page-local) |
| `brand_ids` | number[] | no | Up to 5; from `brand_lookup` or `search_filters` |
| `color_ids` | number[] | no | Up to 3; from `search_filters` `colors` |
| `seller_type` | string | no | `trusted` · `official` · `digikala` · `roosta` |
| `ready_to_ship` | boolean | no | Digikala-warehouse stock |
| `ship_by_seller` | boolean | no | Shipped by the seller |
| `fast_delivery` | boolean | no | Digikala fast shipping (`has_jet_shipment_by_seller_or_digikala`) |
| `offline_stock` | boolean | no | Buyable in person in Tehran |
| `same_day_delivery` | boolean | no | Site's 3-hour delivery (`nearby_seller_shipment`) |
| `next_day_delivery` | boolean | no | Site's fast delivery by Digikala (`has_jet_delivery`) |
| `attribute_filters` | `{attribute_id, option_id}[]` | no | Up to 6 pairs; pairs sharing an attribute id OR together (the key is repeated upstream) |

Returns the cards plus `sort`, `page`, `total_pages`, `total_items_estimate`, `total_hits`, `query_category_ids` (the category Digikala matched the query to), `did_you_mean` / `related_searches` when present, `low_confidence` + `unmatched_terms` when search terms never co-occur, `items_with_all_terms`, `returned_price_range_toman`, filter notes and attribution. Compound words with no result get one retry using the other Persian spellings; `query_used` says which spelling matched.

### `browse_category`

Browse one Digikala category by id.

| Param | Type | Required | Notes |
|---|---|---|---|
| `category_id` | number | yes | E.g. `11` (mobile phones); from `digikala_suggest`, `best_selling` or `query_category_ids` |
| `sort`, `page`, `limit` | | no | Same values as `search_digikala`; default sort `featured` |
| filters | | no | Same filter set as `search_digikala` (`min_price_toman`, `max_price_toman`, `min_rating`, `only_marketable`, `has_discount`, `brand_ids`, `color_ids`, `seller_type`, delivery switches, `attribute_filters`) |

A leaf category returns `items`, `category`, `sort`, pager fields, `breadcrumb`, `page_description`, `total_slots` (how many product slots the page held, which can differ from the card count), `sub_categories` when the page lists any, and the usual price and filter notes. A parent or landing category has no product listing: the response carries `category_page_type: "landing"`, `sub_categories` (with `id`, `title`, `url`, `image`), an empty `items` list and a `suggestion` naming the id to browse next.

### `browse_tag`

Walk a Digikala tag shelf (the curated pages at `digikala.com/tags/<code>/`) by its code.

| Param | Type | Required | Notes |
|---|---|---|---|
| `code` | string | yes | Tag slug from the page address, e.g. `spongebob` (the shelf باب اسفنجی) |
| `sort`, `page`, `limit` | | no | Same values as `search_digikala` (tag pages are not capped at 50) |
| filters | | no | Same filter set as `search_digikala` |

Returns `tag` (`code`, `title`, `url`), pager fields, `total_hits`, cards and filter notes. An unknown code returns an empty envelope with a suggestion. Digikala removed its tag index in December 2026, so a tag name alone cannot be resolved to a code here; use `search_digikala` for name queries.

### `search_filters`

What can be filtered for a query: brands (id, Persian/English titles, match count), colours, categories, real price range, seller types, attribute groups and on/off switches. No products. Cached 10 minutes like a search.

| Param | Type | Required | Notes |
|---|---|---|---|
| `query` | string | yes | E.g. `گوشی`, `لپ تاپ` |

Each `quick_filters` row is one of the site's narrowing chips with a ready-made `use` object to copy into `search_digikala` (colour, brand or attribute filter). Brand options are ranked by upstream match count when counts exist, otherwise alphabetised, with `total_brands` / `brands_truncated` when the list is cut.

### `brand_lookup`

Resolve a brand name (Persian or English) to its Digikala brand id, code and brand page URL.

| Param | Type | Required | Notes |
|---|---|---|---|
| `query` | string | yes | Brand name or part of one, e.g. `ایسوس`, `asus` |
| `limit` | number | no | Default 20, max 50 |

Reads the brand facets Digikala returns for a search of that name (its whole-catalogue endpoint was removed in December 2026) and matches locally: exact titles first, then prefixes, then mid-string hits. Returns `brands` (`id`, `code`, `title_fa`, `title_en`, `premium`, `url`, `match_count`) and `total_matches`. Feed an id into `search_digikala` `brand_ids`; `code` is the slug in `digikala.com/brand/<code>/`.

## One product

### `product_details`

Everything about one product: price, stock, status, seller (name, code, grade, trust flags, stars), warranty, rating, comments/questions counts, colours, badges, image, delivery methods, a cheaper alternative storefront when one exists, `lowest_price_30d_toman`, DigiPlus services, grouped specifications (capped at 60 attributes), expert review and `buyer_summary` (Digikala's own verdict with what buyers liked and disliked).

| Param | Type | Required | Notes |
|---|---|---|---|
| `id` | number | yes | Digikala product id (the dkp number) |
| `spec_group` | string | no | Only this specification group, e.g. `صفحه نمایش` |
| `spec_keyword` | string | no | Only specs whose name or value contains this text, e.g. `رم` |
| `include_comments` | number | no | Include this many recent comments (0 to 5, default 0); costs one extra comments read |
| `include_specs` | boolean | no | Default true; set false to omit specs and save context |

Removed products and unknown ids come back as errors, not invented cards.

### `product_url`

Turn a product id into its shareable URL and title. One cached product read (30-minute cache); the URL is read from Digikala's payload rather than guessed.

| Param | Type | Required |
|---|---|---|
| `id` | number | yes |

### `product_variants`

Every colour/size/offer row of one product: `variant_id`, colour, size, price, discount, stock, seller, seller grade, warranty, lead days, `best_price_last_month`, and offer extras when Digikala ships them (insurance title/premium/covered parts count, delivery providers, free delivery, order limit, instalments, Digiclub points, satisfaction percent). The default card price is often not the cheapest row.

| Param | Type | Required |
|---|---|---|
| `id` | number | yes |

Returns `variants`, `cheapest_variant_toman` and `default_variant_cheapest`.

### `product_sellers`

Every storefront selling one product, cheapest offer first, with Digikala's own performance numbers: grade, trust and official flags, stars, rating count, `total_rate`, `commitment`, `no_return`, `on_time_shipping`, `registration`, offer count, in-stock offers, cheapest price and colours.

| Param | Type | Required |
|---|---|---|
| `id` | number | yes |

### `product_price_chart`

Short rolling price history (about 30 daily points) for one product. Each row is one colour/size series (`chart_index`, `variant_title`, `cheapest_in_window_toman`, `points` with day, prices, seller, warranty, marketable). `current_price_toman` comes from the product payload (`current_price_source: "product_payload"`), not from a chart series. No history returns a suggestion with today's price when available.

| Param | Type | Required |
|---|---|---|
| `id` | number | yes |

### `product_reviews`

Written reviews for one product: rate, title, body, buyer flag, date, likes, dislikes, `advantage` / `disadvantage` (when Digikala supplies them) and buyer photos when present, plus Digikala's aspect-level `sentiment` block (positive / neutral / negative per topic).

| Param | Type | Required | Notes |
|---|---|---|---|
| `id` | number | yes | |
| `sort` | string | no | `likes` (default) · `buyers` · `newest` |
| `page`, `limit` | number | no | Page cap 50; limit default 10, max 30 |
| `buyer_only` | boolean | no | Verified buyers only |
| `min_rate` | number | no | Minimum stars (1 to 5) |

### `product_questions`

Buyer questions with up to two answers each: answer text, sender, `from` (`seller` / `buyer` / `user`), date and expert badge, plus `answer_count` for the full count.

| Param | Type | Required | Notes |
|---|---|---|---|
| `id` | number | yes | |
| `page`, `limit` | number | no | Page cap 50; limit default 10, max 30 |

## Compare and decide

### `compare_products`

Compare 2 to 5 products: price spread, rating, stock, seller grade, warranty, and only the specifications whose values differ (keyed on group + title, identical rows dropped). Unknown ids are reported in `skipped_ids`; one live product plus dead ids is an error.

| Param | Type | Required | Notes |
|---|---|---|---|
| `ids` | number[] | yes | 2 to 5 product ids |
| `spec_group`, `spec_keyword` | string | no | Narrow the compared specifications |

### `find_best_value`

Answer "best X under Y Toman". Walks up to 3 cheapest-sorted pages until the budget is exhausted, keeps in-stock items inside the budget, ranks by rating, then discount, then price, and explains each pick in `why`. The top pick gets its seller graded (`top_pick_seller`, `top_pick_seller_source`: `variant_match`, `product_default` or `search_card`) and its warranty when available. A quality-rescue pass over `buyers_choice` runs when `min_rating` empties the budget list.

| Param | Type | Required | Notes |
|---|---|---|---|
| `query` | string | yes | Product to shop for |
| `budget_toman` | number | yes | Maximum price in Toman (`max_price_toman` accepted as an alias) |
| `min_rating`, `limit`, `pages` | number | no | Rating 0 to 5; limit default 3 max 10; pages default 1 max 3 |
| filters | | no | `brand_ids`, `color_ids`, `seller_type`, `ready_to_ship`, `fast_delivery`, `offline_stock`, `attribute_filters`, `same_day_delivery`, `next_day_delivery` |

### `get_products_batch`

Cards for 1 to 10 product ids in one call (cached 30 minutes per product). Preserves input order; unknown or removed ids go to `missing_ids`; a throttle on some ids while others resolved is reported in `partial_failures`. More than 10 ids is a usage error.

| Param | Type | Required |
|---|---|---|
| `ids` | number[] | yes |

### `similar_products`

Digikala's own similar-product list for a given product (`relationship` carries the list title).

| Param | Type | Required | Notes |
|---|---|---|---|
| `id` | number | yes | |
| `limit` | number | no | Default 10, max 30 |
| `min_price_toman`, `max_price_toman`, `min_rating`, `only_marketable` | | no | Page-local filters (the endpoint takes no parameters) |

## Deals and bestsellers

### `incredible_offers`

Today's Digikala deals from the amazing API.

| Param | Type | Required | Notes |
|---|---|---|---|
| `section` | string | no | `incredible` (default, the paged main list) · `running_out` · `lightening` · `fresh` · `deal_of_the_day` · `teasing` · `early_access` |
| `page` | number | no | Main list only; capped at 100 |
| `sort` | string | no | Main list only: same 9 as search plus `biggest_discount` (26). Default is Digikala's own order |
| `category_id` | number | no | Main list only: one deals category from the response's `categories` (0 or omitted means all) |
| `limit` | number | no | Default 10, max 30 |
| `min_discount` | number | no | Only deals at least this percent off (page-local) |
| `only_marketable` | boolean | no | Default true |
| `only_fresh` | boolean | no | Main list only: newly added deals |
| filters | | no | Main list only upstream, page-local on carousels: `min_price_toman`, `max_price_toman`, `brand_ids`, `color_ids`, `seller_type`, `ready_to_ship`, `ship_by_seller`, `offline_stock`, `same_day_delivery`, `next_day_delivery` |

The main list returns `items`, `section_title`, pager fields, `total_hits`, `categories` (the deals category tabs, each `id`, `title`, `max_discount`), optional `sort`, `incredible_count`, `ending_soon`, price and filter notes. The six other sections are carousels of at most about 20 cards, not paged lists: the response says `total_items_scope: "this section carousel"` and, when page/sort/category_id/only_fresh were passed, adds `section_filters_note` explaining they apply only to the main list. An empty shelf returns a message saying Digikala has no deals there right now.

### `best_selling`

Digikala's site-wide bestseller list with 18 category ids for going deeper.

| Param | Type | Required | Notes |
|---|---|---|---|
| `limit` | number | no | Default 10, max 30 |
| `min_price_toman`, `max_price_toman`, `min_rating`, `only_marketable` | | no | Page-local filters (the endpoint takes no parameters) |

Returns `items`, `categories`, `total_items_estimate` (the whole list) and `total_items_scope: "the whole bestseller list"`.
