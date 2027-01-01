// A mission Work can't show still has the recorded id its own files say (work.mjs recordedIdsOf), so its open requests are placed with it
// by that id as well as its folder name (live-work.mjs unreadPiecesOf/placedOf), never left unplaced beside it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

async function fixture(files, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unreadable-ids-"));
  try {
    for (const [p, s] of Object.entries({ "alpha/project.yaml": "schema: openrig.project/v0alpha1\nmetadata:\n  id: alpha\n", ...files })) {
      fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), s);
    }
    const get = async (q) => { let body;
      await handle({ method: "GET", url: `http://x/api/places/work/plan?${q}` }, {}, { path: "/plan", viewer: { owner: true, entityId: "maya" },
        cfg: { daemon: "http://invented", dataDir: path.join(root, ".data"), daemonId: "unreadable-ids", roots: { work: root } },
        json: (_r, _s, b) => { body = b; return true; }, daemon: async () => ({ status: 200, body: [] }) });
      return body; };
    await run(get);
  } finally { _closeStores(); _resetAgents(); fs.rmSync(root, { recursive: true, force: true }); }
}

test("a mission that can't be shown carries the recorded id its manifest still says; none when its files name none", () => fixture({
  // The manifest names its id but lists no slices: Work can't show it ("doesn't list its slices").
  "alpha/missions/kitchen/mission.yaml": "schema: openrig.mission/v0alpha1\nmetadata:\n  id: kitchen-v2\n",
  "alpha/missions/kitchen/SPEC.md": "---\nid: kitchen-v2\n---\n# Kitchen\n",
  // No recorded id anywhere: only its folder name places its work.
  "alpha/missions/pantry/mission.yaml": "schema: openrig.mission/v0alpha1\n",
}, async (get) => {
  const listed = await get("project=alpha&missions=1");
  assert.equal(listed.ok, true, listed.why);
  const byId = Object.fromEntries(listed.missions.map((m) => [m.id, m]));
  assert.equal(byId.kitchen.ok, false, "it can't be shown");
  assert.deepEqual(byId.kitchen.recordedIds, ["kitchen-v2"], "its recorded id, read from its own files");
  assert.equal(byId.pantry.ok, false);
  assert.equal(byId.pantry.recordedIds, undefined, "no id recorded: the folder name alone");
}));

test("an unreadable mission that records a readable mission's id never takes that mission's requests", async () => {
  const { placedOf, unreadPiecesOf } = await import("../web/places/work/live-work.mjs");
  // 'kitchen' (unreadable) records 'menu' (a copied folder with an edited manifest id) beside a readable 'menu'.
  const requests = new Map([["q1", { id: "q1", st: "wait", mission: "menu", asked: 1 }], ["q2", { id: "q2", st: "wait", mission: "kitchen", asked: 2 }]]);
  const kitchen = { id: "kitchen", ok: false, recordedIds: ["menu"] };
  const placed = placedOf(requests, [kitchen], ["menu"]);
  assert.ok(placed.has("q1"), "menu's request stays on menu's row");
  assert.ok(!placed.has("q2"), "kitchen's own request is still shown beside kitchen");
  assert.deepEqual(unreadPiecesOf(requests, kitchen, "", ["menu"]).map((q) => q.id), ["q2"], "and nothing shows twice beside kitchen");
});
