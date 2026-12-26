// Work finds a project where Core keeps projects by default: <workspace root>/projects/<id>/project.yaml (workspace.projects_root), as well
// as at a Files root or one level down. Every scan (the recorded projects, a project's missions, a mission's folder, the names a decision
// shows, a project's folder for evidence paths) goes through one list of candidate folders, so they find the same ones. Never deeper.
// A project in two folders is listed once, and its own read says the conflict. Invented files; no daemon read finds a project.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle, findMission, nodeNames, projectDirOf, projectFolders } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const project = (id, name = id) => `schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: ${id}\n  name: ${name}\n`;
const SERVICE = "---\nid: OPS.1\nintent: \"Every agent has a working model account.\"\nworkshape: service\nowner: \"admin-a@ops\"\n---\n\n# Accounts\n";
const SLICE = "---\nid: OPS.1.1\nworkshape: service\n---\n# Claude pool\n";
/** A Files root holding these files; its own data folder outside the root. */
function root(files) {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), "work-projects-root-")); dirs.push(r);
  for (const [p, s] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(r, p)), { recursive: true }); fs.writeFileSync(path.join(r, p), s); }
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "work-projects-data-")); dirs.push(data);
  return { daemon: "http://invented", dataDir: data, daemonId: `invented-${path.basename(r)}`, roots: { workspace: r }, root: r };
}
const ops = (at) => ({ [`${at}/project.yaml`]: project("ops", "Shop Ops"), [`${at}/missions/accounts/SPEC.md`]: SERVICE, [`${at}/missions/accounts/slices/claude-pool/SPEC.md`]: SLICE });
async function get(cfg, p, q = "", rows = []) {
  let body;
  await handle({ method: "GET", url: `http://x/api/places/work${p}${q ? `?${q}` : ""}` }, {}, { path: p, viewer: { owner: true, entityId: "maya" }, cfg,
    json: (/** @type {any} */ _r, /** @type {any} */ _s, /** @type {any} */ b) => { body = b; return true; }, daemon: async (u) => { const url = new URL(u, "http://invented"); let body = url.pathname === "/api/queue/list" ? rows : []; for (const tag of url.searchParams.getAll("tag")) body = body.filter((r) => r.tags.includes(tag)); return { status: 200, body }; } });
  return body;
}

test("a project in Core's default spot, <root>/projects/<id>: listed, its service shows, its mission's page, names and folder resolve", async () => {
  const cfg = root(ops("projects/ops"));
  const pj = await get(cfg, "/projects");
  assert.deepEqual(pj.projects, ["ops"]);
  assert.deepEqual(pj.titles, { ops: "Shop Ops" }, "each project's recorded name, from its project.yaml");
  const ms = await get(cfg, "/plan", "project=ops&missions=1");
  assert.equal(ms.ok, true, ms.why); assert.equal(ms.title, "Shop Ops");
  assert.deepEqual(ms.missions.map((/** @type {any} */ m) => [m.id, m.workshape]), [["accounts", "service"]], "the service shows");
  const plan = await get(cfg, "/plan", "project=ops&mission=accounts");
  assert.equal(plan.ok, true, plan.why); assert.equal(plan.mission.project, "ops");
  assert.equal((await findMission(cfg.roots, "accounts", "ops")).dir?.rel, "projects/ops/missions/accounts");
  assert.equal((await findMission(cfg.roots, "accounts")).dir?.rel, "projects/ops/missions/accounts", "named by its mission alone too");
  assert.deepEqual(await nodeNames(cfg.roots, { project: "ops", mission: "accounts" }), { project: "Shop Ops", mission: "Accounts" });
  assert.equal(await projectDirOf(cfg.roots, "ops"), path.join(cfg.root, "projects", "ops"));
});

test("a project at <root>/<id> still works", async () => {
  const cfg = root(ops("ops"));
  assert.deepEqual((await get(cfg, "/projects")).projects, ["ops"]);
  const ms = await get(cfg, "/plan", "project=ops&missions=1");
  assert.equal(ms.ok, true, ms.why); assert.deepEqual(ms.missions.map((/** @type {any} */ m) => m.id), ["accounts"]);
  assert.equal((await findMission(cfg.roots, "accounts", "ops")).dir?.rel, "ops/missions/accounts");
  assert.equal(await projectDirOf(cfg.roots, "ops"), path.join(cfg.root, "ops"));
});

test("the same id in both places is listed once, and its read says it's in more than one folder", async () => {
  const cfg = root({ ...ops("ops"), ...ops("projects/ops") });
  assert.deepEqual((await get(cfg, "/projects")).projects, ["ops"], "listed once");
  const ms = await get(cfg, "/plan", "project=ops&missions=1");
  assert.equal(ms.ok, false); assert.match(ms.why, /in more than one folder/);
  // Each folder named where it is (the shared folder's name and the path inside), never an absolute path: something a person can act on.
  assert.deepEqual([...ms.places].sort(), ["workspace/ops", "workspace/projects/ops"]);
  assert.match(ms.why, /\(workspace\/ops; workspace\/projects\/ops\)|\(workspace\/projects\/ops; workspace\/ops\)/); assert.ok(!ms.why.includes(cfg.root), ms.why);
  assert.equal(await projectDirOf(cfg.roots, "ops"), null);
  assert.ok((await findMission(cfg.roots, "accounts", "ops")).ambiguous, "two folders: never one picked");
});

test("never deeper: <root>/a/b/<id> and <root>/projects/<group>/<id> aren't scanned", async () => {
  const cfg = root({ ...ops("a/b/deep"), "projects/group/inner/project.yaml": project("inner") });
  assert.deepEqual((await get(cfg, "/projects")).projects, []);
  assert.equal(await projectDirOf(cfg.roots, "ops"), null);
  assert.equal(await projectDirOf(cfg.roots, "inner"), null);
  assert.ok((await findMission(cfg.roots, "accounts")).missing);
  const folders = (await projectFolders(cfg.root)).map((f) => path.relative(cfg.root, f) || ".").sort();
  assert.deepEqual(folders, [".", "a", "projects", "projects/group"], "the root, one level down, and projects/ one level down");
});

test("overlapping Files roots (a workspace and its own projects/ added as a root) see one project, not an ambiguous one", async () => {
  const cfg = root(ops("projects/ops"));
  const roots = { workspace: cfg.root, projects: path.join(cfg.root, "projects") };
  assert.equal(await projectDirOf(roots, "ops"), path.join(cfg.root, "projects", "ops"), "one folder, found twice: still one");
  assert.deepEqual((await get({ ...cfg, roots }, "/projects")).projects, ["ops"]);
  assert.equal((await get({ ...cfg, roots }, "/plan", "project=ops&missions=1")).ok, true);
  assert.equal((await findMission(roots, "accounts", "ops")).dir?.rel !== undefined, true);
});

test("under projects/<id>: a mission named by its recorded id, and a slice named alone, resolve", async () => {
  const cfg = root({ ...ops("projects/ops"), "projects/ops/missions/accounts/mission.yaml": "schema: openrig.mission/v0alpha1\nkind: mission\nmetadata:\n  id: OPS.1\n" });
  assert.equal((await findMission(cfg.roots, "OPS.1", "ops")).dir?.rel, "projects/ops/missions/accounts", "the recorded mission id aliases the folder");
  const sl = await get(root(ops("projects/ops")), "/plan", "slice=claude-pool");   // the plain fixture (no mission.yaml to list slices)
  assert.equal(sl.ok, true, sl.why);
});

test("a symlinked projects/ folder isn't scanned, as no symlinked candidate is", async () => {
  const cfg = root({});
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "work-projects-elsewhere-")); dirs.push(elsewhere);
  for (const [p, t] of Object.entries(ops("ops"))) { fs.mkdirSync(path.dirname(path.join(elsewhere, p)), { recursive: true }); fs.writeFileSync(path.join(elsewhere, p), t); }
  fs.symlinkSync(elsewhere, path.join(cfg.root, "projects"));
  assert.deepEqual((await projectFolders(cfg.root)).map((f) => path.relative(cfg.root, f) || "."), ["."]);
  assert.deepEqual((await get(cfg, "/projects")).projects, []);
});


// Unedited Core 0.7.46 outputs: scope mission create first-release --id ORC.0.1,
// then scope slice create first-release first-edition. The id is in SPEC.md only.
const native = (name) => fs.readFileSync(new URL(`./fixtures/core-scope-orchard/${name}`, import.meta.url), "utf8");
const NATIVE_SPEC = native("SPEC.md"), NATIVE_MANIFEST = native("mission.yaml");
const nativeFiles = (spec = NATIVE_SPEC, manifest = NATIVE_MANIFEST) => ({
  "projects/orchard/project.yaml": project("orchard", "Orchard guide"),
  "projects/orchard/missions/first-release/SPEC.md": spec,
  "projects/orchard/missions/first-release/mission.yaml": manifest,
  "projects/orchard/missions/first-release/slices/01-first-edition/SPEC.md": native("slices/01-first-edition/SPEC.md"),
  "projects/orchard/missions/first-release/slices/01-first-edition/slice.yaml": native("slices/01-first-edition/slice.yaml"),
});
const nativeRow = { qitemId: "qitem-20261211194500-0123456789abcdef", sourceSession: "lead@orchard", destinationSession: "dev-build@orchard", state: "in-progress",
  priority: "routine", summary: "Draft the first edition", tags: ["project:orchard", "mission:ORC.0.1"], tsCreated: new Date().toISOString(), tsUpdated: new Date().toISOString() };

test("a native Core SDLC mission's SPEC id joins its tagged work without a manifest id", async () => {
  const plan = await get(root(nativeFiles()), "/plan", "project=orchard&mission=first-release", [nativeRow]);
  assert.equal(plan.ok, true, plan.why); assert.equal(plan.mission.recordedId, "ORC.0.1");
  assert.deepEqual(plan.items.map((i) => i.id), [nativeRow.qitemId]);
  assert.deepEqual(plan.mayBeRelated, []); assert.equal(plan.mission.identityWhy, null);
  const cfg = root(nativeFiles());
  assert.equal((await findMission(cfg.roots, "ORC.0.1", "orchard")).dir?.rel, "projects/orchard/missions/first-release", "a link named by the native id finds the same folder");
  const alias = await get(cfg, "/plan", "project=orchard&mission=ORC.0.1", [nativeRow]);
  assert.equal(alias.ok, true, alias.why); assert.equal(alias.mission.recordedId, "ORC.0.1");
});

test("a manifest id still wins and a different SPEC id refuses the mission", async () => {
  const manifest = NATIVE_MANIFEST.replace("metadata:\n", "metadata:\n  id: ORC.0.9\n");
  const cfg = root(nativeFiles(NATIVE_SPEC, manifest));
  const plan = await get(cfg, "/plan", "project=orchard&mission=first-release", [nativeRow]);
  assert.equal(plan.ok, false); assert.match(plan.why, /two different recorded ids/);
  assert.ok((await findMission(cfg.roots, "ORC.0.1", "orchard")).missing, "a conflicting SPEC id is not a folder alias");
});

test("an invalid SPEC id and no id both keep a native mission's identity unknown", async () => {
  for (const spec of [NATIVE_SPEC.replace(/^id:.*$/m, "id: invalid/id"), NATIVE_SPEC.replace(/^id:.*\n/m, "")]) {
    const plan = await get(root(nativeFiles(spec)), "/plan", "project=orchard&mission=first-release", [nativeRow]);
    assert.equal(plan.ok, true, plan.why); assert.equal(plan.mission.recordedId, null);
    assert.match(plan.mission.identityWhy, /no recorded id/); assert.equal(plan.items.length, 0);
  }
});

test("Not in a mission or service counts and lists only work outside a mission and slice", async () => {
  const rows = [nativeRow,
    { ...nativeRow, qitemId: "qitem-20261211194501-0123456789abcdef", tags: ["project:orchard", "mission:reader-support"] },
    { ...nativeRow, qitemId: "qitem-20261211194502-0123456789abcdef", tags: ["project:orchard", "slice:01-first-edition"] },
    { ...nativeRow, qitemId: "qitem-20261211194503-0123456789abcdef", tags: ["project:orchard"] },
    { ...nativeRow, qitemId: "qitem-20261211194504-0123456789abcdef", tags: [] }];
  const cfg = root({});
  assert.equal((await get(cfg, "/tree", "", rows)).tree.views["not-in-a-slice"], 2);
  const list = await get(cfg, "/list", "view=not-in-a-slice", rows);
  assert.deepEqual(list.items.map((i) => i.id).sort(), rows.slice(3).map((r) => r.qitemId).sort());
});

test("a root with more than 300 folders still finds projects/<id> (projects/ by its own check, never its place in the capped list)", async () => {
  const many = Object.fromEntries(Array.from({ length: 320 }, (_, i) => [`folder-${String(i).padStart(3, "0")}/keep.txt`, "x"]));
  const cfg = root({ ...many, ...ops("projects/ops") });
  assert.deepEqual((await get(cfg, "/projects")).projects, ["ops"]);
  assert.equal((await findMission(cfg.roots, "accounts", "ops")).dir?.rel, "projects/ops/missions/accounts");
  assert.equal(await projectDirOf(cfg.roots, "ops"), path.join(cfg.root, "projects", "ops"));
  assert.ok((await projectFolders(cfg.root)).includes(path.join(cfg.root, "projects", "ops")));
});

// A fresh install's workspace: its project.yaml records no id, so Core calls the project "default" (and Work's links carry
// project=default). The same files Core writes for a new workspace; the mission's files are invented.
const FRESH_PROJECT = "schema: openrig.project/v0alpha1\nkind: project\ninstall:\n  intent: SPEC.md\n  context: []\n  skills: []\nmissions:\n  root: missions\n";
const fresh = (extra = {}) => ({ "project.yaml": FRESH_PROJECT, "workspace.yaml": "schema: openrig.workspace/v0alpha1\nprojects:\n  - id: default\n    root: .\n",
  "missions/first-steps/SPEC.md": "---\nid: DEF.1\n---\n# First steps\n", "missions/first-steps/slices/01-hello/SPEC.md": "---\nid: DEF.1.1\n---\n# Hello\n", ...extra });

test("a workspace root's project.yaml with no id is Core's \"default\" project: its missions, names and folder resolve", async () => {
  const cfg = root(fresh());
  assert.equal((await findMission(cfg.roots, "first-steps", "default")).dir?.rel, "missions/first-steps", "the mission's folder is found for project=default");
  const plan = await get(cfg, "/plan", "project=default&mission=first-steps");
  assert.equal(plan.ok, true, plan.why); assert.equal(plan.mission.project, "default");
  assert.doesNotMatch(String(plan.mission.identityWhy ?? ""), /can't confirm which project/, "the project is known");
  assert.deepEqual((await get(cfg, "/projects")).projects, ["default"]);
  const ms = await get(cfg, "/plan", "project=default&missions=1");
  assert.equal(ms.ok, true, ms.why); assert.deepEqual(ms.missions.map((/** @type {any} */ m) => m.id), ["first-steps"]);
  assert.equal(await projectDirOf(cfg.roots, "default"), cfg.root);
  assert.equal((await nodeNames(cfg.roots, { project: "default", mission: "first-steps" })).mission, "First steps");
});

test("only the workspace root's own project.yaml reads as \"default\"; a recorded id always stands", async () => {
  // One level down, a project.yaml with no id is no project id at all, as before.
  const below = root({ "team/project.yaml": FRESH_PROJECT, "team/missions/first-steps/slices/01-hello/SPEC.md": "---\nid: DEF.1.1\n---\n# Hello\n" });
  assert.ok((await findMission(below.roots, "first-steps", "default")).missing);
  assert.equal(await projectDirOf(below.roots, "default"), null);
  // A workspace root that records its own id keeps it.
  const named = root(fresh({ "project.yaml": project("bakery", "Bakery") }));
  assert.deepEqual((await get(named, "/projects")).projects, ["bakery"]);
  assert.ok((await findMission(named.roots, "first-steps", "default")).missing, "a recorded id is never read as default");
  assert.equal((await findMission(named.roots, "first-steps", "bakery")).dir?.rel, "missions/first-steps");
});

test("a workspace root whose id is recorded but rejected (flow style, duplicated or invalid) is no project, never \"default\"", async () => {
  for (const meta of ["metadata: { id: bakery, id: orchard }", "metadata: { id: bad/id }", "metadata:\n  id: bakery\n  id: orchard"]) {
    const cfg = root(fresh({ "project.yaml": `schema: openrig.project/v0alpha1\nkind: project\n${meta}\nmissions:\n  root: missions\n` }));
    assert.deepEqual((await get(cfg, "/projects")).projects, [], meta);
    assert.ok((await findMission(cfg.roots, "first-steps", "default")).missing, `${meta}: not read as default`);
  }
});
