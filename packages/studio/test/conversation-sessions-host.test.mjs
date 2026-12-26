// Conversation continuity: the host's sessions read says "couldn't read" only when box-chat says Core has the read and it failed
// (supported: true). An older Apps (405) or an older Core read back as unreadable by an older box-chat shows nothing new, never a false
// error on every Conversation.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost, forgetPairedSessions, PAIRED_SESSIONS_MS, PAIRED_CURRENT_MS, PAIRED_CURRENT_WAIT_MS } from "../server/host.mjs";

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
  assert.equal(failed.ok, false, "a real failure of a read Core has is said");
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
  let mode = "current";
  const verbs = [];
  const chat = { handle: async (req, verb) => { verbs.push(verb); return verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }]
    : verb === "remote/peer/work-builder@peerwork/sessions" ? (mode === "older" ? [200, { supported: false }]
      : [200, { supported: true, host: "peer", sessions: [...(mode === "none" ? [] : [{ id: "01PNEW", current: true, startedAt: "2026-12-04T23:00:00.000Z", continuity: "fresh", recap: "consumed" }]), { id: "01POLD", current: false, startedAt: "2026-12-04T20:00:00.000Z", endedAt: "2026-12-04T23:00:00.000Z", readable: true }] }])
    : verb === "remote/peer/work-builder@peerwork/earlier/01PNEW" ? (mode === "refused" ? [200, { supported: false }] : mode === "401" ? [502, { supported: true, result: "unavailable", reason: "This agent's earlier session couldn't be read. Existing work is kept." }]
      : [200, { windowed: true, messages: [{ from: "user", text: "What's next?", at: "2026-12-04T23:01:00.000Z" }, { from: "agent", text: "The test run.", at: "2026-12-04T23:01:05.000Z" }] }])
    : [200, { messages: [] }]; } };
  const machines = { machines: async () => ({ machines: [{ id: "peer", name: "peerwork" }] }),
    agents: async (_get, id) => (id === "peer" ? { status: 200, body: { machine: { id }, agents: [{ seat: "work-builder@peerwork" }] } } : { status: 404, body: {} }) };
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

// An agent on another machine opened cold sat on "Reading…" for every remote step. The last good /current is kept per machine and seat:
// a read slower than PAIRED_CURRENT_WAIT_MS answers with the kept one at once (keptAt says when it was read), and the read goes on to
// keep the fresh one. A machine or seat that's gone drops it; past PAIRED_CURRENT_MS it's never shown.
test("a paired agent's conversation now: a slow read answers with the last one kept, marked keptAt, and keeps the fresh one behind it", { timeout: 15_000 }, async (t) => {
  let words = ["What's next?"], listed = true, gate = null, fail = false;
  const records = [];
  const chat = { handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }]
    : verb === "remote/peer/work-builder@peerwork/sessions" ? [200, { supported: true, host: "peer", sessions: [{ id: "01PNEW", current: true, startedAt: "2026-12-04T23:00:00.000Z", continuity: "fresh", recap: "consumed" }] }]
    : verb === "remote/peer/work-builder@peerwork/earlier/01PNEW" ? (async () => { records.push(verb); const said = [...words], failing = fail; if (gate) await gate.p;
      return failing ? [502, { supported: true, result: "unavailable", reason: "That machine didn't answer." }] : [200, { messages: said.map((text) => ({ from: "agent", text, at: "2026-12-04T23:01:00.000Z" })) }]; })()
    : [200, { messages: [] }] };
  const machines = { machines: async () => ({ machines: [{ id: "peer", name: "peerwork" }] }),
    agents: async (_get, id) => ({ status: 200, body: { machine: { id }, agents: listed ? [{ seat: "work-builder@peerwork" }] : [] } }) };
  const cfg = { origins: [], dataDir: null, ...CFG };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, places: { machines }, fetchImpl: async () => new Response("{}", { status: 404 }) }); const srv = http.createServer(h);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => { gate?.open(); srv.close(); }); cfg.port = srv.address().port;
  forgetPairedSessions(); t.after(() => forgetPairedSessions());
  const cur = async () => (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/machines/peer/agents/${encodeURIComponent("work-builder@peerwork")}/current`)).json();
  const hold = () => { let open; const p = new Promise((r) => { open = r; }); gate = { p, open }; return gate; };
  const texts = (c) => (c.messages ?? []).map((m) => m.text);

  const first = await cur();
  assert.deepEqual([texts(first), "keptAt" in first], [["What's next?"], false], "nothing kept yet: the fresh read, unmarked");

  words = ["What's next?", "The test run."];
  const slow = hold(), t0 = Date.now();
  const kept = await cur();
  const took = Date.now() - t0;
  assert.deepEqual(texts(kept), ["What's next?"], "a slow read: the kept answer at once");
  assert.ok(typeof kept.keptAt === "string" && !Number.isNaN(Date.parse(kept.keptAt)), `marked with when it was read: ${kept.keptAt}`);
  assert.ok(took >= PAIRED_CURRENT_WAIT_MS - 50 && took < PAIRED_CURRENT_WAIT_MS + 1500, `answered after the wait, not after the read (${took} ms)`);
  slow.open(); gate = null;
  await new Promise((r) => setTimeout(r, 50));
  hold();
  const after = await cur();
  assert.deepEqual([texts(after), typeof after.keptAt], [["What's next?", "The test run."], "string"], "the read behind it kept the fresh answer");
  gate.open(); gate = null;

  const quick = await cur();
  assert.deepEqual([texts(quick), "keptAt" in quick], [["What's next?", "The test run."], false], "a read within the wait: the fresh answer, unmarked");

  // Two pages polling at once while the machine is slow: one read for both, so an older read never replaces a newer answer.
  const reads = () => records.length;
  const both = hold(), r0 = reads();
  const [p1, p2] = await Promise.all([cur(), cur()]);
  assert.equal(reads() - r0, 1, "one read under way per seat");
  assert.deepEqual([p1.keptAt === p2.keptAt, typeof p1.keptAt], [true, "string"]);
  both.open(); gate = null; await new Promise((r) => setTimeout(r, 50));

  // A read that fails behind a kept answer is said with it next time (keptFailed), so a machine that keeps failing slowly isn't a frozen
  // thread with no line.
  fail = true; const bad = hold();
  const unknown = await cur();
  assert.equal("keptFailed" in unknown, false, "the failure isn't known yet");
  bad.open(); gate = null; await new Promise((r) => setTimeout(r, 50));
  const slowAgain = hold();
  const marked = await cur();
  assert.deepEqual([typeof marked.keptAt, marked.keptFailed], ["string", true], "the failed read behind it is said");
  slowAgain.open(); gate = null; fail = false; await new Promise((r) => setTimeout(r, 50));

  listed = false;
  const goneAnswer = await fetch(`http://127.0.0.1:${cfg.port}/api/studio/machines/peer/agents/${encodeURIComponent("work-builder@peerwork")}/current`);
  assert.deepEqual([goneAnswer.status, (await goneAnswer.json()).ok], [404, false], "the agent isn't on that machine now: a list that was read and doesn't name it");
  listed = true; const back = hold();
  setTimeout(() => back.open(), PAIRED_CURRENT_WAIT_MS + 200);
  const cold = await cur(); gate = null;
  assert.deepEqual([texts(cold), "keptAt" in cold], [["What's next?", "The test run."], false], "a gone agent dropped the kept answer: the slow read is waited for");

  const old = hold();
  const realNow = Date.now; Date.now = () => realNow() + PAIRED_CURRENT_MS + 1;
  try {
    setTimeout(() => old.open(), PAIRED_CURRENT_WAIT_MS + 200);
    const stale = await cur();
    assert.equal("keptAt" in stale, false, "past PAIRED_CURRENT_MS the kept answer is never shown");
  } finally { Date.now = realNow; gate = null; }
});

// A machine list or agents answer that couldn't be read says nothing about whether the agent is still there: the kept answer stays,
// marked failed, so the next slow poll still shows it. Only a list that was read and doesn't name them drops it.
test("a paired agent's kept conversation survives a machine list or agents read that failed, and is dropped only by one that was read", { timeout: 15_000 }, async (t) => {
  let unread = null, gate = null;
  const chat = { handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }]
    : verb === "remote/peer/work-builder@peerwork/sessions" ? [200, { supported: true, host: "peer", sessions: [{ id: "01PNEW", current: true, startedAt: "2026-12-04T23:00:00.000Z", continuity: "fresh", recap: "consumed" }] }]
    : verb === "remote/peer/work-builder@peerwork/earlier/01PNEW" ? (async () => { if (gate) await gate.p; return [200, { messages: [{ from: "agent", text: "What's next?", at: "2026-12-04T23:01:00.000Z" }] }]; })()
    : [200, { messages: [] }] };
  // The machines place's own answers when it can't read: the list's (machines.mjs, { machines: [], why }) and an agents read's ({ agents: [], why }).
  const machines = { machines: async () => unread === "list" ? { machines: [], why: "Core's machine list couldn't be read." } : { machines: [{ id: "peer", name: "peerwork" }] },
    agents: async (_get, id) => ({ status: 200, body: unread === "agents" ? { machine: { id }, agents: [], why: "That machine didn't answer." }
      // A partial list: the rig the seat is in couldn't be read (unreadRigs), with no why for the list as a whole.
      : unread === "partial" ? { machine: { id }, agents: [], unreadRigs: [{ rig: "peerwork", why: "That rig couldn't be read." }] }
      : { machine: { id }, agents: [{ seat: "work-builder@peerwork" }] } }) };
  const cfg = { origins: [], dataDir: null, ...CFG };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, places: { machines }, fetchImpl: async () => new Response("{}", { status: 404 }) }); const srv = http.createServer(h);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => { gate?.open(); srv.close(); }); cfg.port = srv.address().port;
  forgetPairedSessions(); t.after(() => forgetPairedSessions());
  const cur = async () => (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/machines/peer/agents/${encodeURIComponent("work-builder@peerwork")}/current`)).json();
  const hold = () => { let open; const p = new Promise((r) => { open = r; }); gate = { p, open }; return gate; };

  for (const which of ["list", "agents", "partial"]) {
    forgetPairedSessions();
    assert.equal((await cur()).ok, true, `${which}: a first read keeps the answer`);
    unread = which;
    // A read that failed is a passing failure (503, its own words), never the 404 that says the machine or agent is gone.
    const failed = await fetch(`http://127.0.0.1:${cfg.port}/api/studio/machines/peer/agents/${encodeURIComponent("work-builder@peerwork")}/current`);
    const body = await failed.json();
    assert.deepEqual([failed.status, body.ok], [503, false], `${which}: the failed read is answered as it is: ${JSON.stringify(body)}`);
    assert.match(String(body.why), /couldn't read|couldn't be read/, `${which}: said as a read that failed`);
    unread = null; const slow = hold();
    // The fresh read stays held until the kept answer has been checked, however long the request takes to arrive; then it's let go, and
    // the next case starts only once that read has landed (the answer is fresh again), never after a guessed sleep.
    try {
      const next = await cur();
      assert.deepEqual([typeof next.keptAt, next.keptFailed], ["string", true], `${which}: the kept answer is still shown, marked failed: ${JSON.stringify(next)}`);
    } finally { slow.open(); }
    let fresh = null;
    for (let n = 0; n < 100 && !(fresh && fresh.ok === true && !("keptAt" in fresh)); n++) { await new Promise((r) => setTimeout(r, 50)); fresh = await cur(); }
    assert.ok(fresh && fresh.ok === true && !("keptAt" in fresh), `${which}: the held read landed: ${JSON.stringify(fresh)}`);
    gate = null;
  }
});

// A roster cut at its bound (the machines place reads 20 machines, 50 rigs and 300 agents at a time) says nothing about what it left out:
// the kept conversation stays, and the answer says why it can't tell, never "gone".
test("a paired agent's kept conversation survives a machine list or agents list cut at its bound", { timeout: 15_000 }, async (t) => {
  const { WORDS } = await import("../server/places/machines.mjs");
  let bounded = null;
  const chat = { handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }]
    : verb === "remote/peer/work-builder@peerwork/sessions" ? [200, { supported: true, host: "peer", sessions: [{ id: "01PNEW", current: true, startedAt: "2026-12-04T23:00:00.000Z", continuity: "fresh", recap: "consumed" }] }]
    : verb === "remote/peer/work-builder@peerwork/earlier/01PNEW" ? [200, { messages: [{ from: "agent", text: "What's next?", at: "2026-12-04T23:01:00.000Z" }] }]
    : [200, { messages: [] }] };
  const machines = { machines: async () => bounded === "list" ? { machines: [{ id: "other", name: "other" }], bounded: true } : { machines: [{ id: "peer", name: "peerwork" }] },
    agents: async (_get, id) => ({ status: 200, body: bounded === "agents" ? { machine: { id }, agents: [{ seat: "someone@peerwork" }], bounded: true } : { machine: { id }, agents: [{ seat: "work-builder@peerwork" }] } }) };
  const cfg = { origins: [], dataDir: null, ...CFG };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, places: { machines }, fetchImpl: async () => new Response("{}", { status: 404 }) }); const srv = http.createServer(h);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => srv.close()); cfg.port = srv.address().port;
  forgetPairedSessions(); t.after(() => forgetPairedSessions());
  const url = `http://127.0.0.1:${cfg.port}/api/studio/machines/peer/agents/${encodeURIComponent("work-builder@peerwork")}/current`;
  for (const [which, words] of [["list", WORDS.boundedMachines], ["agents", WORDS.boundedAgents]]) {
    forgetPairedSessions(); bounded = null;
    assert.equal((await (await fetch(url)).json()).ok, true, `${which}: a first read keeps the answer`);
    bounded = which;
    const r = await fetch(url), body = await r.json();
    assert.deepEqual([r.status, body.ok, body.why], [503, false, words], `${which}: a bounded list is no roll call: ${JSON.stringify(body)}`);
    bounded = null;
    const again = await (await fetch(url)).json();
    assert.equal(again.ok, true, `${which}: the kept conversation was never dropped: ${JSON.stringify(again)}`);
  }
});

// Forget ends that pairing: its kept conversations and any read still under way for it go with it, so a machine paired again under the
// same id (and an agent at the same address) never shows the former pairing's conversation, and an old read never lands after the handoff.
test("Forget drops a paired machine's kept conversations and its read under way: a re-pairing never shows the old pairing's words", { timeout: 15_000 }, async (t) => {
  const machinesPlace = (await import("../server/places/machines.mjs")).default;
  let words = "Old pairing's words", gate = null;
  const chat = { handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }]
    : verb === "remote/peer/work-builder@peerwork/sessions" ? [200, { supported: true, host: "peer", sessions: [{ id: "01PNEW", current: true, startedAt: "2026-12-04T23:00:00.000Z", continuity: "fresh", recap: "consumed" }] }]
    : verb === "remote/peer/work-builder@peerwork/earlier/01PNEW" ? (async () => { const said = words; if (gate) await gate.p; return [200, { messages: [{ from: "agent", text: said, at: "2026-12-04T23:01:00.000Z" }] }]; })()
    : [200, { messages: [] }] };
  const machines = { machines: async () => ({ machines: [{ id: "peer", name: "peerwork" }] }), agents: async (_get, id) => ({ status: 200, body: { machine: { id }, agents: [{ seat: "work-builder@peerwork" }] } }) };
  const cfg = { origins: [], dataDir: null, ...CFG };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, places: { machines }, fetchImpl: async () => new Response("{}", { status: 404 }) }); const srv = http.createServer(h);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => { gate?.open(); srv.close(); }); cfg.port = srv.address().port;
  forgetPairedSessions(); t.after(() => forgetPairedSessions());
  const url = `http://127.0.0.1:${cfg.port}/api/studio/machines/peer/agents/${encodeURIComponent("work-builder@peerwork")}/current`;
  const text = (b) => JSON.stringify(b?.messages ?? b?.conversation ?? b);
  assert.match(text(await (await fetch(url)).json()), /Old pairing's words/, "the first pairing's conversation is kept");
  // A read for the old pairing is under way (held), then the machine is forgotten (Studio's Forget: the machines place's drop).
  let open; gate = { p: new Promise((r) => { open = r; }), open: () => open() };
  const inFlight = fetch(url).then((r) => r.json());
  await new Promise((r) => setTimeout(r, PAIRED_CURRENT_WAIT_MS + 100));
  await inFlight;
  machinesPlace.drop("peer");
  // Paired again under the same id, the agent at the same address now says something else; the old read lets go only now.
  const old = gate; words = "New pairing's words"; old.open();
  await new Promise((r) => setTimeout(r, 50));
  // The replacement pairing's read is slow too: what answers meanwhile must never be the old pairing's conversation.
  let open2; gate = { p: new Promise((r) => { open2 = r; }), open: () => open2() };
  const slow = gate; setTimeout(() => slow.open(), PAIRED_CURRENT_WAIT_MS + 300);
  const after = await (await fetch(url)).json();
  gate = null;
  assert.doesNotMatch(text(after), /Old pairing's words/, `the old pairing's conversation is never shown again: ${text(after)}`);
  assert.equal("keptAt" in after, false, "nothing kept from before the Forget");
});
