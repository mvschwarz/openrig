// An agent that quit to its shell keeps its Terminal: Talk says it quit there, and Full terminal types into the shell. The reading is
// #5165's one (seatShell: the pane's command, else Core's agentLiveness shell_foreground), never a second detector. A stopped seat with no
// pane stays "not running".
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import { tabsFor } from "../web/places/agents/index.mjs";

const AGENTS = [{ key: "agent-bbb", seat: "web@team", runtime: "claude-code", available: false, conversation: null, state: "waiting" },
  { key: "agent-ccc", seat: "ops@team", runtime: "codex", available: false, conversation: null, state: "stopped" }];
const chat = { handle: async (req, verb) => (req.viewer?.owner && verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [404, { reason: "no conversation" }]) };

test("a quit agent's Terminal routes answer from the agent-gone reading; a stopped seat with no pane doesn't", async (t) => {
  const paneCommand = async (seat) => ({ "web@team": "zsh" })[seat] ?? null;
  const cfg = { port: 0, daemon: "http://127.0.0.1:9", bearer: "", workspace: "W", lead: "web@team", customer: "maya@team", owner: { name: "Maya" }, writes: false,
    appsRoot: null, roots: {}, origins: [], terminalWs: true, terminalBearer: "t", paneCommand, paneGeometry: async () => ({ cols: 100, rows: 30 }) };
  const h = await createHost(cfg, { boxChat: chat }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const get = async (p) => (await fetch(`http://127.0.0.1:${s.address().port}${p}`)).json();
  const info = await get("/api/studio/agents/web%40team/terminal");
  assert.equal(info.watch, true, JSON.stringify(info)); assert.equal(info.ws, "/api/studio/agents/web%40team/terminal/ws");
  assert.ok((await get("/api/studio/agents/web%40team/terminal-size")).geometry, "its size too");
  assert.equal((await get("/api/studio/agents/ops%40team/terminal")).ok, false, "a stopped seat with no pane: still not running");
});

test("an agent Core reads as gone (about.agentGone) keeps its Terminal tab", () => {
  const ids = (a) => tabsFor(a).map(([id]) => id);
  assert.ok(ids({ capabilities: { terminal: false }, about: { agentGone: true } }).includes("term"));
  assert.ok(!ids({ capabilities: { terminal: false }, about: { agentGone: false } }).includes("term"));
});
