// /health has to announce the version the docs advertise.
//
// The number used to live only inside an MCP initialize handshake, so a
// deployment lagging the repo was invisible until someone read the handshake.
// Both transports now report it in /health, and one curl catches the gap.
// Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { VERSION } from "../dist/server.js";
import worker from "../dist/worker.js";

test("the Worker's /health reports ok, the service name and the version", async () => {
  const res = await worker.fetch(new Request("https://digikala-mcp.example/health"));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, service: "digikala-mcp", version: VERSION });
});

test("the version health reports is the one package.json ships", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(VERSION, pkg.version);
});

// The transport rule: GET on the MCP endpoint streams `text/event-stream` or
// answers 405 - nothing else. Answering 200 + HTML did not read as an error to
// a client, it read as a stream that opened and immediately ended, and the
// official TypeScript SDK reconnects to that forever with its attempt counter
// pinned at 0: 193,770 requests on 2026-10-04, 99.8% of this account's
// 100,000/day, at roughly one per second per session. The 405 is the fix, so the
// 405 is the test.
test("GET /mcp refuses a stream request the way the transport spec asks", async () => {
  const stream = await worker.fetch(
    new Request("https://digikala-mcp.example/mcp", { headers: { accept: "text/event-stream" } })
  );
  assert.equal(stream.status, 405, "an SSE client must be turned away, not fed HTML");
  assert.equal(stream.headers.get("allow"), "POST");
  assert.equal(stream.headers.get("cache-control"), "no-store");

  // No Accept header at all: curl, a bot, and the polling clients that send */*.
  const bare = await worker.fetch(new Request("https://digikala-mcp.example/mcp"));
  assert.equal(bare.status, 405, "a client that never asked for HTML must not get HTML");
});

test("the MCP page is still there for a browser, cacheable and font-free", async () => {
  const res = await worker.fetch(
    new Request("https://digikala-mcp.example/mcp", { headers: { accept: "text/html,application/xhtml+xml" } })
  );
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control") || "", /public, max-age=\d+/, "the page must stay cacheable");
  const body = await res.text();
  assert.ok(body.length < 60_000, `GET /mcp is ${body.length} bytes - the fonts belong at /vazirmatn-*.woff2`);
  assert.ok(!body.includes("base64,d09GMg"), "the page must link the fonts, not embed them");
  assert.match(body, /\/vazirmatn-\d{3}\.woff2/);
});

test("the fonts the pages link are actually served", async () => {
  for (const weight of [400, 500, 700, 800]) {
    const res = await worker.fetch(new Request(`https://digikala-mcp.example/vazirmatn-${weight}.woff2`));
    assert.equal(res.status, 200, `vazirmatn-${weight}.woff2`);
    assert.equal(res.headers.get("content-type"), "font/woff2");
    assert.ok((await res.arrayBuffer()).byteLength > 1000);
  }
  const bogus = await worker.fetch(new Request("https://digikala-mcp.example/vazirmatn-999.woff2"));
  assert.equal(bogus.status, 404);
});

test("the landing page links the same fonts instead of embedding them", async () => {
  const res = await worker.fetch(new Request("https://digikala-mcp.example/"));
  const body = await res.text();
  assert.ok(body.length < 120_000, `the landing page is ${body.length} bytes`);
  assert.match(body, /\/vazirmatn-\d{3}\.woff2/);
  assert.ok(!body.includes("base64,d09GMg"), "the landing page must link the fonts, not embed them");
});
