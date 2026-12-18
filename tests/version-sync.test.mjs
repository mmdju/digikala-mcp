// The MCP serverInfo version, package.json and the CHANGELOG must agree.
// package.json is the one humans bump; the repo's CHANGELOG is checked so the
// published docs cannot advertise a release this build does not report.
// Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { VERSION } from "../dist/server.js";

test("server.ts VERSION matches package.json", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(VERSION, pkg.version, "bump package.json and re-export, or stop hardcoding twice");
});

test("the CHANGELOG leads with the release this build reports", () => {
  const newest = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8").match(/^## (\d+\.\d+\.\d+)/m)?.[1];
  assert.ok(newest, "the CHANGELOG must lead with a version, not straight into unreleased");
  assert.equal(newest, VERSION, "docs must not advertise a release this build does not report");
});
