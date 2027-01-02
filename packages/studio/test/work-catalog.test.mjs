// Work finds a project Core registered inside a Files root, at any depth, from Core's project catalog (/api/scopes/projects): a moved
// library at <root>/project/projects/library lists its missions. The read boundary stays the Files roots: a catalog project outside
// them, or one whose root is a link, is never read. Invented folders and Core.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle, forgetCatalog, readCatalog, projectFolders, CATALOG_MS, CATALOG_MAX } from "../server/places/work.mjs";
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

// #5195: a project Core registers with its folder outside the Files roots reads as registered outside them (its folder by name, and the
// file whose roots add a folder), never "no project folder". The folder itself is never read: the boundary above still holds.
const missions = (cfg, daemon, project) => get(cfg, daemon, "/plan", `project=${project}&missions=1`);
/** The studio.json a Studio names to a person: its own path, the home folder written "~". */
const shown = (file) => { const home = os.homedir(); return file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file; };
/** The config OpenRig composes from a Studio's studio.json and starts it with (--config). */
const composed = (studio) => path.join(studio, ".runtime", "core", "studio-ui.json");

test("a project registered outside the Files roots reads as outside them, by id or alias, its folder by name and never read", async () => {
  const work = tmp(), outside = tmp(), acme = path.join(outside, "acme-app"), studio = tmp();
  library(acme, "acme");   // a real project with a mission there: never read, so none of it shows
  fs.writeFileSync(path.join(studio, "studio.json"), "{}\n");
  const { daemon } = core([{ id: "acme", aliases: ["acme-old"], root: acme }]);
  const cfg = { ...cfgOf(work), studioDir: studio, configFile: composed(studio) };
  assert.deepEqual((await get(cfg, daemon, "/projects")).projects ?? [], [], "not a recorded project: its project.yaml isn't read");
  for (const id of ["acme", "acme-old"]) {
    assert.deepEqual(await missions(cfg, daemon, id), { ok: false, outside: true, folder: "acme-app", config: shown(path.join(studio, "studio.json")) }, id);
  }
  // A Studio with no studio.json of its own (started by hand with its own config file) names no file.
  assert.deepEqual(await missions({ ...cfgOf(work), daemonId: "catalog-hand" }, daemon, "acme"), { ok: false, outside: true, folder: "acme-app", config: null });
});

// A Studio's Files roots are its --config file's. OpenRig starts a Studio with the config it composes from that Studio's studio.json
// (<studioDir>/.runtime/core/studio-ui.json), so studio.json is the file to edit there. One started by hand reads its own config file's
// roots, even when that config names a Studio folder holding a studio.json, so that studio.json isn't named.
test("studio.json is named only for a Studio OpenRig started from it; one started by hand gets the generic words", async () => {
  const work = tmp(), studio = tmp();
  fs.writeFileSync(path.join(studio, "studio.json"), "{}\n");
  const { daemon } = core([{ id: "acme", root: path.join(tmp(), "acme-app") }]);
  const outside = (config) => ({ ok: false, outside: true, folder: "acme-app", config });
  assert.deepEqual(await missions({ ...cfgOf(work), daemonId: "catalog-by-hand", studioDir: studio, configFile: path.join(tmp(), "studio-ui.json") }, daemon, "acme"),
    outside(null), "started by hand with its own config file: its folder's studio.json doesn't set its roots");
  assert.deepEqual(await missions({ ...cfgOf(work), daemonId: "catalog-composed", studioDir: studio, configFile: composed(studio) }, daemon, "acme"),
    outside(shown(path.join(studio, "studio.json"))), "started by OpenRig: its studio.json");
});

// A name the catalog registers as an alias (an old name that items still carry) is the project whose project.yaml records its id: once
// that folder is in a Files root, the alias's page lists its missions. An alias two projects share still decides nothing.
test("an alias's page lists the project's missions once its folder is in a Files root; a shared alias still finds none", async () => {
  const work = tmp(), lib = path.join(work, "acme");
  library(lib, "acme");
  const { daemon } = core([{ id: "acme", aliases: ["acme-old", "shared"], root: lib }, { id: "other", aliases: ["shared"], root: path.join(work, "other") }]);
  const cfg = cfgOf(work);
  for (const id of ["acme", "acme-old"]) {
    const plan = await missions(cfg, daemon, id);
    assert.equal(plan.ok, true, `${id}: ${plan.why}`);
    assert.deepEqual(plan.missions.map((/** @type {any} */ m) => m.id), ["tidy"], id);
  }
  assert.equal((await missions(cfg, daemon, "shared")).notFound, true, "two projects share the alias: neither's folder is its");
});

// That page's rows link by the name it was opened under, so a mission or service on it, and their slices, open by that name too (the same
// folder, found the same way). An alias two projects share still opens nothing.
test("a mission or service listed on an alias's page opens by that name, its slices too; a shared alias opens none", async () => {
  const work = tmp(), lib = path.join(work, "acme");
  library(lib, "acme");
  put(path.join(lib, "missions", "upkeep", "SPEC.md"), "---\nid: upkeep\nworkshape: service\n---\n\n# Upkeep\n");
  put(path.join(lib, "missions", "upkeep", "slices", "backups", "SPEC.md"), "---\nid: upkeep.1\n---\n# Backups\n");
  const { daemon } = core([{ id: "acme", aliases: ["acme-old", "shared"], root: lib }, { id: "other", aliases: ["shared"], root: path.join(work, "other") }]);
  const cfg = cfgOf(work), open = (/** @type {string} */ id, /** @type {string} */ q) => get(cfg, daemon, "/plan", `project=${id}&${q}`);
  for (const id of ["acme", "acme-old"]) {
    assert.deepEqual((await missions(cfg, daemon, id)).missions.map((/** @type {any} */ m) => [m.id, m.workshape]), [["tidy", "sdlc"], ["upkeep", "service"]], id);
    for (const q of ["mission=tidy", "mission=upkeep", "mission=tidy&slice=shelves&folder=1", "mission=upkeep&slice=upkeep.1", "slice=tidy.1"]) {
      const plan = await open(id, q);
      assert.equal(plan.ok, true, `${id} ${q}: ${plan.why}`);
      assert.equal(plan.mission.project, "acme", `${id} ${q}: the folder that records acme`);
    }
    assert.equal((await open(id, "slice=tidy.1")).slice?.key, "shelves", id);
  }
  for (const q of ["mission=tidy", "slice=tidy.1"]) assert.equal((await open("shared", q)).notFound, true, `shared ${q}: two projects share the alias`);
});

test("a project past the catalog's first 200 entries still reads as outside the Files roots, never 'no project folder'", async () => {
  const work = tmp(), elsewhere = tmp();
  const many = Array.from({ length: CATALOG_MAX }, (_, i) => ({ id: `p${i}`, root: path.join(elsewhere, `p${i}`) }));
  const { daemon } = core([...many, { id: "acme", root: path.join(elsewhere, "acme-app") }]);
  assert.deepEqual(await missions(cfgOf(work), daemon, "acme"), { ok: false, outside: true, folder: "acme-app", config: null });
});

test("registered inside a Files root but not found there, not registered, or a Core with no catalog: today's 'no project folder'", async () => {
  const work = tmp(), inside = path.join(work, "deep", "er", "acme");
  fs.mkdirSync(inside, { recursive: true });   // registered inside a root, but no project.yaml: not 'outside'
  const { daemon } = core([{ id: "acme", root: inside }]);
  const cfg = cfgOf(work);
  for (const id of ["acme", "unregistered"]) {
    const plan = await missions(cfg, daemon, id);
    assert.equal(plan.notFound, true, id); assert.equal(plan.outside, undefined, id); assert.equal(plan.catalogUnread, undefined, id);
  }
  forgetCatalog();
  const old = core(() => ({ status: 404, body: { error: "not found" } }));
  const plan = await missions({ ...cfg, daemonId: "catalog-404" }, old.daemon, "acme");
  assert.equal(plan.notFound, true, "a Core without the catalog route registers nothing elsewhere, and that is known");
});

test("a catalog never read well says so, never 'no project folder' or 'outside'; after a failed refresh the last good answer stands, with its time", async () => {
  const work = tmp(), acme = path.join(tmp(), "acme-app");
  library(acme, "acme");
  let up = false;
  const { daemon } = core(() => (up ? { status: 200, body: { projects: [{ id: "acme", root: acme }] } } : { status: 503, body: { error: "down" } }));
  const cfg = cfgOf(work);
  const unread = await missions(cfg, daemon, "acme");
  assert.equal(unread.ok, false); assert.equal(unread.catalogUnread, true);
  assert.equal(unread.notFound, undefined, "not 'no project folder': it isn't known"); assert.equal(unread.outside, undefined, "unknown never reads as outside");
  assert.match(unread.why, /couldn't read OpenRig's list of projects/);
  up = true; forgetCatalog();
  assert.deepEqual(await missions({ ...cfg, daemonId: "catalog-up" }, daemon, "acme"), { ok: false, outside: true, folder: "acme-app", config: null });
  up = false;
  await readCatalog(daemon, Date.now() + CATALOG_MS + 1);
  const kept = await missions({ ...cfg, daemonId: "catalog-kept-outside" }, daemon, "acme");
  assert.equal(kept.outside, true); assert.equal(typeof kept.asOf, "string", "said as of the last good list");
});

test("after a failed refresh, a project the last good list doesn't place (not listed, or listed twice) isn't known: never 'no project folder'", async () => {
  const work = tmp();
  let up = true;
  const listed = [{ id: "other", root: path.join(tmp(), "other") }, { id: "x", aliases: ["twice"], root: path.join(tmp(), "x") }, { id: "y", aliases: ["twice"], root: path.join(tmp(), "y") }];
  const { daemon } = core(() => (up ? { status: 200, body: { projects: listed } } : { status: 503, body: { error: "down" } }));
  const cfg = cfgOf(work);
  for (const id of ["acme", "twice"]) assert.equal((await missions(cfg, daemon, id)).notFound, true, `${id}: read well, and it doesn't place it: today's answer`);
  up = false;
  await readCatalog(daemon, Date.now() + CATALOG_MS + 1);
  for (const id of ["acme", "twice"]) {
    const plan = await missions({ ...cfg, daemonId: `catalog-stale-${id}` }, daemon, id);
    assert.equal(plan.catalogUnread, true, id); assert.equal(plan.notFound, undefined, `${id}: a stale list isn't proof`); assert.equal(plan.outside, undefined, id);
    assert.match(plan.why, /couldn't read OpenRig's list of projects/, id);
  }
});

// After a failed read the last good list may be out of date: a project it places inside a Files root, where no folder of it is found,
// may have moved out since. That isn't known either, with the root given as it is or through a link (Core names the real path).
test("after a failed refresh, a project the last good list places inside a Files root, where it isn't found, isn't known: never 'no project folder'", async () => {
  const real = tmp(), linked = path.join(tmp(), "work-link"), inside = path.join(real, "deep", "er", "acme");
  fs.mkdirSync(inside, { recursive: true });   // registered inside the root, with no project.yaml there
  fs.symlinkSync(real, linked);
  let up = true;
  const { daemon } = core(() => (up ? { status: 200, body: { projects: [{ id: "acme", root: inside }] } } : { status: 503, body: { error: "down" } }));
  for (const [label, work] of [["the root as given", real], ["the root through a link", linked]]) {
    forgetCatalog(); up = true;
    const cfg = { ...cfgOf(work), daemonId: `catalog-inside-${path.basename(work)}` };
    assert.equal((await missions(cfg, daemon, "acme")).notFound, true, `${label}: read well, inside and not there: today's answer`);
    up = false;
    await readCatalog(daemon, Date.now() + CATALOG_MS + 1);
    const plan = await missions({ ...cfg, daemonId: `catalog-inside-stale-${path.basename(work)}` }, daemon, "acme");
    assert.equal(plan.catalogUnread, true, `${label}: a stale list isn't proof`); assert.equal(plan.notFound, undefined, label); assert.equal(plan.outside, undefined, label);
    assert.match(plan.why, /couldn't read OpenRig's list of projects/, label);
  }
});

test("names that more than one entry claims stay apart: an id beats another project's alias; two aliases alike decide nothing", async () => {
  const work = tmp(), one = path.join(tmp(), "one-folder"), two = path.join(tmp(), "two-folder");
  const { daemon } = core([{ id: "dup", root: one }, { id: "other", aliases: ["dup", "shared"], root: two }, { id: "third", aliases: ["shared"], root: two }]);
  const cfg = cfgOf(work);
  assert.deepEqual(await missions(cfg, daemon, "dup"), { ok: false, outside: true, folder: "one-folder", config: null });
  assert.equal((await missions(cfg, daemon, "shared")).notFound, true, "two projects share the alias: nothing is claimed for either");
});

test("a Studio with no Files roots of its own (a fleet primary reading paired machines) never says 'outside' from this Core's catalog", async () => {
  const outside = path.join(tmp(), "acme-app");
  library(outside, "acme");
  const { daemon } = core([{ id: "acme", root: outside }]);
  const plan = await missions({ daemon: "http://invented", dataDir: tmp(), daemonId: "catalog-fleet", roots: {} }, daemon, "acme");
  assert.equal(plan.outside, undefined); assert.equal(plan.noRoots, true);
  // Work reads this Core's catalog for its project aliases on every Studio (handle, #5957), so the read itself isn't the test: no
  // 'outside' comes of it for paired machines' folders.
});
