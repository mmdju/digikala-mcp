// The surface an agent actually reads: the server instructions it gets at
// initialize, each tool's description, and each parameter's description. None of
// it is code, so no other test catches it drifting - and it did drift: the
// instructions named 9 of the 16 tools, so browse_category, product_url,
// product_price_chart, product_questions, best_selling, similar_products and
// get_products_batch were entry points an agent had no reason to pick. The
// sibling projects in this workspace gate this; this one did not.
// Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TOOLS } from "../dist/tools.js";
import { INSTRUCTIONS, VERSION } from "../dist/server.js";

test("the initialize instructions name every tool", () => {
  assert.ok(INSTRUCTIONS.length > 400, "instructions must actually say something");
  for (const t of TOOLS) {
    assert.ok(INSTRUCTIONS.includes(t.name), `instructions never mention ${t.name}`);
  }
});

test("the tool count the docs advertise is the count we ship", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(TOOLS.length, 19, "a tool was added or removed without updating the copy");
  for (const file of ["README.md", "README_FA.md", "docs/tools.md"]) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.ok(
      new RegExp(`\\b${TOOLS.length}\\b`).test(text) || !/\b\d+ (focused )?tools\b/.test(text),
      `${file} should state ${TOOLS.length} tools`
    );
  }
  assert.ok(pkg.description, "package.json must describe the server");
});

test("the Persian README states the tool count too", () => {
  const text = readFileSync(new URL("../README_FA.md", import.meta.url), "utf8");
  const faDigits = String(TOOLS.length).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
  assert.ok(text.includes(faDigits) || text.includes(String(TOOLS.length)), `README_FA.md should state ${TOOLS.length} tools`);
});

test("the tool reference names every tool, and the public clone agrees when present", async () => {
  const { existsSync } = await import("node:fs");
  const docs = [new URL("../docs/tools.md", import.meta.url)];
  const publicDocs = new URL("../../digikala-mcp-public/docs/tools.md", import.meta.url);
  if (existsSync(publicDocs)) docs.push(publicDocs);
  for (const file of docs) {
    const text = readFileSync(file, "utf8");
    for (const t of TOOLS) {
      assert.ok(text.includes("`" + t.name + "`"), `${file.pathname} never names ${t.name}`);
    }
  }
  if (existsSync(publicDocs)) {
    const pubRoot = new URL("../../digikala-mcp-public/", import.meta.url);
    for (const name of ["README.md", "README_FA.md"]) {
      const text = readFileSync(new URL(name, pubRoot), "utf8");
      const fa = String(TOOLS.length).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
      assert.ok(text.includes(String(TOOLS.length)) || text.includes(fa), `public ${name} should state ${TOOLS.length} tools`);
    }
  }
});

test("every tool declares a name, a description and at least one parameter", () => {
  const seen = new Set();
  for (const t of TOOLS) {
    assert.ok(t.name && /^[a-z0-9_]+$/.test(t.name), `bad tool name ${JSON.stringify(t.name)}`);
    assert.ok(!seen.has(t.name), `duplicate tool name ${t.name}`);
    seen.add(t.name);
    assert.ok(typeof t.description === "string" && t.description.length > 60, `${t.name} needs a real description`);
    const props = t.inputSchema?.properties ?? {};
    assert.ok(Object.keys(props).length > 0 || ["incredible_offers", "best_selling"].includes(t.name),
      `${t.name} declares no parameters`);
    for (const [name, spec] of Object.entries(props)) {
      assert.ok(spec.type || spec.enum || spec.anyOf, `${t.name}.${name} has no type`);
      assert.ok(
        typeof spec.description === "string" && spec.description.length >= 8,
        `${t.name}.${name} needs a real description`
      );
    }
  }
});

test("every required parameter actually exists in the schema", () => {
  for (const t of TOOLS) {
    const props = t.inputSchema?.properties ?? {};
    for (const req of t.inputSchema?.required ?? []) {
      assert.ok(req in props, `${t.name} requires ${req} but does not declare it`);
    }
  }
});

test("price parameters state their unit", () => {
  // A description that omits the unit is how "price: 500" becomes a wrong search.
  for (const t of TOOLS) {
    for (const [name, spec] of Object.entries(t.inputSchema?.properties ?? {})) {
      if (/_toman$/.test(name)) {
        assert.match(spec.description, /Toman/, `${t.name}.${name} must say the unit is Toman`);
      }
    }
  }
});

test("every read-only tool stays read-only in its annotations", async () => {
  const { READ_ONLY } = await import("../dist/tools.js");
  assert.equal(READ_ONLY.readOnlyHint, true);
  assert.equal(READ_ONLY.destructiveHint, false);
  assert.equal(READ_ONLY.idempotentHint, true);
  // The server fetches a live marketplace, so this one is honestly open-world.
  assert.equal(READ_ONLY.openWorldHint, true);
});

test("the whole surface still fits an agent's context", () => {
  const total = TOOLS.reduce((n, t) => n + t.description.length, 0) + INSTRUCTIONS.length;
  assert.ok(total < 12_000, `tool copy is ${total} chars - trim it instead of pushing context out`);
  for (const t of TOOLS) {
    assert.ok(t.description.length < 2500, `${t.name}'s description is ${t.description.length} chars`);
  }
  assert.ok(VERSION.length > 0);
});
