// A test file the runner never loads is not a test.
//
// `npm test` lists its files explicitly, so a new tests/*.mjs is silently
// skipped until someone reads package.json. Both sibling projects in this
// workspace gate that list; this one did not, which is how a suite can look
// complete while half its files never run.
// Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const TESTS_DIR = new URL(".", import.meta.url);
const script = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts.test;

test("every tests/*.test.mjs file is wired into `npm test`", () => {
  const onDisk = readdirSync(fileURLToPath(TESTS_DIR))
    .filter((f) => f.endsWith(".test.mjs"))
    .sort();
  const unlisted = onDisk.filter((f) => !script.includes(`tests/${f}`));
  assert.deepEqual(unlisted, [], "add these to the `test` script (or they never run)");
  assert.ok(onDisk.length >= 10, `expected the suite files, found ${onDisk.length}`);
});

test("the `test` script lists no file that is gone", () => {
  const listed = [...script.matchAll(/tests\/[\w.-]+\.test\.mjs/g)].map((m) => m[0].slice("tests/".length));
  const onDisk = new Set(readdirSync(fileURLToPath(TESTS_DIR)));
  const missing = listed.filter((f) => !onDisk.has(f));
  assert.deepEqual(missing, [], "the `test` script names files that no longer exist");
});
