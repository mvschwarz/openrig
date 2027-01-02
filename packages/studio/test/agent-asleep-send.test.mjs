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

async function serve(t, { answer, cfg = {}, queue = null, ps = () => [200, [{ rigId: "r1", name: "team", nodes: NODES }]] }) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(String(url)).pathname; const body = init.body ? JSON.parse(init.body) : null; calls.push({ p, method: init.method ?? "GET", body });
    if (p === "/api/ps") { const [st, bd] = ps(); return new Response(JSON.stringify(bd), { status: st }); }
    if (p === "/api/queue/create") { const q = queue?.(body); if (q) return new Response(JSON.stringify(q.body), { status: q.status });
      return new Response(JSON.stringify({ qitemId: body.qitemId }), { status: 201 }); }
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

// CodeRabbit on #5747: the queue request is a write (cfg.writes), a repeated id Core refuses isn't a delivery, and a definite refusal stays
// one (a 4xx the page keeps its retry for), never an unknown outcome.
test("the queue request: no write where this Studio makes none; Core's refusal of a repeated id or the request is a refusal, never filed", async (t) => {
  const body = JSON.stringify({ text: "What's 8 times 8?", id: "0123456789abcdef01234567" });
  const off = await serve(t, { answer: () => [200, {}], cfg: { writes: false } });
  const r0 = await off.req("/api/studio/agents/helper%40team/wake-request", { method: "POST", body });
  assert.equal(r0.status, 403); assert.equal((await r0.json()).ok, false);
  assert.equal(off.calls.filter((c) => c.p === "/api/queue/create").length, 0, "nothing reaches Core's queue");
  const reuse = await serve(t, { answer: () => [200, {}], queue: () => ({ status: 409, body: { error: "qitem_id_reuse", message: "another seat's" } }) });
  const r1 = await reuse.req("/api/studio/agents/helper%40team/wake-request", { method: "POST", body });
  const j1 = await r1.json();
  assert.equal(j1.ok, false, "a repeated id Core refuses isn't filed"); assert.equal(r1.status, 502); assert.equal(j1.unknown, true, "another party's row may hold it: unconfirmed, never a sure refusal");
  const no = await serve(t, { answer: () => [200, {}], queue: () => ({ status: 400, body: { error: "bad_request" } }) });
  const r2 = await no.req("/api/studio/agents/helper%40team/wake-request", { method: "POST", body });
  const j2 = await r2.json();
  assert.ok(r2.status >= 400 && r2.status < 500, `a definite refusal is a 4xx, not ${r2.status}`); assert.equal(j2.ok, false); assert.equal(j2.unknown, undefined); assert.match(j2.why, /wasn't put in the queue/);
  const down = await serve(t, { answer: () => [200, {}], queue: () => ({ status: 503, body: null }) });
  const r3 = await down.req("/api/studio/agents/helper%40team/wake-request", { method: "POST", body });
  assert.equal(r3.status, 502); assert.equal((await r3.json()).unknown, true, "Core's own 5xx stays unknown");
});

// CodeRabbit on #5747: a proposal's context line can be longer than 600 characters (a 400-character folder under its root and a 160-character
// title); the host bounds the line and the words together at 4,000, so the page keeps any line that fits, and the queue request carries it.
test("through the page's api: a refusal keeps a long context line, up to the host's own bound", async (t) => {
  const realFetch = globalThis.fetch; t.after(() => { globalThis.fetch = realFetch; });
  globalThis.document = globalThis.document ?? { cookie: "" };
  const { api } = await import("../web/shell/api.mjs");
  for (const [n, kept] of [[601, true], [3999, true], [4001, false]]) {
    const about = `About proposed slice (/home/projects/${"p".repeat(n - 40)})\n\n`.slice(0, n);
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, asleep: true, cantWake: true, update: true, about, why: "Not sent." }), { status: 409, headers: { "content-type": "application/json" } });
    const s = await api("/api/studio/agents/helper%40team/send", { method: "POST", body: { text: "x" } });
    assert.equal(s.about === about, kept, `${n} characters: ${kept ? "kept" : "not kept"}`);
  }
});

// CodeRabbit on #5747: a refusal reads as asleep only while the agent is asleep now. The roster the page was served can be older: an agent
// started since, then stopped by a person, is refused as any stopped agent is, never with upgrade advice and the queue request; and when its
// state can't be read now, the refusal says so, without the advice either.
test("a refusal is 'asleep' only when Core says so now: a since-stopped agent reads as refused; an unread state says it can't check", async (t) => {
  const refuse = () => [409, { result: "refused", reason: "The agent isn't running." }];
  let now = () => [200, [{ rigId: "r1", name: "team", nodes: NODES }]];
  const h = await serve(t, { answer: refuse, ps: () => now() });
  const r = await (await h.req("/api/studio/agents")).json();
  assert.equal(r.agents.find((a) => a.id === "helper@team").about.sleep?.state, "asleep", "the served roster: asleep");
  const stopped = NODES.map((n) => (n.canonicalSessionName === "helper@team" ? { ...n, standbyStopped: false } : n));
  now = () => [200, [{ rigId: "r1", name: "team", nodes: stopped }]];
  const a = await send(h.req, "helper@team"); assert.equal(a.status, 409);
  assert.deepEqual(await a.json(), { ok: false, why: "The agent isn't running." }, "started and person-stopped since: a plain refusal");
  now = () => [503, null];
  const u = await (await send(h.req, "helper@team")).json();
  assert.equal(u.asleep, undefined); assert.equal(u.cantWake, undefined); assert.equal(u.update, undefined);
  assert.match(u.why, /^The agent isn't running\. Studio couldn't check whether it's asleep right now\.$/);
  now = () => [200, [{ rigId: "r1", name: "team", nodes: NODES }]];
  assert.equal((await (await send(h.req, "helper@team")).json()).cantWake, true, "asleep now: as before");
});
