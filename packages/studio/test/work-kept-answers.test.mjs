// Work's last good answers survive a restart (server/places/lib/kept-answers.mjs): the first Work after a Studio starts draws its last
// good projects and plans at once, saying it's updating, and refreshes behind, instead of a blank Work while cold reads run.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { keptAnswers, setKeptWrite, _forgetKept, KEPT_FILE, KEPT_ONE_MAX_BYTES } from "../server/places/lib/kept-answers.mjs";
import { servedMissions, _forgetMissions, _forgetProjects, handle } from "../server/places/work.mjs";
import { _closeStores } from "../server/places/lib/context.mjs";
import { projectsThen } from "../web/places/work/index.mjs";

const dirs = [];
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
test.beforeEach(() => { setKeptWrite(5); _forgetKept(); _forgetMissions(); _forgetProjects(); });
test.afterEach(() => { _forgetKept(); _closeStores(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

test("the keep: written by the records' writer only, read back after a restart, an answer too large isn't kept, a foreign file is none", async () => {
  const dataDir = tmp("kept-");
  const reader = keptAnswers({ dataDir }, { writable: () => false });
  reader.put("missions", "k", { ok: true, missions: ["a"] }, 1000);
  await settle(); assert.ok(!fs.existsSync(path.join(dataDir, KEPT_FILE)), "not the writer: nothing written");
  assert.equal(reader.get("missions", "k"), null, "and nothing held in memory either (a reader's keep stays empty)");
  _forgetKept();
  const k = keptAnswers({ dataDir }, { writable: () => true });
  k.put("missions", "k", { ok: true, missions: ["a"] }, 1000);
  k.put("missions", "big", { ok: true, blob: "x".repeat(KEPT_ONE_MAX_BYTES + 1) }, 1001);
  await settle();
  _forgetKept();   // a restart
  const again = keptAnswers({ dataDir }, { writable: () => true });
  assert.deepEqual(again.get("missions", "k"), { at: 1000, value: { ok: true, missions: ["a"] } });
  assert.equal(again.get("missions", "big"), null, "too large: not kept");
  assert.equal((fs.statSync(path.join(dataDir, KEPT_FILE)).mode & 0o777).toString(8), "600");
  fs.writeFileSync(path.join(dataDir, KEPT_FILE), JSON.stringify({ schema: "something-else", missions: { k: { at: 1, value: {} } }, projects: {} }));
  _forgetKept();
  assert.equal(keptAnswers({ dataDir }).get("missions", "k"), null, "another file's shape is no answer");
  assert.equal(keptAnswers({}).get("missions", "k"), null, "no data folder: keeps nothing");
});

test("a project's missions after a restart: its last good answer at once, with when it was read, while one read runs behind", async () => {
  const store = new Map(), kept = { get: (_k, key) => store.get(key) ?? null, put: (_k, key, value, at) => store.set(key, { at, value }) };
  const before = Date.now() - 60_000;
  await servedMissions("p", async () => ({ ok: true, missions: ["read before"] }), before, { kept });
  assert.equal(store.get("p").at, before, "a good answer is kept");
  _forgetMissions();   // a restart: memory empty, the keep stays
  let open; const slow = new Promise((r) => { open = r; });
  const now = Date.now(), first = await servedMissions("p", async () => { await slow; return { ok: true, missions: ["read now"] }; }, now, { kept });
  assert.deepEqual(first.missions, ["read before"]); assert.equal(first.servedAt, new Date(before).toISOString());
  const joined = servedMissions("p", async () => ({ ok: true, missions: ["a second read"] }), now, { join: true, kept });
  open(); assert.deepEqual((await joined).missions, ["read now"], "join=1 takes the read the served answer started");
  assert.deepEqual(store.get("p").value.missions, ["read now"], "and that answer is kept");
});

test("the projects list after a restart: the last good list at once (servedAt) while the scan runs; join=1 waits for that scan", async () => {
  const root = tmp("kept-projects-"), dataDir = tmp("kept-data-");
  const p = path.join(root, "projects/shop"); fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(p, "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: shop\n  name: Shop\n");
  const cfg = { daemon: "http://invented", daemonId: `kept-${path.basename(root)}`, dataDir, roots: { workspace: root } };
  const ask = async (q = "") => { let body; const u = new URL(`http://x/api/places/work/projects${q}`);
    await handle({ method: "GET", url: u.href }, {}, { path: "/projects", cfg, viewer: { owner: true, entityId: "maya" },
      json: (_req, _res, value) => { body = value; return true; }, daemon: async () => ({ status: 200, body: [] }) });
    return body; };
  const first = await ask();
  assert.deepEqual(first.projects, ["shop"]); assert.equal(first.servedAt, undefined, "a first scan is current");
  await settle();
  _forgetProjects(); _forgetKept();   // a restart
  const served = await ask();
  assert.deepEqual(served.projects, ["shop"]); assert.match(served.servedAt, /^\d{4}-\d\d-\d\dT/, "the last good list, and when it was read");
  const current = await ask("?join=1");
  assert.deepEqual(current.projects, ["shop"]); assert.equal(current.servedAt, undefined, "join=1: the scan's own answer");
});

test("the page: a served list is drawn, then the current one, with the current read asked once while the first list's reads go on", async () => {
  const asked = [];
  const ctx = { api: async (u) => { asked.push(u); return u.includes("join=1") ? { ok: true, projects: ["a", "b"] } : { ok: true, projects: ["a"], servedAt: "2026-12-25T19:00:00.000Z" }; } };
  const taken = []; let release; const slowReads = new Promise((r) => { release = r; });
  const done = projectsThen(ctx, (r) => { taken.push(r.projects.join(",")); return taken.length === 1 ? slowReads : undefined; });
  await settle(5);
  assert.deepEqual(taken, ["a", "a,b"], "the current list didn't wait for the first list's reads");
  release(); await done;
  assert.deepEqual(asked, ["/api/places/work/projects", "/api/places/work/projects?join=1"]);
});

test("an answer grown too large is removed on disk too, so a restart doesn't bring the older copy back", async () => {
  const dataDir = tmp("kept-big-"), w = { writable: () => true };
  keptAnswers({ dataDir }, w).put("missions", "k", { ok: true, missions: ["small"] }, 1000);
  await settle();
  keptAnswers({ dataDir }, w).put("missions", "k", { ok: true, blob: "x".repeat(KEPT_ONE_MAX_BYTES + 1) }, 2000);
  await settle();
  _forgetKept();
  assert.equal(keptAnswers({ dataDir }, w).get("missions", "k"), null);
});

test("an answer too large removes the key's copy on disk even when only another Studio wrote it there after this one read the file", async () => {
  const dataDir = tmp("kept-big-theirs-"), file = path.join(dataDir, KEPT_FILE), w = { writable: () => true };
  const mine = keptAnswers({ dataDir }, w);   // loaded an empty keep
  fs.writeFileSync(file, JSON.stringify({ schema: "openrig.studio-work-kept.v1", projects: {}, missions: { k: { at: 5000, value: { ok: true, missions: ["theirs, older"] } } } }));
  mine.put("missions", "k", { ok: true, blob: "x".repeat(KEPT_ONE_MAX_BYTES + 1) }, 6000);   // too large: the older copy goes
  mine.put("missions", "other", { ok: true, missions: ["other"] }, 6001);
  await settle();
  _forgetKept();
  const again = keptAnswers({ dataDir }, w);
  assert.equal(again.get("missions", "k"), null, "a restart doesn't serve the older answer as last good");
  assert.deepEqual(again.get("missions", "other")?.value.missions, ["other"]);
});

test("a write checks the lock itself when it happens, and merges with what another Studio wrote meanwhile", async () => {
  const dataDir = tmp("kept-lock-"), file = path.join(dataDir, KEPT_FILE);
  keptAnswers({ dataDir }, { writable: (strict) => !strict }).put("missions", "k", { ok: true, missions: ["a"] }, 1000);
  await settle();
  assert.ok(!fs.existsSync(file), "the lock was lost since the answer came: nothing written");
  _forgetKept();
  const mine = keptAnswers({ dataDir }, { writable: () => true });   // loaded an empty keep
  fs.writeFileSync(file, JSON.stringify({ schema: "openrig.studio-work-kept.v1", projects: {}, missions: { theirs: { at: 5000, value: { ok: true, missions: ["theirs"] } } } }));
  mine.put("missions", "mine", { ok: true, missions: ["mine"] }, 6000);
  await settle();
  _forgetKept();
  const again = keptAnswers({ dataDir }, { writable: () => true });
  assert.deepEqual(again.get("missions", "theirs")?.value.missions, ["theirs"], "another Studio's newer answer isn't lost");
  assert.deepEqual(again.get("missions", "mine")?.value.missions, ["mine"]);
});

test("a write that fails leaves no temp file behind", async () => {
  const dataDir = tmp("kept-dir-");
  fs.mkdirSync(path.join(dataDir, KEPT_FILE));   // the keep's name taken by a folder: the rename fails
  keptAnswers({ dataDir }, { writable: () => true }).put("missions", "k", { ok: true, missions: ["a"] }, 1000);
  await settle();
  assert.deepEqual(fs.readdirSync(dataDir).filter((n) => n.includes(".tmp-")), []);
});

test("a kept plan answer a few seconds old after a restart is still served as last good (servedAt) and refreshed, never as current", async () => {
  const now = Date.now(), store = new Map([["p", { at: now - 1_000, value: { ok: true, missions: ["from disk"] } }]]);
  const kept = { get: (_k, key) => store.get(key) ?? null, put: () => {} };
  let reads = 0;
  const got = await servedMissions("p", async () => { reads++; return { ok: true, missions: ["read now"] }; }, now, { kept });
  assert.deepEqual(got.missions, ["from disk"]); assert.equal(got.servedAt, new Date(now - 1_000).toISOString());
  await settle(5); assert.equal(reads, 1, "and a refresh started behind it");
});

test("the projects list: a kept list older than a day isn't served; a successful empty scan replaces the kept list", async () => {
  const root = tmp("kept-age-"), dataDir = tmp("kept-age-data-");
  const p = path.join(root, "projects/shop"); fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(p, "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: shop\n  name: Shop\n");
  const cfg = { daemon: "http://invented", daemonId: `kept-${path.basename(root)}`, dataDir, roots: { workspace: root } };
  const ask = async (q = "") => { let body; const u = new URL(`http://x/api/places/work/projects${q}`);
    await handle({ method: "GET", url: u.href }, {}, { path: "/projects", cfg, viewer: { owner: true, entityId: "maya" },
      json: (_req, _res, value) => { body = value; return true; }, daemon: async () => ({ status: 200, body: [] }) });
    return body; };
  await ask(); await settle();
  // Two days later, after a restart: the kept list is too old to serve.
  const file = path.join(dataDir, KEPT_FILE), j = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const v of Object.values(j.projects)) v.at = Date.now() - 2 * 24 * 60 * 60_000;
  fs.writeFileSync(file, JSON.stringify(j));
  _forgetProjects(); _forgetKept();
  assert.equal((await ask()).servedAt, undefined, "too old: the scan answers");
  // The project is removed; a successful empty scan is kept, so the next start doesn't bring Shop back.
  fs.rmSync(path.join(root, "projects/shop"), { recursive: true, force: true });
  _forgetProjects();
  assert.deepEqual((await ask("?join=1")).projects, []);
  await settle();
  _forgetProjects(); _forgetKept();
  const next = await ask();
  assert.deepEqual(next.projects, [], "the empty list, not the removed project");
});

for (const [what, unreadable] of /** @type {const} */ ([["the root itself", "root"], ["its projects/ folder (Core's default home for projects)", "projects"]])) {
  test(`one of this Studio's own roots that can't be listed (${what}): that scan isn't kept, so the next start still has the last good list`, async (t) => {
    const root = tmp("kept-unread-"), dataDir = tmp("kept-unread-data-");
    const p = path.join(root, "projects/shop"); fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: shop\n  name: Shop\n");
    const cfg = { daemon: "http://invented", daemonId: `kept-${path.basename(root)}`, dataDir, roots: { workspace: root } };
    const ask = async (q = "") => { let body; const u = new URL(`http://x/api/places/work/projects${q}`);
      await handle({ method: "GET", url: u.href }, {}, { path: "/projects", cfg, viewer: { owner: true, entityId: "maya" },
        json: (_req, _res, value) => { body = value; return true; }, daemon: async () => ({ status: 200, body: [] }) });
      return body; };
    _forgetProjects(); _forgetKept();
    const good = await ask("?join=1");
    assert.deepEqual(good.projects, ["shop"]); assert.equal("incomplete" in good, false, "a complete scan says nothing");
    await settle();
    const file = path.join(dataDir, KEPT_FILE), keptIds = () => Object.values(JSON.parse(fs.readFileSync(file, "utf8")).projects ?? {}).map((v) => v.value?.projects);
    assert.deepEqual(keptIds(), [["shop"]]);
    const target = unreadable === "root" ? root : path.join(root, "projects");
    fs.chmodSync(target, 0o000);   // it can't be listed for a moment
    let unreadAnswer = null;
    try {
      let listable = true; try { fs.readdirSync(target); } catch { listable = false; }
      if (listable) { t.skip("this user can list a folder with no permissions (root), so the unread folder can't be made"); return; }
      _forgetProjects();
      unreadAnswer = await ask("?join=1");
      await settle();
    } finally { fs.chmodSync(target, 0o700); }
    assert.deepEqual(keptIds(), [["shop"]], `the last good list stands; ${what} unread isn't kept as an empty list`);
    assert.equal(unreadAnswer?.incomplete, true, `the answer says the scan was incomplete, so the page keeps the served list's rows`);
  });
}

test("a project's missions folder that can't be listed is a failed read, never an empty answer that replaces the last good missions", async (t) => {
  const root = tmp("kept-missions-unread-"), dataDir = tmp("kept-missions-unread-data-");
  const p = path.join(root, "projects/shop"); fs.mkdirSync(path.join(p, "missions/launch/slices/one"), { recursive: true });
  fs.writeFileSync(path.join(p, "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: shop\n  name: Shop\n");
  const cfg = { daemon: "http://invented", daemonId: `kept-${path.basename(root)}`, dataDir, roots: { workspace: root } };
  const ask = async () => { let body;
    await handle({ method: "GET", url: "http://x/api/places/work/plan?project=shop&missions=1" }, {}, { path: "/plan", cfg, viewer: { owner: true, entityId: "maya" },
      json: (_req, _res, value) => { body = value; return true; }, daemon: async () => ({ status: 200, body: [] }) });
    return body; };
  _forgetMissions(); _forgetProjects(); _forgetKept();
  const good = await ask();
  assert.equal(good.ok, true, good.why); assert.deepEqual(good.missions.map((m) => m.id), ["launch"]);
  const missions = path.join(p, "missions");
  fs.chmodSync(missions, 0o000);
  try {
    let listable = true; try { fs.readdirSync(missions); } catch { listable = false; }
    if (listable) { t.skip("this user can list a folder with no permissions (root), so the unread folder can't be made"); return; }
    _forgetMissions();
    const unread = await ask();
    assert.notEqual(unread.ok === true && Array.isArray(unread.missions) && unread.missions.length === 0, true, "not an apparently good empty answer");
    assert.equal(unread.ok, false); assert.match(String(unread.why), /couldn't list project shop's missions/);
  } finally { fs.chmodSync(missions, 0o700); }
  // A project with no missions folder at all still reads as no missions.
  fs.rmSync(missions, { recursive: true, force: true }); _forgetMissions();
  const none = await ask();
  assert.equal(none.ok, true, none.why); assert.deepEqual(none.missions, []);
});

test("the page keeps a served list's rows while the current scan is incomplete, as it does while a machine is unread", () => {
  // Both places that drop a served-only project (Work's overview and its sidebar) wait for a complete current list.
  const src = fs.readFileSync(new URL("../web/places/work/index.mjs", import.meta.url), "utf8");
  assert.match(src, /else if \(rec\?\.ok && !rec\.machinesUnread\?\.length && !rec\.incomplete\)/, "the overview");
  assert.match(src, /else if \(servedOnly\.size && !r\?\.machinesUnread\?\.length && !r\?\.incomplete\)/, "the sidebar");
});

test("a removal kept after a refused write never deletes a newer answer another Studio wrote meanwhile; an older copy still goes", async () => {
  const dataDir = tmp("kept-gone-newer-"), file = path.join(dataDir, KEPT_FILE);
  let lock = false;
  const mine = keptAnswers({ dataDir }, { writable: (strict) => (strict ? lock : true) });   // holds the lock, then loses it at the write
  mine.put("missions", "k", { ok: true, blob: "x".repeat(KEPT_ONE_MAX_BYTES + 1) }, 6000);   // too large: removed, the write refused
  mine.put("missions", "old", { ok: true, blob: "x".repeat(KEPT_ONE_MAX_BYTES + 1) }, 6000);
  await settle();
  // Meanwhile another Studio holds the lock and writes: a newer answer for k, and an older one for "old".
  fs.writeFileSync(file, JSON.stringify({ schema: "openrig.studio-work-kept.v1", projects: {}, missions: {
    k: { at: 7000, value: { ok: true, missions: ["theirs, newer"] } }, old: { at: 5000, value: { ok: true, missions: ["theirs, older"] } } } }));
  lock = true;   // this Studio holds the lock again; an unrelated answer is written
  mine.put("missions", "other", { ok: true, missions: ["other"] }, 8000);
  await settle();
  _forgetKept();
  const again = keptAnswers({ dataDir }, { writable: () => true });
  assert.deepEqual(again.get("missions", "k")?.value.missions, ["theirs, newer"], "the newer answer another Studio wrote stays");
  assert.equal(again.get("missions", "old"), null, "an answer older than the removal still goes");
  assert.deepEqual(again.get("missions", "other")?.value.missions, ["other"]);
});

test("a removal whose write failed is still carried by the next write, so a later unrelated write and a reload don't bring it back", async (t) => {
  const dataDir = tmp("kept-gone-"), w = { writable: () => true };
  keptAnswers({ dataDir }, w).put("missions", "k", { ok: true, missions: ["old"] }, 1000);
  await settle();
  fs.chmodSync(dataDir, 0o500);   // a write that fails for a moment: the temp file can't be made
  try {
    keptAnswers({ dataDir }, w).put("missions", "k", { ok: true, blob: "x".repeat(KEPT_ONE_MAX_BYTES + 1) }, 2000);   // too large: removed
    await settle();
  } finally { fs.chmodSync(dataDir, 0o700); }
  // The write must really have failed (the older answer still on disk), or this tests nothing: a user who can write into a read-only
  // folder (root) can't make it fail this way.
  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, KEPT_FILE), "utf8"));
  if (!onDisk.missions?.k) { t.skip("this user can write into a read-only folder, so the failed write can't be made"); return; }
  keptAnswers({ dataDir }, w).put("missions", "other", { ok: true, missions: ["other"] }, 3000);   // an unrelated write that succeeds
  await settle();
  _forgetKept();
  const again = keptAnswers({ dataDir }, w);
  assert.equal(again.get("missions", "k"), null, "the removed answer stays removed after the failed write, a later write and a reload");
  assert.deepEqual(again.get("missions", "other")?.value.missions, ["other"]);
});
