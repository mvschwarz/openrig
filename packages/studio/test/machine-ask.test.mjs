// "Ask <agent>" (server/places/machineask.mjs + host.mjs studioAsk): a queue row to a seat on another of the person's machines, forwarded
// by home's Core with its nudge. Only a machine home lists, a seat that machine lists now, the verified actor, and exactly that row's shape.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createMachineAsk, askRow, ASK_TAG, AWORDS, ANSWER_ON_ROW, askBody, MAX_ASK, cardTag, threadLine, foldHandoffs } from "../server/places/machineask.mjs";

const fakeMachines = ({ list = [{ id: "box2", name: "Build box" }], agents = { box2: [{ seat: "lead@team" }] }, stale = false } = {}) => ({
  machines: async () => ({ machines: list }),
  agents: async (_get, id) => (agents[id] ? { status: 200, body: { machine: { id }, agents: agents[id], ...(stale ? { readAt: "2026-12-03T20:00:00Z" } : {}) } } : { status: 404, body: {} }),
});
async function ask({ path = "/box2", body = { seat: "lead@team", text: "Is the build green?" }, viewer = { actorEntityId: "maya" }, post = async () => ({ status: 201, body: { qitemId: "qitem-1" } }), method = "POST", machines } = {}) {
  const sent = [], out = {};
  const h = createMachineAsk({ machines: machines ?? fakeMachines() });
  const done = await h({ method }, {}, { path, viewer, readBody: async () => JSON.stringify(body),
    daemon: { get: async () => ({ status: 200, body: {} }), post: async (p, b) => { sent.push([p, b]); return post(p, b); } },
    json: (code, obj) => { out.code = code; out.body = obj; } });
  return { done, sent, ...out };
}

test("a seat home's Core lists: one queue row there, as the verified person, nudged, tagged studio-ask", async () => {
  const r = await ask();
  assert.equal(r.code, 200); assert.deepEqual(r.body, { ok: true, outcome: "sent", id: "qitem-1" });
  assert.deepEqual(r.sent, [["/api/queue/create", { hostId: "box2", destinationSession: "lead@team", sourceSession: "maya@external", body: askBody("Is the build green?"),
    summary: "Is the build green?", nudge: true, tags: [ASK_TAG] }]]);
  const local = await ask({ viewer: { actorSession: "owner@desk" } });
  assert.equal(local.sent[0][1].sourceSession, "owner@desk", "a local desk acts as its own seat");
});

test("never a machine or seat the page names alone, never empty or over-long", async () => {
  for (const [name, o, code, why] of [
    ["unlisted machine", { path: "/box9" }, 404, AWORDS.machine],
    ["bad id", { path: "/..%2f" }, 404, AWORDS.machine],
    ["a seat it doesn't list", { body: { seat: "qa@team", text: "x" } }, 409, AWORDS.seat("Build box")],
    ["a machine read only as last seen: it couldn't be reached, never \"that agent isn't there\"", { machines: fakeMachines({ stale: true }) }, 409, AWORDS.unreachable("Build box")],
    ["a machine whose agents can't be read now", { machines: { ...fakeMachines(), agents: async () => ({ status: 0, body: null }) } }, 409, AWORDS.unreachable("Build box")],
    // A machine Core names nowhere: the Agents tree's own name for it (names.mjs pairedNameOf: its one rig), never "that machine".
    ["an unnamed machine's seat it doesn't list", { body: { seat: "qa@team", text: "x" }, machines: fakeMachines({ list: [{ id: "box2", name: "Unnamed machine", unnamed: true }], agents: { box2: [{ seat: "lead@team", rig: "fleeta" }] } }) }, 409, AWORDS.seat("fleeta")],
    ["no seat", { body: { text: "x" } }, 400, AWORDS.which],
    ["empty", { body: { seat: "lead@team", text: "   " } }, 400, AWORDS.empty],
    ["too long", { body: { seat: "lead@team", text: "x".repeat(4001) } }, 400, AWORDS.long],
  ]) { const r = await ask(o); assert.equal(r.code, code, name); assert.equal(r.body.why, why, name); assert.equal(r.sent.length, 0, name); }
  assert.equal((await ask({ method: "GET" })).code, 405);
  assert.equal((await ask({ path: "/box2/x" })).done, false, "not its route");
});

test("Core's answer: a refusal says nothing was sent; a timeout or 5xx is never 'sent'", async () => {
  assert.deepEqual((await ask({ post: async () => ({ status: 400, body: { error: "x" } }) })).body, { ok: false, outcome: "refused", why: AWORDS.refused });
  for (const status of [0, 502, 503]) assert.deepEqual((await ask({ post: async () => ({ status, body: null }) })).body, { ok: false, outcome: "unknown", why: AWORDS.unknown }, String(status));
});

test("host.mjs lets a queue create through only in exactly the Ask row's shape", async () => {
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  const def = src.slice(src.indexOf("const ASK_FIELDS"), src.indexOf("const daemonPost"));
  const studioAsk = new Function(`${def}; return studioAsk;`)();
  const row = askRow({ hostId: "box2", seat: "lead@team", actor: "maya@external", text: "Is it green?\nDetails" });
  assert.equal(row.summary, "Is it green?");
  assert.equal(studioAsk("/api/queue/create", row), true);
  assert.equal(studioAsk("/api/queue/create", askRow({ hostId: "box2", seat: "lead@team", actor: "maya@external", text: "Hi", actedBy: "visitor@example.com" })), true, "the one acted-by tag naming who typed it");
  for (const [name, b] of [
    ["another tag", { ...row, tags: ["decision-notice"] }], ["two tags", { ...row, tags: [ASK_TAG, "x"] }], ["three tags", { ...row, tags: [ASK_TAG, "acted-by:a@b", "acted-by:c@d"] }],
    ["an acted-by with a space", { ...row, tags: [ASK_TAG, "acted-by:a b"] }], ["no nudge", { ...row, nudge: false }],
    ["local", { ...row, hostId: "local" }], ["no host", (({ hostId, ...x }) => x)(row)], ["a park", { ...row, blockedOn: "x" }],
    ["a route", { ...row, returnRoute: "auto" }], ["a repo", { ...row, targetRepo: "/x" }], ["a bad seat", { ...row, destinationSession: "lead" }],
    ["too long", { ...row, body: "x".repeat(4001) }],
  ]) assert.equal(studioAsk("/api/queue/create", b), false, name);
  assert.equal(studioAsk("/api/queue/update", row), false);
  // The guard refuses everything else (studioTalk, the paired machines' one other narrow shape, sits beside it).
  assert.match(src, /!decisionNotice\(p, body\) && !studioAsk\(p, body\) && !studioCardAsk\(p, body\) && !studioCorrection\(p, body\) && !talk && !linkStart\(p, body\) && !linkAttempt\(p, body\) && !decide && !linkForget\(p, body\) && !linkFeed\(p, body\) && !linkAccept\(p, body\) && !networkRequest\(p, body\)\) return \{ status: 403/);   // + the link's two writes and Forget's; + a library's correction row (library-correction.test.mjs)
});

// An Ask's answer stayed in the agent's terminal and the request stayed pending (it tried a reply row a one-way
// link can't carry), so Work never showed the answer. The row now says the answer goes on the row, as its resolution, which Work reads.
test("an Ask row says where the answer goes, and the words plus that line fit Core's 4000", async () => {
  const row = askRow({ hostId: "box2", seat: "lead@team", actor: "maya@external", text: "What time zone is this machine in?" });
  assert.equal(row.body, `What time zone is this machine in?\n\n${ANSWER_ON_ROW}`);
  assert.equal(row.summary, "What time zone is this machine in?", "the summary is still the person's first line");
  assert.match(ANSWER_ON_ROW, /rig queue update <this request's id> --state done --closure-reason no-follow-on --resolution "<your answer>"/);
  assert.match(ANSWER_ON_ROW, /No reply row is needed\./);
  assert.equal(MAX_ASK, 4000 - askBody("").length);
  assert.equal(askRow({ hostId: "b", seat: "l@t", actor: "m@external", text: "x".repeat(MAX_ASK) }).body.length, 4000, "the longest Ask the server takes is exactly Core's limit");
  const { ASK_MAX } = await import("../web/places/agents/machine-seat.mjs");
  assert.equal(ASK_MAX, MAX_ASK, "the page's box takes no more than the server does");
  const r = await ask({ body: { seat: "lead@team", text: "x".repeat(MAX_ASK + 1) } });
  assert.equal(r.code, 400); assert.equal(r.body.why, AWORDS.long);
  assert.match(AWORDS.long, new RegExp(`longer than ${MAX_ASK} characters`), "the refusal names the real limit");
});

test("someone admitted with no person of their own asks too: as the viewed person (else Core's person at the terminal), and the row carries who typed it", async () => {
  const sent = [], logs = [];
  const h = createMachineAsk({ machines: fakeMachines(), log: (l) => logs.push(l) });
  const run = async (viewer) => { const out = {}; await h({ method: "POST" }, {}, { path: "/box2", viewer, readBody: async () => JSON.stringify({ seat: "lead@team", text: "Is the build green?" }),
    daemon: { get: async () => ({ status: 200, body: {} }), post: async (p, b) => { sent.push(b); return { status: 201, body: { qitemId: "qitem-9" } }; } }, json: (code, obj) => { out.code = code; out.body = obj; } }); return out; };
  const r = await run({ entityId: "maya", actorEntityId: null, admittedEmail: "visitor@example.com" });
  assert.equal(r.code, 200, JSON.stringify(r.body)); assert.equal(sent.at(-1).sourceSession, "maya@external");
  assert.deepEqual(sent.at(-1).tags, [ASK_TAG, "acted-by:visitor@example.com"], "the other machine's row names who typed it");
  assert.match(logs.at(-1), /typed by visitor@example\.com/);
  assert.equal((await run({})).code, 200, "never 'Sign in first' for someone already signed in"); assert.equal(sent.at(-1).sourceSession, "human@host");
  assert.deepEqual(sent.at(-1).tags, [ASK_TAG], "nobody else to name");
  // The local route with no actor set: as the viewed person, the row naming this computer's person as who typed it.
  await run({ entityId: "maya", actorEntityId: null, actorSession: null, actorLocal: true });
  assert.deepEqual([sent.at(-1).sourceSession, sent.at(-1).tags], ["maya@external", [ASK_TAG, "acted-by:human@host"]]);
  // A verified person sends as themselves, with nothing extra.
  await run({ entityId: "maya", actorEntityId: "sam" }); assert.deepEqual([sent.at(-1).sourceSession, sent.at(-1).tags], ["sam@external", [ASK_TAG]]);
  assert.equal("who" in AWORDS, false);
});

// A Needs you card's conversation: each question asked inside the card is an Ask row tagged card:<the card's id>, its answer that row's
// resolution, so the thread is correlated, saved with the card on its machine, and the same for every teammate.
const CARD = "item-20261225050000-0123456789abcdef";
test("an Ask from inside a card carries the card's tag, and only a well-formed card id", async () => {
  const r = await ask({ body: { seat: "lead@team", text: "What changed, exactly?", card: CARD } });
  assert.equal(r.code, 200);
  assert.deepEqual(r.sent[0][1].tags, [ASK_TAG, cardTag(CARD)]);
  for (const bad of ["../x", "a,b", "x y", "card:x", ""]) {
    const b = await ask({ body: { seat: "lead@team", text: "Hi", card: bad } });
    assert.deepEqual(b.sent[0][1].tags, [ASK_TAG], `a card id of any other shape is left off, never sent: ${bad}`);
  }
  const as = await ask({ body: { seat: "lead@team", text: "Hi", card: CARD }, viewer: { admittedEmail: "visitor@example.com", entityId: "maya" } });
  assert.deepEqual(as.sent[0][1].tags, [ASK_TAG, "acted-by:visitor@example.com", cardTag(CARD)]);
});

test("host.mjs lets a card's Ask through: one card tag last, after an acted-by if there is one; never two, never another shape", async () => {
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  const def = src.slice(src.indexOf("const ASK_FIELDS"), src.indexOf("const daemonPost"));
  const [studioAsk, studioCardAsk] = new Function(`${def}; return [studioAsk, studioCardAsk];`)();
  const gate = (p, b) => studioAsk(p, b) || studioCardAsk(p, b);
  const row = askRow({ hostId: "box2", seat: "lead@team", actor: "maya@external", text: "What changed?", card: CARD });
  assert.equal(gate("/api/queue/create", row), true);
  assert.equal(gate("/api/queue/create", askRow({ hostId: "box2", seat: "lead@team", actor: "maya@external", text: "Hi", actedBy: "v@example.com", card: CARD })), true);
  assert.equal(studioAsk("/api/queue/create", row), false, "the plain Ask's gate is unchanged: the card tag is its own check");
  for (const [name, b] of [["two cards", { ...row, tags: [ASK_TAG, cardTag(CARD), cardTag(CARD)] }], ["card before acted-by", { ...row, tags: [ASK_TAG, cardTag(CARD), "acted-by:v@example.com"] }],
    ["a card that isn't a row id", { ...row, tags: [ASK_TAG, "card:../x"] }], ["four tags", { ...row, tags: [ASK_TAG, "acted-by:a@b", cardTag(CARD), "x"] }],
    ["a card tag alone", { ...row, tags: [cardTag(CARD)] }], ["another field", { ...row, blockedOn: "x" }], ["no nudge", { ...row, nudge: false }], ["local", { ...row, hostId: "local" }]])
    assert.equal(gate("/api/queue/create", b), false, name);
  assert.equal(gate("/api/queue/update", row), false);
});

// As stored on the other machine: home's Core stamps a forwarded create's sender with its own host (queue.ts stampSelfHostSuffix).
const askRowOnBox = (over = {}) => ({ qitemId: "item-20261225051000-aaaaaaaaaaaaaaaa", sourceSession: "maya@external@home1", destinationSession: "lead@team",
  body: askBody("What changed, exactly?"), state: "pending", tsCreated: "2026-12-25T05:10:00.000Z", tsUpdated: "2026-12-25T05:10:00.000Z",
  tags: [ASK_TAG, cardTag(CARD)], resolution: null, closureReason: null, ...over });
const PEOPLE = [{ id: "maya", name: "Maya" }, { id: "omar", name: "Omar" }];
async function readThread({ rows = [askRowOnBox()], status = 200, body, viewer = { actorEntityId: "maya", people: PEOPLE }, path = "/box2/thread", url = `/api/places/machineask/box2/thread?card=${CARD}`, method = "GET" } = {}) {
  const got = [], out = {};
  const h = createMachineAsk({ machines: fakeMachines() });
  const done = await h({ method, url }, {}, { path, viewer,
    daemon: { get: async (p) => { got.push(p); return { status, body: body ?? rows }; }, post: async () => ({ status: 500 }) },
    json: (code, obj) => { out.code = code; out.body = obj; } });
  return { done, got, ...out };
}

test("a card's thread: that machine's Ask rows with the card's tag, oldest first, each question with who asked and its answer once done", async () => {
  const answered = askRowOnBox({ qitemId: "item-20261225050500-bbbbbbbbbbbbbbbb", tsCreated: "2026-12-25T05:05:00.000Z", tsUpdated: "2026-12-25T05:06:00.000Z",
    state: "done", resolution: "The retry now waits 2 s. Diff: https://example.com/pr/1", closureReason: "no-follow-on", sourceSession: "omar@external@home1" });
  const r = await readThread({ rows: [askRowOnBox(), answered, askRowOnBox({ qitemId: "item-x", tags: [ASK_TAG] })] });
  assert.equal(r.done, true); assert.equal(r.code, 200);
  assert.match(r.got[0], /^\/api\/queue\/list\?tag=card%3Aitem-20261225050000-0123456789abcdef&tag=studio-ask&limit=30&host=box2$/, "the card first: a Core that reads one tag still reads this card");
  assert.equal(r.body.state, "fresh");
  assert.deepEqual(r.body.lines.map((l) => [l.id, l.q, l.by, l.mine, l.answer]), [
    ["item-20261225050500-bbbbbbbbbbbbbbbb", "What changed, exactly?", "Omar", false, "The retry now waits 2 s. Diff: https://example.com/pr/1"],
    ["item-20261225051000-aaaaaaaaaaaaaaaa", "What changed, exactly?", "Maya", true, null]], "another card's Ask is never shown; the question loses the agent's line");
  assert.equal(r.body.lines[0].answeredAt, "2026-12-25T05:06:00.000Z");
});

test("a card's thread says an unread or older machine plainly, and refuses a card or machine it can't vouch for", async () => {
  assert.equal((await readThread({ status: 503, body: null })).body.state, "unreadable");
  assert.equal((await readThread({ status: 403, body: { error: "read_through_path_not_allowed" } })).body.state, "older");
  assert.equal((await readThread({ url: "/x/thread?card=../y" })).code, 400);
  assert.equal((await readThread({ path: "/box9/thread" })).code, 404);
  assert.equal((await readThread({ method: "POST" })).code, 405, "read only");
  const someone = await readThread({ rows: [askRowOnBox({ tags: [ASK_TAG, "acted-by:visitor@example.com", cardTag(CARD)] })] });
  assert.deepEqual([someone.body.lines[0].by, someone.body.lines[0].mine], ["visitor@example.com", false], "who typed it, never taken for the viewer");
  assert.equal(threadLine({ state: "done", resolution: "  " }, "x").answer, null, "an empty resolution isn't an answer");
});

// The stored sender carries home's host stamp; "You" is the person who typed it, and names never show the stamp.
test("who wrote each line: the viewer's own question is You through home's host stamp; a visitor writing as someone is You only for theirs", async () => {
  const maya = askRowOnBox(), omar = askRowOnBox({ qitemId: "item-o", sourceSession: "omar@external@home1" });
  const visitor = askRowOnBox({ qitemId: "item-v", tags: [ASK_TAG, "acted-by:visitor@example.com", cardTag(CARD)] });
  const asMaya = await readThread({ rows: [maya, omar, visitor] });
  assert.deepEqual(asMaya.body.lines.map((l) => [l.id, l.by, l.mine]).sort(), [["item-20261225051000-aaaaaaaaaaaaaaaa", "Maya", true], ["item-o", "Omar", false], ["item-v", "visitor@example.com", false]].sort());
  // An admitted visitor writes as the viewed person (maya) with their own acted-by: theirs is You, Maya's isn't.
  const asVisitor = await readThread({ rows: [maya, visitor], viewer: { entityId: "maya", admittedEmail: "visitor@example.com", people: PEOPLE } });
  assert.deepEqual(asVisitor.body.lines.map((l) => [l.id, l.mine]).sort(), [["item-20261225051000-aaaaaaaaaaaaaaaa", false], ["item-v", true]].sort());
  assert.equal(threadLine({ sourceSession: "maya@external@home1@x" }, "maya@external").mine, true, "machinetalk's rule: exact, or the actor then @");
  assert.equal(threadLine({ sourceSession: "maya@externalx" }, "maya@external").mine, false);
});

// Core's handoff copies the question to a successor (handedOffFrom), so it's one line with the successor's outcome.
test("a handed-on Ask is one line: the successor's agent, state and answer go on its original; no second copy of the question", async () => {
  const orig = askRowOnBox({ state: "handed-off", closureReason: "handed_off_to" });
  const next = askRowOnBox({ qitemId: "item-next", handedOffFrom: orig.qitemId, sourceSession: "lead@team", destinationSession: "fixer@team",
    tsCreated: "2026-12-25T05:11:00.000Z", tsUpdated: "2026-12-25T05:12:00.000Z", state: "done", resolution: "Fixed in the retry." });
  const r = await readThread({ rows: [next, orig] });
  assert.deepEqual(r.body.lines.map((l) => [l.id, l.by, l.mine, l.to, l.state, l.answer]), [[orig.qitemId, "Maya", true, "fixer@team", "done", "Fixed in the retry."]]);
  assert.equal("prev" in r.body.lines[0] || "acted" in r.body.lines[0], false, "only the line's fields leave");
  assert.equal(r.body.lines[0].passedFrom, "lead@team", "who it was first asked of, so the page can say who passed it to whom");
  // A chain (handed on twice) folds to the first; a successor whose original isn't in the thread stands as its own line.
  const lines = [{ id: "a", q: "Q", prev: null, state: "handed-off" }, { id: "b", q: "Q", prev: "a", state: "handed-off" }, { id: "c", q: "Q", prev: "b", state: "done", answer: "Yes." }, { id: "d", q: "R", prev: "gone" }];
  assert.deepEqual(foldHandoffs(lines).map((l) => [l.id, l.state ?? null, l.answer ?? null]), [["a", "done", "Yes."], ["d", null, null]]);
});

test("an answer is only a done row's resolution, never a pending or failed row's words", () => {
  assert.equal(threadLine({ state: "pending", resolution: "Not yet." }, "x").answer, null);
  assert.equal(threadLine({ state: "failed", resolution: "Gave up." }, "x").answer, null);
  assert.equal(threadLine({ state: "done", resolution: "Yes." }, "x").answer, "Yes.");
});

test("a successor whose original fell outside the rows read is no one's question by name, unless an acted-by came with it", () => {
  const lone = foldHandoffs([{ id: "s", q: "Q", prev: "gone", by: "lead@team", mine: false, acted: false }]);
  assert.deepEqual([lone[0].by, lone[0].mine], [null, false], "never the agent that handed it on, drawn as a person");
  const typed = foldHandoffs([{ id: "s", q: "Q", prev: "gone", by: "v@example.com", mine: true, acted: true }]);
  assert.deepEqual([typed[0].by, typed[0].mine], ["v@example.com", true]);
});

test("who asked reads as people know them: a person's id as their People name, an e-mail as written, never a bare id or an address", async () => {
  const r = await readThread({ rows: [askRowOnBox({ sourceSession: "439f6f043a8fa1eb362574e8@external@home1" }), askRowOnBox({ qitemId: "item-o", sourceSession: "omar@external@home1" }),
    askRowOnBox({ qitemId: "item-h", sourceSession: "human@host@home1" })] });
  assert.deepEqual(r.body.lines.map((l) => l.by).sort(), [null, null, "Omar"].sort(), "an id that isn't in People, or a seat address, is no name (the page says A teammate)");
});
