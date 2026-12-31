// Invented folders and the shipped in-process handlers. No Files child, native socket or live daemon.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { filesBridge, loadConfig, configReloader, studioHostArgs } from "../server/host.mjs";
import { homeRoot, pressDir } from "../server/places/lib/press.mjs";
import { editionsDir } from "../server/places/lib/briefing.mjs";
import { handle as home } from "../server/places/home.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "files-selection-")); dirs.push(d); return d; };
test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const call = async (bridge, u, method = "GET", body) => {
  let status = 0, text = "";
  const res = { writeHead(s) { status = s; }, setHeader() {}, end(b) { text = String(b ?? ""); } };
  await bridge({ method, headers: {} }, res, new URL(`http://fixture/api/studio/files/${u}`), { body });
  return { status, body: text ? JSON.parse(text) : null };
};

test("every local Files verb uses the selection even when discovery includes an unselected team", async () => {
  const team = tmp(), selected = tmp();
  for (const d of [team, selected]) fs.writeFileSync(path.join(d, "note.txt"), "fixture");
  const cfg = { roots: { team, selected }, filesRoots: { selected }, writes: true };
  const requests = [];
  const bridge = filesBridge(cfg, 1, async u => { requests.push(String(u)); return new Response(JSON.stringify({ ok: true, content: "fixture" })); });
  assert.deepEqual((await call(bridge, "roots")).body.roots, [{ id: "selected", name: "selected" }]);
  for (const verb of ["resolve", "read", "tree", "search", "versions", "raw"]) {
    assert.equal((await call(bridge, `${verb}?root=team&path=note.txt&target=note.txt&q=note`)).status, 404, verb);
  }
  assert.equal((await call(bridge, "page/team/note.txt")).status, 404);
  assert.equal((await call(bridge, "write", "POST", { root: "team", path: "note.txt", content: "changed", baseMtime: 1 })).status, 404);
  assert.deepEqual(requests, [], "no unselected name reaches the Files child");
  assert.equal((await call(bridge, "resolve?root=selected&target=note.txt")).status, 200);
  assert.equal((await call(bridge, "read?root=selected&path=note.txt")).body.text, "fixture");
  assert.equal(requests.length, 1);
  cfg.filesRoots = {};
  assert.deepEqual((await call(bridge, "roots")).body.roots, []);
  assert.equal((await call(bridge, "read?root=selected&path=note.txt")).status, 404, "the existing bridge sees an emptied selection");
});

test("the config reload restarts Files only for its selected roots, while discovery can change independently", async () => {
  const d = tmp(), f = path.join(d, "studio-ui.json");
  const write = (value, at) => { fs.writeFileSync(f, JSON.stringify(value)); fs.utimesSync(f, at, at); };
  const base = { roots: { team: "/srv/team", selected: "~/chosen" }, filesRoots: { selected: "~/chosen" } };
  write(base, 1000);
  const cfg = loadConfig(f, { HOME: d }, { log() {} });
  assert.deepEqual(cfg.filesRoots, { selected: path.join(d, "chosen") });
  const restarted = [];
  const reload = configReloader(cfg, f, { everyMs: 0, env: { HOME: d }, log() {}, onRoots: roots => restarted.push(roots) });
  write({ ...base, roots: { ...base.roots, later: "/srv/later" } }, 2000);
  reload();
  assert.equal(cfg.roots.later, "/srv/later");
  assert.deepEqual(restarted, [], "a later team does not broaden or restart Files");
  write({ ...base, filesRoots: {} }, 3000); reload();
  assert.deepEqual(restarted, [{}], "an empty selection closes the child roots");
  write({ roots: base.roots }, 4000); reload();
  assert.equal(Object.hasOwn(cfg, "filesRoots"), false, "on/default returns to the ordinary roots");
  assert.deepEqual(restarted.at(-1), { team: "/srv/team", selected: path.join(d, "chosen") });
  assert.equal(studioHostArgs({ socket: "/fixture/files.sock", roots: restarted[0] }).includes("--root"), false);
});

test("a saved content folder is literal even if a root has the same name; named roots still resolve as names", () => {
  const roots = { "/srv/content": "/srv/archive", content: "/srv/content" };
  const cfg = { roots, home: { editions: { folder: "/srv/content", path: "project/briefings" } } };
  assert.equal(homeRoot(cfg).folder, "/srv/content");
  assert.equal(pressDir(cfg).dir, "/srv/content/project/press");
  assert.equal(editionsDir(cfg).dir, "/srv/content/project/briefings");
  assert.equal(homeRoot({ roots, home: { editions: { root: "/srv/content" } } }).folder, "/srv/archive", "existing named-root semantics");
});

test("Home reads its edition but marks unselected file mentions unavailable", async () => {
  const d = tmp(), selected = tmp();
  fs.cpSync(new URL("./fixtures/press/project/briefings", import.meta.url), path.join(d, "project/briefings"), { recursive: true });
  fs.writeFileSync(path.join(d, "hidden.txt"), "team file");
  fs.writeFileSync(path.join(selected, "note.txt"), "selected file");
  const editionFile = path.join(d, "project/briefings/2026-12-01-r1.json");
  const edition = JSON.parse(fs.readFileSync(editionFile, "utf8"));
  edition.sections[0].mentions = [{ kind: "file", target: "team:hidden.txt", text: "Hidden" }, { kind: "file", target: "selected:note.txt", text: "Selected" }];
  edition.sections[0].done = "[Hidden](mention:1) [Selected](mention:2)";
  fs.writeFileSync(editionFile, JSON.stringify(edition));
  let body, status;
  const cfg = { roots: { team: d, selected }, filesRoots: { selected }, dataDir: path.join(tmp(), "data"), daemonId: "fixture-selection" };
  await home({ method: "GET", url: "/press/piece/2026-12-01/front-page", headers: {} }, {}, {
    path: "/press/piece/2026-12-01/front-page", cfg, viewer: { owner: true, entityId: "fixture" },
    json: (_r, s, b) => { status = s; body = b; return true; }, daemon: async () => ({ status: 404, body: null }),
  });
  assert.equal(status, 200);
  assert.deepEqual(body.older.edition.sections[0].mentions.map(m => m.resolved), [{ unavailable: true }, { file: { root: "selected", path: "note.txt" } }]);
});
