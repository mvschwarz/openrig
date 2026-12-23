// The shared recent-window helper: the default window and open items,
// "Show older" asks for the next wider window, and the page's own signal is used, with no shared read.
import test from "node:test";
import assert from "node:assert/strict";
import { windowUrl, windowLine, windowed } from "../web/shell/window.mjs";

const text = (h) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
/** A minimal element: innerHTML, and querySelector for the Show older button and the window line (enough for the helper). */
function fakeEl() {
  const el = { innerHTML: "", btn: null };
  el.querySelector = (sel) => {
    if (sel === "[data-window]") { const m = el.innerHTML.match(/data-window="([^"]*)"/); if (!m) return null; el.btn = { dataset: { window: m[1] }, disabled: false, textContent: "Show older", onclick: null }; return el.btn; }
    if (sel === ".win-line") { return el.innerHTML.includes("win-line") ? { set innerHTML(v) { el.line = v; } } : null; }
    return null;
  };
  return el;
}

test("windowUrl adds ?window= only when asked; windowLine says what's shown and offers Show older while there's more", () => {
  assert.equal(windowUrl("/api/places/needs/items"), "/api/places/needs/items");
  assert.equal(windowUrl("/api/places/needs/items?layer=later", 30), "/api/places/needs/items?layer=later&window=30");
  assert.equal(windowUrl("/x", "all"), "/x?window=all");
  assert.equal(text(windowLine({ days: 14, since: "2026-11-03T00:00:00Z", next: 90 })), "Showing the last 14 days. Show older");
  assert.match(windowLine({ days: 14, next: 90 }), /data-window="90"/);
  assert.equal(text(windowLine({ days: 90, next: "all" })), "Showing the last 90 days. Show everything");
  assert.equal(text(windowLine({ days: 1, next: 7 })), "Showing the last 1 day. Show older");
  assert.equal(windowLine({ days: "all", next: null }), "", "an unbounded 'all' needs no line");
  assert.equal(text(windowLine({ days: "all", next: null, bounded: { limit: 2000, total: 5321 } })), "Showing the newest 2,000 of 5,321.");
  assert.equal(text(windowLine({ days: "all", next: null, bounded: { limit: 2000 } })), "Showing the newest 2,000. Older ones aren&#39;t listed here.");
  assert.ok(!/open item/.test(windowLine({ days: 14, next: 90 })), "open items are never windowed, so never mentioned");
  assert.equal(windowLine(undefined), "", "an answer without a window draws no line");
});

test("windowed: the default window first, Show older asks for next and redraws, the page's signal goes with every request", async () => {
  const asked = [], ctl = new AbortController();
  const answers = { "/l": { items: ["a"], window: { days: 14, next: 30 } }, "/l?window=30": { items: ["a", "b"], window: { days: 30, next: "all" } }, "/l?window=all": { items: ["a", "b", "c"], window: { days: "all", next: null } } };
  const ctx = { api: async (u, init) => { asked.push([u, init?.signal === ctl.signal]); return answers[u]; } };
  const el = fakeEl();
  await windowed(el, ctx, "/l", { render: (d) => `<ul>${d.items.map((i) => `<li>${i}</li>`).join("")}</ul>`, signal: ctl.signal });
  assert.equal(text(el.innerHTML), "a Showing the last 14 days. Show older");
  await el.btn.onclick(); assert.equal(text(el.innerHTML), "a b Showing the last 30 days. Show everything");
  await el.btn.onclick(); assert.equal(text(el.innerHTML), "a b c", "everything, unbounded: no line");
  assert.deepEqual(asked, [["/l", true], ["/l?window=30", true], ["/l?window=all", true]]);
});

test("windowed: a failed first read says why; a failed Show older keeps the list and says so under it; an aborted page draws nothing", async () => {
  const el = fakeEl();
  await windowed(el, { api: async () => ({ ok: false, why: "Core is busy." }) }, "/l", { render: () => "LIST" });
  assert.equal(text(el.innerHTML), "Core is busy.");
  let n = 0; const el2 = fakeEl();
  await windowed(el2, { api: async () => (n++ ? { ok: false, why: "timed out" } : { items: [1], window: { days: 14, next: 30 } }) }, "/l", { render: () => "LIST" });
  await el2.btn.onclick(); assert.match(el2.innerHTML, /^LIST/); assert.equal(el2.line, "Older ones couldn&#39;t be shown: timed out");
  const ctl = new AbortController(), el3 = fakeEl();
  const p = windowed(el3, { api: async () => { ctl.abort(); return { items: [], window: { days: 14, next: null } }; } }, "/l", { render: () => "LIST", signal: ctl.signal });
  await p; assert.equal(el3.innerHTML, "", "an aborted page is left alone");
});
