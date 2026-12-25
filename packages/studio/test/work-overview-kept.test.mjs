// Work's overview and sidebar read projects without waiting on a cold scan: one read loop per project with its kept answer drawn at once,
// the tree's projects first, and a served projects list followed by the current one.
import test from "node:test"; import assert from "node:assert/strict";
import { fakeEl } from "./browser/tpl-string.mjs";
import workPlace, { projectRefreshed, setRefreshShare } from "../web/places/work/index.mjs";

const NOW = Date.now(), ago = (m) => new Date(NOW - m * 60000).toISOString();
const agent = (address) => ({ kind: "agent", address, name: address.split("@")[0] });
const it = (id, x = {}) => ({ id, title: `Item ${id}`, state: "in-progress", stateWords: "In progress", open: true, assignee: agent("harbor@ship"), updatedAt: ago(5), ...x });
const ROSTER = { agents: [
  { id: "harbor@ship", name: "harbor", app: "claude-code", state: "running", capabilities: { terminal: true }, about: { activity: "needs-input" } },
  { id: "rosa@ship", name: "rosa", app: "codex", state: "running", capabilities: { terminal: true }, about: { activity: "working" } },
  { id: "quay@ship", name: "quay", app: "codex", state: "stopped", capabilities: { terminal: false }, about: { activity: "needs-input" } }] };
const ctx = { href: (t) => JSON.stringify(t), lead: "lead@ship" };
const tree = (x = {}) => ({ ok: true, tree: { views: { "in-flight": 12, "needs-you": 1, "not-in-a-slice": 3 }, projects: [],
  workstreams: [{ id: "payments", name: "Payments", count: 3 }, { id: "growth", name: "Growth", count: 0 }],
  agents: [{ id: "rosa@ship", name: "rosa", count: 4 }, { id: "quay@ship", name: "quay", count: 2, stuck: 1 }, { id: "harbor@ship", name: "harbor", count: 1 },
    ...Array.from({ length: 8 }, (_, n) => ({ id: `deck${n}@ship`, name: `deck${n}`, count: 1 }))], ...x } });
const api = (over = {}) => async (p) => (p in over ? over[p] : p.endsWith("/tree") ? tree() : p === "/api/studio/agents" ? ROSTER : p.endsWith("/projects") ? { ok: true, projects: [] }
  : p.startsWith("/api/places/decisions/") ? { ok: true, active: 2 } : { ok: false, status: 404 });

test("the overviews draw a project's kept answer at once and say it's updating; the current read replaces it; one read loop at a time", async () => {
  for (const r of [{ missions: "all" }, { services: "all" }]) {
    // No kept answer (no servedAt): the served ask is already current, so it's the only read.
    const calls = [];
    const el = fakeEl({ innerHTML: "", addEventListener() {} });
    const t = tree({ projects: [{ id: "dock", count: 0, missions: [] }] });
    const base = api({ "/api/places/work/tree": t });
    await workPlace.main(el, r, { ...ctx, api: async (p, o) => { calls.push(p); return base(p, o); } }, new AbortController().signal);
    const reads = calls.filter((p) => p.includes("missions=1"));
    assert.equal(reads.length, 1, JSON.stringify(calls));
    assert.ok(reads[0].includes("served=1"), JSON.stringify(reads));
  }
  // A kept answer (servedAt): drawn at once with "Updating …", then the current read (join=1) replaces it and the line goes.
  const { setOverviewFirst } = await import("../web/places/work/index.mjs");
  setOverviewFirst(20);
  try {
    let release = () => {}; const current = new Promise((r) => { release = r; });
    const el = fakeEl({ innerHTML: "", addEventListener() {} });
    const base = api({ "/api/places/work/tree": tree({ projects: [] }) });
    const listed = (/** @type {string} */ title, more = {}) => ({ ok: true, project: "dock", title: "Dock Co", missions: [{ id: "dock-m", ok: true, title, workshape: "sdlc", slices: [] }], ...more });
    const asks = [];
    const read = async (/** @type {string} */ p, /** @type {any} */ o) => {
      if (p === "/api/places/work/projects") return { ok: true, projects: ["dock"], titles: { dock: "Dock Co" } };
      if (p.includes("missions=1")) { asks.push(p); return p.includes("join=1") ? (await current, listed("Now launch")) : listed("Kept launch", { servedAt: "2026-12-25T15:00:00.000Z" }); }
      return base(p, o);
    };
    const done = workPlace.main(el, { missions: "all" }, { ...ctx, api: read }, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 80));
    assert.match(el.innerHTML, /Kept launch/, "the kept answer is drawn without waiting");
    assert.match(el.innerHTML, /<p class="sub wk-still" role="status" data-overview-updating title="Dock Co">Updating Dock Co…<\/p>/);
    release(); await done;
    assert.match(el.innerHTML, /Now launch/); assert.doesNotMatch(el.innerHTML, /Kept launch|data-overview-updating/);
    assert.equal(asks.length, 2, JSON.stringify(asks)); assert.ok(asks[1].includes("join=1"));
    // A refresh that fails keeps the kept answer and says when it was read.
    const el2 = fakeEl({ innerHTML: "", addEventListener() {} });
    const failing = async (/** @type {string} */ p, /** @type {any} */ o) => p.includes("missions=1") && p.includes("join=1") ? { ok: false, status: 503, why: "no" } : read(p, o);
    await workPlace.main(el2, { missions: "all" }, { ...ctx, api: failing }, new AbortController().signal);
    assert.match(el2.innerHTML, /Kept launch/);
    assert.match(el2.innerHTML, /data-overview-kept>Dock Co: shown as read at [^;]+; this update couldn't be read\.<\/p>/);
  } finally { setOverviewFirst(6_000); }
});

test("a cold project scan doesn't hold the overview: the tree's projects draw first, the scan's join when it lands", async () => {
  const { setOverviewFirst } = await import("../web/places/work/index.mjs");
  setOverviewFirst(20);
  try {
    let release = () => {}; const scan = new Promise((r) => { release = r; });
    const el = fakeEl({ innerHTML: "", addEventListener() {} });
    const base = api({ "/api/places/work/tree": tree({ projects: [{ id: "dock", count: 1, missions: [] }] }) });
    const listed = (/** @type {string} */ id, /** @type {string} */ title) => ({ ok: true, project: id, title, missions: [{ id: `${id}-m`, ok: true, title: `${title} launch`, workshape: "sdlc", slices: [] }] });
    const read = async (/** @type {string} */ p, /** @type {any} */ o) => {
      if (p === "/api/places/work/projects") { await scan; return { ok: true, projects: ["dock", "yard"], titles: { dock: "Dock Co", yard: "Yard Co" } }; }
      if (p.includes("missions=1")) return p.includes("project=yard") ? listed("yard", "Yard Co") : listed("dock", "Dock Co");
      return base(p, o);
    };
    const done = workPlace.main(el, { missions: "all" }, { ...ctx, api: read }, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 80));
    assert.match(el.innerHTML, /Dock Co launch/, "the tree's project is drawn while the scan is still out");
    assert.match(el.innerHTML, /data-overview-listing>Finding this Studio's other projects…<\/p>/);
    assert.doesNotMatch(el.innerHTML, /Yard Co launch/);
    release(); await done;
    assert.match(el.innerHTML, /Yard Co launch/); assert.doesNotMatch(el.innerHTML, /data-overview-listing/);
    // Nothing known yet and the scan still out: only the line, no empty overview.
    let hold = () => {}; const slow = new Promise((r) => { hold = r; });
    const el2 = fakeEl({ innerHTML: "", addEventListener() {} });
    const empty = api({ "/api/places/work/tree": tree({ projects: [] }) });
    const d2 = workPlace.main(el2, { missions: "all" }, { ...ctx, api: async (p, o) => p === "/api/places/work/projects" ? (await slow, { ok: true, projects: [] }) : empty(p, o) }, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(el2.innerHTML.replace(/\s+/g, " ").trim(), `<p class="sub wk-still" role="status" data-overview-listing>Finding this Studio's other projects…</p>`);
    hold(); await d2;
  } finally { setOverviewFirst(6_000); }
});

test("the sidebar after a served projects list: a project the current list no longer names loses its row", async () => {
  const side = fakeEl({ innerHTML: "" });
  const listed = (/** @type {string} */ key) => ({ ok: true, project: key, title: key === "gone" ? "Old shop" : "Ops", missions: [{ id: `m-${key}`, ok: true, title: `Mission ${key}`, workshape: "sdlc", slices: [] }] });
  const stub = api({ "/api/places/work/tree": tree({ projects: [] }) });
  const read = async (/** @type {string} */ p, /** @type {any} */ init) => {
    if (p === "/api/places/work/projects") return { ok: true, projects: ["gone", "ops"], servedAt: "2026-12-25T19:00:00.000Z" };
    if (p === "/api/places/work/projects?join=1") return { ok: true, projects: ["ops"] };
    if (p.includes("missions=1")) return listed(new URLSearchParams(p.split("?")[1]).get("project") ?? "");
    return stub(p, init);
  };
  await workPlace.sidebar(side, { view: "in-flight" }, { ...ctx, api: read }, new AbortController().signal);
  assert.match(side.innerHTML, /Mission ops/);
  assert.doesNotMatch(side.innerHTML, /Old shop|Mission gone/, "only the served (last good) list named it, and the current one doesn't");
});

test("the overview after a served projects list: a project only it named leaves once the current list doesn't name it", async () => {
  const { setOverviewFirst } = await import("../web/places/work/index.mjs");
  setOverviewFirst(20);
  try {
    const el = fakeEl({ innerHTML: "", addEventListener() {} });
    const base = api({ "/api/places/work/tree": tree({ projects: [] }) });
    const listed = (/** @type {string} */ id, /** @type {string} */ title) => ({ ok: true, project: id, title, missions: [{ id: `${id}-m`, ok: true, title: `${title} launch`, workshape: "sdlc", slices: [] }] });
    const read = async (/** @type {string} */ p, /** @type {any} */ o) => {
      if (p === "/api/places/work/projects") return { ok: true, projects: ["gone", "ops"], servedAt: "2026-12-25T19:00:00.000Z" };
      if (p === "/api/places/work/projects?join=1") return { ok: true, projects: ["ops"] };
      if (p.includes("missions=1")) return p.includes("project=gone") ? listed("gone", "Old Shop") : listed("ops", "Ops");
      return base(p, o);
    };
    await workPlace.main(el, { missions: "all" }, { ...ctx, api: read }, new AbortController().signal);
    assert.match(el.innerHTML, /Ops launch/);
    assert.doesNotMatch(el.innerHTML, /Old Shop launch/, "only the served (last good) list named it");
  } finally { setOverviewFirst(6_000); }
});

test("a project's current read is shared for one load, then a later ask (a Live reread) reads again; a failed one retries", async () => {
  setRefreshShare(20);
  try {
    let asks = 0, fail = false;
    const c = { ...ctx, api: async (/** @type {string} */ p) => { asks++; return fail ? { ok: false, status: 503, why: "down" } : { ok: true, project: "dock", missions: [] }; } };
    await Promise.all([projectRefreshed(c, "dock"), projectRefreshed(c, "dock")]);
    assert.equal(asks, 1, "two asks together: one read");
    await new Promise((r) => setTimeout(r, 40));
    await projectRefreshed(c, "dock");
    assert.equal(asks, 2, "a later ask reads again");
    fail = true; await new Promise((r) => setTimeout(r, 40));
    assert.equal(await projectRefreshed(c, "dock"), null); fail = false;
    assert.ok(await projectRefreshed(c, "dock"), "a failed read is retried at once");
  } finally { setRefreshShare(5_000); }
});
