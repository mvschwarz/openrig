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

test("Calm: a partial open read never says nothing is being worked on; it says some open requests aren't shown", async () => {
  const page = await calm({ events: [], more: true });
  assert.doesNotMatch(page, /Nothing is being worked on/); assert.match(page, /Some open requests aren't shown\./);
  assert.doesNotMatch(page, /couldn't read the open requests/, "partial is not failed");
});

test("Calm: while the open read is still loading, nothing is said about what's being worked on", async () => {
  let release; const pending = new Promise((ok) => { release = ok; });
  const doc = { createElement: () => mk() };
  function mk() { const e = /** @type {any} */ ({ style: {}, parentNode: null, html: "", ownerDocument: doc, querySelector: () => null, append() {}, insertBefore() {},
    replaceChildren(...kids) { for (const k of kids) k.parentNode = e; e.kids = kids; } }); e._$litPart$ = { _$AI: (v) => { e.html = toHtml(v); } }; return e; }
  const el = mk(), ac = new AbortController();
  const done = runLevel(el, { r: { view: "missions" }, ctx: { href: (v) => JSON.stringify(v), api: async (p) => (p === "/api/live/open" ? pending : { ok: false, status: 404 }) },
    signal: ac.signal, head: { at: 0 }, paint: () => {}, now: () => NOW, win: {} });
  await new Promise((ok) => setTimeout(ok, 10));
  assert.doesNotMatch(el.__lw?.say?.html ?? "", /Nothing is being worked on|couldn't read|aren't shown/, "loading says none of the three");
  release({ events: [] }); await done; ac.abort();
});

test("Live: followLog says when the open snapshot couldn't be read (openFailed), so Live never calls it quiet either", async () => {
  const { followLog } = await import("../web/places/work/live-work.mjs");
  const run = async (open) => {
    const ac = new AbortController();
    const ctx = { api: async (p) => (p === "/api/live/open" ? open : { events: [], next: 0, more: false }) };
    const log = await followLog(ctx, ac.signal, { win: {}, now: () => NOW, onSteps: () => {} }); ac.abort(); return log;
  };
  assert.equal((await run({ ok: false, status: 502 }))?.openFailed, true, "red before: no such state, so the page took an unread snapshot as nothing open");
  assert.equal((await run(null))?.openFailed, true);
  assert.equal((await run({ events: [], more: false }))?.openFailed, false);
  assert.equal((await run({ events: [], more: true }))?.openMore, true);
});

// Live: every render of the line under the title, from the first published steps on, with a failed or partial open snapshot and a history
// that holds a pending request. Red before: the first onSteps drew before the page knew the snapshot's state, so one render said "Nothing is
// being worked on right now; 1 request is waiting." from history alone.
test("Live: no render ever says nothing is being worked on while the open snapshot failed or is partial, even with history steps", async () => {
  const ask = { seq: 10, type: "queue.created", qitemId: "q1", createdAt: new Date(NOW - 60_000).toISOString(), sourceSession: "plan-lead@demo",
    destinationSession: "build-one@demo", summary: "Draw the garden", mission: "garden" };
  for (const open of [{ ok: false, status: 502 }, { events: [], more: true }]) {
    const said = [], doc = { createElement: () => mk() };
    function mk() { const e = /** @type {any} */ ({ style: {}, parentNode: null, html: "", ownerDocument: doc, querySelector: () => null, querySelectorAll: () => [], append() {},
      insertBefore() {}, addEventListener() {}, setAttribute() {}, classList: { toggle() {}, add() {}, remove() {} },
      replaceChildren(...kids) { for (const k of kids) k.parentNode = e; e.kids = kids; } }); e._$litPart$ = { _$AI: (v) => { e.html = toHtml(v); said.push([e, e.html]); } }; return e; }
    const el = mk(), ac = new AbortController();
    const ctx = { href: (v) => JSON.stringify(v), api: async (p) => (p === "/api/live/open" ? open : p.startsWith("/api/live/stuck") ? { ok: false, status: 502 }
      : { events: [ask], next: 10, more: false }) };
    await runLevel(el, { r: { view: "missions", live: true }, ctx, signal: ac.signal, head: { at: 0 }, paint: () => {}, now: () => NOW, win: {} }).catch(() => {});
    const say = el.__lw?.say;
    const sayRenders = said.filter(([e]) => e === say).map(([, h]) => h);
    ac.abort();
    assert.ok(sayRenders.length > 0, `the line was drawn (${JSON.stringify(open)})`);
    for (const h of sayRenders) assert.doesNotMatch(h, /Nothing is being worked on/, `${JSON.stringify(open)}: ${h}`);
    assert.match(sayRenders.at(-1), open.ok === false ? /couldn't read the open requests/ : /Some open requests aren't shown/);
  }
});

// Through the page's shared stale-while-revalidate cache (the shell's ctx.api): an empty snapshot read earlier in the tab, then a read that
// fails. Red before: the second visit got the cached { events: [] } at once and said "Nothing is being worked on right now." while the fresh
// read behind it failed.
test("Calm and Live read the open snapshot fresh: a cached empty answer never says nothing is being worked on while the fresh read fails", async () => {
  const { swrCache } = await import("../web/shell/cache.mjs");
  let t = NOW, n = 0;
  const host = async (p) => (p === "/api/live/open" ? (n++ === 0 ? { events: [] } : { ok: false, status: 502 }) : { events: [], next: 0, more: false });
  const cache = swrCache(host, { now: () => t });
  const visit = async (live) => {
    const said = [], doc = { createElement: () => mk() };
    function mk() { const e = /** @type {any} */ ({ style: {}, parentNode: null, html: "", ownerDocument: doc, querySelector: () => null, querySelectorAll: () => [], append() {},
      insertBefore() {}, addEventListener() {}, setAttribute() {}, classList: { toggle() {}, add() {}, remove() {} },
      replaceChildren(...kids) { for (const k of kids) k.parentNode = e; e.kids = kids; } }); e._$litPart$ = { _$AI: (v) => { e.html = toHtml(v); said.push([e, e.html]); } }; return e; }
    const el = mk(), ac = new AbortController();
    await runLevel(el, { r: { view: "missions", ...(live ? { live: true } : {}) }, ctx: { href: (v) => JSON.stringify(v), api: cache.reader() }, signal: ac.signal,
      head: { at: 0 }, paint: () => {}, now: () => t, win: {} }).catch(() => {});
    ac.abort();
    return said.filter(([e]) => e === el.__lw?.say).map(([, h]) => h);
  };
  const first = await visit(false);
  assert.match(first.at(-1), /Nothing is being worked on right now\./, "the first read was empty: said, truly");
  t += 60_000;
  for (const h of await visit(false)) assert.doesNotMatch(h, /Nothing is being worked on/, `Calm, second visit: ${h}`);
  t += 60_000;
  for (const h of await visit(true)) assert.doesNotMatch(h, /Nothing is being worked on/, `Live, third visit: ${h}`);
});
