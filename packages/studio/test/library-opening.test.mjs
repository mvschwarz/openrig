// The first Work click must reach the local library, even before intake has filed a project. Feed the actual server's inventory and
// plan into the page: a successful empty library differs from an unread inventory, an ordinary project and a paired-machine Studio.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toHtml } from "./browser/tpl-string.mjs";
import { makeRouter } from "../web/shell/router.mjs";
import work from "../web/places/work/index.mjs";
import { followLibrary, libraryHome } from "../web/places/work/library.mjs";
import { swrCache } from "../web/shell/cache.mjs";
import { handle } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const router = makeRouter([work]), dirs = [];
let saved;
test.beforeEach(() => {
  saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}), createElement: () => ({}), head: { appendChild() {} }, addEventListener() {}, removeEventListener() {}, visibilityState: "visible" };
  globalThis.location = { pathname: "/work", search: "" }; globalThis.CSS = { escape: (s) => s };
});
test.afterEach(() => {
  _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v;
});
function element() {
  const doc = { createElement: () => node() };
  function node() {
    const n = { style: {}, parentNode: null, ownerDocument: doc, children: [], html: null,
      replaceChildren(...children) { for (const c of children) c.parentNode = n; n.children = children; n.html = null; },
      get innerHTML() { return n.html ?? n.children.map((c) => c.innerHTML).join(""); },
      addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null,
      _$litPart$: { _$AI: (v) => { n.html = toHtml(v); } } };
    return n;
  }
  return node();
}
function fixture({ library = true, second = false, machines = { machines: [] }, override = () => undefined } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "library-opening-")), dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "library-opening-data-")); dirs.push(root, dataDir);
  const p = path.join(root, "projects/staff"); fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(p, "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: staff\n  name: Your work\n");
  if (library) fs.writeFileSync(path.join(p, "SOURCES.md"), "# Sources\n\n## Status\nNot started.\n");
  if (second) { const p2 = path.join(root, "projects/other"); fs.mkdirSync(p2); fs.writeFileSync(path.join(p2, "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: other\n"); }
  const cfg = { daemon: "http://invented", daemonId: `invented-${path.basename(root)}`, dataDir, roots: { workspace: root } }, calls = [], navigations = [];
  const ctx = { href: router.href, has: () => false, go: (...args) => navigations.push(args), api: async (url) => {
    calls.push(url); const special = override(url); if (special !== undefined) return special;
    if (url === "/api/places/machines/") return machines;
    if (url === "/api/studio/agents") return { agents: [] };
    if (url === "/api/places/work/latest") return { ok: true, items: [] };
    if (url.startsWith("/api/places/work/")) {
      let body; const u = new URL(url, "http://x");
      await handle({ method: "GET", url: u.href }, {}, { path: u.pathname.slice("/api/places/work".length), cfg, viewer: { owner: true, entityId: "maya" },
        json: (_req, _res, value) => { body = value; return true; },
        // Core's catalog answers with its project list, as Core does (none here); every other read, an empty list.
        daemon: async (p) => (p === "/api/scopes/projects" ? { status: 200, body: { projects: [] } } : { status: 200, body: [] }) });
      return body;
    }
    return { ok: false, status: 404 };
  } };
  return { ctx, calls, navigations, root };
}
test("plain Work replaces its address with the sole library; the actual empty plan renders Missions and starting", async () => {
  const f = fixture(), signal = new AbortController().signal;
  await work.main(element(), router.parse("http://x/work").route, f.ctx, signal);
  assert.deepEqual(f.navigations, [["/work/project/staff", { replace: true }]], "Back does not bounce through the default route");
  assert.ok(!f.calls.some((p) => p.startsWith("/api/places/work/list")), "never paints In progress before redirecting");
  const el = element(); await work.main(el, router.parse("http://x/work/project/staff").route, f.ctx, signal);
  assert.match(el.innerHTML, /Missions/); assert.match(el.innerHTML, /Your Operator is starting/); assert.doesNotMatch(el.innerHTML, /Nothing in flight/);
});
test("In progress remains an explicit address one click away, and a session drawer keeps its current route", async () => {
  const f = fixture(), signal = new AbortController().signal;
  const side = element(); await work.sidebar(side, {}, f.ctx, signal);
  assert.match(side.innerHTML, /href="\/work\/view\/in-flight"/);
  f.calls.length = 0;
  await work.main(element(), router.parse("http://x/work/view/in-flight").route, f.ctx, signal);
  assert.deepEqual(f.navigations, []); assert.ok(!f.calls.includes("/api/places/work/projects"), "explicit In progress never runs the default-library choice");
  assert.equal(work.parse([], { peek: "session:/tmp/test.jsonl" }).opening, undefined);
});
// The usual Work view with a recorded project is the missions overview: these cases never go into one library
// project, and the only move they make is to the overview.
const OVERVIEW = [router.href({ work: { missions: "all" } }), { replace: true }];
test("paired or unread machines, multiple projects and an ordinary project keep the usual Work view: the missions overview, never one library", async () => {
  for (const options of [{ machines: { machines: [{ id: "other", name: "Other" }] } }, { second: true }, { library: false }]) {
    const f = fixture(options); await work.main(element(), router.parse("http://x/work").route, f.ctx, new AbortController().signal);
    assert.deepEqual(f.navigations, [OVERVIEW], JSON.stringify(options));
  }
  const unread = fixture({ machines: null }); await work.main(element(), router.parse("http://x/work").route, unread.ctx, new AbortController().signal);
  assert.deepEqual(unread.navigations, [], "machines unread: Work stays where it is");
});
test("a failed inventory or ambiguous project read never guesses, and an aborted read never navigates", async () => {
  for (const fail of ["/api/places/work/projects", "/api/places/work/plan?project=staff&missions=1&bounded=1"]) {
    const f = fixture({ override: (p) => p === fail ? { ok: false, why: "Can't read this." } : undefined });
    await work.main(element(), router.parse("http://x/work").route, f.ctx, new AbortController().signal);
    // The projects read failed: nothing to go on, no move. The library's own read failed: never a guess at the library, only the overview.
    assert.deepEqual(f.navigations, fail === "/api/places/work/projects" ? [] : [OVERVIEW], fail);
  }
  const abort = new AbortController(), f = fixture({ override: (p) => { if (p === "/api/places/work/projects") abort.abort(); } });
  await work.main(element(), router.parse("http://x/work").route, f.ctx, abort.signal); assert.deepEqual(f.navigations, []);
});

function clock() {
  let id = 0; const timers = new Map(), events = new Map();
  const doc = { visibilityState: "visible", addEventListener: (k, f) => events.set(k, f), removeEventListener: (k) => events.delete(k) };
  return { document: doc, setTimeout: (fn, ms) => { timers.set(++id, { fn, ms }); return id; }, clearTimeout: (n) => timers.delete(n),
    next: () => [...timers.values()][0]?.ms, count: () => timers.size,
    async tick() { const [n, t] = [...timers.entries()][0]; timers.delete(n); await t.fn(); },
    visibility(state) { doc.visibilityState = state; events.get("visibilitychange")?.(); } };
}
test("the actual empty-to-filed plan refreshes without navigation; unchanged reads preserve the view, then completed intake slows", async () => {
  const f = fixture(), ctrl = new AbortController(), win = clock(), url = "/api/places/work/plan?project=staff&missions=1", el = element();
  let paints = 0, redraw;
  const paint = async (api) => { const plan = await api(url); libraryHome(el, { project: "staff" }, { items: [] }, plan, f.ctx, (_el, tpl) => { paints++; el.html = toHtml(tpl); }); return plan; };
  const cache = swrCache(f.ctx.api, { onChange: () => { redraw = paint(cache.reader()); } });
  const api = cache.reader(), first = await paint(api);
  followLibrary(url, first, { api }, ctrl.signal, { win });
  assert.match(el.innerHTML, /Operator is starting/); assert.equal(win.next(), 15_000);
  await win.tick(); assert.equal(paints, 1, "an unchanged plan never redraws, so a menu, Copy or toast stays mounted");
  const p = path.join(f.root, "projects/staff");
  fs.mkdirSync(path.join(p, "missions/orchard/slices"), { recursive: true });
  fs.writeFileSync(path.join(p, "missions/orchard/SPEC.md"), "---\nintent: A neighbourhood newsletter.\n---\n# Orchard\n");
  fs.writeFileSync(path.join(p, "SOURCES.md"), "# Sources\n\n## Status\n1 of 1 sessions read; 0 skipped.\n");
  await win.tick(); await redraw;
  assert.equal(paints, 2); assert.match(el.innerHTML, /Orchard/); assert.doesNotMatch(el.innerHTML, /Operator is starting/);
  assert.equal(win.next(), 120_000, "completed intake uses the slow cadence");
  ctrl.abort(); assert.equal(win.count(), 0);
});
test("library refresh pauses in a hidden tab, while Undo is held and after leaving", async () => {
  const win = clock(), ctrl = new AbortController(); let held = true, reads = 0;
  const plan = { ok: true, library: { status: { reading: true } } };
  followLibrary("/plan", plan, { api: async () => { reads++; return plan; } }, ctrl.signal, { win, busy: () => held });
  await win.tick(); assert.equal(reads, 0, "no read of old data during a correction hold");
  win.visibility("hidden"); assert.equal(win.count(), 0);
  win.visibility("visible"); assert.equal(win.next(), 0); held = false;
  await win.tick(); assert.equal(reads, 1);
  ctrl.abort(); assert.equal(win.count(), 0); win.visibility("visible"); assert.equal(win.count(), 0);
});
