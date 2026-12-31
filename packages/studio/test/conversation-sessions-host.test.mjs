// Conversation continuity: the host's sessions read says "couldn't read" only when box-chat says Core has the read and it failed
// (supported: true). An older Apps (405) or an older Core read back as unreadable by an older box-chat shows nothing new, never a false
// error on every Conversation.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost, forgetPairedSessions, PAIRED_SESSIONS_MS, PAIRED_SESSIONS_STALE_MS, PAIRED_SLOW } from "../server/host.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "op-token", workspace: "W", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {} };
const AGENTS = [{ key: "agent-aaa", seat: "lead@team", runtime: "claude-code", logicalId: "lead.orch", available: true, conversation: "conv-1", state: "running" }];
async function serve(t, sessions) {
  const chat = { handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : verb.endsWith("/sessions") ? sessions : [200, { messages: [] }] };
  const fetchImpl = async () => new Response("{}", { status: 404 });
  const cfg = { origins: [], dataDir: null, ...CFG };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, fetchImpl }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port;
  const origin = `http://127.0.0.1:${s.address().port}`;
  await (await fetch(`${origin}/api/studio/agents`)).json();
  return async () => (await fetch(`${origin}/api/studio/agents/${encodeURIComponent("lead@team")}/sessions`)).json();
}

test("sessions: supported and listed; an older Apps (405) or an unknown failure is 'not supported'; only a failure box-chat says is supported is 'couldn't read'", async (t) => {
  const listed = await serve(t, [200, { supported: true, sessions: [{ id: "01NEW", current: true, startedAt: "2026-12-04T19:00:00.000Z", continuity: "fresh", recap: "none" }, { id: "01OLD", current: false, startedAt: "2026-12-04T10:00:00.000Z", endedAt: "2026-12-04T19:00:00.000Z", readable: true }] }]);
  const r = await listed();
  assert.ok(r.ok === true && r.current, JSON.stringify(r));
  assert.deepEqual([r.ok, r.supported, r.current.continuity, r.earlier.map((x) => x.id)], [true, true, "fresh", ["01OLD"]]);
  for (const [name, answer] of [["an older Apps", [405, { result: "refused", reason: "This action isn't supported." }]], ["an older Core through an older box-chat", [503, { result: "unavailable", reason: "This agent's earlier sessions couldn't be read." }]]]) {
    assert.deepEqual(await (await serve(t, answer))(), { ok: true, supported: false }, name);
  }
  const failed = await (await serve(t, [503, { supported: true, result: "unavailable", reason: "This agent's earlier sessions couldn't be read." }]))();
  assert.deepEqual(failed, { ok: false, supported: true, why: "This agent's earlier sessions couldn't be read." }, "a real failure of a read Core has is said, as one that machine can serve");
});

// Another machine's agent: the host checks the machine (home's registry now) and the seat (that machine's list), then asks box-chat's read
// of home's read-through (remote/<host>/<seat>/...), and answers exactly as for this machine's agents.
test("a paired agent's earlier sessions: only a listed machine and seat, through box-chat's remote read, answered as this machine's", async (t) => {
  const verbs = [];
  const chat = { handle: async (req, verb) => { verbs.push(verb); return verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }]
    : verb === "remote/peer/work-builder@peerwork/sessions" ? [200, { supported: true, host: "peer", sessions: [{ id: "01PNEW", current: true, startedAt: "2026-12-04T23:00:00.000Z", continuity: "fresh", recap: "consumed" }, { id: "01POLD", current: false, startedAt: "2026-12-04T20:00:00.000Z", endedAt: "2026-12-04T23:00:00.000Z", readable: true }] }]
    : verb === "remote/peer/work-builder@peerwork/earlier/01POLD" ? [200, { messages: [{ from: "user", text: "Remember HERON-5", at: "2026-12-04T20:00:00.000Z" }, { from: "agent", text: "Noted: HERON-5.", at: "2026-12-04T20:00:05.000Z" }] }]
    : [200, { messages: [] }]; } };
  const machines = { machines: async () => ({ machines: [{ id: "peer", name: "peerwork" }] }),
    agents: async (_get, id) => (id === "peer" ? { status: 200, body: { machine: { id }, agents: [{ seat: "work-builder@peerwork" }] } } : { status: 404, body: {} }) };
  const cfg = { origins: [], dataDir: null, ...CFG };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, places: { machines }, fetchImpl: async () => new Response("{}", { status: 404 }) }); const srv = http.createServer(h);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => srv.close()); cfg.port = srv.address().port;
  const get = async (pth) => (await fetch(`http://127.0.0.1:${cfg.port}${pth}`)).json();
  const s = await get(`/api/studio/machines/peer/agents/${encodeURIComponent("work-builder@peerwork")}/sessions`);
  assert.deepEqual([s.ok, s.supported, s.current.recap, s.earlier.map((x) => x.id)], [true, true, "consumed", ["01POLD"]], JSON.stringify(s));
  const e = await get(`/api/studio/machines/peer/agents/${encodeURIComponent("work-builder@peerwork")}/earlier?session=01POLD`);
  assert.deepEqual(e.messages.map((m) => m.text), ["Remember HERON-5", "Noted: HERON-5."]);
  const before = verbs.length;
  assert.equal((await get(`/api/studio/machines/box9/agents/${encodeURIComponent("work-builder@peerwork")}/sessions`)).ok, false, "a machine home doesn't list");
  assert.equal((await get(`/api/studio/machines/peer/agents/${encodeURIComponent("qa@peerwork")}/sessions`)).ok, false, "a seat that machine doesn't list");
  assert.equal(verbs.slice(before).some((v) => v.startsWith("remote/")), false, "neither is ever read");
});

// An earlier session's readable is true, false (gone) or null (Core can't tell, a Codex record outside its start-date
// folders); absent on an older Core stays absent, so it never reads as "can't tell".
test("sessions: Core's readable passes through as true, false or null; absent stays absent", async (t) => {
  const sess = (readable) => ({ id: "01OLD", current: false, startedAt: "2026-12-04T10:00:00.000Z", endedAt: "2026-12-04T19:00:00.000Z", ...(readable === "absent" ? {} : { readable }) });
  for (const [given, want] of [[true, true], [false, false], [null, null]]) {
    const r = await (await serve(t, [200, { supported: true, sessions: [{ id: "01NEW", current: true, startedAt: "2026-12-04T19:00:00.000Z", continuity: "fresh", recap: "none" }, sess(given)] }]))();
    assert.equal(r.earlier[0].readable, want, String(given));
  }
  const older = await (await serve(t, [200, { supported: true, sessions: [{ id: "01NEW", current: true, startedAt: "2026-12-04T19:00:00.000Z", continuity: "fresh", recap: "none" }, sess("absent")] }]))();
  assert.equal("readable" in older.earlier[0], false);
});

// A paired agent's conversation now (/current): the current session's id from that machine's list, then that session's record, read as an
// earlier one is, through box-chat's remote read. An older Core says so (supported: false) and the page keeps its gap line; no current
// session is said as none; only a listed machine and seat, as above.
test("a paired agent's conversation now: the current session's record through box-chat's remote read; older and none said", async (t) => {
  let mode = "current", agentReads = 0;
  const verbs = [];
  const chat = { handle: async (req, verb) => { verbs.push(verb); return verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }]
    : verb === "remote/peer/work-builder@peerwork/sessions" ? (mode === "older" ? [200, { supported: false }]
      : [200, { supported: true, host: "peer", sessions: [...(mode === "none" ? [] : [{ id: "01PNEW", current: true, startedAt: "2026-12-04T23:00:00.000Z", continuity: "fresh", recap: "consumed" }]), { id: "01POLD", current: false, startedAt: "2026-12-04T20:00:00.000Z", endedAt: "2026-12-04T23:00:00.000Z", readable: true }] }])
    : verb === "remote/peer/work-builder@peerwork/earlier/01PNEW" ? (mode === "firstslow" ? [503, { supported: true, result: "unavailable", error: "conversation_too_slow", reason: "The link to that machine is too slow to read this conversation just now. Trying again…" }] : mode === "slow" ? [503, { supported: true, result: "unavailable", error: "read_too_slow", reason: "Couldn't read further back on this machine: the link was too slow for that read." }] : mode === "refused" ? [200, { supported: false }] : mode === "401" ? [502, { supported: true, result: "unavailable", reason: "This agent's earlier session couldn't be read. Existing work is kept." }]
      : [200, { windowed: true, messages: [{ from: "user", text: "What's next?", at: "2026-12-04T23:01:00.000Z" }, { from: "agent", text: "The test run.", at: "2026-12-04T23:01:05.000Z" }] }])
    : [200, { messages: [] }]; } };
  const machines = { machines: async () => ({ machines: [{ id: "peer", name: "peerwork" }] }),
    agents: async (_get, id) => (agentReads++, id === "peer" ? { status: 200, body: { machine: { id }, agents: [{ seat: "work-builder@peerwork" }] } } : { status: 404, body: {} }) };
  const cfg = { origins: [], dataDir: null, ...CFG };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, places: { machines }, fetchImpl: async () => new Response("{}", { status: 404 }) }); const srv = http.createServer(h);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => srv.close()); cfg.port = srv.address().port;
  const get = async (pth) => (await fetch(`http://127.0.0.1:${cfg.port}${pth}`)).json();
  const cur = (seat = "work-builder@peerwork", m = "peer") => get(`/api/studio/machines/${m}/agents/${encodeURIComponent(seat)}/current`);
  const s = await get(`/api/studio/machines/peer/agents/${encodeURIComponent("work-builder@peerwork")}/sessions`);
  assert.equal(s.current.id, "01PNEW", "the list names the current session");
  assert.equal(s.current.recap, "consumed");
  const c = await cur();
  assert.deepEqual([c.ok, c.current, c.windowed, c.messages.map((m) => m.text)], [true, true, true, ["What's next?", "The test run."]], JSON.stringify(c));
  assert.ok(verbs.includes("remote/peer/work-builder@peerwork/earlier/01PNEW"), "that session's record, read as an earlier one is");
  // Each step's time rides in a Server-Timing header (a Conversation took 11-16 s for 16 KB): step names and milliseconds only.
  const timed = await fetch(`http://127.0.0.1:${cfg.port}/api/studio/machines/peer/agents/${encodeURIComponent("work-builder@peerwork")}/current`);
  const st = timed.headers.get("server-timing") ?? "";
  assert.match(st, /^machines;dur=\d+\.\d, agents;dur=\d+\.\d, sessions;dur=\d+\.\d, record;dur=\d+\.\d, total;dur=\d+\.\d$/, st);
  // The session list is kept PAIRED_SESSIONS_MS (3.3-4.0 s each read): another read within it asks the machine for the record
  // only; past it, the list again.
  const lists = () => verbs.filter((v) => v === "remote/peer/work-builder@peerwork/sessions").length;
  const n0 = lists(); await cur(); assert.equal(lists(), n0, "within the keep: no second session list");
  const realNow = Date.now; Date.now = () => realNow() + PAIRED_SESSIONS_MS + 1;
  try { await cur(); assert.equal(lists(), n0 + 1, "past it: read again"); } finally { Date.now = realNow; }
  // A press (a page back) spends its time on the record: past the keep it reuses the list, up to PAIRED_SESSIONS_STALE_MS.
  const press = () => get(`/api/studio/machines/peer/agents/${encodeURIComponent("work-builder@peerwork")}/current?before=1000`);
  const n1 = lists();
  Date.now = () => realNow() + PAIRED_SESSIONS_MS * 3;
  try { await press(); assert.equal(lists(), n1, "a press past the keep: no session list first"); } finally { Date.now = realNow; }
  Date.now = () => realNow() + PAIRED_SESSIONS_MS + 1 + PAIRED_SESSIONS_STALE_MS + 1;   // the list was kept at the step above's clock
  try { await press(); assert.equal(lists(), n1 + 1, "past the stale limit, even a press reads it again"); } finally { Date.now = realNow; }
  // A press reuses that an ordinary read just found the seat on that machine: no machine or agent list read first (seconds a press over a
  // slow link); an ordinary read checks it again every time.
  await cur(); const a0 = agentReads;
  await press(); assert.equal(agentReads, a0, "a press: no agent list read");
  await cur(); assert.equal(agentReads, a0 + 1, "an ordinary read: the agent list again");
  // A press too slow for the link keeps box-chat's own words and code (Studio's page shows them with Try again), never the generic why.
  mode = "slow";
  assert.deepEqual(await press(), { ok: false, why: "Couldn't read further back on this machine: the link was too slow for that read.", error: "read_too_slow", current: true }, "a too-slow press: its own words");
  // A first open too slow for the link: its own words and code too, never "further back" and never the generic why.
  mode = "firstslow";
  assert.deepEqual(await cur(), { ok: false, why: "The link to that machine is too slow to read this conversation just now. Trying again…", error: "conversation_too_slow", current: true }, "a too-slow first open: its own words");
  mode = "current";
  forgetPairedSessions(); mode = "older";
  assert.deepEqual(await cur(), { ok: true, supported: false }, "an older Core on either machine: said, so the page keeps its line");
  forgetPairedSessions(); mode = "none";
  assert.deepEqual(await cur(), { ok: true, supported: true, none: true, earlier: true }, "no current session (a stopped seat): none, and that it has earlier ones; never an earlier one instead");
  assert.equal(verbs.some((v) => v.endsWith("/earlier/01POLD")), false, "never falls back to an earlier session");
  forgetPairedSessions(); mode = "refused";
  const r = await cur();
  assert.deepEqual([r.ok, r.current], [false, true], "a refused record read is not a conversation");
  forgetPairedSessions(); mode = "401";
  assert.deepEqual(await cur(), { ok: false, why: "This agent's conversation couldn't be read.", current: true }, "a refused record read: its own words, the conversation");
  forgetPairedSessions(); mode = "current";
  const before = verbs.length;
  assert.equal((await cur("work-builder@peerwork", "box9")).ok, false, "a machine home doesn't list");
  assert.equal((await cur("qa@peerwork")).ok, false, "a seat that machine doesn't list");
  assert.equal(verbs.slice(before).some((v) => v.startsWith("remote/")), false, "neither is ever read");
});

test("a paired agent: a list that fails or is slow says the link is too slow, never that the agent isn't there, and the whole answer keeps one deadline", async (t) => {
  forgetPairedSessions();
  let agentsMode = "ok", sessionsMode = "ok", agentReads = 0, pressMs = null;
  const never = () => new Promise(() => {});
  const chat = { handle: async (_req, verb, _body, options = {}) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }]
    : verb === "remote/peer/work-builder@peerwork/sessions" ? (sessionsMode === "hang" ? never() : [200, { supported: true, host: "peer", sessions: [{ id: "01PNEW", current: true, startedAt: "2026-12-04T23:00:00.000Z" }] }])
    : verb === "remote/peer/work-builder@peerwork/earlier/01PNEW" ? (pressMs = options.pressMs ?? null, [200, { windowed: true, generation: "0123456789abcdef", messages: [{ from: "user", text: "Hi", at: "2026-12-04T23:01:00.000Z" }] }])   // a paging provider's token (a paged answer must confirm its window)
    : [200, { messages: [] }] };
  const machines = { machines: async () => ({ machines: [{ id: "peer", name: "peerwork" }] }),
    agents: async () => { agentReads++;
      if (agentsMode === "fail") throw new Error("unreachable");
      if (agentsMode === "status") return { status: 503, body: { why: "That machine couldn't be read." } };
      if (agentsMode === "hang") return never();
      if (agentsMode === "failedEmpty") return { status: 200, body: { machine: { id: "peer" }, agents: [], why: "peerwork can't be reached right now." } };
      if (agentsMode === "partRead") return { status: 200, body: { machine: { id: "peer" }, agents: [{ seat: "someone@peerwork" }], unreadRigs: ["peerwork"] } };
      if (agentsMode === "kept") return { status: 200, body: { machine: { id: "peer" }, agents: [{ seat: "work-builder@peerwork" }], readAt: "2026-12-26T22:00:00.000Z", why: "As of 10:00 PM." } };
      return { status: 200, body: { machine: { id: "peer" }, agents: agentsMode === "absent" ? [{ seat: "someone@peerwork" }] : [{ seat: "work-builder@peerwork" }] } }; } };
  const cfg = { origins: [], dataDir: null, ...CFG, pairedPressMs: 300, pairedOpenMs: 400 };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, places: { machines }, fetchImpl: async () => new Response("{}", { status: 404 }) }); const srv = http.createServer(h);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => srv.close()); cfg.port = srv.address().port;
  const get = async (pth) => (await fetch(`http://127.0.0.1:${cfg.port}${pth}`)).json();
  const base = `/api/studio/machines/peer/agents/${encodeURIComponent("work-builder@peerwork")}/current`;
  const slowOpen = { ok: false, why: PAIRED_SLOW.open, error: "conversation_too_slow", current: true };
  for (const mode of ["fail", "status"]) {
    forgetPairedSessions(); agentsMode = mode;
    assert.deepEqual(await get(base), slowOpen, `a list that ${mode === "fail" ? "fails" : "answers an error"}: the link is too slow, never "isn't on that machine"`);
  }
  forgetPairedSessions(); agentsMode = "hang";
  let t0 = Date.now();
  assert.deepEqual(await get(base), slowOpen, "a list that never answers: the same, at the deadline");
  assert.ok(Date.now() - t0 < 1500, `within the deadline (${Date.now() - t0} ms)`);
  // The machines place answers a failed read as an empty list with a why, a part-read machine with unreadRigs: neither says gone.
  for (const mode of ["failedEmpty", "partRead"]) {
    forgetPairedSessions(); agentsMode = mode;
    assert.deepEqual(await get(base), slowOpen, `${mode}: the link is too slow, never "isn't on that machine"`);
    forgetPairedSessions(); agentsMode = mode;
    assert.deepEqual(await get(`${base}?before=1000`), { ok: false, why: PAIRED_SLOW.press, error: "read_too_slow", current: true }, `${mode}, a press: the same`);
  }
  forgetPairedSessions(); agentsMode = "kept";
  assert.equal((await get(base)).ok, true, "a kept list that has the seat: there");
  forgetPairedSessions(); agentsMode = "absent";
  assert.deepEqual(await get(base), { ok: false, why: "That agent isn't on that machine now." }, "only a list read in full without the seat says it isn't there");
  // A read that works: the record gets what's left of the deadline.
  forgetPairedSessions(); agentsMode = "ok"; pressMs = null;
  assert.equal((await get(base)).ok, true);
  assert.ok(pressMs !== null && pressMs > 0 && pressMs <= 400, `the record's time is what's left (${pressMs})`);
  // A failed list doesn't forget that the seat was found: a press still reuses it, and reads no list.
  agentsMode = "fail"; await get(base); const a0 = agentReads;
  assert.equal((await get(`${base}?before=1000`)).ok, true, "a press after a failed ordinary read still reaches the record");
  assert.equal(agentReads, a0, "and reads no list");
  // A press whose session list never answers: the press's own words, at its deadline.
  forgetPairedSessions(); agentsMode = "ok"; await get(base); forgetPairedSessions();
  agentsMode = "ok"; sessionsMode = "hang";
  // (forgetting clears the seat check too: the press reads the list, then waits on sessions)
  t0 = Date.now();
  assert.deepEqual(await get(`${base}?before=1000`), { ok: false, why: PAIRED_SLOW.press, error: "read_too_slow", current: true }, "a press whose sessions never answer: too slow");
  assert.ok(Date.now() - t0 < 1500, `within the press deadline (${Date.now() - t0} ms)`);
});
