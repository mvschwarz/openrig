// A local seat whose terminal shows a shell instead of its agent read "Idle": Core's activity said idle at the prompt, but the prompt was a
// shell's, so nothing would pick up a message. Core says so on the node (agentLiveness: not_verified, shell_foreground, node-inventory
// deriveAgentLiveness). Studio reads it: the seat is offline, "Not running", never Idle. And Core's "attached" session is running, not
// "not known".
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import { rowOf, stateLine } from "../web/places/agents/everything.mjs";
import { stateOf, GONE_WORDS, buildModel, needsLook, quietOffline, quietStopped, inFilter, stateCounts } from "../web/places/agents/locations.mjs";
import { headState } from "../web/places/agents/agent-page.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Bench", lead: "lead@team", customer: null, owner: { name: "Ada" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null, agentRigs: "all" };
const seat = (name, state = "running") => ({ key: `k-${name}`, seat: `${name}@team`, runtime: "claude-code", logicalId: `x.${name}`, available: true, conversation: "c", state });
// Core's /api/ps node, as node-inventory builds it: a running agent seat with a shell in front (deriveAgentLiveness's shape).
const node = (over = {}) => ({ logicalId: "x.lead", canonicalSessionName: "lead@team", runtime: "claude-code", sessionStatus: "running", startupStatus: "ready",
  lastActivity: "2026-01-01T15:00:00.000Z", activityState: { activity: "idle-at-prompt", display: "idle" }, ...over });
const SHELL = { agentLiveness: { state: "not_verified", reason: "shell_foreground", command: "zsh", observedAt: "2026-01-01T15:01:00.000Z" } };

async function agents(t, n, state = "running") {
  const cfg = { ...CFG };
  const chat = { handle: async (_req, verb) => (verb === "roster" ? [200, { groups: [{ agents: [seat("lead", state)] }] }] : [404, {}]) };
  const handler = await createHost(cfg, { boxChat: chat, fetchImpl: async (url) => new Response(JSON.stringify(String(url).endsWith("/api/ps") ? [n] : {}), { status: String(url).endsWith("/api/ps") ? 200 : 404 }) });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  const r = await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`); assert.equal(r.status, 200);
  return (await r.json()).agents;
}

test("through the agents route: a shell in front of the agent reaches the page as agentGone; a verified agent doesn't", async (t) => {
  assert.equal((await agents(t, node(SHELL)))[0].about.agentGone, true);
  assert.equal((await agents(t, node()))[0].about.agentGone, false, "a node Core read, with no shell in front: explicitly false");
  assert.equal((await agents(t, node({ agentLiveness: { state: "not_verified", reason: "something_else" } })))[0].about.agentGone, false, "only Core's shell_foreground");
});

test("through the agents route: Core's 'attached' session is running, not 'unknown'", async (t) => {
  assert.equal((await agents(t, node(), "attached"))[0].state, "running");
  assert.equal((await agents(t, node(), "weird"))[0].state, "unknown", "anything else unknown stays unknown");
});

test("the words: a shell in front reads 'Not running' (offline), never Idle, on the cards, the list and the agent page", () => {
  const a = { id: "lead@team", name: "lead", state: "running", about: { activity: "idle", lastActivity: "2026-01-01T15:00:00.000Z", agentGone: true } };
  const r = rowOf(a, { machine: "", machineId: null, asks: new Map() });
  assert.equal(r.kind, "offline"); assert.equal(r.gone, true);
  assert.equal(stateLine(r), "Not running");
  const st = stateOf({ kind: r.kind, last: r.last, gone: r.gone });
  assert.equal(st.words, "Not running"); assert.equal(st.detail, "Not running: its terminal is open, but the agent isn't running in it");
  assert.equal(headState(a).words, "Not running", "the agent page's chip");
  assert.deepEqual(GONE_WORDS, { words: "Not running", detail: "Not running: its terminal is open, but the agent isn't running in it" });
  // Without it: Core's idle is Idle, as before; a session that ended or can't be read says that, whatever an older look at its pane said.
  const idle = rowOf({ ...a, about: { ...a.about, agentGone: undefined } }, { machine: "", machineId: null, asks: new Map() });
  assert.equal(idle.kind, "idle"); assert.equal(idle.gone, false); assert.match(stateLine(idle), /^Idle/);
  for (const [state, words] of [["exited", "Stopped"], ["stopped", "Stopped"], ["detached", "Stopped unexpectedly"], ["unreadable", "Status unknown"]]) {
    const ended = rowOf({ ...a, state }, { machine: "", machineId: null, asks: new Map() });
    assert.equal(ended.gone, false, state); assert.equal(stateLine(ended), words); assert.equal(headState({ ...a, state }).words, words);
  }
  // A machine that can't be reached still reads Last seen, whatever its last read said.
  const seen = rowOf(a, { machine: "m", machineId: "m1", seen: "2026-01-01T15:05:00.000Z", asks: new Map() });
  assert.equal(seen.gone, false); assert.match(stateLine(seen), /^Last seen/);
});

test("a seat with a shell in front shows first, in Needs a look, still counted Offline; a stopped one goes to the quiet Stopped group", () => {
  const gone = { id: "lead@team", name: "lead", rig: "team", app: "claude-code", state: "running", about: { activity: "idle", lastActivity: "2026-01-01T15:00:00.000Z", agentGone: true } };
  const off = { ...gone, id: "old@team", name: "old", state: "exited", about: { lastActivity: "2026-01-01T09:00:00.000Z" } };
  const m = buildModel({ hereName: "Bench", agents: [gone, off] });
  const g = m.rows.find((r) => r.id === "lead@team"), o = m.rows.find((r) => r.id === "old@team");
  assert.ok(g && o, `rows: ${m.rows.map((r) => r.id)}`);
  assert.equal(g.gone, true); assert.equal(g.words, "Not running"); assert.equal(needsLook(g), true); assert.equal(quietOffline(g), false); assert.equal(inFilter(g, "offline"), true); assert.equal(stateCounts(m.rows).offline, 1);
  assert.equal(o.gone, undefined); assert.equal(needsLook(o), false, "stopped: nothing to look at"); assert.equal(quietStopped(o), true); assert.equal(inFilter(o, "offline"), false);
});
