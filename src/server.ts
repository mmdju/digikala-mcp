// Shared MCP server factory: used by index.ts (Node transports) and
// worker.ts (Workers). No node: imports here - must stay portable.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { READ_ONLY, TOOLS } from "./tools.js";
import { UpstreamError } from "./http.js";

export const VERSION = "0.10.0";

// Server-level guidance: cheaper than repeating it in every tool description,
// and it steers the agent before it picks a tool at all. Exported because a
// test asserts every tool is named here.
export const INSTRUCTIONS = [
  "Digikala (Iran's largest marketplace) product intelligence. Read-only, no API key needed.",
  "All prices are in Toman (1 Toman = 10 Rial) and change constantly - always link the product URL so the user can confirm.",
  "Pick the right entry point: digikala_suggest for vague wording or category ids, brand_lookup for a brand name to its id and brand page code, search_filters for brand/color/attribute ids and the on/off delivery filters,",
  "search_digikala to browse, browse_category to drill into one category id (a landing category lists its sub_categories), browse_tag to walk a tag shelf by its code, find_best_value for any question with a budget or the word 'best',",
  "product_details for one item, product_url for an id to a link, product_variants for every colour/size price,",
  "product_sellers for every storefront behind one product with its performance numbers,",
  "compare_products for 2-5 items, get_products_batch for a shortlist of up to 10, product_reviews and product_questions for opinions,",
  "incredible_offers for today's deals (the main list with categories, or a section carousel), best_selling for what the country is buying, similar_products for alternatives,",
  "product_price_chart for a short price history.",
  "Digikala returns hundreds of KB per page; these tools return compact cards. Keep result limits small and narrow",
  "with only_marketable, min_rating and brand_ids instead of fetching many pages.",
].join(" ");

export function buildServer(): Server {
  const server = new Server(
    { name: "digikala-mcp", version: VERSION },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: { ...t.inputSchema, additionalProperties: false },
      annotations: READ_ONLY,
    })),
  }));

  // Optional failure hook, wired by worker.ts (D1) and left unset on Node.
  // Only upstream failures (blocked / network / 5xx) are reported - usage
  // errors are the caller's own mistake and would only add noise.
  type FailureReport = { tool: string; kind: string; status?: number; upstreamPath?: string; productId?: number };
  let onFailure: ((r: FailureReport) => void) | null = null;
  (server as { reportFailure?: (fn: (r: FailureReport) => void) => void }).reportFailure = (fn) => {
    onFailure = fn;
  };

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = TOOLS.find((t) => t.name === req.params.name);
    if (!tool) {
      return {
        content: [{ type: "text", text: `Unknown tool '${req.params.name}'. Available: ${TOOLS.map((t) => t.name).join(", ")}.` }],
        isError: true,
      };
    }
    try {
      const args = (req.params.arguments || {}) as Record<string, unknown>;
      const data = await tool.run(args);
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    } catch (err) {
      if (err instanceof UpstreamError && err.kind !== "usage" && onFailure) {
        const withPath = err as UpstreamError & { upstreamPath?: string };
        const rawId = (req.params.arguments as Record<string, unknown> | undefined)?.id;
        const productId = typeof rawId === "number" && rawId > 0 ? Math.floor(rawId) : undefined;
        try {
          onFailure({ tool: tool.name, kind: err.kind, status: err.status, upstreamPath: withPath.upstreamPath, productId });
        } catch {
          /* reporting must never break the response */
        }
      }
      const message =
        err instanceof UpstreamError
          ? err.message
          : `Unexpected error: ${err instanceof Error ? err.message : String(err)}`;
      return { content: [{ type: "text", text: message }], isError: true };
    }
  });

  return server;
}