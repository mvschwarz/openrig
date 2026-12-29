// Asking a sleeping agent something: its Conversation stays open; a machine whose OpenRig can't wake it from a message yet says that, with one queue request, which does wake it.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Northwind", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: true,
  appsRoot: null, roots: {}, paneGeometry: async () => null, origins: [], dataDir: null };
const AGENTS = [{ key: "agent-aaa", seat: "lead@team", runtime: "claude-code", logicalId: "lead.orch", available: true, conversation: "conv-1", state: "running" },
  { key: "agent-ccc", seat: "helper@team", runtime: "claude-code", logicalId: "dev.helper", available: false, conversation: "conv-3", state: "exited" },
  { key: "agent-ddd", seat: "parked@team", runtime: "claude-code", logicalId: "dev.parked", available: false, conversation: "conv-4", state: "exited" },
  { key: "agent-eee", seat: "pi@team", runtime: "pi", logicalId: "dev.pi", available: false, conversation: "conv-5", state: "exited" }];
const NODES = [{ canonicalSessionName: "lead@team", logicalId: "lead.orch", sessionStatus: "running" },
  { canonicalSessionName: "helper@team", logicalId: "dev.helper", sessionStatus: "exited", intentionallyStopped: true, standbyStopped: true },
  { canonicalSessionName: "parked@team", logicalId: "dev.parked", sessionStatus: "exited", intentionallyStopped: true },
  { canonicalSessionName: "pi@team", logicalId: "dev.pi", sessionStatus: "exited", intentionallyStopped: true, standbyStopped: true }];

async function serve(t, { answer, cfg = {} }) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(String(url)).pathname; const body = init.body ? JSON.parse(init.body) : null; calls.push({ p, method: init.method ?? "GET", body });
    if (p === "/api/ps") return new Response(JSON.stringify([{ rigId: "r1", name: "team", nodes: NODES }]), { status: 200 });
    if (p === "/api/queue/create") return new Response(JSON.stringify({ qitemId: body.qitemId }), { status: 201 });
    return new Response("null", { status: 404 });
  };
  const boxChat = { handle: async (req, verb, body) => {
    if (verb === "roster") return [200, { groups: [{ agents: AGENTS }] }];
    if (req.method === "POST") return answer(verb, body);
    return [200, { messages: [] }];
  } };
  const c = { ...CFG, ...cfg };
  const h = await createHost(c, { boxChat, fetchImpl }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  const base = `http://127.0.0.1:${s.address().port}`; c.port = s.address().port;
  const req = (p, init = {}) => fetch(base + p, { redirect: "manual", ...init, headers: { ...(init.method && init.method !== "GET" ? { "content-type": "application/json", origin: base } : {}), ...(init.headers ?? {}) } });
  return { req, calls, base };
}
const send = (req, seat, text = "What's 8 times 8?") => req(`/api/studio/agents/${encodeURIComponent(seat)}/send`, { method: "POST", body: JSON.stringify({ text }) });

test("asleep: its Conversation stays open (a message can wake it); a person's stop keeps today's 'not running'", async (t) => {
  const { req } = await serve(t, { answer: () => [200, { result: "accepted", delivery: "delivered" }] });
  const r = await (await req("/api/studio/agents")).json();
  const helper = r.agents.find((a) => a.id === "helper@team"), parked = r.agents.find((a) => a.id === "parked@team");
  assert.equal(helper.about.sleep?.state, "asleep");
  assert.equal(helper.capabilities.conversation, true); assert.equal(helper.conversationWhy, undefined);
  assert.equal(parked.about.sleep, undefined);
  assert.equal(parked.capabilities.conversation, false); assert.equal(parked.conversationWhy, "not-running");
  // Sleeping doesn't open a Conversation Studio can't read: a Pi seat asleep keeps its tab closed, as awake (CodeRabbit on #5747).
  const pi = r.agents.find((a) => a.id === "pi@team");
  assert.equal(pi.about.sleep?.state, "asleep");
  assert.equal(pi.capabilities.conversation, false); assert.ok(pi.conversationWhy);
});

test("a machine that can't wake it from a message yet: asleep, can't wake, the update line only on a machine the person runs", async (t) => {
  const refuse = () => [409, { result: "refused", reason: "The agent isn't running." }];
  const own = await serve(t, { answer: refuse });
  await own.req("/api/studio/agents");
  const a = await send(own.req, "helper@team"); assert.equal(a.status, 409);
  assert.deepEqual(await a.json(), { ok: false, asleep: true, cantWake: true, update: true, why: "The agent isn't running." });
  // A person's stop is refused as before: never called asleep.
  const p = await (await send(own.req, "parked@team")).json();
  assert.equal(p.asleep, undefined); assert.equal(p.why, "The agent isn't running.");
});

test("the queue request for a sleeping agent: one studio-ask row to that seat, its id from the page's, so a retry files the same", async (t) => {
  const { req, calls } = await serve(t, { answer: () => [200, {}] });
  const wake = (body) => req("/api/studio/agents/helper%40team/wake-request", { method: "POST", body: JSON.stringify(body) });
  const r = await wake({ text: "What's 8 times 8?", id: "0123456789abcdef01234567" });
  assert.equal(r.status, 200); assert.deepEqual(await r.json(), { ok: true, request: "qitem-wake-0123456789abcdef01234567" });
  const q = calls.find((c) => c.p === "/api/queue/create");
  assert.equal(q.body.qitemId, "qitem-wake-0123456789abcdef01234567"); assert.equal(q.body.destinationSession, "helper@team");
  assert.equal(q.body.nudge, true); assert.equal(q.body.body, "What's 8 times 8?");
  for (const bad of [{ text: "", id: "0123456789abcdef" }, { text: "x", id: "../x" }, { text: "x" }, { text: "x".repeat(4001), id: "0123456789abcdef" }])
    assert.equal((await wake(bad)).status, 400, JSON.stringify(bad).slice(0, 60));
});

// Through the page's own api (web/shell/api.mjs), as a browser gets it: an error answer keeps only listed fields, so asleep, cantWake and
// update were dropped, and the page read only "isn't running" and waited for it to start, sending again every 5 s.
test("through the page's api: a sleeping agent's refusal keeps asleep, cantWake and update", async (t) => {
  const ans = () => [409, { result: "refused", reason: "The agent isn't running." }];
  const { req, base } = await serve(t, { answer: () => ans() });
  const realFetch = globalThis.fetch; t.after(() => { globalThis.fetch = realFetch; });
  globalThis.document = globalThis.document ?? { cookie: "" };
  const { api } = await import("../web/shell/api.mjs");
  await req("/api/studio/agents");
  // The page's fetch is same-origin and relative: here, the served host with its own Origin on a write (never req, which itself fetches).
  globalThis.fetch = (u, init = {}) => realFetch(base + String(u), { ...init, headers: { ...(init.headers ?? {}), ...(init.method && init.method !== "GET" ? { origin: base } : {}) } });
  const s = await api("/api/studio/agents/helper%40team/send", { method: "POST", body: { text: "What's 8 times 8?" } });
  assert.deepEqual([s.ok, s.status, s.asleep, s.cantWake, s.update], [false, 409, true, true, true], JSON.stringify(s));
});
