// A mission page whose execution view this machine's own Core couldn't give (the read failed or was refused) says so, and is never taught as
// a new mission: unknown is never "not started". A read that came back with no view (Core has nothing recorded for it yet) still can be.
import fs from "node:fs"; import path from "node:path"; import os from "node:os"; import test from "node:test"; import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
const src = fileURLToPath(new URL("..", import.meta.url)), priv = fs.mkdtempSync(path.join(os.tmpdir(), "exec-unread-")), root = priv + "/files";
const { handle } = await import(pathToFileURL(src + "/server/places/work.mjs"));
const plan = await import(pathToFileURL(src + "/web/places/work/plan.mjs"));
const { _closeStores, _resetAgents } = await import(pathToFileURL(src + "/server/places/lib/context.mjs"));
const put = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
put(root + "/club/project.yaml", "schema: openrig.project/v0alpha1\nmetadata:\n  id: club\n");
put(root + "/club/missions/zine/mission.yaml", "schema: openrig.mission/v0alpha1\nmetadata:\n  id: zine\n  status: active\ncomposition:\n  slices: []\n");
put(root + "/club/missions/zine/SPEC.md", "# Garden Club Zine\n");
const cfg = { daemon: "http://invented-exec", daemonId: "invented-exec-probe", dataDir: priv + "/store", roots: { work: root } };

/** The mission's page as the server reads it, with Core's execution read answered by `exec`. */
async function missionPage(exec) {
  let body;
  try {
    await handle({ method: "GET", url: "http://invented/api/places/work/plan?project=club&mission=zine" }, {}, { path: "/plan", viewer: { owner: true, entityId: "maya" }, cfg,
      json: (_r, _s, b) => { body = b; return true; },
      daemon: async (p) => { const u = new URL(p, "http://fake"); if (u.pathname === "/api/views/execution") return exec(); if (u.pathname === "/api/queue/list") return { status: 200, body: [] }; return { status: 200, body: [] }; } });
  } finally { _resetAgents?.(); }
  return body;
}

test("this machine's Core couldn't give the execution view: the page says so and the mission isn't taught as new", async () => {
  for (const exec of [() => ({ status: 503, body: { error: "unavailable" } }), () => { throw new Error("daemon down"); }, () => ({ status: 200, body: { error: "no rows" } })]) {
    const d = await missionPage(exec);
    assert.equal(d.ok, true);
    assert.equal(typeof d.mission.executionWhy, "string", "a notice in place of the view");
    assert.equal(d.mission.execution, undefined);
    assert.equal(plan.missionUnstarted(d), false, "unknown is never not started");
  }
});

test("a read that came back with nothing recorded is a mission not started yet: no notice, and the lesson can show", async () => {
  const d = await missionPage(() => ({ status: 200, body: { viewName: "execution", rowCount: 0, rows: [] } }));
  assert.equal(d.mission.executionWhy, undefined);
  assert.equal(plan.missionUnstarted(d), true);
});

test.after(() => { _closeStores?.(); fs.rmSync(priv, { recursive: true, force: true }); });
