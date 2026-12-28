// Work's view of a workstream by the one rule (lib/workstreams.mjs): a workstream that covers a rig shows that rig's work, and the rows
// tagged with it are read too, so a busy queue (the whole-queue read is capped) never drops one. An invented daemon; no real person.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle as work } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); });
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const cfgOf = (streams) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "work-ws-")); dirs.push(d);
  fs.mkdirSync(path.join(d, "data"), { recursive: true });
  fs.writeFileSync(path.join(d, "data", "workstreams.json"), JSON.stringify({ schema: "openrig.studio-workstreams.v1", streams }));
  return { daemon: `http://fake-${dirs.length}`, dataDir: path.join(d, "data"), daemonId: "daemon-test-01", roots: { work: d }, lead: "lead@nw" };
};
const row = (id, dest, tags = []) => ({ qitemId: id, summary: id, state: "in-progress", destinationSession: dest, sourceSession: "lead@nw", tags, tsUpdated: "2026-12-16T20:00:00Z" });
async function list(url, cfg, daemon) {
  const r = { code: 0, body: null };
  await work({ method: "GET", url }, {}, { path: new URL(url, "http://x").pathname.replace(/^\/api\/places\/work/, ""), viewer: { owner: true, name: "Maya", entityId: "maya" },
    daemon, json: (_res, code, body) => { r.code = code; r.body = body; return true; }, cfg });
  return r;
}

test("a workstream covering a rig lists that rig's work and the rows tagged with it, even past the whole-queue read's cap", async () => {
  const cfg = cfgOf([{ id: "kitchen-ops", name: "Fleet operations", code: "FLT", rigs: ["ops"] }]);
  const covered = row("qitem-20261216200000-aaaaaaaa", "ops-srv@ops"), tagged = row("qitem-20261216200000-bbbbbbbb", "web-dev@site", ["workstream:kitchen-ops"]), other = row("qitem-20261216200000-cccccccc", "web-dev@site");
  const daemon = async (p) => {
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/rigs") return { status: 200, body: [] };
    if (u.pathname === "/api/queue/list") {
      const tags = u.searchParams.getAll("tag");
      // The whole-queue read is capped: the tagged row is past it. A tag read finds it.
      return { status: 200, body: tags.length ? [covered, tagged, other].filter((r) => tags.every((t) => r.tags.includes(t))) : [covered, other] };
    }
    return { status: 404, body: null };
  };
  const r = await list("http://x/api/places/work/list?stream=kitchen-ops", cfg, daemon);
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.items.map((i) => i.id).sort(), [covered.qitemId, tagged.qitemId].sort(), "the rig's row by the rule, the tagged row by its tag; never the other");
});
