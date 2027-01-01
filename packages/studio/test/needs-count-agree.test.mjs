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
  assert.equal(formatHistoryCount(20, true, "history"), "20+");
  assert.equal(formatHistoryCount(3, false, "local-cards"), "3 local cards");
  assert.equal(formatHistoryCount(20, true, "local-cards"), "20+ local cards");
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

test("a delayed quick result cannot replace History after its full list arrived", async () => {
  const { default: isolated } = await import("../web/places/needs/index.mjs?late-quick-history");
  const previous = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) };
  globalThis.location = { pathname: "/needs", search: "" };
  globalThis.CSS = { escape: (s) => s };
  try {
    let finishQuick;
    const quick = new Promise((resolve) => { finishQuick = resolve; });
    const ctx = { api: async (url) => {
      if (url.includes("count=1")) return quick;
      if (url.includes("layer=decided")) return { known: true, viewKey: "maya", count: 1, items: [{ id: "answered" }] };
      if (url.includes("/sent")) return { known: true, items: [] };
      return { known: true, viewKey: "maya", items: [], counts: { current: 0 }, layersKnown: false };
    }, href: () => "/needs", store: { get: () => null }, badge() {} };
    const element = () => fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] });
    await isolated.sidebar(element(), { layer: "current", stream: "all" }, ctx, new AbortController().signal);
    const history = element();
    await isolated.sidebar(history, { layer: "decided", stream: "all" }, ctx, new AbortController().signal);
    assert.match(history.innerHTML, /History<\/span><span class="or-tree-count">1</);
    finishQuick({ known: true, viewKey: "maya", count: 2, countScope: "local-cards", items: [] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const current = element();
    await isolated.sidebar(current, { layer: "current", stream: "all" }, ctx, new AbortController().signal);
    assert.match(current.innerHTML, /History<\/span><span class="or-tree-count">1</);
  } finally {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
  }
});

test("answering a remote card does not grow a local closed-item count", async () => {
  for (const scope of ["closed-items", "local-cards"]) {
    const { default: isolated } = await import(`../web/places/needs/index.mjs?remote-${scope}-count`);
    const previous = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
    globalThis.document = { querySelector: () => ({}) };
    globalThis.location = { pathname: "/needs", search: "" };
    globalThis.CSS = { escape: (s) => s };
    try {
      const id = "qitem-remote-count", key = `laptop/${id}`;
      const q = { id: "q1", question: "Proceed?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] };
      const item = { id, machine: "laptop", title: "Remote decision", revision: "r1", layer: "current", open: true,
        assignee: { kind: "you", address: "maya@external" }, from: { kind: "agent", name: "helper", address: "helper@team" },
        ask: { intent: "decision", questions: [q], answers: null } };
      const ctx = { api: async (url, options) => {
        if (options?.method === "POST") return { ok: true, outcome: "recorded", item: { ...item, open: false, ask: { ...item.ask, recorded: { text: "Yes" } } } };
        if (url.includes("count=1")) return { known: true, viewKey: "maya", count: 2, countScope: scope, items: [] };
        if (url.includes("/sent")) return { known: true, items: [] };
        return { known: true, viewKey: "maya", items: [item], counts: { current: 1 }, workstreams: [], unregistered: [], none: 1, canWrite: true, canAnswer: true };
      }, href: () => "/needs", go() {}, badge() {}, refreshSidebar: async () => {}, store: { get: (_key, fallback) => fallback ?? null, set() {} } };
      const element = () => fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null,
        addEventListener(type, listener) { this.listeners[type] = listener; } });
      const side = element();
      await isolated.sidebar(side, { layer: "current", stream: "all" }, ctx, new AbortController().signal);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.match(side.innerHTML, new RegExp(`History</span><span class="or-tree-count">2 ${scope === "closed-items" ? "closed items" : "local cards"}`));
      const page = element();
      await isolated.main(page, { layer: "current", stream: "all", open: key }, ctx, new AbortController().signal);
      await page.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset: { opt: key, q: "q1", o: "yes" } }) } });
      await page.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { decide: key } }) } });
      const after = element();
      await isolated.sidebar(after, { layer: "current", stream: "all" }, ctx, new AbortController().signal);
      assert.match(after.innerHTML, new RegExp(`History</span><span class="or-tree-count">2 ${scope === "closed-items" ? "closed items" : "local cards"}`));
    } finally {
      for (const [key, value] of Object.entries(previous)) if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  }
});

test("the quick closed count grows only for a local card addressed to the viewed person", async () => {
  for (const scope of ["closed-items", "local-cards"]) for (const [who, viewKey, address, count] of [
    ["sam", "maya", "sam@external", 2],
    ["maya", "maya", "maya@external", 3],
    ["human", "human", "human@host", 3],
  ]) {
    const { default: isolated } = await import(`../web/places/needs/index.mjs?local-${scope}-count-${who}`);
    const previous = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
    globalThis.document = { querySelector: () => ({}) };
    globalThis.location = { pathname: "/needs", search: "" };
    globalThis.CSS = { escape: (s) => s };
    try {
      const id = `qitem-${who}-count`;
      const q = { id: "q1", question: "Proceed?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] };
      const item = { id, title: "Local decision", revision: "r1", layer: "current", open: true,
        ...(who === "sam" ? { for: { id: "sam", name: "Sam", address } } : {}),
        assignee: { kind: "you", address }, from: { kind: "agent", name: "helper", address: "helper@team" },
        ask: { intent: "decision", questions: [q], answers: null } };
      const ctx = { api: async (url, options) => {
        if (options?.method === "POST") return { ok: true, outcome: "recorded", item: { ...item, open: false, ask: { ...item.ask, recorded: { text: "Yes" } } } };
        if (url.includes("count=1")) return { known: true, viewKey, count: 2, countScope: scope, items: [] };
        if (url.includes("/sent")) return { known: true, items: [] };
        return { known: true, viewKey, viewAddress: viewKey === "human" ? "human@host" : `${viewKey}@external`, items: [item], counts: { current: 1 }, workstreams: [], unregistered: [], none: 1, canWrite: true, canAnswer: true };
      }, href: () => "/needs", go() {}, badge() {}, refreshSidebar: async () => {}, store: { get: (_key, fallback) => fallback ?? null, set() {} } };
      const element = () => fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null,
        addEventListener(type, listener) { this.listeners[type] = listener; } });
      await isolated.sidebar(element(), { layer: "current", stream: "all" }, ctx, new AbortController().signal);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const page = element();
      await isolated.main(page, { layer: "current", stream: "all", open: id }, ctx, new AbortController().signal);
      await page.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset: { opt: id, q: "q1", o: "yes" } }) } });
      await page.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { decide: id } }) } });
      const after = element();
      await isolated.sidebar(after, { layer: "current", stream: "all" }, ctx, new AbortController().signal);
      assert.match(after.innerHTML, new RegExp(`History</span><span class="or-tree-count">${count} ${scope === "closed-items" ? "closed items" : "local cards"}`));
    } finally {
      for (const [key, value] of Object.entries(previous)) if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  }
});

test("a late answer response does not recount a card already in History", async () => {
  const { default: isolated } = await import("../web/places/needs/index.mjs?late-answer-history-count");
  const previous = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) };
  globalThis.location = { pathname: "/needs", search: "" };
  globalThis.CSS = { escape: (s) => s };
  try {
    const id = "qitem-late-answer", q = { id: "q1", question: "Proceed?", options: [{ id: "yes", label: "Yes" }] };
    const item = { id, title: "Local decision", revision: "r1", layer: "current", open: true,
      assignee: { kind: "you", address: "maya@external" }, from: { kind: "agent", name: "helper", address: "helper@team" },
      ask: { intent: "decision", questions: [q], answers: null } };
    const closed = { ...item, layer: "decided", open: false, ask: { ...item.ask, recorded: { text: "Yes" } } };
    let release;
    const response = new Promise((resolve) => { release = resolve; });
    const ctx = { api: async (url, options) => {
      if (options?.method === "POST") return response;
      if (url.includes("layer=decided")) return { known: true, viewKey: "maya", window: { days: 14 }, count: 1, items: [closed], counts: { decided: 1 }, workstreams: [], unregistered: [], none: 1, canWrite: true, canAnswer: true };
      if (url.includes("count=1")) return { known: true, viewKey: "maya", count: 0, countScope: "local-cards", items: [] };
      if (url.includes("/sent")) return { known: true, items: [] };
      return { known: true, viewKey: "maya", viewAddress: "maya@external", items: [item], counts: { current: 1 }, workstreams: [], unregistered: [], none: 1, canWrite: true, canAnswer: true };
    }, href: () => "/needs", go() {}, badge() {}, refreshSidebar: async () => {}, store: { get: (_key, fallback) => fallback ?? null, set() {} } };
    const element = () => fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null,
      addEventListener(type, listener) { this.listeners[type] = listener; } });
    const page = element();
    await isolated.main(page, { layer: "current", stream: "all", open: id }, ctx, new AbortController().signal);
    await page.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset: { opt: id, q: "q1", o: "yes" } }) } });
    const pending = page.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { decide: id } }) } });
    const history = element();
    await isolated.main(history, { layer: "decided", stream: "all", window: 14 }, ctx, new AbortController().signal);
    release({ ok: true, outcome: "recorded", item: closed });
    await pending;
    const side = element();
    await isolated.sidebar(side, { layer: "current", stream: "all" }, ctx, new AbortController().signal);
    assert.match(side.innerHTML, /History<\/span><span class="or-tree-count">1</);
  } finally {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
  }
});

test("History count follows the selected person and window", async () => {
  const { default: isolated } = await import("../web/places/needs/index.mjs?history-perspective");
  const previous = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) };
  globalThis.location = { pathname: "/needs", search: "" };
  globalThis.CSS = { escape: (s) => s };
  try {
    const context = (viewKey, quick) => ({ api: async (url) => {
      if (url.includes("count=1")) return { known: true, viewKey, window: { days: 14 }, count: quick, countScope: "closed-items", items: [] };
      if (url.includes("layer=decided")) return { known: true, viewKey, window: { days: 90 }, count: 6, items: Array.from({ length: 6 }, (_, id) => ({ id })) };
      if (url.includes("/sent")) return { known: true, items: [] };
      return { known: true, viewKey, items: [], counts: { current: 0 }, layersKnown: false };
    }, href: () => "/needs", store: { get: () => null }, badge() {} });
    const element = () => fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] });
    const show = async (ctx, layer, window) => {
      const e = element();
      await isolated.sidebar(e, { layer, stream: "all", ...(window ? { window } : {}) }, ctx, new AbortController().signal);
      await new Promise((resolve) => setTimeout(resolve, 0));
      return e.innerHTML;
    };
    assert.match(await show(context("maya", 2), "current"), /History<\/span><span class="or-tree-count">2 closed items</);
    const sam = context("sam", 4);
    assert.match(await show(sam, "current"), /History<\/span><span class="or-tree-count">4 closed items</);
    assert.match(await show(sam, "decided", "90"), /History<\/span><span class="or-tree-count">6</);
    assert.match(await show(sam, "current"), /History<\/span><span class="or-tree-count">4 closed items</);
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
