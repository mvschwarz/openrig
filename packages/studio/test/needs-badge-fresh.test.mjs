// Home's "Nothing needs you right now." and the Needs you badge on a fresh Studio: an agent stopped at a permission prompt (starter's
// Codex reviewer at its first approval) counts before anyone opens Needs you. The badge has no other reader of the team's conditions,
// so with none kept it starts the host's one shared read itself. See server/host.mjs recoveryFor and server/places/needs.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Northwind", lead: null, customer: null, owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };

test("a fresh Studio: an agent at a permission prompt is in the badge, which Home's line reads, before Needs you is opened", async (t) => {
  const node = { logicalId: "x.lead", canonicalSessionName: "lead@team", runtime: "claude-code", startupStatus: "ready",
    activityState: { display: "needs-input", needsInput: { reason: "permission_prompt" } } };
  const cfg = { ...CFG, agentRigs: "all", lead: "lead@team" };
  const chat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents: [{ key: "k-lead", seat: "lead@team", runtime: "claude-code",
    logicalId: "x.lead", available: true, conversation: "c", state: "running", activity: { state: "idle", at: "2026-12-08T15:12:00.000Z" } }] }] }] : [404, {}] };
  const core = {
    "/api/ps": [node],
    "/api/team-operations/capabilities": { capabilities: { "needs-me.read": "supported" } },
    "/api/attention": { items: [], sources: [{ source: "queue", state: "complete" }] },
  };
  const fetchImpl = async (url) => {
    const body = core[new URL(String(url)).pathname];
    return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 });
  };
  const handler = await createHost(cfg, { boxChat: chat, now: () => Date.parse("2026-12-08T15:11:00.000Z"), fetchImpl });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  const badge = await (await fetch(`http://127.0.0.1:${cfg.port}/api/places/needs/badge`)).json();
  // A read that hadn't finished within the badge's grace would be n+ (partial), never a sure 0; this one is quick.
  assert.equal(badge.count, 1, `the prompt counts: ${JSON.stringify(badge)}`);
  assert.equal(badge.partial ?? null, null);
});
