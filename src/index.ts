// digikala-mcp (Node): stdio by default, Streamable HTTP with --http.
import { createServer } from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { MAX_BODY_BYTES, PORT } from "./config.js";
import { buildServer, VERSION } from "./server.js";
import { LANDING, MCP_PAGE } from "./landing.js";
import { FONT_BIN } from "./fonts.js";

// Browser-based MCP clients cannot POST /mcp without CORS (same as worker.ts).
const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, GET, OPTIONS",
  "access-control-allow-headers": "content-type, mcp-session-id, mcp-protocol-version, authorization",
  "access-control-expose-headers": "mcp-session-id",
};

async function main() {
  if (process.argv.includes("--http")) {
    // Stateless: every POST is self-contained. The SDK requires a fresh
    // transport (and therefore a fresh Server) per request. There is no
    // request limiter in this local entry; a self-hosted public instance should
    // put one in front of the process (the Workers entry uses Cloudflare's
    // rate limiting binding instead).
    const http = createServer((req, res) => {
      if (req.method === "OPTIONS" && req.url === "/mcp") {
        res.writeHead(204, { ...CORS_HEADERS, "access-control-max-age": "86400" }).end();
        return;
      }
      if (req.method === "POST" && req.url === "/mcp") {
        res.setHeader("access-control-allow-origin", CORS_HEADERS["access-control-allow-origin"]);
        res.setHeader("access-control-expose-headers", CORS_HEADERS["access-control-expose-headers"]);
        let body = "";
        let tooBig = false;
        req.on("data", (c: Buffer | string) => {
          if (tooBig) return;
          body += c;
          // B1: unbounded bodies OOM the process before routing runs.
          if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
            tooBig = true;
            body = "";
            try {
              req.destroy();
            } catch {
              /* ignore */
            }
            if (!res.headersSent) res.writeHead(413).end("Body too large");
          }
        });
        req.on("end", async () => {
          if (tooBig || res.writableEnded) return;
          let parsed: unknown;
          try {
            parsed = body ? JSON.parse(body) : undefined;
          } catch {
            if (!res.headersSent) res.writeHead(400).end("Bad request: invalid JSON");
            return;
          }
          const reqServer = buildServer();
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
          try {
            await reqServer.connect(transport);
            await transport.handleRequest(req, res, parsed as any);
          } catch {
            if (!res.headersSent) res.writeHead(400).end("Bad request");
          } finally {
            try { await transport.close(); } catch { /* ignore */ }
            try { await reqServer.close(); } catch { /* ignore */ }
          }
        });
      } else if (req.method === "GET" && req.url === "/health") {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ ok: true, service: "digikala-mcp", version: VERSION }));
      } else if (req.method === "GET" && (req.url === "/" || req.url === "")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(LANDING);
      } else if (req.method === "GET" && (req.url === "/mcp" || (req.url || "").startsWith("/mcp?"))) {
        // Same rule as worker.ts: the transport is GET-stream-or-405, and a
        // browser is the only client that asks for text/html.
        const accept = String(req.headers.accept || "").toLowerCase();
        if (accept.includes("text/html") && !accept.includes("text/event-stream")) {
          res
            .writeHead(200, {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "public, max-age=300",
            })
            .end(MCP_PAGE);
        } else {
          res
            .writeHead(405, {
              allow: "POST",
              "content-type": "text/plain; charset=utf-8",
              "cache-control": "no-store",
            })
            .end("Method Not Allowed: this server is stateless, POST to /mcp.");
        }
      } else if (req.method === "GET" && /^\/vazirmatn-\d{3}\.woff2(\?.*)?$/.test(req.url || "")) {
        // Both landing pages link these instead of inlining them - inlining is
        // what made GET /mcp a 283 KB response. worker.ts serves them too.
        const weight = Number(/\/vazirmatn-(\d{3})\.woff2/.exec(req.url || "")?.[1]);
        const font = FONT_BIN[weight];
        if (!font) {
          res.writeHead(404).end("Not found");
        } else {
          res
            .writeHead(200, {
              "content-type": "font/woff2",
              "cache-control": "public, max-age=31536000, immutable",
            })
            .end(Buffer.from(font));
        }
      } else {
        res.writeHead(404).end("Not found. POST /mcp for MCP, GET /health for health.");
      }
    });
    http.listen(PORT, () => console.error(`digikala-mcp HTTP on :${PORT}/mcp`));
  } else {
    await buildServer().connect(new StdioServerTransport());
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});