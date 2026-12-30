// Conformance of Home / Needs you / Work to the design.
import test from "node:test";
import assert from "node:assert/strict";
import needs from "../web/places/needs/index.mjs";
import { fakeEl } from './browser/tpl-string.mjs';   // The places draw with lit-html; this keeps their HTML as text

const signal = new AbortController().signal;
const withGlobals = async (fn) => {
  const before = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) };
  globalThis.CSS = { escape: (s) => s };
  globalThis.location = { pathname: "/needs", search: "" };
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
  }
};
const ask = (id, body) => ({ id, title: `Item ${id}`, revision: "dr-1", layer: "current", body, assignee: { kind: "you", address: "maya@external" },
  from: { kind: "agent", name: "impl", address: "impl@team" }, ask: { intent: "decision", questions: [{ id: "q1", question: "Ship it?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }] } });
const needsCtx = (items) => ({
  api: async (url) => (url.startsWith("/api/studio/files/resolve") ? { ok: false } : { known: true, viewKey: "maya", items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true }),
  href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} }, lead: "lead@team",
});
const el = () => (fakeEl({ innerHTML: "", addEventListener() {}, contains: () => true, querySelector: () => null }));

test("Needs you renders the opened item's body as safe Markdown, never raw HTML", () => withGlobals(async () => {
  const item = ask("md-ask", "# Choose a layout\n\nPick **A4** or Letter.\n\n| Size | Use |\n|---|---|\n| A4 | EU |\n\n<script>alert(1)</script>");
  const e = el();
  await needs.main(e, { layer: "current", stream: "all", open: item.id }, needsCtx([item]), signal);
  assert.match(e.innerHTML, /<h1[^>]*>Choose a layout<\/h1>/);
  assert.match(e.innerHTML, /<strong>A4<\/strong>/);
  assert.match(e.innerHTML, /class="md-table"/);
  assert.doesNotMatch(e.innerHTML, /<script>/); assert.match(e.innerHTML, /&lt;script&gt;/);
  assert.doesNotMatch(e.innerHTML, /# Choose|\*\*A4\*\*/);
}));

test("a long opened item is clipped with Show all, so its options and Decide stay near the top; a short one isn't", () => withGlobals(async () => {
  const long = ask("long-ask", "Reasoning. ".repeat(500) + "FINAL-DETAIL-SENTINEL");
  const short = ask("short-ask", "One line.");
  const a = el();
  await needs.main(a, { layer: "current", stream: "all", open: long.id }, needsCtx([long, short]), signal);
  assert.match(a.innerHTML, /FINAL-DETAIL-SENTINEL/, "the full body remains available beyond4000 characters");
  assert.match(a.innerHTML, /class="why clip"/); assert.match(a.innerHTML, /data-full="long-ask"[^>]*>Show all</);
  assert.ok(a.innerHTML.indexOf('data-full="long-ask"') < a.innerHTML.indexOf('data-decide="long-ask"'), "Show all comes before Decide");
  const b = el();
  await needs.main(b, { layer: "current", stream: "all", open: short.id }, needsCtx([long, short]), signal);
  assert.doesNotMatch(b.innerHTML, /class="why clip"/); assert.doesNotMatch(b.innerHTML, /Show all/);
}));

// Home draws through the template layer, so this check runs in a browser: test/browser/home.html (harness.run()).
