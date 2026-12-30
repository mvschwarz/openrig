// Restart runs once per agent. Two presses together (two tabs, two people) stop and launch it once, and the second is
// told it's already restarting; one pressed after the first answered is the person's new choice and runs. The after-sign-in start leaves an
// agent alone while a Restart has it. The page's words for that answer come from restartSaid. Invented daemon and agents.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import { restartSaid } from "../web/places/agents/agent-page.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "op-token", workspace: "Northwind", lead: "lead@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {}, origins: [], dataDir: null };
const AGENTS = [{ key: "agent-bbb", seat: "dev-qa@team", runtime: "codex", logicalId: "build.qa", available: true, conversation: "conv-2", state: "running" }];
const chat = { handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [200, { messages: [] }] };

test("two Restarts of one agent at once stop and launch it once; the second is told it's already restarting; a later one runs", async (t) => {
  const writes = []; let release = () => {};
  const fetchImpl = async (u, init = {}) => {
    const p = String(u).replace(CFG.daemon, ""), method = init.method ?? "GET";
    if (method !== "GET") writes.push(p);
    if (p === "/api/ps") return new Response(JSON.stringify([{ rigId: "rig-1", name: "team" }]), { status: 200 });
    if (p === "/api/rigs/rig-1/nodes") return new Response(JSON.stringify([{ rigName: "team", logicalId: "build.qa", canonicalSessionName: "dev-qa@team", nodeKind: "agent", runtime: "codex", sessionStatus: "running" }]), { status: 200 });
    if (p.startsWith("/api/seat/stop/")) { await new Promise((r) => { release = r; }); return new Response(JSON.stringify({ ok: true }), { status: 200 }); }
    if (p.endsWith("/launch")) return new Response(JSON.stringify({ status: "resumed" }), { status: 200 });
    return new Response("{}", { status: 404 });
  };
  const cfg = { ...CFG };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, fetchImpl }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  const o = `http://127.0.0.1:${s.address().port}`; cfg.port = s.address().port;
  await (await fetch(`${o}/api/studio/agents`)).json();
  const restart = () => fetch(`${o}/api/studio/agents/dev-qa%40team/restart`, { method: "POST", headers: { "content-type": "application/json", origin: o }, body: "{}" }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const first = restart();
  while (!writes.some((p) => p.startsWith("/api/seat/stop/"))) await new Promise((r) => setTimeout(r, 5));
  const second = await restart();
  assert.deepEqual([second.status, second.body.ok, second.body.kind, second.body.why], [409, false, "busy", "dev-qa is already restarting."]);
  release();
  assert.equal((await first).body.ok, true);
  assert.deepEqual(writes, ["/api/seat/stop/dev-qa%40team", "/api/rigs/rig-1/nodes/build.qa/launch"], "Core stopped and launched it once");
  const later = restart();
  while (writes.length < 3) await new Promise((r) => setTimeout(r, 5));
  release();
  assert.equal((await later).body.ok, true, "a Restart after the first answered runs");
  assert.equal(writes.filter((p) => p.startsWith("/api/seat/stop/")).length, 2);
});

test("the page says a busy answer plainly, never as a failure that changed something", () => {
  assert.equal(restartSaid("dev-qa", { ok: false, kind: "busy", why: "dev-qa is already restarting." }), "dev-qa is already restarting from another page.");
});
