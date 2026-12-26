import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import { runLevel } from "../web/places/work/live-work.mjs";

// The shell's soft redraw (web/shell/app.mjs) rebuilt Live under the person: on a wide window, the "What's happening" feed scrolled back
// with the wheel returned to its top. Live keeps itself current (its log, its stuck reads, reread), so it says so with ctx.live();
// Calm reads its open requests once and still takes the redraw.
const NOW = Date.parse("2026-01-01T12:00:00Z");
async function lives(r) {
  const doc = { createElement: () => mk() };
  function mk() { const e = /** @type {any} */ ({ style: {}, parentNode: null, html: "", ownerDocument: doc, querySelector: () => null, querySelectorAll: () => [], append() {},
    insertBefore() {}, addEventListener() {}, setAttribute() {}, classList: { toggle() {}, add() {}, remove() {} },
    replaceChildren(...kids) { for (const k of kids) k.parentNode = e; e.kids = kids; } }); e._$litPart$ = { _$AI: (v) => { e.html = toHtml(v); } }; return e; }
  const el = mk(), ac = new AbortController();
  let live = 0;
  const ctx = { href: (v) => JSON.stringify(v), live: () => { live++; },
    api: async (p) => (p === "/api/live/open" ? { events: [], more: false } : p.startsWith("/api/live/stuck") ? { ok: false, status: 502 } : { events: [], next: 0, more: false }) };
  await runLevel(el, { r, ctx, signal: ac.signal, head: { at: 0 }, paint: () => {}, now: () => NOW, win: {} }).catch(() => {});
  ac.abort();
  return live;
}

test("Live keeps itself current: it declares itself live, so the shell's redraw leaves its feed where the person scrolled it", async () => {
  assert.equal(await lives({ view: "missions", live: true }), 1);
});

test("Calm still takes the shell's redraw: it doesn't declare itself live", async () => {
  assert.equal(await lives({ view: "missions" }), 0);
});
