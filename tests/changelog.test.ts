import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CHANGELOG, newer } from "../src/lib/changelog.ts";

test("version comparison", () => {
  assert.ok(newer("0.7.0", "0.6.3"));
  assert.ok(newer("0.10.0", "0.9.2"));
  assert.ok(newer("1.0", "0.99.99"));
  assert.ok(!newer("0.6.3", "0.6.3"));
  assert.ok(!newer("0.6.3", "0.7.0"));
  assert.ok(newer("0.7.0", ""), "nothing seen yet");
});

test("changelog is newest-first and covers the current version", () => {
  for (let i = 1; i < CHANGELOG.length; i++) assert.ok(newer(CHANGELOG[i - 1].version, CHANGELOG[i].version));
  const version = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")).version;
  assert.ok(CHANGELOG.some((r) => r.version === version), `add patch notes for ${version} to src/lib/changelog.ts`);
});
