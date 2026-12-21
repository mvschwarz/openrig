// Needs you's count says "n+" in the same cases everywhere: the heading, the Current tile and the page's own badge
// (with a paired machine down, the heading read "3+ waiting" while the tile and the badge on the Needs you page read "3").
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import needs, { incompleteOf, formatHistoryCount } from "../web/places/needs/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

test("History's quick closed-item count names its scope until the full list is read", () => {
  assert.equal(formatHistoryCount(8, false, "closed-items"), "8 closed items");
  assert.equal(formatHistoryCount(200, true, "closed-items"), "200+ closed items");
  assert.equal(formatHistoryCount(3, false, "history"), "3");
  assert.equal(formatHistoryCount(null, false, "history"), null);
});

test("the sidebar replaces its scoped quick count with the opened History list count", async () => {
  const previous = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) };
  globalThis.location = { pathname: "/needs", search: "" };
  globalThis.CSS = { escape: (s) => s };
  try {
    const calls = [];
    const ctx = { api: async (url) => {
      calls.push(url);
      if (url.includes("count=1")) return { known: true, count: 2, countScope: "closed-items", items: [] };
      if (url.includes("layer=decided")) return { known: true, count: 1, items: [{ id: "answered" }] };
      if (url.includes("/sent")) return { known: true, items: [] };
      return { known: true, viewKey: "maya", items: [], counts: { current: 0 }, layersKnown: false };
    }, href: () => "/needs", store: { get: () => null }, badge() {} };
    const element = () => fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] });
    const current = element();
    await needs.sidebar(current, { layer: "current", stream: "all" }, ctx, new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.match(current.innerHTML, /History<\/span><span class="or-tree-count">2 closed items</);
    const history = element();
    await needs.sidebar(history, { layer: "decided", stream: "all" }, ctx, new AbortController().signal);
    assert.match(history.innerHTML, /History<\/span><span class="or-tree-count">1</);
    assert.equal(calls.filter((url) => url.includes("count=1")).length, 1);
  } finally {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
  }
});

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
