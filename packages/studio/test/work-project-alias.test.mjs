// Core lets a project declare aliases. A queue row tagged with one is that project's work, so Work lists, counts and filters it
// under the project's id. The rows in Core are only read. Invented folders and Core.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle, forgetCatalog, forgetMachineRoots, setFolderIdsWait } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { foldingAliases } from "../server/places/lib/project-alias.mjs";

const dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); forgetCatalog(); forgetMachineRoots(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "work-alias-"))); dirs.push(d); return d; };
const put = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };

const row = (qitemId, project, tsUpdated) => ({ qitemId, state: "pending", tags: [`project:${project}`, "mission:launch"],
  destinationSession: "dev@build", sourceSession: "lead@build", summary: qitemId, body: qitemId, tsCreated: tsUpdated, tsUpdated });

function setup({ projects, rows }) {
  const work = tmp(), dir = path.join(work, "site");
  put(path.join(dir, "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nid: site\n");
  put(path.join(dir, "missions", "launch", "SPEC.md"), '---\nid: launch\nintent: "Ship it."\n---\n\n# launch\n');
  put(path.join(dir, "missions", "launch", "slices", "cut", "SPEC.md"), "---\nid: launch.1\n---\n# Cut\n");
  const asked = [];
  const daemon = async (u) => {
    asked.push(u);
    const url = new URL(u, "http://core");
    if (url.pathname === "/api/scopes/projects") return { status: 200, body: { projects: projects ?? [{ id: "site", root: dir, aliases: ["example.com"] }] } };
    const one = rows.find((r) => url.pathname === `/api/queue/${r.qitemId}`);
    if (one) return { status: 200, body: structuredClone(one) };
    if (url.pathname !== "/api/queue/list") return { status: 200, body: [] };
    const tags = url.searchParams.getAll("tag");   // Core: every tag must be on the row
    return { status: 200, body: structuredClone(rows.filter((r) => tags.every((t) => r.tags.includes(t))))
      .sort((a, b) => b.tsUpdated.localeCompare(a.tsUpdated)).slice(0, Number(url.searchParams.get("limit") ?? 100)) };
  };
  const cfg = { daemon: "http://invented", dataDir: tmp(), daemonId: `alias-${path.basename(work)}`, roots: { work } };
  const get = async (p, q = "") => {
    let body;
    await handle({ method: "GET", url: `http://x/api/places/work${p}${q ? `?${q}` : ""}` }, {}, { path: p, viewer: { owner: true, entityId: "maya" }, cfg,
      json: (_r, _s, b) => { body = b; return true; }, daemon });
    return body;
  };
  return { get, asked, dir };
}

const ROWS = () => [row("qitem-1", "site", "2026-01-03T00:00:00Z"), row("qitem-2", "example.com", "2026-01-02T00:00:00Z"), row("qitem-3", "other", "2026-01-01T00:00:00Z")];

test("the tree counts an alias's rows under the project, with no row of its own, and Core's rows are unchanged", async () => {
  const rows = ROWS(), { get } = setup({ rows });
  const { tree } = await get("/tree");
  assert.deepEqual(tree.projects.map((p) => [p.id, p.count]), [["other", 1], ["site", 2]]);
  assert.deepEqual(tree.projects[1].missions.map((m) => [m.id, m.count]), [["launch", 2]]);
  assert.deepEqual(rows[1].tags, ["project:example.com", "mission:launch"]);
});

test("a project's list holds its own and its aliases' rows, newest first, asked by either name", async () => {
  const { get } = setup({ rows: ROWS() });
  for (const name of ["site", "example.com"]) {
    const { items } = await get("/list", `project=${name}`);
    assert.deepEqual(items.map((i) => [i.id, i.project]), [["qitem-1", "site"], ["qitem-2", "site"]], name);
  }
});

test("a mission's plan includes an alias's rows", async () => {
  const { get } = setup({ rows: ROWS().slice(0, 2) });
  const plan = await get("/plan", "project=example.com&mission=launch");
  assert.equal(plan.ok, true, plan.why);
  assert.equal(plan.mission.project, "site");
  for (const id of ["qitem-1", "qitem-2"]) assert.ok(JSON.stringify(plan).includes(id), id);
});

test("a name two projects claim, or that is another project's id, is left as recorded", async () => {
  const rows = [row("qitem-1", "shared", "2026-01-02T00:00:00Z"), row("qitem-2", "other", "2026-01-01T00:00:00Z")];
  const { get } = setup({ rows, projects: [{ id: "site", aliases: ["shared", "other"] }, { id: "other", aliases: ["shared"] }] });
  const { tree } = await get("/tree");
  assert.deepEqual(tree.projects.map((p) => p.id), ["other", "shared"]);
});

test("a row two reads both answer keeps its newest copy, whichever read holds it", async () => {
  const older = { qitemId: "qitem-1", state: "pending", tsUpdated: "2026-01-01T10:00:00Z", tags: ["project:example.com"] };
  const newer = { qitemId: "qitem-1", state: "done", tsUpdated: "2026-01-01T11:00:00Z", tags: ["project:site"] };
  for (const [own, alias] of [[newer, older], [older, newer]]) {
    const read = foldingAliases(async (u) => ({ status: 200, body: [u.includes("example.com") ? alias : own] }), async () => new Map([["example.com", "site"]]));
    const { body } = await read("/api/queue/list?tag=project%3Asite");
    assert.deepEqual(body.map((r) => [r.state, r.tsUpdated]), [["done", newer.tsUpdated]]);
  }
});

const aliasOldToSite = async () => new Map([["old", "site"]]);

test("another machine's queue reads are left as recorded: this machine's aliases aren't that machine's", async () => {
  const asked = [], remote = { qitemId: "qitem-1", tags: ["project:old"] };
  const read = foldingAliases(async (u) => { asked.push(u); return { status: 200, body: [remote] }; }, aliasOldToSite);
  for (const url of ["/api/queue/list?tag=project%3Aold&host=m1", "/api/queue/list?tag=project%3Asite&host=m1"]) {
    asked.length = 0;
    const { body } = await read(url);
    assert.deepEqual(body, [remote], url);
    assert.deepEqual(asked, [url]);
  }
});

test("a workstream that covers the tag a row was written with still holds it", async () => {
  const { streamsOf, factsOf } = await import("../server/places/lib/workstreams.mjs");
  const read = foldingAliases(async () => ({ status: 200, body: [{ qitemId: "qitem-1", tags: ["project:old"] }] }), aliasOldToSite);
  const [held] = (await read("/api/queue/list")).body;
  for (const tag of ["project:old", "project:site"])
    assert.equal(streamsOf(factsOf(held), [{ id: "plot", tags: [tag] }]).workstream, "plot", tag);
});

test("a folder that records the asked-for name keeps it, though this machine's Core calls it another project's alias", async () => {
  const { get } = setup({ rows: [row("qitem-1", "example.com", "2026-01-02T00:00:00Z")], projects: [{ id: "elsewhere", aliases: ["site"] }] });
  const plan = await get("/plan", "project=site&mission=launch");
  assert.equal(plan.ok, true, plan.why);
  assert.equal(plan.mission.project, "site");
});

test("a bounded missions read accepts an alias that isn't a folder name", async () => {
  const { get } = setup({ rows: [], projects: [{ id: "site", aliases: ["old:site"] }] });
  for (const q of ["project=old%3Asite&missions=1", "project=old%3Asite&missions=1&bounded=1"]) {
    const plan = await get("/plan", q);
    assert.equal(plan.ok, true, `${q}: ${plan.why}`);
    assert.deepEqual(plan.missions.map((m) => m.id), ["launch"], q);
  }
});

test("a folder-recorded project keeps its own rows, though this machine's Core calls its id another project's alias", async () => {
  const rows = [{ ...row("qitem-1", "site", "2026-01-02T00:00:00Z"), tags: ["project:site", "mission:launch"] }];
  const { get } = setup({ rows, projects: [{ id: "elsewhere", aliases: ["site"] }] });
  const plan = await get("/plan", "project=site&mission=launch");
  assert.equal(plan.ok, true, plan.why);
  assert.match(JSON.stringify(plan), /qitem-1/);
});

test("queue views share one look at the folders' ids, rather than each reading every project record", async (t) => {
  const { get } = setup({ rows: ROWS() });
  await get("/tree");
  const reads = t.mock.method(fs.promises, "readFile");
  const { tree } = await get("/tree");
  await get("/latest");
  assert.deepEqual(tree.projects.map((p) => p.id), ["other", "site"]);
  assert.deepEqual(reads.mock.calls.map((c) => String(c.arguments[0])).filter((f) => f.endsWith("project.yaml")), []);
});

test("a plan keeps its project's rows when the folder's id changed after the shared look at folder ids", async () => {
  const { get, dir } = setup({ rows: [row("qitem-1", "web", "2026-01-02T00:00:00Z")], projects: [{ id: "elsewhere", aliases: ["web"] }] });
  await get("/tree");
  put(path.join(dir, "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nid: web\n");
  const plan = await get("/plan", "mission=launch");
  assert.equal(plan.ok, true, plan.why);
  assert.equal(plan.mission.project, "web");
  assert.match(JSON.stringify(plan), /qitem-1/);
});

test("a link naming the folder's new id isn't moved to an alias's project on the strength of the earlier look", async () => {
  for (const [path, q, read] of [
    ["/plan", "project=web&mission=launch", (x) => x.mission.project],
    ["/plan", "project=web&missions=1&bounded=1", (x) => x.missions[0].id],
    ["/list", "project=web", (x) => x.items[0].project],
  ]) {
    const { get, dir } = setup({ rows: [row("qitem-1", "web", "2026-01-02T00:00:00Z")], projects: [{ id: "elsewhere", aliases: ["web"] }] });
    await get("/tree");
    put(`${dir}/project.yaml`, "schema: openrig.project/v0alpha1\nkind: project\nid: web\n");
    const out = await get(path, q);
    assert.equal(read(out), q.includes("missions=1") ? "launch" : "web", `${path}?${q}: ${out.why}`);
    forgetCatalog(); forgetMachineRoots();
  }
});

test("a queue view doesn't wait on a slow first look at the folders' ids: rows show as written until it is in", async (t) => {
  const { get } = setup({ rows: ROWS() });
  const read = fs.promises.readFile;
  let release; const held = new Promise((r) => { release = r; });
  t.mock.method(fs.promises, "readFile", async (file, ...rest) => { if (String(file).endsWith("project.yaml")) await held; return read(file, ...rest); });
  setFolderIdsWait(20);
  t.after(() => { release(); setFolderIdsWait(2_000); });
  const first = await Promise.race([get("/tree"), new Promise((r) => setTimeout(r, 3_000, null).unref())]);
  assert.ok(first, "the tree waited for the folder look");
  assert.deepEqual(first.tree.projects.map((p) => p.id).sort(), ["example.com", "other", "site"]);
  release();
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual((await get("/tree")).tree.projects.map((p) => p.id), ["other", "site"]);
});

test("a queue view waits for the folders' ids once, however many queue reads it makes", async (t) => {
  const { get } = setup({ rows: ROWS() });
  const read = fs.promises.readFile;
  // Slow rather than held: an item's own view reads project records too.
  t.mock.method(fs.promises, "readFile", async (file, ...rest) => { if (String(file).endsWith("project.yaml")) await new Promise((r) => setTimeout(r, 400)); return read(file, ...rest); });
  setFolderIdsWait(23);
  t.after(() => setFolderIdsWait(2_000));
  const timers = t.mock.method(globalThis, "setTimeout");
  assert.equal((await get("/item/qitem-1", "timeline=0")).ok, true);
  assert.equal(timers.mock.calls.filter((c) => c.arguments[1] === 23).length, 1);
});
