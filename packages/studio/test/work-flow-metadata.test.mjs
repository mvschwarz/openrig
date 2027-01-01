// A project.yaml (or mission.yaml) whose metadata is written in YAML flow style on one line, `metadata: { id: demo-ops, title: Demo }`,
// is read as the block form is: its id and its title, values plain or quoted, keys in any order, extra keys ignored. Every anomaly rule
// holds: a second metadata (block or flow), or two ids, is no identity; an unreadable mapping is none; the schema line is still required.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle, metadataId } from "../server/places/work.mjs";
import { projectTitle, missionShape, flowMap } from "../server/places/lib/planproof.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const P = "openrig.project/v0alpha1";
// A project.yaml written with flow-style metadata, then a scope block.
const BEFORE = "schema: openrig.project/v0alpha1\nkind: project\nmetadata: { id: demo-ops, title: Demo }\nscope:\n  idPrefix: DMO\n";
function root(files) {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), "work-flow-")); dirs.push(r);
  for (const [p, s] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(r, p)), { recursive: true }); fs.writeFileSync(path.join(r, p), s); }
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "work-flow-data-")); dirs.push(data);
  return { daemon: "http://invented", dataDir: data, daemonId: `invented-${path.basename(r)}`, roots: { workspace: r } };
}
async function get(cfg, p, q = "") {
  let body;
  await handle({ method: "GET", url: `http://x/api/places/work${p}${q ? `?${q}` : ""}` }, {}, { path: p, viewer: { owner: true, entityId: "maya" }, cfg,
    json: (/** @type {any} */ _r, /** @type {any} */ _s, /** @type {any} */ b) => { body = b; return true; }, daemon: async () => ({ status: 200, body: [] }) });
  return body;
}

test("the before-file (flow style metadata, then a scope block) is listed as demo-ops; its name is Core's field, name:", async () => {
  assert.equal(metadataId(BEFORE, P), "demo-ops");
  // Core reads a project's name from metadata.name only (the rule test/places-work-sidebar-titles.test.mjs pins); title: isn't it.
  assert.equal(projectTitle(BEFORE), null);
  assert.equal(projectTitle(BEFORE.replace("title: Demo", "name: Demo")), "Demo", "written with name:, flow style shows it");
  const cfg = root({ "projects/demo-ops/project.yaml": BEFORE, "projects/demo-ops/missions/launch/SPEC.md": "---\nid: DMO.1\n---\n# Launch\n",
    "projects/demo-ops/missions/launch/slices/first/SPEC.md": "---\nid: DMO.1.1\n---\n# First\n" });
  assert.deepEqual((await get(cfg, "/projects")).projects, ["demo-ops"]);
  const ms = await get(cfg, "/plan", "project=demo-ops&missions=1");
  assert.equal(ms.ok, true, ms.why); assert.equal(ms.title, null); assert.deepEqual(ms.missions.map((/** @type {any} */ m) => m.id), ["launch"]);
});

test("quoted values, any key order, extra keys ignored, a trailing comment", () => {
  const y = (/** @type {string} */ meta) => `schema: ${P}\nkind: project\nmetadata: ${meta}\n`;
  assert.equal(metadataId(y(`{ title: "Demo, ops", id: 'demo-ops', owner: sam }`), P), "demo-ops");
  assert.equal(projectTitle(y(`{ name: "Demo, ops", id: 'demo-ops' }`)), "Demo, ops", "a comma inside quotes is the value's");
  assert.equal(metadataId(y(`{ id: "demo-ops" } # set up by hand`), P), "demo-ops");
  assert.equal(projectTitle(y(`{ id: x, title: Titled }`)), null, "title: isn't Core's name field, flow or block");
  assert.deepEqual(flowMap("{ a: 1, b: 'two' }"), [["a", "1"], ["b", "two"]]);
});

test("every anomaly rule holds: two ids, a second metadata, an unreadable mapping, no schema line: no identity", async () => {
  const y = (/** @type {string} */ rest) => `schema: ${P}\nkind: project\n${rest}`;
  assert.equal(metadataId(y("metadata: { id: a, id: b }\n"), P), null, "two ids in the mapping");
  assert.equal(metadataId(y("metadata: { id: a }\nmetadata:\n  id: a\n"), P), null, "a flow metadata and a block one");
  assert.equal(metadataId(y("metadata:\n  id: a\nmetadata: { id: a }\n"), P), null, "a block metadata and a flow one");
  assert.equal(metadataId(y("metadata:\n  name: X\nmetadata: { id: a }\n"), P), null, "a second metadata is no identity, even when only one of them has an id");
  assert.equal(metadataId(y("metadata: { id: a, extra: { nested: 1 } }\n"), P), null, "nested: unreadable, never guessed");
  assert.equal(metadataId(y('metadata: { id: "open }\n'), P), null, "an open quote");
  assert.equal(metadataId(y("metadata: { id: ../up }\n"), P), null, "an id that isn't a folder-safe name");
  assert.equal(metadataId("kind: project\nmetadata: { id: demo-ops, title: Demo }\n", P), null, "the schema line is still required");
  assert.equal(projectTitle(y("metadata: { name: A, name: B }\n")), null, "a repeated name reads as absent");
  const cfg = root({ "two/project.yaml": y("metadata: { id: two, id: other }\n") });
  assert.deepEqual((await get(cfg, "/projects")).projects, [], "not listed");
});

test("block metadata keeps hashes in names and drops trailing comments", () => {
  assert.equal(projectTitle('metadata:\n  name: "C# API" # project'), "C# API");
  assert.equal(missionShape("metadata:\n  name: 'Sprint #3: Checkout' # release").name, "Sprint #3: Checkout");
  assert.equal(projectTitle("metadata:\n  name: C# API # project"), "C# API");
  assert.equal(projectTitle("metadata:\n  name: # no name"), null);
});

test("the block form is unchanged", () => {
  const block = `schema: ${P}\nkind: project\nmetadata:\n  id: ops\n  name: OpenRig Ops\n`;
  assert.equal(metadataId(block, P), "ops"); assert.equal(projectTitle(block), "OpenRig Ops");
  assert.equal(metadataId(`schema: ${P}\nmetadata:\n  id: a\n  id: b\n`, P), null);
  assert.equal(metadataId(`schema: ${P}\nmetadata:\n  labels:\n    id: nested\n  id: ops\n`, P), "ops", "only metadata's own id");
});
