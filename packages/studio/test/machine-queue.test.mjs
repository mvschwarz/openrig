// A paired seat's work from the home Studio (server/places/machinequeue.mjs): the list and one row through
// Core's read-through, an action through mission-control with hostId. Only a machine home lists and a seat it lists now; only that
// seat's own rows; a failed read keeps its last list with its time; an older home Core says so; a lost answer is "unknown", never "failed",
// and nothing retries.
import test from "node:test";
import assert from "node:assert/strict";
import { createMachineQueue, rowOf, detailOf, VERBS, KEEP_MS } from "../server/places/machinequeue.mjs";

const fakeMachines = ({ list = [{ id: "box2", name: "Build box" }], agents = { box2: [{ seat: "lead@team" }] }, stale = false, why = "" } = {}) => ({
  machines: async () => ({ machines: list }),
  agents: async (_get, id) => (agents[id] ? { status: 200, body: { machine: { id }, agents: why ? [] : agents[id], ...(stale ? { readAt: "2026-12-04T17:00:00Z" } : {}), ...(why ? { why } : {}) } } : { status: 404, body: {} }),
});
const ROW = (id, extra = {}) => ({ qitemId: id, summary: `do ${id}`, state: "in-progress", sourceSession: "orch@team", destinationSession: "lead@team",
  tsUpdated: "2026-12-04T17:00:00Z", body: `the whole of ${id}`, decisionRevision: 3, tags: ["secret-tag"], ...extra });

function world({ get, post, machines, now } = {}) {
  let clock = Date.parse("2026-12-04T17:05:00Z");
  const gets = [], posts = [];
  const h = createMachineQueue({ machines: machines ?? fakeMachines(), now: now ?? (() => clock) });
  const call = async (path, { method = "GET", body = {}, viewer = { actorEntityId: "maya" } } = {}) => {
    const out = {};
    const done = await h({ method }, {}, { path, viewer, readBody: async () => JSON.stringify(body),
      daemon: { get: async (p) => { gets.push(p); return (get ?? (async () => ({ status: 200, body: { items: [] } })))(p); },
        post: async (p, b) => { posts.push([p, b]); return (post ?? (async () => ({ status: 200, body: { ok: true } })))(p, b); } },
      json: (code, obj) => { out.code = code; out.body = obj; } });
    return { done, ...out };
  };
  return { call, gets, posts, tick: (ms) => { clock += ms; } };
}

test("the list: read on that machine through home's Core (?host=), only the seat's own rows, no body or tags", async () => {
  const w = world({ get: async (p) => (p.startsWith("/api/queue/list") ? { status: 200, body: { items: [ROW("qitem-1"), ROW("qitem-2", { destinationSession: "qa@team" })] } } : { status: 200, body: {} }) });
  const r = await w.call("/box2/lead%40team/work");
  assert.equal(r.code, 200);
  assert.deepEqual([r.body.state, r.body.items.map((x) => x.id)], ["fresh", ["qitem-1"]], "another seat's row never shows");
  assert.equal(w.gets.at(-1), "/api/queue/list?destinationSession=lead%40team&limit=50&host=box2");
  assert.equal("body" in r.body.items[0] || "tags" in r.body.items[0], false, "a list carries no body or tags");
});

test("never a machine or seat the page names alone", async () => {
  const w = world();
  for (const [name, path, code] of [["unlisted machine", "/box9/lead%40team/work", 404], ["bad id", "/..%2f/lead%40team/work", 404],
    ["a seat it doesn't list", "/box2/qa%40team/work", 409], ["a bad seat", "/box2/lead/work", 404]]) {
    const r = await w.call(path); assert.equal(r.code, code, name); assert.equal(r.body.ok, false, name);
  }
  assert.equal(w.gets.filter((p) => p.startsWith("/api/queue")).length, 0, "nothing read for any of them");
  assert.equal((await w.call("/box2/lead%40team/other")).done, false, "not its route");
});

test("a failed read keeps the last good list with its time, while recent; then says it can't read it; never an empty queue", async () => {
  let up = true;
  const w = world({ get: async (p) => (p.startsWith("/api/queue/list") ? (up ? { status: 200, body: { items: [ROW("qitem-1")] } } : { status: 502, body: { error: "remote_read_failed" } }) : { status: 200, body: {} }) });
  const fresh = await w.call("/box2/lead%40team/work");
  up = false; w.tick(60_000);
  const stale = await w.call("/box2/lead%40team/work");
  assert.deepEqual([stale.body.state, stale.body.items.map((x) => x.id), stale.body.readAt], ["stale", ["qitem-1"], fresh.body.readAt]);
  w.tick(KEEP_MS);
  const gone = await w.call("/box2/lead%40team/work");
  assert.deepEqual([gone.body.state, gone.body.items], ["unreadable", []], "said plainly, not an empty queue");
});

test("Work shows work: Core's own records (a recovery finding, an answer row) are folded into a count, kept when stale; a link still opens one", async () => {
  const REC = "qitem-recovery-0123456789abcdef", ANS = "qitem-human-answer-0123456789abcdef0123";
  const rows = [ROW("qitem-1"), ROW(REC, { sourceSession: "daemon@kernel", tags: [] }), ROW(ANS, { sourceSession: "maya@external", tags: ["human-answer"] }),
    ROW("qitem-recovery-fedcba9876543210", { destinationSession: "qa@team", tags: [] })];
  let up = true;
  const w = world({ get: async (p) => (p.startsWith("/api/queue/list") ? (up ? { status: 200, body: { items: rows } } : { status: 502, body: {} })
    : p.startsWith(`/api/queue/${ANS}`) ? { status: 200, body: rows[2] } : { status: 200, body: {} }) });
  const r = await w.call("/box2/lead%40team/work");
  assert.deepEqual([r.body.items.map((x) => x.id), r.body.bookkeeping], [["qitem-1"], 2], "another seat's record isn't counted");
  up = false; w.tick(60_000);
  const stale = await w.call("/box2/lead%40team/work");
  assert.deepEqual([stale.body.state, stale.body.bookkeeping], ["stale", 2]);
  const one = await w.call(`/box2/lead%40team/work/${ANS}`);
  assert.deepEqual([one.body.ok, one.body.item.id], [true, ANS], "Open the work's link to an answer row still opens it");
  const plain = world({ get: async () => ({ status: 200, body: { items: [ROW("qitem-1")] } }) });
  assert.equal("bookkeeping" in (await plain.call("/box2/lead%40team/work")).body, false, "none folded: no count");
});

test("an older home Core (its read-through doesn't allow the queue yet) says so", async () => {
  const w = world({ get: async (p) => (p.startsWith("/api/queue") ? { status: 403, body: { error: "read_through_path_not_allowed", boundary: "MH-3" } } : { status: 200, body: {} }) });
  assert.equal((await w.call("/box2/lead%40team/work")).body.state, "older");
  assert.deepEqual((await w.call("/box2/lead%40team/work/qitem-1")).body, { ok: false, outcome: "older" });
});

test("one row: its body and questions, only when it's the seat's own", async () => {
  const w = world({ get: async (p) => (p.startsWith("/api/queue/qitem-1") ? { status: 200, body: ROW("qitem-1", { humanQuestions: [{ question: "Ship it?" }] }) }
    : p.startsWith("/api/queue/qitem-2") ? { status: 200, body: ROW("qitem-2", { destinationSession: "qa@team" }) } : { status: 200, body: {} }) });
  const r = await w.call("/box2/lead%40team/work/qitem-1");
  assert.deepEqual([r.body.ok, r.body.item.body, r.body.item.questions], [true, "the whole of qitem-1", ["Ship it?"]]);
  assert.equal(w.gets.at(-1), "/api/queue/qitem-1?host=box2");
  assert.equal((await w.call("/box2/lead%40team/work/qitem-2")).code, 404, "another seat's row: refused");
});

test("an action: mission-control with hostId, as the verified person, the row's revision and one operation id; the resulting state read back", async () => {
  let state = "in-progress";
  const w = world({ get: async (p) => (p.startsWith("/api/queue/qitem-1") ? { status: 200, body: ROW("qitem-1", { state }) } : { status: 200, body: {} }),
    post: async () => { state = "blocked"; return { status: 200, body: { ok: true } }; } });
  const r = await w.call("/box2/lead%40team/work/qitem-1", { method: "POST", body: { verb: "hold", text: "Wait for the review", revision: 3, operationId: "op-12345678" } });
  assert.deepEqual([r.body.ok, r.body.outcome, r.body.item.state], [true, "done", "blocked"]);
  assert.deepEqual(w.posts, [["/api/mission-control/action", { verb: "hold", qitemId: "qitem-1", actorSession: "maya@external", reason: "Wait for the review",
    expectedRevision: 3, auditNotes: { operationId: "op-12345678" }, hostId: "box2" }]]);
  assert.deepEqual(VERBS, ["hold", "drop", "resolve", "annotate"]);
});

test("a lost answer is 'unknown', never 'failed', and nothing retries; a changed row is refused; refusals before any send", async () => {
  for (const status of [0, 502, 503]) {
    const w = world({ get: async (p) => (p.startsWith("/api/queue/qitem-1") ? { status: 200, body: ROW("qitem-1") } : { status: 200, body: {} }), post: async () => ({ status, body: null }) });
    const r = await w.call("/box2/lead%40team/work/qitem-1", { method: "POST", body: { verb: "drop", text: "Not needed", operationId: "op-12345678" } });
    assert.deepEqual([r.body.outcome, w.posts.length], ["unknown", 1], `status ${status}: one send, no retry`);
  }
  const changed = world({ get: async (p) => (p.startsWith("/api/queue/qitem-1") ? { status: 200, body: ROW("qitem-1") } : { status: 200, body: {} }), post: async () => ({ status: 409, body: { error: "decision_revision_changed", message: "decision_revision_changed" } }) });
  assert.deepEqual((await changed.call("/box2/lead%40team/work/qitem-1", { method: "POST", body: { verb: "hold", text: "x", operationId: "op-12345678" } })).body.why, "changed");
  const w = world({ get: async () => ({ status: 200, body: ROW("qitem-1") }) });
  for (const [name, body, viewer] of [["a verb it doesn't offer", { verb: "approve", text: "x", operationId: "op-12345678" }],
    ["empty", { verb: "hold", text: " ", operationId: "op-12345678" }], ["no operation id", { verb: "hold", text: "x" }]]) {
    const r = await w.call("/box2/lead%40team/work/qitem-1", { method: "POST", body, viewer: viewer ?? { actorEntityId: "maya" } });
    assert.equal(r.body.ok, false, name);
  }
  assert.equal(w.posts.length, 0, "nothing sent for any refusal");
  // A machine that can't be read now: its seat can't be confirmed, so nothing is acted on.
  const down = world({ machines: fakeMachines({ stale: true }), get: async () => ({ status: 200, body: ROW("qitem-1") }) });
  assert.equal((await down.call("/box2/lead%40team/work/qitem-1", { method: "POST", body: { verb: "hold", text: "x", operationId: "op-12345678" } })).body.why, "machine-unreachable");
  assert.equal(down.posts.length, 0);
});

test("rowOf keeps only what a person reads", () => {
  assert.equal(rowOf({ qitemId: "not-a-qitem" }), null);
  assert.deepEqual(Object.keys(rowOf(ROW("qitem-9"))).sort(), ["blockedOn", "from", "id", "priority", "revision", "state", "summary", "to", "updatedAt"]);
});

test("Core's real wire: decisionRevision is a string and goes back exactly; each 409 keeps its own meaning", async () => {
  // The revision Core reads is 'dr1-<hex>', not a number: it's the action's expectedRevision, so a changed row is refused, never overwritten.
  const w = world({ get: async (p) => (p.startsWith("/api/queue/qitem-1") ? { status: 200, body: ROW("qitem-1", { decisionRevision: "dr1-35d041c419f0421e18826bad" }) } : { status: 200, body: {} }) });
  await w.call("/box2/lead%40team/work/qitem-1", { method: "POST", body: { verb: "resolve", text: "Ship it", operationId: "op-12345678" } });
  assert.equal(w.posts[0][1].expectedRevision, "dr1-35d041c419f0421e18826bad", "the row's own revision, as read");
  const w2 = world({ get: async (p) => (p.startsWith("/api/queue/qitem-1") ? { status: 200, body: ROW("qitem-1") } : { status: 200, body: {} }) });
  await w2.call("/box2/lead%40team/work/qitem-1", { method: "POST", body: { verb: "resolve", text: "x", revision: "dr1-aaaa", operationId: "op-12345678" } });
  assert.equal(w2.posts[0][1].expectedRevision, "dr1-aaaa", "the page's revision, when it sends one");
  assert.equal(rowOf(ROW("qitem-2", { decisionRevision: "dr1-<script>" })).revision, null, "only an opaque id, never markup");
  // Core answers 409 for several refusals; through home's forward its code arrives as the message (needs.mjs relayed()).
  for (const [body, why] of [[{ message: "qitem_not_leg1_parked" }, "not-parked"], [{ error: "qitem_already_terminal" }, "closed"],
    [{ message: "decision_revision_changed" }, "changed"], [{ message: "answer_not_closed" }, "refused"]]) {
    const x = world({ get: async (p) => (p.startsWith("/api/queue/qitem-1") ? { status: 200, body: ROW("qitem-1") } : { status: 200, body: {} }), post: async () => ({ status: 409, body }) });
    assert.equal((await x.call("/box2/lead%40team/work/qitem-1", { method: "POST", body: { verb: "resolve", text: "x", operationId: "op-12345678" } })).body.why, why, JSON.stringify(body));
  }
});

test("Core's real forwarded refusal (502 remote_action_failed) through needs.mjs relayed(): each code keeps its meaning, never a bare code shown", async () => {
  // mission-control.ts's fail(): { error: "remote_action_failed", hostId, failureClass, remoteStatus, detail }, where detail is the origin's
  // own error code (remote-daemon-http.ts); relayed() turns a remote 4xx into { status, body: { message: detail } }.
  const forwarded = (code, remoteStatus = 409) => async () => ({ status: 502, body: { error: "remote_action_failed", hostId: "box2", failureClass: "remote-error", remoteStatus, detail: code } });
  for (const [code, why] of [["decision_revision_changed", "changed"], ["qitem_already_terminal", "closed"], ["qitem_not_leg1_parked", "not-parked"], ["not_an_update", "refused"]]) {
    const x = world({ get: async (p) => (p.startsWith("/api/queue/qitem-1") ? { status: 200, body: ROW("qitem-1") } : { status: 200, body: {} }), post: forwarded(code) });
    const r = (await x.call("/box2/lead%40team/work/qitem-1", { method: "POST", body: { verb: "resolve", text: "x", operationId: "op-12345678" } })).body;
    assert.deepEqual([r.outcome, r.why, r.said], ["refused", why, null], code);
  }
  // A timeout after the write may have arrived (failureClass unreachable) is unknown, never refused.
  const t = world({ get: async (p) => (p.startsWith("/api/queue/qitem-1") ? { status: 200, body: ROW("qitem-1") } : { status: 200, body: {} }),
    post: async () => ({ status: 502, body: { error: "remote_action_failed", hostId: "box2", failureClass: "unreachable", detail: "remote action timed out after 30000ms" } }) });
  assert.equal((await t.call("/box2/lead%40team/work/qitem-1", { method: "POST", body: { verb: "hold", text: "x", operationId: "op-12345678" } })).body.outcome, "unknown");
});

test("a machine unreachable with nothing kept (machines.agents' why) takes no action and isn't 'that seat isn't there'", async () => {
  const w = world({ machines: fakeMachines({ why: "Build box couldn't be reached." }), get: async (p) => (p.startsWith("/api/queue/qitem-1") ? { status: 200, body: ROW("qitem-1") } : { status: 200, body: { items: [] } }) });
  const r = await w.call("/box2/lead%40team/work/qitem-1", { method: "POST", body: { verb: "hold", text: "x", operationId: "op-12345678" } });
  assert.deepEqual([r.body.why, w.posts.length], ["machine-unreachable", 0]);
  assert.notEqual((await w.call("/box2/lead%40team/work")).body.why, "seat", "its list isn't refused as another seat's");
});

// An Ask's answer is the row's resolution, written when the agent closed it; the page said "its
// answer shows in Work" and showed only the question.
test("a row's detail carries what the agent answered when it closed it (Core's resolution); none is an empty answer", () => {
  const raw = { qitemId: "qitem-20261205112635-0000cccc", summary: "Kernel agents", state: "done", destinationSession: "advisor-lead@kernel",
    sourceSession: "maya@external@host-home", body: "What does each kernel agent do?", closureReason: "no-follow-on",
    resolution: "advisor.lead: plans and routes the work. operator.agent: starts and stops rigs. queue.worker: sorts incoming items." };
  const d = detailOf(raw);
  assert.equal(d.answer, raw.resolution); assert.equal(d.body, raw.body); assert.equal(d.closure, "no-follow-on");
  assert.equal(detailOf({ ...raw, resolution: undefined }).answer, "");
  assert.equal(detailOf({ ...raw, resolution: "x".repeat(9000) }).answer.length, 8000, "bounded like the body");
});

test("the list says who the viewer is (their entity id), so the page can say 'From you'; no person, no 'me'", async () => {
  const w = world({ get: async () => ({ status: 200, body: [] }) });
  assert.equal((await w.call("/box2/lead%40team/work")).body.me, "maya");
  assert.equal("me" in (await w.call("/box2/lead%40team/work", { viewer: { actorSession: "lead@team" } })).body, false);
});

// An Ask's Details showed the person the line Studio adds for the agent ("Answer by closing this request …").
test("an Ask's details show the person's own words, not the line Studio added for the agent", async () => {
  const { shownBody } = await import("../server/places/machinequeue.mjs");
  const { askBody, ANSWER_ON_ROW } = await import("../server/places/machineask.mjs");
  assert.equal(shownBody(askBody("Which agent runs backups?")), "Which agent runs backups?");
  // The exact line Asks sent before the file form carry: rows already stored keep these bytes.
  const earlier = "(Answer by closing this request with your answer: rig queue update <this request's id> --state done --closure-reason no-follow-on --resolution \"<your answer>\". I read the answer from my Studio. No reply row is needed.)";
  assert.equal(shownBody(`Which agent runs backups?\n\n${earlier}`), "Which agent runs backups?", "an Ask sent with the earlier line shows the same");
  assert.equal(shownBody("Which agent runs backups?"), "Which agent runs backups?", "a row without the line is unchanged");
  assert.equal(shownBody(`Quote: ${ANSWER_ON_ROW} in the middle`), `Quote: ${ANSWER_ON_ROW} in the middle`, "only Studio's own trailing line is taken off");
});

test("someone admitted with no person of their own acts on a work row too: as the viewed person, with their email as who acted", async () => {
  const w = world({ get: async (p) => (p.startsWith("/api/queue/qitem-1") ? { status: 200, body: ROW("qitem-1") } : { status: 200, body: {} }) });
  const r = await w.call("/box2/lead%40team/work/qitem-1", { method: "POST", body: { verb: "hold", text: "Wait for Monday", operationId: "op-12345678" }, viewer: { entityId: "maya", actorEntityId: null, admittedEmail: "visitor@example.com" } });
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  const sent = w.posts.at(-1)[1];
  assert.equal(sent.actorSession, "maya@external"); assert.equal(sent.auditNotes.actedBy, "visitor@example.com", "the other machine's record names who acted");
  // The local route with no actor set: this computer's person as who acted.
  await w.call("/box2/lead%40team/work/qitem-1", { method: "POST", body: { verb: "hold", text: "Later", operationId: "op-12345679" }, viewer: { entityId: "maya", actorEntityId: null, actorSession: null, actorLocal: true } });
  assert.deepEqual([w.posts.at(-1)[1].actorSession, w.posts.at(-1)[1].auditNotes.actedBy], ["maya@external", "human@host"]);
});
