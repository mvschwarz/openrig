// Work's sidebar on a fleet primary fills in machine by machine: each machine's projects come with their own reads, and the biggest can
// take most of a minute. While any machine is still being read, one waiting mark under the projects already shown names it; a machine that
// couldn't be read keeps its own line instead; the mark goes once every machine has answered. The machines' work above a list says it's
// reading too, never "can't read" before it knows; a mission's own page isn't headed by it. Invented machines and projects.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { fakeEl, toHtml } from "./browser/tpl-string.mjs";
import workPlace from "../web/places/work/index.mjs";
import { machinesReading } from "../web/places/work/filling.mjs";
import { WKWORDS } from "../web/places/work/list.mjs";
import { waiting } from "../web/kit/waiting.mjs";

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}), createElement: () => ({}), head: { appendChild() {} }, addEventListener() {}, removeEventListener() {}, visibilityState: "visible" }; globalThis.location = { pathname: "/", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const M = (id, name, projects) => ({ id, name, projects });
const none = () => false;

test("the machines still being read: one by name, a machine whose projects have all answered isn't, nor one that couldn't be read", () => {
  const ms = [M("dock", "Dock", ["ops"]), M("laptop", "Rosa's laptop", ["nwx", "web"]), M("mini", "Mac mini", ["lab"])];
  assert.deepEqual(machinesReading(ms, none), ["Dock", "Rosa's laptop", "Mac mini"]);
  assert.deepEqual(machinesReading(ms, (id) => id !== "web"), ["Rosa's laptop"], "one of its projects still on the way");
  assert.deepEqual(machinesReading(ms, () => true), [], "every machine answered");
  assert.deepEqual(machinesReading(ms, none, [{ id: "laptop", name: "Rosa's laptop", asOf: null }]), ["Dock", "Mac mini"], "a failed machine by its id");
  assert.deepEqual(machinesReading(ms, none, [{ name: "Mac mini", asOf: null }]), ["Dock", "Rosa's laptop"], "or by its name");
  assert.deepEqual(machinesReading(undefined, none), []); assert.deepEqual(machinesReading([{ id: "x" }, null, M("y", "", ["a"])], none), []);
});

test("the mark's words: one machine, two by name, three or more by how many", () => {
  assert.equal(WKWORDS.reading(["Dock"]), "Reading Dock…");
  assert.equal(WKWORDS.reading(["Dock", "Rosa's laptop"]), "Reading Dock and Rosa's laptop…");
  assert.equal(WKWORDS.reading(["Dock", "Rosa's laptop", "Mac mini"]), "Reading 3 more machines…");
});

// A sidebar whose project reads answer when a test lets them.
function fixture({ machines, unread = [] }) {
  const held = new Map(), release = (id) => held.get(id)?.resolve();
  const plan = (id, title, mission) => ({ ok: true, project: id, title, missions: [{ id: mission, ok: true, title: mission, workshape: "sdlc", slices: [] }] });
  const plans = { ops: plan("ops", "OpenRig Ops", "accounts"), nwx: plan("nwx", "Northwind", "photo-sheet") };
  for (const id of Object.keys(plans)) { let resolve; const p = new Promise((r) => { resolve = () => r(plans[id]); }); held.set(id, { p, resolve }); }
  const api = async (p) => p.endsWith("/tree") ? { ok: true, tree: { views: { "in-flight": 0 }, workstreams: [], agents: [], projects: [] } }
    : p.endsWith("/projects") ? { ok: true, projects: ["nwx", "ops"], machines, ...(unread.length ? { machinesUnread: unread } : {}) }
    : p.includes("missions=1") ? held.get(new URLSearchParams(p.split("?")[1]).get("project")).p
    : p.startsWith("/api/studio/agents") ? { agents: [] } : { sent: [] };
  return { ctx: { href: (t) => JSON.stringify(t), api }, release };
}
const tick = () => new Promise((r) => setTimeout(r, 5));
/** The MISSIONS head's spinner (loading said where it happens), its words in its title and for a screen reader; "" when none. */
const reading = (H) => { const m = /<span class="wk-spin" role="status" data-work-filling title="([^"]*)"><span class="vh">([^<]*)<\/span><\/span>/.exec(H);
  return m && m[1] === m[2] ? m[1].replace(/&#39;/g, "'") : ""; };
const MACHINES = [M("dock", "Dock", ["ops"]), M("laptop", "Rosa's laptop", ["nwx"])];

test("the sidebar names the machine it's still reading, under the projects already shown, and drops the mark once it answers", async () => {
  const { ctx, release } = fixture({ machines: MACHINES }), side = fakeEl({ innerHTML: "" });
  const done = workPlace.sidebar(side, { view: "in-flight" }, ctx, new AbortController().signal);
  await tick();
  let H = side.innerHTML;
  assert.equal(reading(H), "Reading Dock and Rosa's laptop…", "both pending: both named");
  release("ops"); await tick(); H = side.innerHTML;
  assert.ok(H.includes("OpenRig Ops"), "Dock's project is shown");
  assert.equal(reading(H), "Reading Rosa's laptop…", H);
  assert.equal((H.match(/data-work-filling/g) ?? []).length, 1, "one mark");
  assert.ok(H.indexOf("data-work-filling") < H.indexOf("OpenRig Ops"), "in the MISSIONS head, above the projects");
  assert.match(H, /<b>nwx<\/b><\/span><span class="or-tree-meta wk-late">still reading<\/span>/, "the project still on the way is listed by its name, reading");
  release("nwx"); await done; H = side.innerHTML;
  assert.ok(H.includes("Northwind")); assert.doesNotMatch(H, /data-work-filling|wk-late/, "every machine answered: no mark");
});

test("three or more machines pending are counted; a failed machine isn't one of them and keeps its own line", async () => {
  const three = [...MACHINES, M("mini", "Mac mini", ["ops"])];
  const a = fixture({ machines: three }), sa = fakeEl({ innerHTML: "" });
  const da = workPlace.sidebar(sa, { view: "in-flight" }, a.ctx, new AbortController().signal);
  await tick(); assert.equal(reading(sa.innerHTML), "Reading 3 more machines…");
  a.release("ops"); a.release("nwx"); await da;
  const b = fixture({ machines: MACHINES, unread: [{ id: "laptop", name: "Rosa's laptop", asOf: null }] }), sb = fakeEl({ innerHTML: "" });
  const db = workPlace.sidebar(sb, { view: "in-flight" }, b.ctx, new AbortController().signal);
  b.release("ops"); await tick();
  // The machine that didn't answer has its own short row where its projects would be; the whole sentence is its title.
  assert.match(sb.innerHTML, /data-machine-unread title="Couldn(?:'|&#39;)t read Rosa(?:'|&#39;)s laptop just now, so its projects aren(?:'|&#39;)t shown\.">/, sb.innerHTML);
  assert.match(sb.innerHTML, /<span class="or-tree-label">Rosa(?:'|&#39;)s laptop didn(?:'|&#39;)t answer<\/span>/);
  assert.doesNotMatch(sb.innerHTML, /data-work-filling/, "the failed machine isn't counted as still being read");
  b.release("nwx"); await db;
});

test("a Studio reading its own folders gets no machines in the projects read, so no mark", async () => {
  const { ctx, release } = fixture({ machines: undefined }), side = fakeEl({ innerHTML: "" });
  const done = workPlace.sidebar(side, { view: "in-flight" }, ctx, new AbortController().signal);
  await tick(); assert.doesNotMatch(side.innerHTML, /data-work-filling/);
  release("ops"); release("nwx"); await done;
});

// A served answer (the host's last good read, with its servedAt) is drawn at once, but its machine still reads as being read until the
// host's refresh lands; then the sidebar redraws with the fresh answer. A refresh that fails keeps the served answer and says when it's from.
function servedFixture({ refresh }) {
  const plan = (id, title, mission, extra = {}) => ({ ok: true, project: id, title, missions: [{ id: mission, ok: true, title: mission, workshape: "sdlc", slices: [] }], ...extra });
  let landRefresh; const refreshed = new Promise((r) => { landRefresh = r; });
  const calls = [];
  const api = async (p, o) => { calls.push([p, o]);
    if (p.endsWith("/tree")) return { ok: true, tree: { views: { "in-flight": 0 }, workstreams: [], agents: [], projects: [] } };
    if (p.endsWith("/projects")) return { ok: true, projects: ["ops"], machines: [M("dock", "Dock", ["ops"])] };
    if (p.includes("missions=1")) { const q = new URLSearchParams(p.split("?")[1]);
      // A failed refresh as ctx.api really returns it (it never throws): { ok: false, status, why }; a throw too.
      if (q.get("join") === "1") return refreshed.then(() => { if (refresh === "fails") return { ok: false, status: 503, why: "The project's missions couldn't be read." };
        if (refresh === "throws") throw new Error("offline"); return plan("ops", "OpenRig Ops", "accounts-now"); });
      return plan("ops", "OpenRig Ops", "accounts-then", { servedAt: "2026-12-15T17:02:00.000Z" }); }
    return p.startsWith("/api/studio/agents") ? { agents: [] } : { sent: [] }; };
  return { ctx: { href: (t) => JSON.stringify(t), api }, landRefresh, calls };
}

test("a served answer shows at once while its machine still reads as being read; the refresh it joins redraws the sidebar", async () => {
  const { ctx, landRefresh, calls } = servedFixture({ refresh: "lands" }), side = fakeEl({ innerHTML: "" });
  const done = workPlace.sidebar(side, { view: "in-flight" }, ctx, new AbortController().signal);
  await tick(); let H = side.innerHTML;
  assert.ok(H.includes("accounts-then"), "the served answer is drawn at once");
  assert.equal(reading(H), "Reading Dock…", "a served answer isn't an answer yet: the mark stays");
  const join = calls.find(([p]) => p.includes("join=1"));
  assert.ok(join && join[0].includes("served=1") && join[1]?.fresh === true, "one re-read behind, joining the host's refresh");
  landRefresh(); await done; H = side.innerHTML;
  assert.ok(H.includes("accounts-now") && !H.includes("accounts-then"), "redrawn with the refresh's answer");
  assert.doesNotMatch(H, /data-work-filling|data-project-asof/);
  assert.equal(calls.filter(([p]) => p.includes("join=1")).length, 1, "asked once");
});

for (const refresh of ["fails", "throws"]) test(`a refresh that ${refresh} keeps the served answer, says when it's from, and stops the reading mark`, async () => {
  const { ctx, landRefresh } = servedFixture({ refresh }), side = fakeEl({ innerHTML: "" });
  const done = workPlace.sidebar(side, { view: "in-flight" }, ctx, new AbortController().signal);
  await tick(); landRefresh(); await done; const H = side.innerHTML;
  assert.ok(H.includes("accounts-then"));
  // On the project's own row: the time it's from, the whole sentence in its title (said in place).
  assert.match(H, /<span class="or-tree-meta wk-stale" data-project-asof title="Couldn(?:'|&#39;)t refresh OpenRig Ops just now\. Its missions are shown as of [^"]+\.">[^<]+<\/span>/);
  assert.doesNotMatch(H, /data-work-filling/, "answered, if not fresh: no reading mark");
});

// ---- the main side ----
// A page element with real children: the Work frame (the machines' work, then the view's own element), as fleet-pages-words does.
function domEl() {
  const doc = { createElement: () => node() };
  function node() {
    /** @type {any} */ const n = { style: {}, parentNode: null, ownerDocument: doc, children: [], html: null,
      replaceChildren(...k) { for (const c of n.children) if (!k.includes(c)) c.parentNode = null; for (const c of k) c.parentNode = n; n.children = k; n.html = null; },
      get innerHTML() { return n.html ?? n.children.map((c) => c.innerHTML).join(""); },
      addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null,
      _$litPart$: { _$AI: (v) => { n.html = toHtml(v); } } };
    return n;
  }
  return node();
}
const PAIRED = { machines: [{ id: "laptop", name: "Rosa's laptop", reach: "ok" }] };
const FLEET = { ok: true, machines: [{ id: "laptop", name: "Rosa's laptop", state: "fresh", items: [{ id: "q-1", title: "Ship the sheet", state: "in-progress", to: "rosa@ship", mission: "photo-sheet" }] }] };

test("the machines' work says it's reading while its one read is on the way, then shows it; never 'can't read' before it knows", async () => {
  let answer; const fleet = new Promise((r) => { answer = r; });
  const api = async (p) => p === "/api/places/machines/" ? PAIRED : p === "/api/places/fleetwork/" ? fleet : p.startsWith("/api/places/work/list") ? { ok: true, items: [] }
    : p === "/api/studio/agents" ? { agents: [] } : p === "/api/places/work/latest" ? { ok: true, items: [] } : { ok: false, status: 404 };
  const el = domEl();
  await workPlace.main(el, { view: "in-flight" }, { href: (t) => JSON.stringify(t), lead: "lead@ship", api }, new AbortController().signal);
  assert.ok(el.innerHTML.includes(waiting(WKWORDS.readingFleet)), el.innerHTML.slice(0, 300));
  assert.doesNotMatch(el.innerHTML, /data-fleet-work>/, "not the can't-read line while it reads");
  answer(FLEET); await tick();
  assert.match(el.innerHTML, /<h2 class="wk-h2">Your machines' work<\/h2>/); assert.match(el.innerHTML, /Ship the sheet/);
  assert.doesNotMatch(el.innerHTML, /data-fleet-reading/);
  // A home Core that can't read the machines' work: the line, once it's known.
  const el2 = domEl();
  const api2 = async (p) => (p === "/api/places/fleetwork/" ? { ok: false, status: 404 } : api(p));
  await workPlace.main(el2, { view: "in-flight" }, { href: (t) => JSON.stringify(t), lead: "lead@ship", api: api2 }, new AbortController().signal);
  await tick(); assert.match(el2.innerHTML, /data-fleet-work>/); assert.doesNotMatch(el2.innerHTML, /data-fleet-reading/);
});

test("a mission's own page on a fleet primary is the mission: no machines' work above it, while it reads or after", async () => {
  const reads = [];
  const api = async (p) => { reads.push(p);
    return p === "/api/places/machines/" ? PAIRED : p === "/api/places/fleetwork/" ? FLEET : p.startsWith("/api/places/work/list") ? { ok: true, items: [] }
      : p.startsWith("/api/places/work/plan?") ? { ok: false, notFound: true, why: "Studio can't read this mission's folder, so its plan can't be shown." }
      : p === "/api/studio/agents" ? { agents: [] } : { ok: false, status: 404 }; };
  const el = domEl();
  await workPlace.main(el, { mission: "photo-sheet", project: "nwx" }, { href: (t) => JSON.stringify(t), lead: "lead@ship", api }, new AbortController().signal);
  await tick();
  assert.doesNotMatch(el.innerHTML, /data-fleet-work|data-fleet-reading|Your machines/, el.innerHTML.slice(0, 300));
  assert.match(el.innerHTML, /photo-sheet/); assert.ok(!reads.includes("/api/places/fleetwork/"), "its read isn't even made");
  // A list view keeps it.
  const list = domEl();
  await workPlace.main(list, { view: "in-flight" }, { href: (t) => JSON.stringify(t), lead: "lead@ship", api }, new AbortController().signal);
  await tick(); assert.match(list.innerHTML, /data-fleet-work-list/);
});

test("a project that couldn't be read says the host's reason under its row (and on hover), not only 'couldn't be read'", async () => {
  const why = "Project ops is in more than one folder, so its missions can't be listed. Ask your operator to check the project IDs in those folders.";
  const api = async (p) => {
    if (p.endsWith("/tree")) return { ok: true, tree: { views: { "in-flight": 0 }, workstreams: [], agents: [], projects: [] } };
    if (p.endsWith("/projects")) return { ok: true, projects: ["ops"] };
    if (p.includes("missions=1")) return { ok: false, status: 409, why, places: ["Station B: workspace/projects/ops", "Studio Two: world2/projects/ops"] };
    return p.startsWith("/api/studio/agents") ? { agents: [] } : { sent: [] }; };
  const side = fakeEl({ innerHTML: "" });
  await workPlace.sidebar(side, { view: "in-flight" }, { href: (t) => JSON.stringify(t), api }, new AbortController().signal);
  const H = side.innerHTML;
  assert.match(H, /couldn't be read<\/span>/);
  assert.match(H, /<p class="wk-rowwhy" title="Project ops is in more than one folder[^"]*\nStation B: workspace\/projects\/ops\nStudio Two: world2\/projects\/ops">Project ops is in more than one folder/);
});
