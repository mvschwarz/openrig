// A local seat whose terminal shows a shell instead of its agent read "Idle": Core's activity said idle at the prompt, but the prompt was a
// shell's, so nothing would pick up a message. Core says so on the node (agentLiveness: not_verified, shell_foreground, node-inventory
// deriveAgentLiveness). Studio reads it: the seat is offline, "Not running", never Idle. And Core's "attached" session is running, not
// "not known".
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import { rowOf, stateLine } from "../web/places/agents/everything.mjs";
import { stateOf, GONE_WORDS, buildModel, needsLook, quietOffline, inFilter } from "../web/places/agents/locations.mjs";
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
  // Without it: Core's idle is Idle, as before; an exited session is Offline, as before.
  const idle = rowOf({ ...a, about: { ...a.about, agentGone: undefined } }, { machine: "", machineId: null, asks: new Map() });
  assert.equal(idle.kind, "idle"); assert.equal(idle.gone, false); assert.match(stateLine(idle), /^Idle/);
  assert.equal(stateLine(rowOf({ ...a, state: "exited", about: { lastActivity: null } }, { machine: "", machineId: null, asks: new Map() })), "Offline");
  assert.equal(stateOf({ kind: "offline" }).words, "Offline", "a plain offline seat keeps its word");
  // A machine that can't be reached still reads Last seen, whatever its last read said.
  const seen = rowOf(a, { machine: "m", machineId: "m1", seen: "2026-01-01T15:05:00.000Z", asks: new Map() });
  assert.equal(seen.gone, false); assert.match(stateLine(seen), /^Last seen/);
});

test("a seat with a shell in front shows first, in Needs a look, still counted Offline; it isn't buried in the quiet Offline group", () => {
  const gone = { id: "lead@team", name: "lead", rig: "team", app: "claude-code", state: "running", about: { activity: "idle", lastActivity: "2026-01-01T15:00:00.000Z", agentGone: true } };
  const off = { ...gone, id: "old@team", name: "old", state: "exited", about: { lastActivity: "2026-01-01T09:00:00.000Z" } };
  const m = buildModel({ hereName: "Bench", agents: [gone, off] });
  const g = m.rows.find((r) => r.id === "lead@team"), o = m.rows.find((r) => r.id === "old@team");
  assert.ok(g && o, `rows: ${m.rows.map((r) => r.id)}`);
  assert.equal(g.gone, true); assert.equal(g.words, "Not running"); assert.equal(needsLook(g), true); assert.equal(quietOffline(g), false); assert.equal(inFilter(g, "offline"), true);
  assert.equal(o.gone, undefined); assert.equal(needsLook(o), false, "a plain offline seat stays in the quiet group"); assert.equal(quietOffline(o), true);
});
