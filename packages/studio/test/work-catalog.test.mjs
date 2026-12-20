// Work finds a project Core registered inside a Files root, at any depth, from Core's project catalog (/api/scopes/projects): a moved
// library at <root>/project/projects/library lists its missions. The read boundary stays the Files roots: a catalog project outside
// them, or one whose root is a link, is never read. Invented folders and Core.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle, forgetCatalog, readCatalog, projectFolders, CATALOG_MS } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); forgetCatalog(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "work-catalog-"))); dirs.push(d); return d; };
const put = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const project = (id) => `schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: ${id}\n  name: ${id}\n`;
const mission = (id) => `---\nid: ${id}\nintent: "Keep the library tidy."\n---\n\n# ${id}\n`;
/** A library project at <dir>, with one mission. */
const library = (dir, id = "library") => { put(path.join(dir, "project.yaml"), project(id)); put(path.join(dir, "missions", "tidy", "SPEC.md"), mission("tidy"));
  put(path.join(dir, "missions", "tidy", "slices", "shelves", "SPEC.md"), "---\nid: tidy.1\n---\n# Shelves\n"); };

function core(projects) {
  const asked = [];
  const daemon = async (u) => {
    asked.push(u);
    if (u === "/api/scopes/projects") return typeof projects === "function" ? projects() : { status: 200, body: { projects } };
    if (u.startsWith("/api/queue/list")) return { status: 200, body: [] };
    return { status: 200, body: [] };
  };
  return { daemon, asked };
}
async function get(cfg, daemon, p, q = "") {
  let body;
  await handle({ method: "GET", url: `http://x/api/places/work${p}${q ? `?${q}` : ""}` }, {}, { path: p, viewer: { owner: true, entityId: "maya" }, cfg,
    json: (/** @type {any} */ _r, /** @type {any} */ _s, /** @type {any} */ b) => { body = b; return true; }, daemon });
  return body;
}
const cfgOf = (work) => ({ daemon: "http://invented", dataDir: tmp(), daemonId: `catalog-${path.basename(work)}`, roots: { work } });

test("a project Core registered two levels inside a Files root lists its missions; without the catalog it isn't found", async () => {
  const work = tmp(), lib = path.join(work, "project", "projects", "library");
  library(lib);
  const none = core([]);
  assert.deepEqual((await get(cfgOf(work), none.daemon, "/projects")).projects ?? [], [], "a scan one level deep doesn't reach it");
  forgetCatalog();
  const { daemon, asked } = core([{ id: "library", root: lib }]);
  const cfg = cfgOf(work);
  assert.deepEqual((await get(cfg, daemon, "/projects")).projects, ["library"]);
  const plan = await get(cfg, daemon, "/plan", "project=library&missions=1");
  assert.equal(plan.ok, true, plan.why);
  assert.deepEqual(plan.missions.map((/** @type {any} */ m) => m.id), ["tidy"]);
  assert.equal(asked.filter((u) => u === "/api/scopes/projects").length, 1, `the catalog is read once per ${CATALOG_MS / 1000} s`);
});

test("the read boundary stays the Files roots: a catalog project outside them, or one whose root is a link, is never read", async () => {
  const work = tmp(), outside = tmp();
  library(path.join(outside, "elsewhere"), "elsewhere");
  library(path.join(outside, "linked-target"), "linked");
  fs.mkdirSync(path.join(work, "deep", "er"), { recursive: true });
  fs.symlinkSync(path.join(outside, "linked-target"), path.join(work, "deep", "er", "linked"));
  // A link in the MIDDLE of the path that leads outside: the last folder is real, but its real path isn't inside the root.
  library(path.join(outside, "via", "projects", "lib"), "via");
  fs.symlinkSync(path.join(outside, "via"), path.join(work, "a"));
  const { daemon } = core([{ id: "elsewhere", root: path.join(outside, "elsewhere") }, { id: "linked", root: path.join(work, "deep", "er", "linked") },
    { id: "via", root: path.join(work, "a", "projects", "lib") }, { id: "relative", root: "projects/x" }, { id: "nul", root: `${work}/a\0b` }]);
  assert.deepEqual((await get(cfgOf(work), daemon, "/projects")).projects ?? [], []);
  // The scan list itself takes none of them (its own rule, not only the readers after it).
  assert.deepEqual(await projectFolders(work), [work, path.join(work, "a"), path.join(work, "deep")].filter((d) => fs.existsSync(d) && !fs.lstatSync(d).isSymbolicLink()));
});

test("a catalog read that fails keeps the last good list; one that never answered adds nothing", async () => {
  const work = tmp(), lib = path.join(work, "project", "projects", "library");
  library(lib);
  let up = true;
  const { daemon, asked } = core(() => (up ? { status: 200, body: { projects: [{ id: "library", root: lib }] } } : { status: 503, body: { error: "down" } }));
  const cfg = cfgOf(work);
  assert.deepEqual((await get(cfg, daemon, "/projects")).projects, ["library"]);
  up = false;
  const later = Date.now() + CATALOG_MS + 1;
  await readCatalog(daemon, later);
  assert.deepEqual((await get({ ...cfg, daemonId: "catalog-kept" }, daemon, "/projects")).projects, ["library"], "the last good list stands");
  const before = asked.filter((u) => u === "/api/scopes/projects").length;
  await readCatalog(daemon, later + 1000); await readCatalog(daemon, later + CATALOG_MS - 1);
  assert.equal(asked.filter((u) => u === "/api/scopes/projects").length, before, "a failed read waits too: no retry on every Work read");
  forgetCatalog();
  assert.deepEqual((await get({ ...cfg, daemonId: "catalog-never" }, daemon, "/projects")).projects ?? [], []);
});

test("a Files root set through a link finds a project Core names by its real path", async () => {
  const real = tmp(), linked = path.join(tmp(), "work-link"), lib = path.join(real, "project", "projects", "library");
  library(lib);
  fs.symlinkSync(real, linked);
  const { daemon } = core([{ id: "library", root: lib }]);
  assert.deepEqual((await get(cfgOf(linked), daemon, "/projects")).projects, ["library"]);
});
