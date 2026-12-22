// Needs you's count says "n+" in the same cases everywhere: the heading, the Current tile and the page's own badge
// (with a paired machine down, the heading read "3+ waiting" while the tile and the badge on the Needs you page read "3").
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { incompleteOf } from "../web/places/needs/index.mjs";

test("a partial read (a machine down) makes Needs you's count incomplete, as a failed refresh does", () => {
  assert.equal(incompleteOf({ partial: "machine-b couldn't be checked just now" }), true);
  assert.equal(incompleteOf({ refresh: "failed" }), true);
  assert.equal(incompleteOf({ partial: null, refresh: "running" }), false);
  assert.equal(incompleteOf(null), false);
});

test("the heading, the Current tile and the page's badge all take the one test", () => {
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.equal((src.match(/atLeast\(d\.counts\?\.current \?\? 0, incompleteOf\(d\)\)/g) ?? []).length, 2, "both Current tiles");
  assert.match(src, /const incomplete = \(\) => incompleteOf\(d\);/, "the heading");
  assert.match(src, /atLeast\(typeof data\.yours === "number" \? data\.yours : data\.counts\.current \?\? 0, incompleteOf\(data\)\)/, "the page's own badge: what waits on the viewed person, under the same test");
});
