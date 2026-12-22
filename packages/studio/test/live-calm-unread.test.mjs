import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import { runLevel } from "../web/places/work/live-work.mjs";

// Under load, Core's /api/live/open can answer 502 ("can't list its open requests") at the 15 s gateway. Calm read that as no open
// requests: "Nothing is being worked on right now." beside In flight's work. A failed read says it couldn't read.
const NOW = Date.parse("2026-01-01T12:00:00Z");
async function calm(open) {
  // A stand-in document whose elements keep what was drawn into each one, so the line under the title (workFrame's say) can be read.
  const doc = { createElement: () => mk() };
  function mk() { const e = /** @type {any} */ ({ style: {}, parentNode: null, html: "", ownerDocument: doc, querySelector: () => null, append() {}, insertBefore() {},
    replaceChildren(...kids) { for (const k of kids) k.parentNode = e; e.kids = kids; } }); e._$litPart$ = { _$AI: (v) => { e.html = toHtml(v); } }; return e; }
  const el = mk(), ac = new AbortController();
  const ctx = { href: (v) => JSON.stringify(v), api: async (p) => (p === "/api/live/open" ? open : p.startsWith("/api/live/stuck") || p.startsWith("/api/queue/stuck") ? { ok: false, status: 502 } : { ok: false, status: 404 }) };
  await runLevel(el, { r: { view: "missions" }, ctx, signal: ac.signal, head: { at: 0 }, paint: () => {}, now: () => NOW, win: {} });
  ac.abort();
  return el.__lw?.say?.html ?? "";
}

test("Calm: a failed open read never says nothing is being worked on; it says the open requests couldn't be read", async () => {
  for (const open of [{ ok: false, status: 502, why: "This machine's OpenRig can't list its open requests." }, null, { ok: false, status: 0 }]) {
    const page = await calm(open);
    assert.doesNotMatch(page, /Nothing is being worked on/, JSON.stringify(open));
    assert.match(page, /Studio couldn't read the open requests just now\./, JSON.stringify(open));
  }
  // A read that did answer, with nothing open, still says so.
  assert.match(await calm({ events: [] }), /Nothing is being worked on right now\./);
  assert.doesNotMatch(await calm({ events: [] }), /couldn't read the open requests/);
});
