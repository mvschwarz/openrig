// The page's agents read answers "still reading" after FIRST_ROSTER_WAIT_MS when no roster is kept yet, but the after-sign-in relaunch acts
// on the roster, so it waits for the whole first read. On a fresh machine no roster is kept at that moment, and right after a sign-in the
// read is slow: a stand-in empty roster would make the lead read as unreadable, and it would never be started.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost, FIRST_ROSTER_WAIT_MS } from "../server/host.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "op-token", workspace: "Hosted", lead: "workshop-lead@hosted", customer: "maya@team", owner: { name: "Maya" },
  writes: true, appsRoot: null, roots: {}, signedInRuntimes: ["claude-code"], tokenWaitMs: 60, tokenPollMs: 10, origins: [], dataDir: null };
const LEAD = { canonicalSessionName: "workshop-lead@hosted", runtime: "claude-code", startupStatus: "attention_required", startupCompletedAt: null, nodeKind: "agent", sessionStatus: "running" };

test("a slow first roster read right after a sign-in: the relaunch waits for it and starts the lead", async (t) => {
  const chat = { handle: async (_req, verb) => {
    if (verb !== "roster") return [200, { messages: [] }];
    await new Promise((r) => setTimeout(r, FIRST_ROSTER_WAIT_MS + 1_000));
    return [200, { groups: [{ agents: [{ key: "k0", seat: LEAD.canonicalSessionName, runtime: "claude-code", logicalId: null, available: true, conversation: null, state: "running" }] }] }];
  } };
  const launches = [];
  const fetchImpl = async (u, init = {}) => {
    const p = String(u).replace(CFG.daemon, ""), method = init.method ?? "GET";
    if (p === "/api/ps") return new Response(JSON.stringify([{ rigId: "rig-h", name: "hosted" }]), { status: 200 });
    if (p === "/api/rigs/rig-h/nodes") return new Response(JSON.stringify([LEAD]), { status: 200 });
    if (p.startsWith("/api/seat/launch-plan/")) return new Response(JSON.stringify({ ok: true, launchable: true }), { status: 200 });
    if (p.startsWith("/api/seat/launch/") && method !== "GET") { launches.push(decodeURIComponent(p.slice("/api/seat/launch/".length))); return new Response(JSON.stringify({ ok: true, outcome: "ready" }), { status: 200 }); }
    return new Response("{}", { status: 404 });
  };
  const cfg = { ...CFG };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, fetchImpl }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  const r = await fetch(`${origin}/api/studio/agents/after-sign-in`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ provider: "claude" }) });
  const body = await r.json();
  const lead = (body.relaunched ?? []).find((x) => x.seat === LEAD.canonicalSessionName);
  assert.equal(lead?.launched, true, JSON.stringify(body));
  assert.deepEqual(launches, [LEAD.canonicalSessionName]);
});
