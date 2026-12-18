import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHost } from "../server/host.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const seat = "builder@team";
const notice = {
  qitemId: "qitem-roster-ready-0123456789abcdef0123", sourceSession: "daemon@kernel",
  destinationSession: seat, state: "pending", tags: ["roster-ready"],
  summary: "Team seats and edges recorded (information only)",
};

async function readConditions(t, rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-roster-"));
  const agent = { key: "builder", seat, runtime: "codex", logicalId: "dev.build", available: false, state: "stopped" };
  const chat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents: [agent] }] }] : [200, { messages: [] }] };
  const fetchImpl = async (input) => {
    const u = new URL(input);
    if (u.pathname === "/api/ps") return new Response(JSON.stringify([{ rigId: "team-id", name: "team" }]));
    if (u.pathname === "/api/rigs/team-id/nodes") return new Response(JSON.stringify([
      { rigName: "team", logicalId: "dev.build", canonicalSessionName: seat, nodeKind: "agent", runtime: "codex", sessionStatus: "exited", intentionallyStopped: true },
    ]));
    if (u.pathname === "/api/queue/list") return new Response(JSON.stringify(
      rows.filter((row) => row.destinationSession === u.searchParams.get("destinationSession") && row.state === u.searchParams.get("state"))
        .slice(0, Number(u.searchParams.get("limit") ?? 1000)),
    ));
    return new Response("[]");
  };
  const cfg = { port: 0, daemon: "http://fixture.invalid", bearer: "", workspace: "Bench", owner: { name: "Fixture" },
    lead: null, roots: {}, appsRoot: null, dataDir: dir, origins: [], paneGeometry: async () => null };
  // Exercise the host's recovery reader through its place contract; the Needs you renderer
  // consumes these same conditions alongside the person's asks.
  const host = await createHost(cfg, { boxChat: chat, fetchImpl, places: {
    needs: async (_req, _res, args) => args.json(200, { items: (await args.recovery())?.current ?? [] }),
  } });
  const server = http.createServer(host);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  cfg.port = server.address().port;
  t.after(() => { host.close?.(); server.closeAllConnections(); server.close(); _closeStores(); _resetAgents(); fs.rmSync(dir, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${cfg.port}`;
  assert.equal((await fetch(`${origin}/api/studio/agents`)).status, 200);
  const response = await fetch(`${origin}/api/places/needs/items`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(Array.isArray(body.items), JSON.stringify(body));
  return body.items.filter((item) => item.kind === "stopped");
}

test("an informational roster notice alone never asks the person to restart a deliberately stopped agent", async (t) => {
  assert.deepEqual(await readConditions(t, [notice]), []);
});

test("real open work behind the roster notice still names that work in its Restart card", async (t) => {
  const work = { qitemId: "qitem-real-label-change", sourceSession: "operator@team", destinationSession: seat,
    state: "pending", summary: "Widen the date blank", tags: [] };
  const cards = await readConditions(t, [notice, work]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].item, work.qitemId);
  assert.match(cards[0].title, /Widen the date blank/);
});

test("a matching title and id without Core's roster markers stays real open work", async (t) => {
  const work = { ...notice, sourceSession: "operator@team" };
  const cards = await readConditions(t, [work]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].item, work.qitemId);
});

test("real open work after several roster receipts is still found", async (t) => {
  const notices = Array.from({ length: 6 }, (_, i) => ({ ...notice, qitemId: `qitem-roster-ready-${String(i).repeat(20)}` }));
  const work = { qitemId: "qitem-real-after-receipts", sourceSession: "operator@team", destinationSession: seat,
    state: "pending", summary: "Widen the date blank", tags: [] };
  const cards = await readConditions(t, [...notices, work]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].item, work.qitemId);
});
