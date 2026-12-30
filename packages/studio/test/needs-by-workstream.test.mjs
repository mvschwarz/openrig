// Needs you, grouped by workstream: with no workstream chosen and the waiting cards spanning more than one, each workstream's cards sit
// under its name, in the sidebar's order (registered, then unregistered as they first appear, then Not linked last), each group in the
// order the person chose. One workstream, or one chosen: one list, no heading. Other views stay one list. Invented values.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs, { waitingGroups } from "../web/places/needs/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

const card = (id, workstream, extra = {}) => ({ id, ...(workstream ? { workstream } : {}), ...extra });
const STREAMS = [{ id: "docs", name: "Docs" }, { id: "payments", name: "Payments" }];
const ids = (g) => g.map(([t, xs]) => [t, xs.map((x) => x.id)]);

test("grouped under each workstream's name, in the sidebar's order, each group in the chosen order; Not linked last", () => {
  const shown = [card("a", "payments"), card("b"), card("c", "docs"), card("d", "ops-night"), card("e", "payments"), card("f", "docs")];
  assert.deepEqual(ids(waitingGroups(shown, { streams: STREAMS })),
    [["Docs", ["c", "f"]], ["Payments", ["a", "e"]], ["ops-night", ["d"]], ["Not linked", ["b"]]]);
  // An unregistered workstream the list doesn't name: the card's own workstream name where it has one, else its id.
  assert.deepEqual(ids(waitingGroups([card("a", "x1", { stream: { name: "Night shift" } }), card("b", "docs")], { streams: STREAMS })),
    [["Docs", ["b"]], ["Night shift", ["a"]]]);
});

test("one list, no heading: all in one workstream, all not linked, a workstream chosen, or nothing waiting", () => {
  assert.deepEqual(ids(waitingGroups([card("a", "docs"), card("b", "docs")], { streams: STREAMS })), [[null, ["a", "b"]]]);
  assert.deepEqual(ids(waitingGroups([card("a"), card("b")], { streams: STREAMS })), [[null, ["a", "b"]]]);
  assert.deepEqual(ids(waitingGroups([card("a", "docs"), card("b", "payments")], { streams: STREAMS, chosen: "docs" })), [[null, ["a", "b"]]]);
  assert.deepEqual(ids(waitingGroups([card("a", "docs"), card("b")], { streams: STREAMS, chosen: "none" })), [[null, ["a", "b"]]]);
  assert.deepEqual(waitingGroups([], { streams: STREAMS }), [[null, []]]);
  // What holds up other work is never its own group (it's said on the card).
  assert.deepEqual(ids(waitingGroups([card("a", "docs", { holdsUp: 3 }), card("b", "docs")])), [[null, ["a", "b"]]]);
});

// ---- the page ----
let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });
const ask = (id, workstream, at) => ({ id, title: `Plan ${id}`, layer: "current", open: true, createdAt: at, updatedAt: at, assignee: { kind: "you", address: "ada@external" },
  from: { kind: "agent", name: "impl", address: "impl@bench" }, reference: { ref: `GEN-${id}` }, ask: { intent: "decision", questions: [] },
  ...(workstream ? { workstream, stream: { name: STREAMS.find((s) => s.id === workstream)?.name ?? workstream } } : {}) });
const page = async (items, route = {}) => {
  const e = fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, addEventListener(t, fn) { this.listeners[t] = fn; } });
  const body = { known: true, viewKey: "ada", items, counts: { current: items.length }, workstreams: STREAMS.map((s) => ({ ...s, count: items.filter((i) => i.workstream === s.id).length })),
    unregistered: [], none: items.filter((i) => !i.workstream).length, canWrite: true, canAnswer: true };
  const ctx = { api: async () => body, href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } };
  const c = new AbortController(); await needs.main(e, { layer: "current", stream: "all", ...route }, ctx, c.signal); c.abort();
  return e.innerHTML;
};
const heads = (h) => [...h.matchAll(/<h3 class="nd-grouph" data-needs-group>([^<]+)<\/h3>/g)].map((m) => m[1]);

test("the page: the waiting cards under their workstreams' names with a count, newest first inside each; a chosen workstream, one list", async () => {
  const at = (h) => new Date(Date.UTC(2026, 11, 17, h)).toISOString();
  const items = [ask("1", "payments", at(1)), ask("2", "docs", at(2)), ask("3", "payments", at(3)), ask("4", "", at(4))];
  const h = await page(items);
  assert.deepEqual(heads(h), ["Docs · 1", "Payments · 2", "Not linked · 1"]);
  const order = [...h.matchAll(/Plan (\d)/g)].map((m) => m[1]).filter((x, k, a) => a.indexOf(x) === k);
  assert.deepEqual(order, ["2", "3", "1", "4"], "Docs; Payments newest first; then Not linked");
  assert.deepEqual(heads(await page(items, { stream: "payments" })), [], "a workstream chosen: one list");
  assert.deepEqual(heads(await page([ask("1", "docs", at(1)), ask("2", "docs", at(2))])), [], "one workstream: no heading");
});
