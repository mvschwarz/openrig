// Work's Live isn't redrawn by the shell (#5589: it keeps the feed's scroll), and that redraw was what applied the page cache's newer
// answers. Live draws at once from the cache, then reads fresh once and draws in place: at project level the list (with its notes) and
// the roster, at mission level the plan (it carries the mission's items, as the host's does). Each answer is drawn when it arrives,
// unless a later read of the same thing was drawn already. Calm keeps the shell's redraw and reads no more than before. Invented names only.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import workPlace from "../web/places/work/index.mjs";
import { newest } from "../web/places/work/live-work.mjs";

// A stand-in document for the whole file (Live's timers can still run a moment after a page's signal is aborted): each element keeps
// what was last drawn into it.
const css = { sheet: {}, addEventListener() {} };
globalThis.document = { querySelector: () => css, createElement: () => ({ ...css, setAttribute() {} }), head: { appendChild() {} } };
test.after(() => { delete globalThis.document; });

const settle = () => new Promise((r) => setTimeout(r, 20));
const at = new Date().toISOString();
const item = (id, title) => ({ id, title, state: "pending", from: "lead@demo", assignee: "maker@demo", tsCreated: at, tsUpdated: at });
const plan = (fresh) => ({ ok: true, mission: { id: "site", title: "New website" }, slices: [], itemsKnown: true,
  items: [fresh ? item("q2", "Newer item from the host") : item("q1", "Earlier item from the cache")] });

// hold: fresh reads (by path) that never answer, a stalled request. freshPlan: the host's mission plan, in place of plan(true).
async function page(r, { hold = [], freshPlan = null } = {}) {
  const drawn = new Map(), doc = { createElement: () => mk() };
  function mk() { const e = /** @type {any} */ ({ style: {}, parentNode: null, ownerDocument: doc, isConnected: false, querySelector: () => null, querySelectorAll: () => [],
    append(...kids) { for (const k of kids) k.parentNode = e; }, insertBefore(k) { k.parentNode = e; }, addEventListener() {}, setAttribute() {}, removeAttribute() {},
    classList: { toggle() {}, add() {}, remove() {} }, replaceChildren(...kids) { for (const k of kids) k.parentNode = e; } });
    e._$litPart$ = { _$AI: (v) => { drawn.set(e, toHtml(v)); } }; return e; }
  const reads = [], el = mk(), ac = new AbortController();
  // The page cache's answer is an earlier one; the host's (a fresh read) is the newer one.
  const api = async (p, init = {}) => {
    reads.push(`${init.fresh ? "fresh " : ""}${p.split("?")[0]}`);
    if (init.fresh && hold.includes(p.split("?")[0])) return new Promise(() => {});
    if (p.startsWith("/api/places/work/list")) return init.fresh ? { items: [item("q2", "Newer item from the host")], unreadable: 1 } : { items: [item("q1", "Earlier item from the cache")] };
    if (p.startsWith("/api/places/work/plan")) return r.mission ? (init.fresh && freshPlan) || plan(!!init.fresh) : { ok: false, status: 404 };
    if (p === "/api/studio/agents") return { agents: [] };
    return { ok: false, status: 404 };
  };
  try {
    await workPlace.main(el, r, { href: (t) => JSON.stringify(t), me: { name: "Maya" }, api }, ac.signal);
    await settle();
    return { html: [...drawn.values()].join("\n"), reads };
  } finally { ac.abort(); }
}

test("a project in Live: the cached list draws at once, then the fresh list, its notes and the roster are drawn in place", async () => {
  const { html, reads } = await page({ project: "bakery", live: true });
  assert.match(html, /Newer item from the host/);
  assert.doesNotMatch(html, /Earlier item from the cache/);
  assert.match(html, /1 item couldn't be read\./);
  assert.ok(reads.includes("/api/places/work/list") && reads.includes("fresh /api/places/work/list"), reads.join(", "));
  assert.ok(reads.includes("fresh /api/studio/agents"), reads.join(", "));
});

test("a project in Live: a fresh read that doesn't answer holds back nothing else (the list is drawn while the roster waits, and the other way round)", async () => {
  const noRoster = await page({ project: "bakery", live: true }, { hold: ["/api/studio/agents"] });
  assert.match(noRoster.html, /Newer item from the host/); assert.match(noRoster.html, /1 item couldn't be read\./);
  const noList = await page({ project: "bakery", live: true }, { hold: ["/api/places/work/list"] });
  assert.match(noList.html, /Earlier item from the cache/);   // the cached list stays until its fresh read answers
  assert.ok(noList.reads.includes("fresh /api/studio/agents"), noList.reads.join(", "));
});

test("an older answer never replaces a newer one of the same thing; each answer is applied when it arrives", async () => {
  const later = () => { /** @type {any} */ let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
  const ac = new AbortController(), shown = [], one = newest(ac.signal);
  // The second read answers first and is applied; the first one's answer, older, then arrives and is dropped.
  const a = later(), b = later();
  const ra = one(() => a.p, (v) => shown.push(v)), rb = one(() => b.p, (v) => shown.push(v));
  b.open("second"); await rb; a.open("first"); await ra;
  assert.deepEqual(shown, ["second"]);
  // In order, both are applied as they arrive; an unusable answer (null) is skipped and doesn't block a later one.
  const c = later(), e = later(), f = later();
  const rc = one(() => c.p, (v) => shown.push(v)), re = one(() => e.p, (v) => shown.push(v)), rf = one(() => f.p, (v) => shown.push(v));
  c.open("third"); await rc; e.open(null); await re; f.open("fifth"); await rf;
  assert.deepEqual(shown, ["second", "third", "fifth"]);
  // Another thing's reads are numbered apart; after the page goes, nothing is applied.
  const other = newest(ac.signal), g = later(); const rg = other(() => g.p, (v) => shown.push(v));
  ac.abort(); g.open("gone"); await rg;
  assert.deepEqual(shown, ["second", "third", "fifth"]);
});

test("a project in Calm: no extra fresh reads (the shell's redraw still applies newer answers)", async () => {
  const { html, reads } = await page({ project: "bakery" });
  assert.match(html, /Earlier item from the cache/);
  assert.doesNotMatch(html, /couldn't be read/);
  assert.ok(!reads.some((x) => x === "fresh /api/places/work/list" || x === "fresh /api/studio/agents"), reads.join(", "));
});

test("a mission in Live: the plan is read fresh once and its items painted in place (the list isn't read again); in Calm it isn't", async () => {
  const live = await page({ mission: "site", project: "bakery", live: true });
  assert.equal(live.reads.filter((x) => x === "fresh /api/places/work/plan").length, 1, live.reads.join(", "));
  assert.equal(live.reads.filter((x) => x === "fresh /api/places/work/list").length, 0, live.reads.join(", "));
  assert.match(live.html, /Newer item from the host/); assert.doesNotMatch(live.html, /Earlier item from the cache/);
  const calm = await page({ mission: "site", project: "bakery" });
  assert.ok(!calm.reads.some((x) => x === "fresh /api/places/work/plan" || x === "fresh /api/places/work/list"), calm.reads.join(", "));
});

test("a mission in Live: a fresh plan that renames it and records its steps redraws the heading's title and offers the Diagram", async () => {
  const slice = (key) => ({ key, id: key, title: `Slice ${key}`, stage: { key: "build" } });
  const renamed = { ...plan(true), mission: { id: "site", title: "Renamed website" }, slices: [slice("s1"), slice("s2")] };
  const { html } = await page({ mission: "site", project: "bakery", live: true }, { freshPlan: renamed });
  const heading = html.match(/<ol class="lw-lad"[\s\S]*?<\/ol>/g) ?? [], switches = html.match(/<div class="lw-sw">[\s\S]*?<\/div><\/div>/g) ?? [];
  assert.ok(heading.length && heading.every((h) => h.includes("Renamed website") && !h.includes("New website")), heading.join("\n"));
  assert.ok(switches.length && switches.every((s) => />Diagram</.test(s)), switches.join("\n"));
});

test("a mission in Live: a fresh plan whose project was renamed redraws the heading's project name too", async () => {
  // The cached plan names no project title (the heading shows the project's id); the host's names the project as it's called now.
  const renamed = { ...plan(true), mission: { id: "site", title: "New website", project: "bakery", projectTitle: "Corner Bakery" } };
  const { html } = await page({ mission: "site", project: "bakery", live: true }, { freshPlan: renamed });
  const heading = html.match(/<ol class="lw-lad"[\s\S]*?<\/ol>/g) ?? [];
  assert.ok(heading.length && heading.every((h) => h.includes("Corner Bakery")), heading.join("\n"));
});
