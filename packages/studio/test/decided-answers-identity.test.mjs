import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHost } from "../server/host.mjs";
import { toItem, classify, addressIdentity } from "../server/places/lib/items.mjs";
import { handle as needsServer } from "../server/places/needs.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { recordedAnswerText, recordedAnswerHtml as recordedAnswerTpl, actorWords, historyActor } from "../web/places/work/view.mjs";
const recordedAnswerHtml = (...a) => htmlString(recordedAnswerTpl(...a)).replace(/&#39;/g, "'");   // Read the template as a browser's HTML
import needs from "../web/places/needs/index.mjs";
import work from "../web/places/work/index.mjs";
import { fakeEl, toHtml as htmlString } from './browser/tpl-string.mjs';   // Work draws with lit-html; this keeps its HTML as text

const date = "2026-11-15T06:28:54.978Z";
const row = () => ({ qitemId: "qitem-fixture-recorded-answer", state: "done", sourceSession: "lead@team", destinationSession: "maya@external",
  summary: "Choose a print layout", body: "The original proposal.", humanIntent: "decision",
  humanQuestions: [{ id: "paper", question: "Paper?", options: [{ id: "a4", label: "A4 portrait" }, { id: "letter", label: "Letter" }] }],
  humanAnswers: { paper: "a4" }, answers: [{ by: "maya@external", at: date, text: "Paper?: A4 portrait", recordedIdentity: { provenance: "claimed:v1", principal: null } }] });
const who = { person: { entityId: "maya" }, agents: new Set(["lead@team"]), people: [{ id: "maya", name: "Maya" }, { id: "sam", name: "Sam" }] };
const item = () => toItem(row(), { who });

test("Core's recorded answer text/time/identity survive normalization; names never replace actor addresses", () => {
  const i = item();
  assert.equal(i.ask.recorded.text, "Paper?: A4 portrait");
  assert.equal(i.ask.recorded.at, date);
  assert.equal(i.ask.recorded.by.address, "maya@external");
  assert.equal(i.ask.recorded.by.kind, "you");
  assert.equal(classify("sam@external", who).name, "Sam");
  assert.equal(classify("unknown-id@external", who).name, null);
  assert.equal(classify("sam@external", { ...who, people: [] }).address, "sam@external");
});

test("saved Core text wins; fallback maps only recorded options or typed text, never unknown ids", () => {
  const i = item(); i.ask.answers.paper = "other-id";
  assert.equal(recordedAnswerText(i), "Paper?: A4 portrait");
  i.ask.recorded = null;
  assert.equal(recordedAnswerText(i), null);
  assert.doesNotMatch(recordedAnswerHtml(i), /other-id/);
  assert.match(recordedAnswerHtml(i), /details aren’t available/);
  i.ask.answers.paper = { text: "Keep <script> as text." };
  assert.equal(recordedAnswerText(i), "Keep <script> as text.");
  assert.match(recordedAnswerHtml(i), /&lt;script&gt;/);
  assert.doesNotMatch(recordedAnswerHtml(i), /<script>/);
});

test("legacy/unknown identity stays someone; a delegated decision is separate and names its deciding agent", () => {
  assert.equal(actorWords({ kind: "you" }, null), "someone");
  assert.equal(actorWords({ kind: "you" }, "unknown-future:v1"), "someone");
  assert.equal(actorWords({ kind: "you" }, "claimed:v1"), "you");
  assert.equal(actorWords({ kind: "person", name: "Sam" }, "relay:v1"), "Sam");
  const r = row(); r.answers = []; r.humanAnswers = null;
  r.delegatedDecision = { applicationId: "app-1", decidedBy: "lead@team", decidedAt: date,
    choices: [{ question: "Paper?", chosen: "a4", options: [{ id: "a4", label: "A4 portrait" }] }], reason: "Within the agreed room." };
  const i = toItem(r, { who });
  assert.equal(i.ask.recorded, null);
  assert.match(recordedAnswerHtml(i), /lead, deciding for you/);
  assert.match(recordedAnswerHtml(i), /A4 portrait/);
  assert.equal(historyActor({ note: "delegated-decision application=app-1 mode=test" }, i), "lead, deciding for you");
  assert.equal(historyActor({ actor: { kind: "you" }, provenance: null }, i), "someone");
  i.ask.recorded = { text: "A later human answer", by: { kind: "you" }, provenance: "claimed:v1", at: date };
  assert.match(recordedAnswerHtml(i), /lead, deciding for you/);
  assert.match(recordedAnswerHtml(i), /A later human answer/, "a separate human answer is never hidden by a delegated record");
});

const withGlobals = async (fn) => {
  const before = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) };
  globalThis.location = { pathname: "/needs", search: "" };
  globalThis.CSS = { escape: (s) => s };
  try { await fn(); } finally { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } }
};
const el = () => (fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null }));
const ctx = (api) => ({ api, href: () => "/work", store: { get: () => null, set() {} }, badge() {}, go() {}, lead: "lead@team" });

test("Decided reopens with the actual answer and time, without answer or withdrawal controls", () => withGlobals(async () => {
  const i = item(), e = el();
  await needs.main(e, { layer: "decided", stream: "all", open: i.id }, ctx(async () => ({ known: true, viewKey: "maya", items: [i], canWrite: true, canAnswer: true })), new AbortController().signal);
  assert.match(e.innerHTML, /class="chip ok">Answered/, "one word for a finished card, in History as on the line after an answer");
  assert.match(e.innerHTML, /Paper\?: A4 portrait/);
  assert.match(e.innerHTML, /Recorded answer/);
  assert.doesNotMatch(e.innerHTML, /You can.t answer this here|Withdraw it|Decline it|data-withdraw|data-decide|data-opt|data-own=/);
  // Real Core refuses a note on a closed row, so a Decided card has no reply box either.
  assert.doesNotMatch(e.innerHTML, /data-reply=/);
  assert.doesNotMatch(e.innerHTML, /maya@external/);
}));

test("Work's closed item shows the same saved answer and does not expose an unstamped raw history actor", () => withGlobals(async () => {
  const i = item(), e = el();
  const api = async (u) => u.includes("/home/") ? { home: "work" } : { ok: true, item: i,
    history: [{ state: "done", at: date, by: "maya@external", actor: { kind: "you" }, provenance: null }] };
  await work.main(e, { item: i.id }, ctx(api), new AbortController().signal);
  assert.match(e.innerHTML, /Paper\?: A4 portrait/);
  assert.match(e.innerHTML, /Done ·/);
  assert.doesNotMatch(e.innerHTML, /Done by someone/);
  assert.doesNotMatch(e.innerHTML, /Done by maya|maya@external/);
}));

test("hidden people changes only picker display; places get cached names without a new Core read or actor substitution", async (t) => {
  const calls = [], humans = [{ entityId: "maya", displayName: "Maya" }, { entityId: "ops", displayName: "Host operators" }];
  let viewer;
  const cfg = { port: 0, origins: [], daemon: "http://daemon.invalid", bearer: "", owner: { name: "Maya" }, person: "maya",
    people: {}, hiddenPeople: ["ops"], roots: {}, appsRoot: null, dataDir: null };
  const handler = await createHost(cfg, {
    fetchImpl: async (u) => { calls.push(String(u)); return new Response(JSON.stringify({ humans })); },
    accessGate: null,
    places: { home: async (_req, _res, args) => { viewer = args.viewer; return args.json(200, { ok: true }); } },
  });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close()); cfg.port = server.address().port; const base = `http://127.0.0.1:${cfg.port}`;
  const people = await (await fetch(base + "/api/studio/people")).json();
  assert.deepEqual(people.people, [{ id: "maya", name: "Maya" }]);
  await fetch(base + "/api/places/home/test");
  assert.equal(viewer.entityId, "maya"); assert.equal(viewer.name, "Maya");
  assert.deepEqual(viewer.people, [{ id: "maya", name: "Maya" }, { id: "ops", name: "Host operators" }]);
  assert.equal(calls.length, 1, "the existing host cache supplies all display names");
  const pick = await fetch(base + "/api/studio/person", { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ person: "ops" }) });
  assert.equal(pick.status, 200, "picker omission adds no authorization boundary");
});

test("person identity mirrors Core's canonical member rule before checking the agent roster", () => {
  const perspective = { person: { entityId: "customer" }, agents: new Set(["customer@hv", "customer2@hv"]) };
  assert.equal(addressIdentity("customer@hv"), "customer");
  assert.equal(addressIdentity("customer@external"), "customer");
  assert.equal(classify("customer@hv", perspective).kind, "you");
  assert.equal(classify("customer@external", perspective).kind, "you");
  for (const address of ["customer2@hv", "x.customer@hv", "customer@", "@hv", "custom@external", "customer"]) {
    assert.notEqual(classify(address, perspective).kind, "you", address);
  }
  assert.equal(classify("ann@external", perspective).kind, "person");
  assert.equal(classify("customer@hv", { agents: perspective.agents }).kind, "agent", "an unselected person is never inferred");
});

test("a seat-addressed decision offers Decide and answers once as the person; genuinely parked rows stay conversation-only", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-seat-address-"));
  t.after(() => { _closeStores(); _resetAgents(); fs.rmSync(dir, { recursive: true, force: true }); });
  const cfg = { daemon: `http://fixture-${path.basename(dir)}`, dataDir: dir, roots: {}, lead: "lead@hv" };
  const viewer = { owner: true, entityId: "customer", name: "Account owner" };
  const seat = "qitem-fixture-seat-direct", external = "qitem-fixture-person-direct", parked = "qitem-fixture-agent-parked", lookalike = "qitem-fixture-lookalike";
  const make = (id, destinationSession, blockedOn) => ({ qitemId: id, destinationSession, blockedOn, sourceSession: "lead@hv", state: "pending",
    summary: "Choose the print layout", body: "Use the approved paper size?", humanIntent: "decision", humanQuestions: null,
    decisionRevision: "dr1-seat", tags: [], tsUpdated: date });
  const rows = new Map([
    make(seat, "customer@hv"), make(external, "customer@external"),
    make(parked, "impl@hv", "customer@external"), make(lookalike, "customer2@hv", "customer@external"),
  ].map((r) => [r.qitemId, r]));
  const posts = [], reads = [];
  const daemon = async (target) => {
    reads.push(target); const u = new URL(target, "http://fixture");
    if (u.pathname === "/api/rigs") return { status: 200, body: [{ id: "hv" }] };
    if (u.pathname === "/api/rigs/hv/nodes") return { status: 200, body: ["customer@hv", "customer2@hv", "impl@hv", "lead@hv"].map((s) => ({ canonicalSessionName: s })) };
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    // As Core answers the team's read: each item's recipient, and the primary person (actingAs) for an address that names no person.
    if (u.pathname === "/api/attention") return { status: 200, body: { perspective: { basis: "all", actingAs: { person: "customer@external" } }, items: [...rows.values()].filter((r) => r.state === "pending").map((r) => ({ kind: "action", id: `queue:${r.qitemId}`, recipient: r.blockedOn ?? r.destinationSession, revision: r.decisionRevision })) } };
    if (u.pathname === "/api/queue/list") return { status: 200, body: [...rows.values()].filter((r) => r.destinationSession === u.searchParams.get("destinationSession") && r.state === "pending") };
    const id = decodeURIComponent(u.pathname.slice("/api/queue/".length));
    return rows.has(id) ? { status: 200, body: rows.get(id) } : { status: 404, body: null };
  };
  daemon.post = async (target, body) => {
    posts.push({ target, body });
    const r = rows.get(body.qitemId);
    rows.set(r.qitemId, { ...r, state: "done", humanAnswers: { answer: { text: body.decision } }, decisionRevision: "dr2-seat" });
    return { status: 200, body: { ok: true } };
  };
  const call = async (p, body) => {
    let result;
    await needsServer({ method: body ? "POST" : "GET", url: `http://fixture/api/places/needs/${p}` }, {}, {
      path: p, viewer, daemon, cfg, json: (_res, code, value) => { result = { code, body: value }; return true; }, readBody: async () => JSON.stringify(body),
    });
    return result;
  };
  const listed = await call("items");
  assert.equal(listed.code, 200);
  const direct = listed.body.items.find((i) => i.id === seat);
  assert.equal(direct.assignee.kind, "you"); assert.equal(direct.parked, false);
  assert.equal(listed.body.items.find((i) => i.id === external).parked, false);
  assert.equal(listed.body.items.find((i) => i.id === parked).parked, true);
  assert.equal(listed.body.items.find((i) => i.id === lookalike).parked, true);
  assert.ok(reads.some((r) => r.includes("destinationSession=customer%40hv")), "the seat's own open rows are read by its recipient address (the team's read lists each recipient)");
  await withGlobals(async () => {
    const e = el();
    await needs.main(e, { layer: "current", stream: "all", open: seat }, ctx(async () => listed.body), new AbortController().signal);
    assert.match(e.innerHTML, /data-decide="qitem-fixture-seat-direct"/);
    assert.doesNotMatch(e.innerHTML, /Reply in customer's conversation/);
  });
  const answer = (id, viewKey = "customer") => ({ viewKey, id, revision: "dr1-seat", text: "Use A4 portrait.", operationId: "op-seat-address-01", actorSession: "another@hv" });
  // A parked row has no answer of its own: its card's reply is the answer (said as advice, never a permission refusal).
  for (const id of [parked, lookalike]) { const r = await call("answer", answer(id)); assert.equal(r.code, 409); assert.equal(r.body.outcome, "refused"); assert.match(r.body.why, /Reply on this card/); }
  assert.equal((await call("answer", answer(seat, "another"))).code, 409);
  assert.equal(posts.length, 0);
  const recorded = await call("answer", answer(seat));
  // One answer to Core. (A completed Decide also saves a decision record to Core's stream; that is not an answer, so not counted.)
  const answers = posts.filter((x) => x.target === "/api/mission-control/action"); posts.splice(0, posts.length, ...answers);
  assert.equal(recorded.body.outcome, "recorded"); assert.equal(posts.length, 1);
  assert.equal(posts[0].target, "/api/mission-control/action");
  assert.equal(posts[0].body.qitemId, seat);
  assert.equal(posts[0].body.actorSession, "customer@external", "the seat alias never replaces the selected person's action actor");
  assert.equal(posts[0].body.expectedRevision, "dr1-seat");
});

test("Decided retains Core free-text and delegated records with null humanAnswers, while excluding unanswered closures", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-decided-records-"));
  t.after(() => { _closeStores(); _resetAgents(); fs.rmSync(dir, { recursive: true, force: true }); });
  const free = { ...row(), qitemId: "qitem-fixture-free-text", humanQuestions: null, humanAnswers: null,
    answers: [{ by: "maya@external", at: date, text: "Progress records match Work.", recordedIdentity: null }] };
  const delegated = { ...row(), qitemId: "qitem-fixture-delegated", humanAnswers: null, answers: [],
    delegatedDecision: { applicationId: "fixture-decision", decidedBy: "lead@team", decidedAt: date,
      choices: [{ question: "Paper?", chosen: "a4", options: [{ id: "a4", label: "A4 portrait" }] }], reason: "Inside the agreed room." } };
  const unanswered = { ...row(), qitemId: "qitem-fixture-no-answer", humanAnswers: null, answers: [] };
  const choices = { ...row(), qitemId: "qitem-fixture-choice-map", answers: [] };
  const daemon = async (target) => {
    const u = new URL(target, "http://fixture");
    if (u.pathname === "/api/rigs") return { status: 200, body: [] };
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { perspective: { basis: "chosen-here" }, items: [] } };
    if (u.pathname === "/api/queue/list") return { status: 200, body: u.searchParams.get("state") === "done" ? [free, delegated, unanswered, choices] : [] };
    return { status: 404, body: null };
  };
  let listed;
  await needsServer({ method: "GET", url: "http://fixture/api/places/needs/items?layer=decided" }, {}, {
    path: "items", viewer: { owner: true, entityId: "maya", name: "Maya" }, daemon,
    cfg: { daemon: `http://fixture-${path.basename(dir)}`, dataDir: dir, roots: {} },
    json: (_res, code, body) => { assert.equal(code, 200); listed = body; return true; },
  });
  assert.deepEqual(new Set(listed.items.map((i) => i.id)), new Set([free.qitemId, delegated.qitemId, choices.qitemId]));
  const recorded = listed.items.find((i) => i.id === free.qitemId);
  assert.equal(recorded.ask.questions.length, 0);
  assert.equal(recorded.ask.answers, null, "do not invent a choice map for Core's free-text answer");
  assert.equal(recorded.ask.recorded.text, free.answers[0].text);
  await withGlobals(async () => {
    const e = el();
    await needs.main(e, { layer: "decided", stream: "all", open: free.qitemId }, ctx(async () => listed), new AbortController().signal);
    assert.match(e.innerHTML, /Progress records match Work\./);
    assert.doesNotMatch(e.innerHTML, /data-decide|data-own=|You can.t answer this here/);
    assert.doesNotMatch(e.innerHTML, /data-reply=/, 'a decided (closed) card takes no note');
  });
});

// Decided is what was decided BY you or FOR you. In a shared workspace a person may answer an ask addressed
// to someone else, and Core accepts it as theirs; they find it in their own Decided, with the unverified declaration said as "answered as you".
test("Decided also lists the asks this person answered for someone else, read from their own answer rows", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-decided-for-others-"));
  t.after(() => { _closeStores(); _resetAgents(); fs.rmSync(dir, { recursive: true, force: true }); });
  const forSam = { ...row(), qitemId: "qitem-fixture-for-sam", destinationSession: "sam@external",
    answers: [{ by: "maya@external", at: date, text: "Paper?: A4 portrait", qitemId: "qitem-human-answer-maya000001", recordedIdentity: { provenance: "claimed:v1", principal: null } }] };
  const overtaken = { ...row(), qitemId: "qitem-fixture-overtaken", destinationSession: "sam@external",
    answers: [{ by: "maya@external", at: date, text: "A4" }, { by: "sam@external", at: date, text: "Letter" }] };
  const open = { ...row(), qitemId: "qitem-fixture-still-open", destinationSession: "sam@external", state: "pending", answers: [] };
  const own = { ...row(), qitemId: "qitem-fixture-own" };
  const replies = [["qitem-human-answer-maya000001", forSam.qitemId], ["qitem-human-answer-maya000002", overtaken.qitemId],
    ["qitem-human-answer-maya000003", open.qitemId], ["qitem-human-answer-maya000004", own.qitemId]]
    .map(([id, to]) => ({ qitemId: id, sourceSession: "maya@external", destinationSession: "lead@team", replyTo: to, tags: ["human-answer", `reply-to:${to}`], state: "pending" }));
  const notAnAnswer = { qitemId: "qitem-fixture-maya-note", sourceSession: "maya@external", tags: ["note"], replyTo: "qitem-fixture-x" };
  const reads = [];
  const daemon = async (target) => {
    const u = new URL(target, "http://fixture"); reads.push(u.pathname + u.search);
    if (u.pathname === "/api/rigs") return { status: 200, body: [] };
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { perspective: { basis: "chosen-here" }, items: [] } };
    if (u.pathname === "/api/queue/list") {
      if (u.searchParams.get("sourceSession") === "maya@external") return { status: 200, body: [...replies, notAnAnswer] };
      return { status: 200, body: u.searchParams.get("state") === "done" ? [own] : [] };
    }
    const one = [forSam, overtaken, open, own].find((r) => u.pathname === `/api/queue/${r.qitemId}`);
    return one ? { status: 200, body: one } : { status: 404, body: null };
  };
  let listed;
  // The host gives every viewer the workspace's people (its cached names), as for any place.
  await needsServer({ method: "GET", url: "http://fixture/api/places/needs/items?layer=decided" }, {}, {
    path: "items", viewer: { owner: true, entityId: "maya", name: "Maya", people: [{ id: "maya", name: "Maya" }, { id: "sam", name: "Sam" }] }, daemon,
    cfg: { daemon: `http://fixture-${path.basename(dir)}`, dataDir: dir, roots: {} },
    json: (_res, code, body) => { assert.equal(code, 200); listed = body; return true; },
  });
  assert.deepEqual(listed.items.map((i) => i.id).sort(), [forSam.qitemId, own.qitemId].sort(), "hers, and the one she answered for Sam; never an overtaken or open ask");
  const fs1 = listed.items.find((i) => i.id === forSam.qitemId);
  assert.equal(fs1.answeredFor.name, "Sam"); assert.equal(fs1.ask.recorded.by.kind, "you");
  assert.equal(listed.items.find((i) => i.id === own.qitemId).answeredFor, undefined);
  assert.ok(!reads.includes(`/api/queue/${own.qitemId}`) || reads.filter((r) => r === `/api/queue/${own.qitemId}`).length <= 1, "her own ask isn't read twice");
  assert.ok(!reads.some((r) => r.includes("qitem-fixture-x")), "a row that isn't an answer is never followed");
  assert.match(recordedAnswerHtml(fs1), /For Sam · answered as you · /);
  assert.match(recordedAnswerHtml({ ...fs1, ask: { ...fs1.ask, recorded: { ...fs1.ask.recorded, via: "slack", provenance: null } } }), /For Sam · answered by you in Slack · /);
});

// On a busy Core, most of a person's answer rows can answer their OWN asks, many outside Decided's newest 50. One read follows at most 20 new asks and says when there were more; a done ask is kept, so the next read
// reaches further back and never reads the same ask again within the hour.
test("Decided for others: a busy person's own asks don't use up the follow; more than one read follows is said", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-decided-for-others-busy-"));
  t.after(() => { _closeStores(); _resetAgents(); fs.rmSync(dir, { recursive: true, force: true }); });
  const owns = Array.from({ length: 25 }, (_, n) => ({ ...row(), qitemId: `qitem-fixture-own-old-${String(n).padStart(2, "0")}`, destinationSession: "maya@external",
    answers: [{ by: "maya@external", at: date, text: "yes" }] }));
  const forSam = { ...row(), qitemId: "qitem-fixture-busy-for-sam", destinationSession: "sam@external",
    answers: [{ by: "maya@external", at: date, text: "Paper?: A4 portrait", qitemId: "qitem-human-answer-busy0001", recordedIdentity: { provenance: "claimed:v1", principal: null } }] };
  const asks = [...owns, forSam];   // newest answer first is Core's sort=updated; Sam's is the oldest here
  const replies = asks.map((a, n) => ({ qitemId: `qitem-human-answer-busy${String(n).padStart(4, "0")}`, sourceSession: "maya@external", destinationSession: "lead@team",
    replyTo: a.qitemId, tags: ["human-answer", `reply-to:${a.qitemId}`], state: "pending" }));
  const reads = [];
  const daemon = async (target) => {
    const u = new URL(target, "http://fixture"); reads.push(u.pathname);
    if (u.pathname === "/api/rigs") return { status: 200, body: [] };
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { perspective: { basis: "chosen-here" }, items: [] } };
    if (u.pathname === "/api/queue/list") return { status: 200, body: u.searchParams.get("sourceSession") === "maya@external" ? replies : [] };
    const one = asks.find((r) => u.pathname === `/api/queue/${r.qitemId}`);
    return one ? { status: 200, body: one } : { status: 404, body: null };
  };
  const decided = async () => {
    let listed;
    await needsServer({ method: "GET", url: "http://fixture/api/places/needs/items?layer=decided" }, {}, {
      path: "items", viewer: { owner: true, entityId: "maya", name: "Maya", people: [{ id: "maya", name: "Maya" }, { id: "sam", name: "Sam" }] }, daemon,
      cfg: { daemon: `http://fixture-${path.basename(dir)}`, dataDir: dir, roots: {} },
      json: (_res, code, body) => { assert.equal(code, 200); listed = body; return true; },
    });
    return listed;
  };
  const first = await decided();
  const asksRead = () => reads.filter((r) => asks.some((a) => r === `/api/queue/${a.qitemId}`));
  assert.equal(asksRead().length, 20, "one read follows at most 20 asks");
  assert.equal(first.answeredForBounded, true, "and says there were more");
  reads.length = 0;
  const second = await decided();
  assert.deepEqual(second.items.filter((i) => i.answeredFor).map((i) => i.id), [forSam.qitemId], "the next read reaches the ask she answered for Sam");
  assert.equal(asksRead().length, 6, "only the asks not read before: her own 20 aren't read again");
  assert.notEqual(second.answeredForBounded, true);
  reads.length = 0;
  const third = await decided();
  assert.equal(asksRead().length, 0, "within the hour, nothing is read again");
  assert.deepEqual(third.items.filter((i) => i.answeredFor).map((i) => i.id), [forSam.qitemId], "and the decision stays");
});

test("Decided says when its for-others read failed or was cut short (the page's notices, Decided only)", () => {
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('r.layer === "decided" && d.answeredForUnread && "Answers you gave for others couldn’t be read just now, so some may be missing."'));
  assert.ok(src.includes('r.layer === "decided" && d.answeredForBounded && "Some older answers you gave for others aren’t shown here."'));
});


