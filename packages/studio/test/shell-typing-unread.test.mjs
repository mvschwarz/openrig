// A readable roster does not establish whether an unread terminal is still running an agent.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";

async function fixture(t, all = false) {
  let clock = Date.now(), readable = true;
  let nodes = [{ logicalId: "dev.lead", canonicalSessionName: "lead@team", sessionStatus: "running", runtime: "claude-code", startupStatus: "ready" }];
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Bench", lead: "lead@team", owner: { name: "Ada" }, writes: false,
    roots: {}, origins: [], noShell: true, paneCommand: async () => null, ...(all ? { agentRigs: "all" } : {}) };
  const boxChat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents: [{ key: "lead", seat: "lead@team", available: true, state: "running" }] }] }] : [404, {}] };
  const handler = await createHost(cfg, { boxChat, now: () => clock, fetchImpl: async (url) => new Response(JSON.stringify(nodes), {
    status: String(url).endsWith("/api/ps") && readable ? 200 : 503,
  }) });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r)); cfg.port = server.address().port;
  t.after(() => server.close());
  return {
    read: async (q = "") => { const r = await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents/lead%40team/typing${q}`); assert.equal(r.status, 200); return (await r.json()).typing; },
    unavailable: () => { readable = false; clock += 4000; },
    missing: () => { nodes = []; clock += 4000; },
    recover: () => { readable = true; clock += 4000; },
    // The agent exits to its shell and Core says so, with no time passing: inside the 3 s a Core reading is kept for the polls.
    exits: () => { nodes = [{ ...nodes[0], agentLiveness: { state: "not_verified", reason: "shell_foreground", command: "zsh" } }]; },
    unreadNow: () => { readable = false; },
  };
}

test("no shell: after the last running reading expires, an unread pane and Core give unknown until recovery", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.read(), "on");
  f.unavailable();
  assert.equal(await f.read(), "unknown");
  f.recover();
  assert.equal(await f.read(), "on");
});

test("no shell: a readable Core list without the selected agent does not establish that its pane is safe to type into", async (t) => {
  const f = await fixture(t);
  f.missing();
  assert.equal(await f.read(), "unknown");
});

test("no shell: an all-rigs Studio does not use About's longer-lived running reading after the typing reading expires", async (t) => {
  const f = await fixture(t, true);
  assert.equal(await f.read(), "on");
  f.unavailable();
  assert.equal(await f.read(), "unknown");
});

test("no shell: a fresh check (the input filter's, a Restart's look) never takes the polls' kept Core reading while the pane is unreadable", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.read(), "on", "a poll reads Core (the pane is unreadable) and keeps that reading");
  f.exits();
  assert.equal(await f.read(), "on", "the polls still take the kept reading");
  assert.equal(await f.read("?fresh=1"), "gone", "a fresh check asks Core again and sees the shell, so no key reaches it");
  const g = await fixture(t);
  assert.equal(await g.read(), "on");
  g.unreadNow();
  assert.equal(await g.read("?fresh=1"), "unknown", "Core unread on a fresh check: unknown, so keys are dropped, never the kept running reading");
});

test("CodeRabbit on #5770, second round: the typing read also says what's in front, read from the pane, even where a shell is allowed", async (t) => {
  let command = "zsh";
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Bench", lead: "lead@team", owner: { name: "Ada" }, writes: false,
    roots: {}, origins: [], paneCommand: async () => command };
  const boxChat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents: [{ key: "lead", seat: "lead@team", available: true, state: "running" }] }] }] : [404, {}] };
  const handler = await createHost(cfg, { boxChat, fetchImpl: async () => new Response("[]", { status: 503 }) });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r)); cfg.port = server.address().port;
  t.after(() => server.close());
  const read = async () => (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents/lead%40team/typing?fresh=1`)).json();
  assert.deepEqual(await read(), { typing: "on", front: "shell" }, "a shell here takes typing, and it's a shell in front");
  command = "claude";
  assert.deepEqual(await read(), { typing: "on", front: "agent" });
  command = null;
  assert.deepEqual(await read(), { typing: "on", front: "unknown" }, "the pane and Core unread: unknown, never the agent");
});

test("CodeRabbit on #5770 (KCBkc follow-up): an unread pane is an unknown front even while Core still says the agent runs; typing keeps Core's reading", async (t) => {
  // Core hasn't caught up with the quit: its list still has the agent running, with no shell in front.
  const nodes = [{ logicalId: "dev.lead", canonicalSessionName: "lead@team", sessionStatus: "running", runtime: "claude-code", startupStatus: "ready" }];
  const roster = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents: [{ key: "lead", seat: "lead@team", available: true, state: "running" }] }] }] : [404, {}] };
  let panes = 0;
  const serve = async (extra) => {
    const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Bench", lead: "lead@team", owner: { name: "Ada" }, writes: false,
      roots: {}, origins: [], paneCommand: async () => { panes++; return null; }, ...extra };
    const handler = await createHost(cfg, { boxChat: roster, fetchImpl: async (url) => new Response(JSON.stringify(nodes), { status: String(url).endsWith("/api/ps") ? 200 : 404 }) });
    const server = http.createServer(handler);
    await new Promise((r) => server.listen(0, "127.0.0.1", r)); cfg.port = server.address().port;
    t.after(() => server.close());
    return async () => (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents/lead%40team/typing?fresh=1`)).json();
  };
  assert.deepEqual(await (await serve({}))(), { typing: "on", front: "unknown" }, "never 'agent' from Core's older reading");
  assert.equal(panes, 1, "one tmux read serves front and typing");
  // Where this machine offers no shell, typing still takes Core's reading (it runs: "on"); only front, the return's check, waits for the pane.
  assert.deepEqual(await (await serve({ noShell: true }))(), { typing: "on", front: "unknown" });
});
