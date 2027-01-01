// A person's own words typed beside their picks always go with the answer (picking "Change" to write the change must never send the
// pick and drop the words). Core holds a pick OR words per question, so the words answer one question,
// after its pick's label ("Change: <words>"): a one-question card's own, else the one the person names when the card asks. A partial
// answer still goes (the rest stays open). Server: the answer's calls to Core. Page: the Decide press. Invented items, people and daemon.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle as needsRoute } from "../server/places/needs.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import needs, { _dropHolds, ANSWER_WORDS, holdsAnswer, draftKey } from "../web/places/needs/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

// ---- the server: what Core is asked to record ----
const dirs = [];
const ASK = "qitem-20261223040406-aaaaaaaa";
const Q1 = { id: "q1", question: "Post the reply?", options: [{ id: "post", label: "Post" }, { id: "change", label: "Change" }, { id: "heart", label: "Heart only" }] };
const Q2 = { id: "q2", question: "Post the other reply?", options: [{ id: "post", label: "Post" }, { id: "skip", label: "Skip" }] };
const row = (qs, answers = {}) => ({ qitemId: ASK, summary: "Two replies", state: "pending", destinationSession: "maya@external", sourceSession: "desk@team",
  tags: [], tsUpdated: "2026-01-05T04:04:06Z", decisionRevision: "dr1-0", humanIntent: "decision", humanQuestions: qs, humanAnswers: answers });
/** Another machine's Core ("laptop"), read through home's: an answer per question is kept, and the ask closes only once every question has one. */
function fakeCore(r) {
  const laptop = new Map([[ASK, r]]), posts = [];
  let rev = 0;
  const d = async (p) => {
    const u = new URL(p, "http://d"), host = u.searchParams.get("host");
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { readAt: "x", perspective: { basis: "chosen-here" }, items: [], sources: [{ source: "queue", state: "available" }] } };
    if (u.pathname === "/api/queue/attention-aggregate") {
      const items = [...laptop.values()].filter((x) => x.state !== "done").map((x) => { const { decisionRevision: _r, ...rest } = x; return { ...rest, hostId: "laptop" }; });
      return { status: 200, body: { items, hosts: [{ hostId: "local", status: "ok" }, { hostId: "laptop", status: "ok" }] } };
    }
    if (host !== "laptop") return u.pathname === "/api/queue/list" ? { status: 200, body: [] } : { status: 404, body: { error: "qitem_not_found" } };
    if (u.pathname === "/api/queue/list") return { status: 200, body: [] };
    const m = u.pathname.match(/^\/api\/queue\/([^/]+)$/);
    if (m) { const x = laptop.get(decodeURIComponent(m[1])); return x ? { status: 200, body: x } : { status: 404, body: { error: "qitem_not_found" } }; }
    return { status: 404, body: null };
  };
  d.post = async (_p, b) => {
    posts.push(b);
    const x = laptop.get(b.qitemId);
    if (b.verb !== "answer" || !x) return { status: 404, body: { error: "not found" } };
    if (x.state === "done") return { status: 409, body: { error: "qitem_already_terminal" } };
    // Core's per-question answer: an option id, or the person's words (typed) under the named question.
    const answers = { ...x.humanAnswers, [b.questionId]: b.optionId ?? { text: b.decision, placement: "explicit" } };
    const all = x.humanQuestions.every((q) => answers[q.id] != null);
    laptop.set(ASK, { ...x, humanAnswers: answers, decisionRevision: `dr1-${++rev}`, ...(all ? { state: "done", closureReason: "no-follow-on" } : {}) });
    return { status: 200, body: { ok: true } };
  };
  return { d, laptop, posts };
}
const cfgOf = () => { const x = fs.mkdtempSync(path.join(os.tmpdir(), "needs-words-")); dirs.push(x); return { daemon: `http://f-${path.basename(x)}`, dataDir: path.join(x, "data"), daemonId: "d-words", roots: { work: x } }; };
async function call(d, cfg, { method = "GET", p, body }) {
  const r = {};
  await needsRoute({ method, url: `http://x/api/places/needs/${p}`, body }, {}, { path: p.split("?")[0], viewer: { owner: true, entityId: "maya" }, daemon: d, cfg,
    json: (_r, c, b) => { r.code = c; r.body = b; return true; }, readBody: async () => JSON.stringify(body ?? {}) });
  return r;
}
const answerWith = async (f, cfg, body) => {
  const it = (await call(f.d, cfg, { p: "items" })).body.items.find((i) => i.id === ASK);
  return call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, operationId: "op-words-0001", ...body } });
};
const answers = (f) => f.posts.filter((b) => b.verb === "answer").map((b) => (b.optionId ? [b.questionId, b.optionId] : [b.questionId, b.decision]));

test("server: a retry of words beside a pick that already landed is this person's own answer: its reply says where the words went", async () => {
  _resetAgents();
  const f = fakeCore(row([Q1])), cfg = cfgOf();
  // Core keeps each answer's words in the row's answers (what the card's recorded answer reads): an option as its label, words as sent.
  const post = f.d.post;
  f.d.post = async (p, b) => { const r = await post(p, b), x = f.laptop.get(ASK);
    if (r.status === 200) f.laptop.set(ASK, { ...x, answers: [...(x.answers ?? []), { text: b.optionId ? Q1.options.find((o) => o.id === b.optionId)?.label : b.decision, by: b.actorSession, at: "2026-01-05T04:05:00Z" }] });
    return r; };
  const it = (await call(f.d, cfg, { p: "items" })).body.items.find((i) => i.id === ASK);
  const body = { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, operationId: "op-words-0002", choices: { q1: "change" }, text: "Say thanks.", textFor: "q1" };
  assert.equal((await call(f.d, cfg, { method: "POST", p: "answer", body })).body.outcome, "recorded");
  const again = await call(f.d, cfg, { method: "POST", p: "answer", body });   // the first send's reply never came back
  assert.equal(again.body.already?.words, "Change: Say thanks.", "Core recorded the option's label, then the words");
  assert.ok(again.body.sentTo, `the first send's receipt comes back, as for any landed answer: ${JSON.stringify(Object.keys(again.body))}`);
});

test("server: the items read says this Studio sends words with picks (a page served before it never assumes so)", async () => {
  _resetAgents();
  const f = fakeCore(row([Q1, Q2])), cfg = cfgOf();
  assert.equal((await call(f.d, cfg, { p: "items" })).body.wordsWithPicks, true);
});

test("server: a retry, at the revision it was first sent with, of a partial answer that landed is confirmed without another write", async () => {
  _resetAgents();
  const f = fakeCore(row([Q1, Q2])), cfg = cfgOf();
  const it = (await call(f.d, cfg, { p: "items" })).body.items.find((i) => i.id === ASK);
  const body = { viewKey: "maya", id: ASK, machine: "laptop", revision: it.revision, operationId: "op-words-0003", choices: { q1: "change" }, text: "Only weekdays.", textFor: "q1" };
  assert.equal((await call(f.d, cfg, { method: "POST", p: "answer", body })).body.outcome, "partial");
  const sent = f.posts.length;
  // Core moves the row's revision and tsUpdated when an answer lands, so the retry's revision is out of date: only the landed check,
  // ahead of the revision check, can confirm it.
  const x = f.laptop.get(ASK); f.laptop.set(ASK, { ...x, decisionRevision: "dr1-after-part", tsUpdated: "2099-01-01T00:00:00Z" });
  const again = await call(f.d, cfg, { method: "POST", p: "answer", body });   // the first reply was lost: the same body, the same revision
  assert.equal(again.body.ok, true, JSON.stringify(again.body));
  assert.equal(again.body.outcome, "already", "this person's own answer, landed (as at the current revision); the rest still waits");
  assert.equal(again.body.item?.open, true);
  assert.equal(f.posts.length, sent, "nothing is written again");
});

test("server: a later part of an answer isn't sent when its question got an answer in between (another tab): the rest stops, and says so", async () => {
  _resetAgents();
  const f = fakeCore(row([Q1, Q2])), cfg = cfgOf();
  const post = f.d.post;
  f.d.post = async (p, b) => { const r = await post(p, b);
    // Between this request's pick for q2 and its words for q1, someone else answers q1.
    if (b.questionId === "q2") { const x = f.laptop.get(ASK); f.laptop.set(ASK, { ...x, humanAnswers: { ...x.humanAnswers, q1: "post" }, decisionRevision: "dr1-other", state: "done" }); }
    return r; };
  const r = await answerWith(f, cfg, { choices: { q1: "change", q2: "post" }, text: "Only weekdays.", textFor: "q1" });
  assert.equal(r.body.ok, false, JSON.stringify(r.body));
  assert.equal(r.body.partlySent, true);
  assert.deepEqual(answers(f), [["q2", "post"]], "the words never went over the answer someone else gave");
  assert.equal(f.laptop.get(ASK).humanAnswers.q1, "post");
});

test("server: an answer set that's complete but not yet returned to its asker: the person's same answer sends it again, so Core can finish", async () => {
  _resetAgents();
  // Both questions hold this person's answers, and the ask is still open: Core's return to the asker didn't finish.
  const f = fakeCore(row([Q1, Q2], { q1: { text: "Change: Only weekdays.", placement: "explicit" }, q2: "post" })), cfg = cfgOf();
  const r = await answerWith(f, cfg, { choices: { q1: "change", q2: "post" }, text: "Only weekdays.", textFor: "q1" });
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  assert.deepEqual(answers(f), [["q1", "Change: Only weekdays."]], "the same answer, once, so Core returns the set");
});

test("server: picks plus words on two questions: the other pick goes, then the words answer their question after its pick, and the ask closes with both", async () => {
  _resetAgents();
  const f = fakeCore(row([Q1, Q2])), cfg = cfgOf();
  const r = await answerWith(f, cfg, { choices: { q1: "change", q2: "post" }, text: "Say thanks and link the guide.", textFor: "q1" });
  assert.equal(r.body.outcome, "recorded", JSON.stringify(r.body));
  assert.deepEqual(answers(f), [["q2", "post"], ["q1", "Change: Say thanks and link the guide."]], "never the picks alone: the words go, last, completing the set");
  assert.equal(f.laptop.get(ASK).state, "done");
});

test("server: words for a question with nothing picked on it answer it as they are; a pick elsewhere goes too", async () => {
  _resetAgents();
  const f = fakeCore(row([Q1, Q2])), cfg = cfgOf();
  await answerWith(f, cfg, { choices: { q2: "skip" }, text: "Hold this one until Monday.", textFor: "q1" });
  assert.deepEqual(answers(f), [["q2", "skip"], ["q1", "Hold this one until Monday."]]);
});

test("server: a partial answer (one question of two picked, no words) is recorded and the rest stays open", async () => {
  _resetAgents();
  const f = fakeCore(row([Q1, Q2])), cfg = cfgOf();
  const r = await answerWith(f, cfg, { choices: { q1: "post" } });
  assert.deepEqual(answers(f), [["q1", "post"]]);
  assert.equal(r.body.outcome, "partial", JSON.stringify(r.body));
  assert.equal(f.laptop.get(ASK).state, "pending", "Q2 still waits");
});

test("server: words for a question that's answered already: nothing is sent at all, and the words stay", async () => {
  _resetAgents();
  const f = fakeCore(row([Q1, Q2], { q1: "post" })), cfg = cfgOf();
  const r = await answerWith(f, cfg, { choices: { q2: "post" }, text: "More words", textFor: "q1" });
  assert.equal(r.code, 409);
  assert.match(r.body.why, /has an answer already, so nothing was sent\. Your words are still here\./);
  assert.deepEqual(answers(f), [], "not even the other pick");
});

test("server: these very words already on their question (a re-send after an unconfirmed one) are 'already', never 'nothing was sent'; another pick still goes", async () => {
  _resetAgents();
  const f = fakeCore(row([Q1, Q2], { q1: { text: "Change: Say thanks.", placement: "explicit" } })), cfg = cfgOf();
  const r = await answerWith(f, cfg, { choices: { q1: "change" }, text: "Say thanks.", textFor: "q1" });
  assert.equal(r.code, 200, JSON.stringify(r.body)); assert.equal(r.body.outcome, "already");
  assert.deepEqual(answers(f), [], "the words aren't sent twice");
  const g = fakeCore(row([Q1, Q2], { q1: { text: "Change: Say thanks.", placement: "explicit" } })), cfg2 = cfgOf();
  await answerWith(g, cfg2, { choices: { q1: "change", q2: "post" }, text: "Say thanks.", textFor: "q1" });
  assert.deepEqual(answers(g), [["q2", "post"]], "the rest of the answer goes; the words stay as they landed");
  const h = fakeCore(row([Q1, Q2], { q1: { text: "Something else", placement: "explicit" } })), cfg3 = cfgOf();
  assert.equal((await answerWith(h, cfg3, { choices: { q1: "change" }, text: "Say thanks.", textFor: "q1" })).code, 409, "different words there: refused");
});

test("server: words for a question this item doesn't ask, or no words with textFor, are refused before anything goes", async () => {
  _resetAgents();
  const f = fakeCore(row([Q1, Q2])), cfg = cfgOf();
  assert.equal((await answerWith(f, cfg, { choices: { q2: "post" }, text: "x", textFor: "q9" })).code, 400);
  assert.equal((await answerWith(f, cfg, { choices: { q2: "post" }, text: "  ", textFor: "q1" })).code, 400);
  assert.deepEqual(answers(f), []);
});

test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

// ---- the page: the Decide press ----
let saved;
const mem = new Map();
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS, localStorage: globalThis.localStorage };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s };
  mem.clear(); globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k), key: (n) => [...mem.keys()][n] ?? null, get length() { return mem.size; } }; });
afterEach(() => { _dropHolds(); for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const card = (id, qs) => ({ id, title: "Two replies", revision: "dr-1", layer: "current", open: true, assignee: { kind: "you", address: "maya@external" },
  from: { kind: "agent", name: "desk", address: "desk@team" }, ask: { intent: "decision", questions: qs, answers: {} } });
/** The page with a words box holding `typed` (the card's own textarea), its posts counted. */
function page(view, items, typed = "", reply = null) {
  const posts = [], box = { value: typed };
  const ctx = { api: async (/** @type {string} */ _u, /** @type {any} */ o) => (o?.method === "POST" ? (posts.push(o.body), reply ? await reply(o.body) : { ok: true, outcome: "recorded", item: { ...items[0], open: false } })
    : { known: true, viewKey: view, items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true, wordsWithPicks: true }),
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } };
  const e = fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelectorAll: () => [], addEventListener(t, fn) { this.listeners[t] = fn; },
    querySelector: (/** @type {string} */ s) => (s.startsWith("textarea[data-own=") ? box : null) });
  const open = async (/** @type {string} */ id) => { await needs.main(e, { layer: "current", stream: "all", open: id }, ctx, new AbortController().signal); return e; };
  return { posts, open, e, box };
}
const settle = async () => { for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r)); };
const click = (e, dataset) => e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset }) } });
const strip = ({ operationId: _o, revision: _r, viewKey: _v, id: _i, decision: _d, ...rest }) => rest;

test("page: one question, a pick and words: Decide sends both (the words answer that question, after its pick)", async () => {
  const id = "qitem-words-one", s = page("v-one", [card(id, [Q1])], "  Say thanks and link the guide.  ");
  const e = await s.open(id);
  await click(e, { opt: id, q: "q1", o: "change" });
  await click(e, { decide: id }); await settle();
  assert.equal(s.posts.length, 1);
  assert.deepEqual(strip(s.posts[0]), { choices: { q1: "change" }, text: "Say thanks and link the guide.", textFor: "q1" });
  assert.match(e.innerHTML, /Change\. Your answer: “Say thanks and link the guide\.”/, "the receipt names both");
});

test("page: two questions, picks and words: nothing goes until the person says which question the words are for; then both", async () => {
  const id = "qitem-words-two", s = page("v-two", [card(id, [Q1, Q2])], "Say thanks and link the guide.");
  const e = await s.open(id);
  await click(e, { opt: id, q: "q1", o: "change" }); await click(e, { opt: id, q: "q2", o: "post" });
  await click(e, { decide: id }); await settle();
  assert.equal(s.posts.length, 0, "never the picks alone");
  assert.ok(e.innerHTML.includes(ANSWER_WORDS.wordsFor), "the card asks, in words");
  assert.match(e.innerHTML, /data-decide="qitem-words-two" data-wq="q1">Post the reply\?<\/button>/);
  assert.match(e.innerHTML, /data-decide="qitem-words-two" data-wq="q2">Post the other reply\?<\/button>/);
  await click(e, { decide: id, wq: "q1" }); await settle();
  assert.equal(s.posts.length, 1);
  assert.deepEqual(strip(s.posts[0]), { choices: { q1: "change", q2: "post" }, text: "Say thanks and link the guide.", textFor: "q1" });
});

test("page: a partial pick (one of two, no words) sends only that pick; words alone still answer the whole card", async () => {
  const id = "qitem-words-part", s = page("v-part", [card(id, [Q1, Q2])]);
  const e = await s.open(id);
  await click(e, { opt: id, q: "q1", o: "post" });
  await click(e, { decide: id }); await settle();
  assert.deepEqual(strip(s.posts[0]), { choices: { q1: "post" } }, "Q2 isn't forced");
  const id2 = "qitem-words-only", w = page("v-only", [card(id2, [Q1, Q2])], "Neither; ask me tomorrow.");
  const e2 = await w.open(id2);
  await click(e2, { decide: id2 }); await settle();
  assert.deepEqual(strip(w.posts[0]), { text: "Neither; ask me tomorrow." });
});

test("page: after a partial answer that carried the words, they leave the box and the draft; the answered question isn't offered again; the next Decide is the rest only", async () => {
  const id = "qitem-words-partial", it = card(id, [Q1, Q2]);
  const s = page("v-partial", [it], "Say thanks.", async () => ({ ok: true, outcome: "partial", item: { ...it, ask: { ...it.ask, answers: { q1: { text: "Change: Say thanks." } } } } }));
  const e = await s.open(id);
  await click(e, { opt: id, q: "q1", o: "change" });
  await click(e, { decide: id }); await settle();
  assert.match(e.innerHTML, /data-wq="q1"/); assert.match(e.innerHTML, /data-wq="q2"/);
  await click(e, { decide: id, wq: "q1" }); await settle();
  assert.deepEqual(strip(s.posts[0]), { choices: { q1: "change" }, text: "Say thanks.", textFor: "q1" });
  assert.equal(JSON.parse(mem.get(draftKey(it)) ?? "{}").text ?? "", "", "the draft keeps no words");
  // The box redraws empty (its value is the page's own words); the person picks Q2 and decides: the pick alone.
  s.box.value = "";
  await click(e, { opt: id, q: "q2", o: "post" });
  await click(e, { decide: id }); await settle();
  assert.deepEqual(strip(s.posts[1]), { choices: { q2: "post" } }, "never the Q1 words again, nor Q1's pick");
  // New words with a pick: only Q2 is open, so they're Q2's, with no question asked.
  // Q2's pick is still pressed (pressing it again would clear it).
  s.box.value = "Post it at noon.";
  await click(e, { decide: id }); await settle();
  assert.deepEqual(strip(s.posts[2]), { choices: { q2: "post" }, text: "Post it at noon.", textFor: "q2" });
});

test("page: pressing the picked option again clears it, in the card and its draft; Decide then sends the words alone", async () => {
  const id = "qitem-words-unpick", it = card(id, [Q1, Q2]), s = page("v-unpick", [it]);
  const e = await s.open(id);
  const pressed = (q, o) => e.innerHTML.match(new RegExp(`data-q="${q}" data-o="${o}" aria-pressed="(\\w+)"`))?.[1];
  await click(e, { opt: id, q: "q1", o: "change" }); await click(e, { opt: id, q: "q2", o: "post" });
  await click(e, { opt: id, q: "q1", o: "change" });
  assert.equal(pressed("q1", "change"), "false");
  assert.equal(pressed("q2", "post"), "true", "the other question keeps its pick");
  assert.deepEqual(JSON.parse(mem.get(draftKey(it)) ?? "{}").choices, { q2: "post" }, "a reload doesn't bring it back");
  await click(e, { opt: id, q: "q2", o: "post" });
  assert.equal(mem.get(draftKey(it)), undefined, "nothing picked, nothing typed: no draft");
  s.box.value = "Neither; ask me tomorrow.";
  await click(e, { decide: id }); await settle();
  assert.deepEqual(strip(s.posts[0]), { text: "Neither; ask me tomorrow." });
});

test("page: clearing the last pick drops the question of which question the words are for", async () => {
  const id = "qitem-words-unask", s = page("v-unask", [card(id, [Q1, Q2])], "Say thanks.");
  const e = await s.open(id);
  await click(e, { opt: id, q: "q1", o: "change" });
  await click(e, { decide: id }); await settle();
  assert.ok(e.innerHTML.includes(ANSWER_WORDS.wordsFor));
  await click(e, { opt: id, q: "q1", o: "change" });
  assert.ok(!e.innerHTML.includes(ANSWER_WORDS.wordsFor), "the words answer the whole card now");
  assert.equal(s.posts.length, 0);
});

test("page: one Decide per card in flight: a second press on another question's button sends nothing", async () => {
  const id = "qitem-words-inflight", it = card(id, [Q1, Q2]);
  let release; const gate = new Promise((r) => { release = r; });
  const s = page("v-inflight", [it], "Say thanks.", async () => { await gate; return { ok: true, outcome: "recorded", item: { ...it, open: false } }; });
  const e = await s.open(id);
  await click(e, { opt: id, q: "q1", o: "change" }); await click(e, { decide: id }); await settle();
  const first = click(e, { decide: id, wq: "q1" }); await settle();
  const second = click(e, { decide: id, wq: "q2" }); await settle();
  release(); await first; await second; await settle();
  assert.equal(s.posts.length, 1, "one send");
});

test("holdsAnswer: picks with words landed only when the words' question holds these very words (after the pick's label)", () => {
  const item = (a) => ({ ask: { questions: [Q1, Q2], answers: a } });
  const body = { choices: { q1: "change", q2: "post" }, text: "Say thanks.", textFor: "q1" };
  assert.equal(holdsAnswer(item({ q1: { text: "Change: Say thanks." }, q2: "post" }), body), true);
  assert.equal(holdsAnswer(item({ q1: { text: "Someone else's words" }, q2: "post" }), body), false, "another answer there isn't this one");
  assert.equal(holdsAnswer(item({ q1: "heart", q2: "post" }), body), false);
  assert.equal(holdsAnswer(item({ q1: { text: "Change: Say thanks." } }), body), false, "the other pick too");
});
