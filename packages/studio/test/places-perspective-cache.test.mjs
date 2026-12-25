import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs from "../web/places/needs/index.mjs";
import work from "../web/places/work/index.mjs";
import { fakeEl, toHtml as htmlString } from './browser/tpl-string.mjs';   // Work draws with lit-html; this keeps its HTML as text

// Place rendering loads its existing stylesheet; this data-isolation test does not need a browser DOM.
let originalDocument;
import { answerTiming as decideTiming } from "../web/places/needs/index.mjs";
// What Decide sends, not its hold (needs-quick-hold.test.mjs): here it sends at once.
decideTiming.decideHoldMs = 0;
beforeEach(() => { originalDocument = globalThis.document; globalThis.document = { querySelector: () => ({}) }; });
afterEach(() => { if (originalDocument === undefined) delete globalThis.document; else globalThis.document = originalDocument; });

const slot = () => (fakeEl({ innerHTML: "" }));
const signal = new AbortController().signal;
const needsRoute = { layer: "current", stream: "all", open: "" };

test("Needs you renders the new context's answer immediately after a perspective change", async () => {
  const a = slot(), b = slot();
  await needs.main(a, needsRoute, { api: async () => ({ known: false, why: "Maya's view" }) }, signal);
  await needs.main(b, needsRoute, { api: async () => ({ known: false, why: "Sam's view" }) }, signal);
  assert.match(a.innerHTML, /Maya/); assert.match(b.innerHTML, /Sam/); assert.doesNotMatch(b.innerHTML, /Maya/);
});

test("Needs you's sidebar and main still share one read within the same render", async () => {
  let calls = 0;
  const ctx = { api: async () => { calls++; return { known: false, why: "Not available" }; } };
  await Promise.all([needs.main(slot(), needsRoute, ctx, signal), needs.sidebar(slot(), needsRoute, ctx, signal)]);
  assert.equal(calls, 1);
});

// Home draws through the template layer, so this check runs in a browser: test/browser/home.html (harness.run()).

test("Work refreshes its person-specific Needs you count for a new render", async () => {
  const a = slot(), b = slot(), r = { view: "in-flight" };
  const ctx = (count) => ({ href: () => "/work", api: async () => ({ ok: true, tree: { workstreams: [], projects: [], agents: [], views: { "needs-you": count } } }) });
  await work.sidebar(a, r, ctx(1), signal); await work.sidebar(b, r, ctx(2), signal);
  assert.match(a.innerHTML, /Needs you[\s\S]*?<span class="or-tree-count">1<\/span>/);
  assert.match(b.innerHTML, /Needs you[\s\S]*?<span class="or-tree-count">2<\/span>/);
});

test("a recorded Maya decision stays in Maya's perspective when Sam's queue opens", async () => {
  const original = globalThis.location, css = globalThis.CSS; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = /** @type {any} */ ({ escape: (s) => s });
  const item = { id: "perspective-ask", title: "Maya decision", revision: "dr-one", layer: "current", assignee: { kind: "you", address: "maya@external" },
    from: { kind: "agent", name: "impl", address: "impl@team" }, reference: { ref: "GEN-0001" }, ask: { intent: "decision", questions: [{ id: "q1", question: "Approve?", options: [{ id: "yes", label: "Yes", recommended: true }] }] } };
  const body = (viewKey, items) => ({ known: true, viewKey, items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true });
  const ctx = (viewKey, items) => ({ api: async (url, opts) => opts?.method === "POST" ? { ok: true, outcome: "recorded", item: { ...item, open: false, state: "done" } } : body(viewKey, items),
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } });
  const el = fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, addEventListener(type, fn) { this.listeners[type] = fn; } });
  try {
    await needs.main(el, { ...needsRoute, open: item.id }, ctx("maya-state", [item]), signal);
    // Maya answers on the open card: its option, then Decide.
    await el.listeners.click({ target: { closest: () => ({ dataset: { opt: item.id, q: "q1", o: "yes" } }) } });
    await el.listeners.click({ target: { closest: () => ({ dataset: { decide: item.id }, setAttribute() {} }) } });
    await needs.main(el, needsRoute, ctx("maya-state", []), signal); assert.match(el.innerHTML, /Maya decision/);
    await needs.main(el, needsRoute, ctx("sam-state", []), signal); assert.doesNotMatch(el.innerHTML, /Maya decision|Decided/);
  } finally { if (original === undefined) delete globalThis.location; else globalThis.location = original; if (css === undefined) delete globalThis.CSS; else globalThis.CSS = css; }
});
