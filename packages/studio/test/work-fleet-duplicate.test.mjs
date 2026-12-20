// A project whose id is recorded in folders on two paired machines (three projects read only "couldn't be read"): its read
// names each folder where it is, by the machine's name, its shared folder and the path inside, never an absolute path. Its own file: the
// machine list Studio keeps is per process, and the other fleet tests pair one machine.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle, forgetMachineRoots, _forgetMissions } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); forgetMachineRoots(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const data = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "work-fleet-duplicate-")); dirs.push(d); return d; };
const project = (/** @type {string} */ id, /** @type {string} */ name) => `schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: ${id}\n  name: ${name}\n`;
const SERVICE = "---\nid: OPS.1\nworkshape: service\n---\n\n# Accounts\n";
/** @param {any} cfg @param {any} daemon @param {string} p @param {string} q */
async function get(cfg, daemon, p, q) {
  let body;
  await handle({ method: "GET", url: `http://x/api/places/work${p}?${q}` }, {}, { path: p, viewer: { owner: true, entityId: "maya" }, cfg,
    json: (/** @type {any} */ _r, /** @type {any} */ _s, /** @type {any} */ b) => { body = b; return true; }, daemon });
  return /** @type {any} */ (body);
}
test("a project on two paired machines says which machines and folders hold it, by the machines' names, never an absolute path", async () => {
  _forgetMissions();
  // Two machines share the same project tree, each under its own folder name.
  const files = { "projects/ops/project.yaml": project("ops", "OpenRig Ops"), "projects/ops/missions/accounts/SPEC.md": SERVICE };
  const entriesAt = (/** @type {string} */ rel) => { const pre = rel ? `${rel}/` : "", names = new Map();
    for (const p of Object.keys(files)) if (p.startsWith(pre)) { const [first, ...more] = p.slice(pre.length).split("/"); names.set(first, more.length ? "dir" : "file"); }
    return names.size ? [...names].map(([name, type]) => ({ name, type, size: null, mtime: "2026-12-14T12:00:00.000Z" })) : null; };
  const daemon = async (/** @type {string} */ u) => {
    const url = new URL(u, "http://invented"), q = (/** @type {string} */ k) => url.searchParams.get(k) ?? "", host = q("host");
    if (url.pathname === "/api/hosts") return { status: 200, body: { hosts: [{ id: "station-b", transport: "http", name: "Station B" }, { id: "studio2", transport: "http", name: "Studio Two" }] } };
    if (url.pathname === "/api/files/roots") return { status: 200, body: { roots: [{ name: host === "station-b" ? "workspace" : "world2", path: "/Users/example/world" }] } };
    if (url.pathname === "/api/files/list") { const e = entriesAt(q("path")); return e ? { status: 200, body: { entries: e } } : { status: 404, body: { error: "not_found" } }; }
    if (url.pathname === "/api/files/read") { const t = files[/** @type {keyof typeof files} */ (q("path"))]; return typeof t === "string" ? { status: 200, body: { content: t, binary: false, truncated: false, absolutePath: `/Users/example/world/${q("path")}` } } : { status: 404, body: { error: "not_found" } }; }
    if (url.pathname.startsWith("/api/queue")) return { status: 200, body: [] };
    return { status: 404, body: {} };
  };
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-primary", roots: {} };
  const ms = await get(cfg, daemon, "/plan", "project=ops&missions=1");
  assert.equal(ms.ok, false);
  assert.deepEqual([...ms.places].sort(), ["Station B: workspace/projects/ops", "Studio Two: world2/projects/ops"]);
  assert.match(ms.why, /^Project ops is in more than one folder \(.*Station B: workspace\/projects\/ops.*\), so its missions can't be listed\./);
  assert.doesNotMatch(ms.why, /\/Users\//);
});

test("call A: a project on two machines is listed once per machine, by key; each key reads its own machine's copy, missions and a mission page", async () => {
  _forgetMissions();
  const files = { "projects/ops/project.yaml": project("ops", "OpenRig Ops"), "projects/ops/missions/accounts/SPEC.md": SERVICE,
    "projects/ops/missions/accounts/slices/pool/SPEC.md": "---\nid: OPS.1.1\nworkshape: service\n---\n# Pool\n" };
  const reads = [];
  const entriesAt = (/** @type {string} */ rel) => { const pre = rel ? `${rel}/` : "", names = new Map();
    for (const p of Object.keys(files)) if (p.startsWith(pre)) { const [first, ...more] = p.slice(pre.length).split("/"); names.set(first, more.length ? "dir" : "file"); }
    return names.size ? [...names].map(([name, type]) => ({ name, type, size: null, mtime: "2026-12-14T12:00:00.000Z" })) : null; };
  const daemon = async (/** @type {string} */ u) => {
    const url = new URL(u, "http://invented"), q = (/** @type {string} */ k) => url.searchParams.get(k) ?? "", host = q("host");
    if (host) reads.push(host);
    if (url.pathname === "/api/hosts") return { status: 200, body: { hosts: [{ id: "station-b", transport: "http", name: "Station B" }, { id: "studio2", transport: "http", name: "Studio Two" }] } };
    if (url.pathname === "/api/files/roots") return { status: 200, body: { roots: [{ name: host === "station-b" ? "workspace" : "world2", path: "/Users/example/world" }] } };
    if (url.pathname === "/api/files/list") { const e = entriesAt(q("path")); return e ? { status: 200, body: { entries: e } } : { status: 404, body: { error: "not_found" } }; }
    if (url.pathname === "/api/files/read") { const t = files[/** @type {keyof typeof files} */ (q("path"))]; return typeof t === "string" ? { status: 200, body: { content: t, binary: false, truncated: false } } : { status: 404, body: { error: "not_found" } }; }
    if (url.pathname.startsWith("/api/queue")) return { status: 200, body: [] };
    return { status: 404, body: {} };
  };
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-primary", roots: {} };
  const pj = await get(cfg, daemon, "/projects", "");
  assert.deepEqual(pj.projects, ["ops"]);
  assert.deepEqual(pj.perMachine, { ops: [{ key: "ops@station-b", machine: "Station B" }, { key: "ops@studio2", machine: "Studio Two" }] });
  assert.deepEqual(pj.titles, { ops: "OpenRig Ops", "ops@station-b": "OpenRig Ops", "ops@studio2": "OpenRig Ops" }, "each project's (and copy's) recorded name, for Work to name it before its read lands");
  for (const [key, machine] of [["ops@station-b", "station-b"], ["ops@studio2", "studio2"]]) {
    reads.length = 0; _forgetMissions();
    const ms = await get(cfg, daemon, "/plan", `project=${encodeURIComponent(key)}&missions=1`);
    assert.equal(ms.ok, true, ms.why); assert.deepEqual(ms.missions.map((/** @type {any} */ m) => m.id), ["accounts"]);
    assert.ok(reads.length && reads.every((h) => h === machine), `${key} read only ${machine}: ${[...new Set(reads)]}`);
    const mp = await get(cfg, daemon, "/plan", `project=${encodeURIComponent(key)}&mission=accounts`);
    assert.equal(mp.ok, true, mp.why);
  }
  // The bare id still says it's in more than one folder; a key for a machine that holds no copy finds nothing.
  _forgetMissions();
  assert.match((await get(cfg, daemon, "/plan", "project=ops&missions=1")).why, /in more than one folder/);
  const none = await get(cfg, daemon, "/plan", "project=ops%40elsewhere&missions=1");
  assert.equal(none.ok, false); assert.doesNotMatch(String(none.why), /more than one folder/);
});
