// Work's sidebar folds like Agents' explorer (the kit's tree.mjs): a project's row opens and closes its missions and services, a mission's
// its slices. Defaults: the page's own project and mission are always open; a project with more than six missions and services starts
// closed, a mission with more than six slices too. The person's own choices are kept in this browser by machine and folder path (never by
// name), and the tree draws the same when storage throws. A quick view with nothing in it keeps its row, greyed. Invented names only.
import test from "node:test"; import assert from "node:assert/strict";
import { fakeEl } from "./browser/tpl-string.mjs";
import workPlace, { placeKey, keptOpen, keepOpen, _forgetOpen } from "../web/places/work/index.mjs";

const KEY = "studio:-:work:tree.open";
const folder = (machine, path) => ({ root: machine ? `m:${machine}:work` : "work", path });
const sl = (n) => Array.from({ length: n }, (_, i) => ({ key: `s${i}`, id: null, aliases: [], title: `Step ${i}` }));
/** A project's own read: missions (with n slices each) and services, every folder under <path>/missions/<id> on that machine. */
function project({ id, title, machine = "", path = id, missions = [], services = [] }) {
  const m = (x, svc) => ({ id: x.id, ok: true, recordedId: null, title: x.title ?? x.id, workshape: svc ? "service" : "sdlc", shape: null,
    folder: folder(machine, `${path}/missions/${x.id}`), slices: sl(x.slices ?? 0), ...(svc ? { service: { open: 0 } } : {}) });
  return { ok: true, project: id, title, missions: [...missions.map((x) => m(x, false)), ...services.map((x) => m(x, true))] };
}
/** The items' tags: every slice of every mission has one open item, so the tree lists it. */
const tags = (p) => ({ id: p.project, count: 1, missions: p.missions.map((m) => ({ id: m.id, count: m.slices.length, slices: m.slices.map((s) => ({ id: s.key, count: 1 })) })) });
const BIG = project({ id: "harbor", title: "Harbor", path: "harbor", missions: [1, 2, 3, 4].map((n) => ({ id: `hm${n}`, title: `Dock ${n}` })),
  services: [1, 2, 3, 4, 5].map((n) => ({ id: `hs${n}`, title: `Crane ${n}`, slices: 1 })) });
const SMALL = project({ id: "orchard", title: "Orchard", missions: [{ id: "om1", title: "Pruning", slices: 7 }, { id: "om2", title: "Picking", slices: 2 }] });

async function side(route, projects, { views = { "in-flight": 3, "needs-you": 1 }, store } = {}) {
  const el = fakeEl({ innerHTML: "" }), byId = new Map(projects.map((p) => [p.project, p]));
  const api = async (p) => p.endsWith("/tree") ? { ok: true, tree: { views, workstreams: [], agents: [], projects: projects.map(tags) } }
    : p.endsWith("/projects") ? { ok: true, projects: [] }
    : p.includes("missions=1") ? byId.get(new URLSearchParams(p.split("?")[1]).get("project")) ?? { ok: false }
    : p.startsWith("/api/places/decisions/") ? { ok: true, active: 0 } : p === "/api/places/needs/badge" ? null : { ok: false, status: 404 };
  await workPlace.sidebar(el, route, { href: (t) => JSON.stringify(t), api, ...(store ? { store } : {}) }, new AbortController().signal);
  return el.innerHTML;
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A row's toggle by its label: open, its group's id and key, and whether that group is in the page and hidden. */
function toggle(H, label, nth = 0) {
  // The toggle may carry its row's glyph (a mission's flag is its disclosure, the arrow on hover).
  const all = [...H.matchAll(new RegExp(`<button class="or-tree-toggle(?: [^"]*)?" type="button"(?: data-key="([^"]*)")? aria-expanded="(true|false)" aria-controls="([^"]+)" aria-label="${esc(label)}">(?:<span class="wk-ic"[^>]*>[^<]*</span>)?</button>`, "g"))];
  const m = all[nth]; if (!m) return null;
  const g = new RegExp(`<div class="or-tree-group" id="${esc(m[3])}"( hidden="")?>`).exec(H);
  return { open: m[2] === "true", key: m[1] ?? "", controls: m[3], group: !!g, hidden: !!g?.[1] };
}
/** Stub this browser's storage for one call. */
async function withStorage(storage, fn) {
  const was = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, ...(typeof storage === "function" ? { get: storage } : { value: storage, writable: true }) });
  _forgetOpen();
  try { return await fn(); } finally { if (was) Object.defineProperty(globalThis, "localStorage", was); else delete globalThis.localStorage; _forgetOpen(); }
}
const kept = (o) => ({ getItem: (k) => (k === KEY ? JSON.stringify(o) : null), setItem() {}, removeItem() {} });
const none = kept({});

test("a project with more than six missions and services starts closed; a small one open; a mission with more than six slices closed", async () => {
  await withStorage(none, async () => {
    const H = await side({ view: "in-flight" }, [BIG, SMALL]);
    // Harbor: 4 missions + 5 services = 9. Its row is drawn under Missions and again under Services, one choice for both.
    assert.deepEqual([toggle(H, "Harbor").open, toggle(H, "Harbor", 1).open], [false, false]);
    assert.deepEqual([toggle(H, "Harbor").hidden, toggle(H, "Harbor", 1).hidden], [true, true]);
    assert.equal(toggle(H, "Harbor").key, toggle(H, "Harbor", 1).key, "both rows are one choice");
    assert.ok(H.includes("Dock 1") && H.includes("Crane 5"), "a closed project's rows are drawn, folded");
    assert.equal(toggle(H, "Orchard").open, true, "2 missions: open");
    assert.equal(toggle(H, "Pruning").open, false, "7 slices: closed");
    assert.equal(toggle(H, "Picking").open, true, "2 slices: open");
    assert.equal(toggle(H, "Crane 1").open, false, "a service's areas stay folded off its own page, as before");
    // Every tree row has one lead column: a leaf's glyph in the spacer, so names line up at every level; the views take none.
    assert.match(H, /<div class="or-tree-row" data-level="2"><span class="or-tree-spacer wk-lead"><span class="wk-ic" data-ic="slice" aria-hidden="true">◔<\/span><\/span><a class="or-tree-item"[^>]*><span class="or-tree-label"><span class="nm">Step 0/);
    assert.match(H, /<div class="or-tree-row" data-level="1"><span class="or-tree-spacer wk-lead"><span class="wk-ic" data-ic="mission" aria-hidden="true">⚑<\/span><\/span><a class="or-tree-item"[^>]*><span class="or-tree-label"><span class="nm">Dock 1/);
    assert.match(H, /<details class="or-tree-fold wk-fold wk-views"(?: open="")? data-views><summary class="or-tree-head wk-viewssum">Views<span class="or-tree-count">\d+<\/span><\/summary><div class="or-tree-row" data-level="0"><a class="or-tree-item"/);
  });
});

test("the page's own project and mission are always open, even when the person closed them", async () => {
  const closedAll = { [placeKey(folder("", "harbor/missions/hm1"), 2)]: false, [placeKey(folder("", "orchard/missions/om1"))]: false, [placeKey(folder("", "orchard/missions/om1"), 2)]: false };
  await withStorage(kept(closedAll), async () => {
    const H = await side({ mission: "om1", project: "orchard" }, [BIG, SMALL]);
    assert.equal(toggle(H, "Orchard").open, true); assert.equal(toggle(H, "Pruning").open, true, "its 7 slices open on its own page");
    assert.equal(toggle(H, "Harbor").open, false, "another project keeps the person's choice");
    // A slice's page that names only its slice: its mission and project are the page's own too.
    const S = await side({ slice: "s3" }, [SMALL]);
    assert.equal(toggle(S, "Pruning").open, true); assert.equal(toggle(S, "Orchard").open, true);
    // A big project is open on its own page.
    const B = await side({ project: "harbor" }, [BIG, SMALL]);
    assert.deepEqual([toggle(B, "Harbor").open, toggle(B, "Harbor", 1).open], [true, true]);
  });
});

test("every toggle names its group: aria-expanded, aria-controls to the group's id, hidden only when closed", async () => {
  await withStorage(none, async () => {
    const H = await side({ view: "in-flight" }, [BIG, SMALL]);
    const ts = [...H.matchAll(/<button class="or-tree-toggle[^"]*"[^>]*aria-expanded="(true|false)" aria-controls="([^"]+)"/g)];
    assert.ok(ts.length >= 9, "projects, missions with slices, services with areas");
    const ids = ts.map((m) => m[2]);
    assert.equal(new Set(ids).size, ids.length, "one group per toggle");
    for (const [, open, id] of ts) {
      const g = new RegExp(`<div class="or-tree-group" id="${esc(id)}"( hidden="")?>`).exec(H);
      assert.ok(g, `group ${id} is in the page`); assert.equal(!g[1], open === "true", `group ${id} hidden only when closed`);
    }
  });
});

test("a remembered choice overrides the default, kept by machine and folder path: two projects of one name on two machines are separate", async () => {
  const a = project({ id: "atlas-a", title: "Atlas", machine: "mA", path: "atlas", missions: [{ id: "m1", title: "Maps" }] });
  const b = project({ id: "atlas-b", title: "Atlas", machine: "mB", path: "atlas", missions: [{ id: "m1", title: "Maps" }] });
  assert.equal(placeKey(a.missions[0].folder, 2), "mA|work/atlas"); assert.equal(placeKey(b.missions[0].folder, 2), "mB|work/atlas");
  assert.equal(placeKey(folder("", "atlas/missions/m1")), "here|work/atlas/missions/m1", "this machine's own folders");
  assert.equal(placeKey({ root: "work", path: "atlas/m1" }, 2), "", "not a mission folder: no key, nothing remembered");
  await withStorage(kept({ "mA|work/atlas": false, [placeKey(folder("", "harbor/missions/hm1"), 2)]: true }), async () => {
    const H = await side({ view: "in-flight" }, [a, b, BIG]);
    const both = [toggle(H, "Atlas"), toggle(H, "Atlas", 1)];
    assert.deepEqual(both.map((t) => [t.key, t.open]), [["mA|work/atlas", false], ["mB|work/atlas", true]], "the same name on another machine keeps its own default");
    assert.equal(toggle(H, "Harbor").open, true, "remembered open beats the big project's closed default");
  });
});

test("the person's choice is written to this browser and kept on the page; storage that throws still draws the tree", async () => {
  /** @type {Record<string, string>} */ const box = {};
  await withStorage({ getItem: (k) => box[k] ?? null, setItem: (k, v) => { box[k] = v; }, removeItem() {} }, async () => {
    keepOpen({}, "mA|work/atlas", false);
    assert.deepEqual(JSON.parse(box[KEY]), { "mA|work/atlas": false });
    assert.deepEqual(keptOpen({}), { "mA|work/atlas": false });
  });
  const off = () => { throw new Error("storage is off"); };
  await withStorage(off, async () => {
    const store = { get: off, set: off };
    keepOpen({ store }, "mB|work/atlas", false);   // never throws
    assert.deepEqual(keptOpen({ store }), { "mB|work/atlas": false }, "this page remembers it");
    _forgetOpen();
    const H = await side({ view: "in-flight" }, [BIG, SMALL], { store });
    assert.equal(toggle(H, "Harbor").open, false); assert.equal(toggle(H, "Orchard").open, true);
    assert.match(H, /<span>In flight<\/span>/);
  });
  await withStorage({ getItem: () => "not json{", setItem: off, removeItem: off }, async () => {
    const H = await side({ view: "in-flight" }, [SMALL]);
    assert.equal(toggle(H, "Orchard").open, true, "an unreadable record is no record");
  });
});

test("a toggle is kept by its key and a project's other row follows it (the kit's or-tree-toggle event)", async () => {
  await withStorage(none, async () => {
    const fired = /** @type {any[]} */ ([]), set = /** @type {any[]} */ ([]);
    const t = (key) => ({ dataset: { key }, setAttribute: (n, v) => set.push([key, n, v]), getAttribute: () => null });
    const one = t("here|work/harbor"), twin = t("here|work/harbor"), other = t("here|work/orchard");
    const nav = { addEventListener: (type, fn) => fired.push([type, fn]), querySelectorAll: () => [one, twin, other] };
    const el = fakeEl({ innerHTML: "", querySelector: (s) => (s === ".wk-side > nav.or-tree" ? nav : null) });
    const api = async (p) => p.endsWith("/tree") ? { ok: true, tree: { views: {}, workstreams: [], agents: [], projects: [] } } : { ok: false, status: 404 };
    await workPlace.sidebar(el, { view: "in-flight" }, { href: (x) => JSON.stringify(x), api }, new AbortController().signal);
    assert.deepEqual(fired.map(([type]) => type), ["click", "or-tree-toggle"], "wired once, however often the tree redraws");
    fired[1][1]({ target: one, detail: { id: "wkg0", open: false } });
    assert.deepEqual(keptOpen({}), { "here|work/harbor": false });
    assert.deepEqual(set, [["here|work/harbor", "aria-expanded", "false"]], "only the twin row follows");
  });
});

test("a toggle is kept under the workspace drawn last, when the same tree is drawn again for another workspace", async () => {
  const wrote = /** @type {string[]} */ ([]);
  await withStorage({ getItem: () => null, setItem: (k) => wrote.push(k), removeItem() {} }, async () => {
    const fired = /** @type {any[]} */ ([]);
    const one = { dataset: { key: "here|work/harbor" }, setAttribute() {}, getAttribute: () => null };
    const nav = { addEventListener: (type, fn) => fired.push([type, fn]), querySelectorAll: () => [one] };
    const el = fakeEl({ innerHTML: "", querySelector: (s) => (s === ".wk-side > nav.or-tree" ? nav : null) });
    const api = async (p) => p.endsWith("/tree") ? { ok: true, tree: { views: {}, workstreams: [], agents: [], projects: [] } } : { ok: false, status: 404 };
    for (const workspace of ["north", "south"])
      await workPlace.sidebar(el, { view: "in-flight" }, { workspace, href: (x) => JSON.stringify(x), api }, new AbortController().signal);
    assert.deepEqual(fired.map(([type]) => type), ["click", "or-tree-toggle"], "the same tree is wired once");
    fired[1][1]({ target: one, detail: { id: "wkg0", open: false } });
    assert.deepEqual(wrote, ["studio:south:work:tree.open"], "the second draw's workspace, never the first's");
    assert.deepEqual(keptOpen({ workspace: "south" }), { "here|work/harbor": false });
    assert.deepEqual(keptOpen({ workspace: "north" }), {}, "nothing kept for the workspace no longer on screen");
  });
});

test("In flight and Done always show; another view only while it holds something or is the page's own", async () => {
  await withStorage(none, async () => {
    const H = await side({ view: "in-flight" }, [], { views: { "in-flight": 0, "needs-you": 2, "not-in-a-slice": 0 } });
    assert.match(H, /<div class="or-tree-row wk-zero" data-level="0"><a class="or-tree-item"[^>]*><span class="or-tree-label"><span>In flight<\/span><\/span><span class="or-tree-count">0<\/span>/, "In flight stays, greyed when empty");
    assert.match(H, /<div class="or-tree-row" data-level="0"><a class="or-tree-item"[^>]*><span class="or-tree-label"><span>Needs you<\/span><\/span><span class="or-tree-count">2<\/span>/);
    assert.match(H, /<div class="or-tree-row" data-level="0"><a class="or-tree-item"[^>]*><span class="or-tree-label"><span>Done<\/span>/);
    assert.doesNotMatch(H, /<span>Decisions<\/span>|<span>Not in a mission or service<\/span>/, "an empty bucket isn't listed, so it never reads as unwired");
    const order = ["In flight", "Needs you", "Done"].map((w) => H.indexOf(`<span>${w}</span>`));
    assert.deepEqual([...order].sort((x, y) => x - y), order, "in their order");
    assert.ok(order.every((i) => i > 0) && !/aria-label="(In flight|Needs you|Done)"/.test(H), "never folded");
    const D = await side({ view: "decisions" }, [], { views: { "in-flight": 1 } });
    assert.match(D, /<span>Decisions<\/span>/, "the page's own view is listed, empty or not");
  });
});

test("a project that reads but records nothing isn't a bold name with nothing under it", async () => {
  await withStorage(none, async () => {
    const empty = { ok: true, project: "proj-a", title: null, missions: [] };
    const draw = async (route, count) => { const el = fakeEl({ innerHTML: "" });
      const api = async (p) => p.endsWith("/tree") ? { ok: true, tree: { views: { "in-flight": 1 }, workstreams: [], agents: [], projects: [{ id: "proj-a", count, missions: [] }, tags(SMALL)] } }
        : p.endsWith("/projects") ? { ok: true, projects: [] } : p.includes("missions=1") ? (p.includes("project=proj-a") ? empty : SMALL)
        : p.startsWith("/api/places/decisions/") ? { ok: true, active: 0 } : { ok: false, status: 404 };
      await workPlace.sidebar(el, route, { href: (x) => JSON.stringify(x), api }, new AbortController().signal); return el.innerHTML; };
    const quiet = await draw({ view: "in-flight" }, 0);
    assert.doesNotMatch(quiet, /<b>proj-a<\/b>/, "no open work, not the page's: not listed");
    assert.match(quiet, /Orchard/, "the other projects stay");
    const said = /<b>proj-a<\/b><\/span><span class="or-tree-meta">no missions yet<\/span>/;
    assert.match(await draw({ view: "in-flight" }, 2), said, "open work carries its name: listed, saying it holds nothing yet");
    assert.match(await draw({ project: "proj-a" }, 0), said, "its own page: the same");
  });
});

test("a mission's slices: stuck, waiting and dropped ones carry their dot; proven or closed ones fold into Done (n); its loose work is one row", async () => {
  await withStorage(none, async () => {
    const slice = (key, extra) => ({ key, id: null, aliases: [], title: `Slice 0${key.slice(1)} — ${key}`, ...extra });
    const p = { ok: true, project: "kiln", title: "Kiln", missions: [{ id: "m1", ok: true, recordedId: null, title: "Firing", workshape: "sdlc", shape: null,
      folder: folder("", "kiln/missions/m1"), notInSlice: 3, health: { open: 4, needsYou: 1, stuck: 1 },
      slices: [slice("s1", { run: { open: 1, stuck: 1 } }), slice("s2", { run: { open: 1, needsYou: 1 } }), slice("s3", { run: { open: 0, noOne: true }, scope: { paired: 1, total: 3 } }),
        slice("s4", { run: { open: 0 }, scope: { paired: 2, total: 2 } }), slice("s5", { run: { open: 0 }, scope: { paired: 0, total: 1, status: "closed-deferred" } }), slice("s6", { run: { open: 2 } })] }] };
    const H = await side({ view: "in-flight" }, [p]);
    const row = (k) => (H.match(new RegExp(`<div class="or-tree-row" data-level="2">(?:(?!</div>).)*?${k}</span>(?:(?!<div class="or-tree-row").)*`)) ?? [""])[0];
    assert.match(row("s1"), /<span class="dot bad" title="1 stuck"><\/span>/, "stuck: the danger tone");
    assert.match(row("s2"), /<span class="dot hot" title="1 needs you"><\/span>/, "waiting on a person: amber");
    assert.match(row("s3"), /<span class="dot off" title="No one on this"><\/span>/, "moved, then quiet: hollow");
    assert.doesNotMatch(row("s6"), /class="dot/, "moving: no dot");
    assert.match(H, /<details class="or-tree-fold tclosed wk-done"><summary class="or-tree-row wk-treesum" data-level="2"><span class="or-tree-label">Done \(2\)<\/span><\/summary>/, "proven and closed fold under the live ones");
    const fold = H.slice(H.indexOf("wk-done"));
    assert.ok(fold.includes("s4") && fold.includes("s5") && !fold.includes(">s1<"), "the fold holds s4 and s5 only");
    assert.match(H, /<span class="wk-quietw">3 not in a slice<\/span>/, "the mission's work in no slice is one row");
    assert.ok(H.indexOf("3 not in a slice") < H.indexOf("wk-done"), "before the done fold");
  });
});
