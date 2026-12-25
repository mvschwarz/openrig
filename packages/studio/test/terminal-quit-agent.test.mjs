// An agent that quit to its shell: Core stops calling it available (the pane's foreground is a shell, not the agent) while its activity
// may still read "waiting at a prompt". Its pane is still there, so Studio reads it Stopped (with Restart) and keeps its Terminal: Talk
// says it quit, and Full terminal can type into the shell. A stopped seat with no pane stays as it was.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";

const AGENTS = [{ key: "agent-aaa", seat: "lead@team", runtime: "claude-code", available: true, conversation: "c1", state: "running" },
  { key: "agent-bbb", seat: "web@team", runtime: "claude-code", available: false, conversation: null, state: "waiting" },
  { key: "agent-ccc", seat: "ops@team", runtime: "codex", available: false, conversation: null, state: "stopped" },
  { key: "agent-ddd", seat: "box@team", runtime: "terminal", available: false, conversation: null, state: "idle" }];
const chat = { handle: async (req, verb) => (req.viewer?.owner && verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [404, { reason: "no conversation" }]) };

test("a quit agent reads Stopped with its Terminal; a running one, a stopped one and a plain terminal are as Core says", async (t) => {
  const asked = [];
  const paneCommand = async (seat) => { asked.push(seat); return { "web@team": "zsh", "box@team": "bash" }[seat] ?? null; };
  const cfg = { port: 0, daemon: "http://127.0.0.1:9", bearer: "", workspace: "W", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: false,
    appsRoot: null, roots: {}, origins: [], terminalWs: true, terminalBearer: "t", paneCommand, paneGeometry: async () => ({ cols: 100, rows: 30 }) };
  const h = await createHost(cfg, { boxChat: chat }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const get = async (p) => (await fetch(`http://127.0.0.1:${s.address().port}${p}`)).json();
  const { agents } = await get("/api/studio/agents");
  const by = Object.fromEntries(agents.map((a) => [a.id, a]));
  assert.deepEqual([by["web@team"].state, by["web@team"].quit, by["web@team"].capabilities.terminal], ["stopped", true, true], "quit: Stopped, Terminal kept");
  assert.deepEqual([by["lead@team"].state, by["lead@team"].quit], ["running", undefined]);
  assert.deepEqual([by["ops@team"].state, by["ops@team"].quit, by["ops@team"].capabilities.terminal], ["stopped", undefined, false], "stopped by Core: as it was");
  assert.equal(by["box@team"].quit, undefined, "a plain terminal isn't an agent that quit");
  assert.deepEqual(asked, ["web@team"], "only an agent Core marks unavailable, and not already stopped, costs a tmux read");
  // Its Terminal tab opens (the screen comes from the socket when the conversation can't give it).
  const info = await get("/api/studio/agents/web%40team/terminal");
  assert.equal(info.watch, true, JSON.stringify(info)); assert.equal(info.ws, "/api/studio/agents/web%40team/terminal/ws");
  assert.equal((await get("/api/studio/agents/ops%40team/terminal")).ok, false, "a stopped seat with no pane: still not running");
});
