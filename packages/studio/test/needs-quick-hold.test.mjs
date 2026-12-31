// A on an open Needs you card holds its answer 5 s with Undo before it sends ("Answering in 5 s · Undo"): Core can't reopen an answered ask.
// The send is the one A made before: the option the person chose, else the recommendation, the same body. Undo sends nothing and puts the
// card back as it was. The hold lives outside the page, so moving within Studio (a new main(), the old signal aborted: another card, the
// list) never drops it; only Undo does. A permission pick and the full form's Decide still send at once. The page's own key and click
// handlers on fake timers; the answer is counted at the page's api.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs, { answerTiming, ANSWER_WORDS, MORE_WORDS, _dropHolds } from "../web/places/needs/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { _dropHolds(); for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const q1 = { id: "q1", question: "Ship it?", options: [{ id: "yes", label: "Ship it", recommended: true }, { id: "no", label: "Not yet" }] };
// Each test its own item and view: the page keeps a view's answers for the session.
const decision = (id) => ({ id, title: "Ship the release?", revision: "dr-1", layer: "current", open: true, assignee: { kind: "you", address: "maya@external" },
  from: { kind: "agent", name: "dev-build", address: "dev-build@team" }, reference: { ref: "GEN-0042" }, ask: { intent: "decision", questions: [q1], answers: {} } });
const q2 = { id: "q2", question: "Tell the beta list?", options: [{ id: "tell", label: "Tell them", recommended: true }, { id: "quiet", label: "Not yet" }] };
const twoQuestions = (id) => ({ ...decision(id), ask: { intent: "decision", questions: [q1, q2], answers: {} } });
const prompt = (id) => ({ ...decision(id), title: null, askedIn: "conversation", permission: { lead: "dev-build asks to run:", command: "npm test" },
  ask: { intent: "decision", questions: [{ id: "q1", question: "Allow?", options: [{ id: "allow", label: "Allow once", recommended: true }, { id: "deny", label: "Deny" }] }], answers: {} } });
const el = () => fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, querySelectorAll: () => [], addEventListener(t, fn) { this.listeners[t] = fn; } });
/** A Studio page source: its ctx (counting posts) and main() on a route, each call a new page (its own signal), as a navigation is. */
/** read: fields the items read adds (an older server's lacks wordsWithPicks); post: the answer's reply, when it isn't at once. */
function studio(view, items, { read = {}, post = /** @type {any} */ (null) } = {}) {
  const posts = [];
  const closed = { ...items[0], open: false, ask: { ...items[0].ask, recorded: { text: "Ship it", by: { kind: "you" } } } };
  const ctx = { api: async (/** @type {string} */ u, /** @type {any} */ o) => (o?.method === "POST" ? (posts.push(o.body), post ? await post(o.body) : { ok: true, outcome: "recorded", item: closed })
    : u.startsWith("/api/places/decisions/names") && read.names ? read.names
    : { known: true, viewKey: view, items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true, wordsWithPicks: true, ...read }),
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } };
  let ac = null;
  const open = async (/** @type {any} */ route, e = el()) => { ac?.abort(); ac = new AbortController(); await needs.main(e, { layer: "current", stream: "all", ...route }, ctx, ac.signal); return e; };
  return { posts, open };
}
const settle = async () => { for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r)); };
const headOf = (/** @type {string} */ id) => { const h = { getAttribute: (/** @type {string} */ k) => (k === "data-open" ? id : null), closest: (/** @type {string} */ s) => (s === ".hd[data-open]" ? h : null) }; return h; };
const pressA = (e, id) => e.listeners.keydown({ key: "a", target: headOf(id), preventDefault() {} });
const click = (e, dataset) => e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset }) } });
const heldRow = (id) => new RegExp(`<div class="nd-quick" data-held="${id}"><span role="status" data-answering="${id}">Answering in 5 s ·</span> <button class="or-link" type="button" data-undo="${id}">Undo</button></div>`);
const fake = (t) => t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });

test("the words, and the production hold", () => {
  assert.equal(`${ANSWER_WORDS.answering(5)} ${ANSWER_WORDS.undo}`, "Answering in 5 s · Undo");
  assert.equal(answerTiming.undoMs, 5000);
});

test("A on an open card: held at once with Undo; nothing at 4999 ms; one send at 5000 ms, the same body; then answered", async (t) => {
  fake(t);
  const id = "qitem-hold-a", s = studio("v-a", [decision(id)]);
  const e = await s.open({ open: id });
  pressA(e, id); await settle();
  assert.match(e.innerHTML, heldRow(id));
  t.mock.timers.tick(4999); await settle();
  assert.equal(s.posts.length, 0, "nothing before 5 s");
  t.mock.timers.tick(1); await settle();
  assert.equal(s.posts.length, 1, "one send");
  const { operationId, ...rest } = s.posts[0];
  assert.match(String(operationId), /\S/);
  assert.deepEqual(rest, { id, revision: "dr-1", viewKey: "v-a", choices: { q1: "yes" }, decision: { kind: "one-time" } }, "A's send as before: the recommendation, one time");
  assert.match(e.innerHTML, /chip ok">Answered<\/span><span class="sub" style="display:inline">just now/);
  t.mock.timers.tick(30_000); await settle();
  assert.equal(s.posts.length, 1, "never a second send");
});

// A answers only a one-question card with a recommendation (recOf), and every such card that can be answered here presses (onePressOf): its
// A is the recommended option's press, tested below ("A on a one-press card presses the recommended option").

test("Undo: nothing is sent, and the card is as it was", async (t) => {
  fake(t);
  const id = "qitem-hold-undo", s = studio("v-undo", [decision(id)]);
  const e = await s.open({ open: id });
  const before = e.innerHTML;
  pressA(e, id); await settle();
  t.mock.timers.tick(3000); await settle();
  await click(e, { undo: id }); await settle();
  assert.equal(e.innerHTML, before, "the card as it was");
  t.mock.timers.tick(30_000); await settle();
  assert.equal(s.posts.length, 0, "nothing sent");
});

test("a navigation (a new main(), the old signal aborted) keeps the hold: its card says so, and exactly one send at 5 s", async (t) => {
  fake(t);
  const id = "qitem-hold-nav", other = "qitem-hold-next", s = studio("v-nav", [decision(id), decision(other)]);
  const e = await s.open({ open: id });
  pressA(e, id); await settle();
  t.mock.timers.tick(1000); await settle();
  // Triage: the next card opens (the shell's render aborts the first page's signal and calls main() again).
  const e2 = await s.open({ open: other });
  assert.match(e2.innerHTML, new RegExp(`data-held="${id}"><span role="status" data-answering="${id}">Answering in 4 s ·`), "the held card says so on the new page");
  t.mock.timers.tick(3999); await settle();
  assert.equal(s.posts.length, 0);
  t.mock.timers.tick(1); await settle();
  assert.equal(s.posts.length, 1, "exactly one send");
  assert.equal(s.posts[0].id, id);
  assert.match(e2.innerHTML, /chip ok">Answered<\/span><span class="sub" style="display:inline">just now/, "the page now showing draws it answered");
  t.mock.timers.tick(30_000); await settle();
  assert.equal(s.posts.length, 1);
});

test("Undo on the page after a navigation cancels it too", async (t) => {
  fake(t);
  const id = "qitem-hold-nav-undo", s = studio("v-nav-undo", [decision(id)]);
  const e = await s.open({ open: id });
  pressA(e, id); await settle();
  const e2 = await s.open({});
  await click(e2, { undo: id }); await settle();
  assert.doesNotMatch(e2.innerHTML, /data-held=/);
  t.mock.timers.tick(30_000); await settle();
  assert.equal(s.posts.length, 0);
});

test("unchanged: a permission pick and the full form's Decide send at once", async (t) => {
  fake(t);
  const pid = "qitem-hold-prompt", p = studio("v-prompt", [prompt(pid)]);
  const pe = await p.open({ open: pid });
  const picked = click(pe, { opt: pid, q: "q1", o: "allow" }); await settle();
  assert.equal(p.posts.length, 1, "the pick sent with no hold");
  await picked;
  assert.doesNotMatch(pe.innerHTML, /Answering in/);
  const id = "qitem-hold-decide", d = studio("v-decide", [decision(id)]);
  const e = await d.open({ open: id });
  await click(e, { opt: id, q: "q1", o: "no" });
  const decided = click(e, { decide: id }); await settle(); await decided;
  assert.equal(d.posts.length, 1, "Decide sends at once");
  assert.deepEqual(d.posts[0].choices, { q1: "no" });
});

// An open card with one question answers in one press. The press holds its answer with Undo, as A does; Undo sends
// nothing and lets go of the pressed option; a second press while one is held does nothing; once it sends, it's that option, once.
test("one press: an option on the open card is the answer, held with Undo; Undo sends nothing; the press again sends it once", async (t) => {
  fake(t);
  const id = "qitem-one-press", d = studio("v-one-press", [decision(id)]);
  const e = await d.open({ open: id });
  assert.match(e.innerHTML, /class="btn pri nd-pressb" type="button" data-press="qitem-one-press" data-q="q1" data-o="yes"/, "the recommended option first, filled, as a press");
  assert.doesNotMatch(e.innerHTML, /class="btn pri" type="button" data-decide=/, "no Decide in the main row");
  assert.match(e.innerHTML, /data-more-fold="qitem-one-press" aria-expanded="false">More ways to answer</, "the rest folded");
  assert.match(e.innerHTML, /data-more-in="qitem-one-press" hidden/, "and shut");
  await click(e, { press: id, q: "q1", o: "no" }); await settle();
  assert.match(e.innerHTML, heldRow(id));
  assert.match(e.innerHTML, /data-o="no" aria-pressed="true"/, "the pressed option shows while it's held");
  await click(e, { press: id, q: "q1", o: "yes" }); await settle();
  await click(e, { undo: id }); await settle();
  t.mock.timers.tick(30_000); await settle();
  assert.equal(d.posts.length, 0, "Undo: nothing sent, and the second press while held did nothing");
  assert.doesNotMatch(e.innerHTML, /aria-pressed="true"/, "Undo lets go of the pressed option");
  await click(e, { press: id, q: "q1", o: "yes" }); await settle();
  t.mock.timers.tick(5000); await settle();
  assert.deepEqual(d.posts.map((b) => b.choices), [{ q1: "yes" }], "that option, once");
  assert.equal(d.posts[0].decision?.kind ?? "one-time", "one-time", "the fold was shut: never a standing decision saved unseen");
});

test("which open cards answer in one press: one question with options; never two questions, words only, or a permission prompt", async (t) => {
  fake(t);
  for (const [it, presses, why] of [[decision("qitem-r1"), true, "one question with options"], [twoQuestions("qitem-r2"), false, "two questions keep the form"],
    [{ ...decision("qitem-r3"), ask: { intent: "decision", questions: [{ id: "q1", question: "Why?", options: [] }], answers: {} } }, false, "words only"],
    [prompt("qitem-r4"), false, "a permission prompt answers on its pick already"]]) {
    const e = await studio(`v-${it.id}`, [it]).open({ open: it.id });
    assert.equal(/data-press=/.test(e.innerHTML), presses, why);
  }
});

// A shut "More ways to answer" with words in it: a press keeps them and the card says so, by the row and on the hold line; A sends the same
// as a press of the recommended option.
const WORDS = "Only on weekdays";
const withWords = () => fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelectorAll: () => [], addEventListener(t, fn) { this.listeners[t] = fn; },
  querySelector: (/** @type {string} */ s) => (s.startsWith("textarea[data-own=") ? { value: WORDS, focus() {} } : null) });
const shutWithWords = async (s, id) => { const e = await s.open({ open: id }, withWords()); await click(e, { moreFold: id }); await settle(); return e; };   // words in it open it; one press of its link shuts it

test("a shut fold with words: the row says what goes with a press, the hold line says it again, and the words go", async (t) => {
  fake(t);
  const id = "qitem-fold-words", s = studio("v-fold-words", [decision(id)]);
  const e = await shutWithWords(s, id);
  assert.match(e.innerHTML, /data-more-in="qitem-fold-words" hidden/, "the fold is shut");
  assert.match(e.innerHTML, new RegExp(`data-fold-holds="${id}">${MORE_WORDS.words}</p>`), "by the row: what goes with a press");
  await click(e, { press: id, q: "q1", o: "no" }); await settle();
  assert.match(e.innerHTML, new RegExp(`data-held-with>· ${MORE_WORDS.words}\\.</span>`), "and on the hold line");
  t.mock.timers.tick(5000); await settle();
  assert.deepEqual({ choices: s.posts[0].choices, text: s.posts[0].text, textFor: s.posts[0].textFor }, { choices: { q1: "no" }, text: WORDS, textFor: "q1" });
});

test("A on a one-press card sends what a press of the recommended option sends, words and all", async (t) => {
  fake(t);
  const a = studio("v-a-same", [decision("qitem-a-same")]), p = studio("v-p-same", [decision("qitem-p-same")]);
  const ea = await shutWithWords(a, "qitem-a-same"), ep = await shutWithWords(p, "qitem-p-same");
  pressA(ea, "qitem-a-same"); await click(ep, { press: "qitem-p-same", q: "q1", o: "yes" }); await settle();
  assert.match(ea.innerHTML, /data-held-with>/, "A's hold line says what goes too");
  t.mock.timers.tick(5000); await settle();
  const strip = (b) => ({ ...b, id: undefined, operationId: undefined, view: undefined, revision: undefined, viewKey: undefined });
  assert.equal(a.posts.length, 1); assert.deepEqual(strip(a.posts[0]), strip(p.posts[0]));
  assert.equal(a.posts[0].text, WORDS);
});

test("A on a one-press card presses the recommended option, never a restored pick the card doesn't show", async (t) => {
  fake(t);
  const id = "qitem-a-rec", s = studio("v-a-rec", [decision(id)]);
  const e = await s.open({ open: id });
  await click(e, { opt: id, q: "q1", o: "no" });   // as a draft's choice from the full form comes back: kept, never drawn here
  pressA(e, id); await settle();
  t.mock.timers.tick(5000); await settle();
  assert.deepEqual(s.posts.map((b) => b.choices), [{ q1: "yes" }]);
});

test("while a press is held, More ways to answer is locked: what the hold line says is what goes", async (t) => {
  fake(t);
  const id = "qitem-fold-locked", s = studio("v-fold-locked", [decision(id)]);
  const e = await s.open({ open: id });
  assert.doesNotMatch(e.innerHTML, /data-more-in="qitem-fold-locked"[^>]*inert/, "open to change before a press");
  await click(e, { press: id, q: "q1", o: "no" }); await settle();
  assert.match(e.innerHTML, /data-more-in="qitem-fold-locked"[^>]*inert/, "locked while held");
  await click(e, { undo: id }); await settle();
  assert.doesNotMatch(e.innerHTML, /data-more-in="qitem-fold-locked"[^>]*inert/, "and open again after Undo");
});

test("when the hold ends and the answer is on its way, the hold line says Sending… with no Undo, and the card's answers stay locked until it settles", async (t) => {
  fake(t);
  let land = (/** @type {any} */ _v) => {};
  const id = "qitem-sending", s = studio("v-sending", [decision(id)], { post: () => new Promise((r) => { land = r; }) });
  const e = await s.open({ open: id });
  await click(e, { press: id, q: "q1", o: "yes" }); await settle();
  t.mock.timers.tick(5000); await settle();
  assert.equal(s.posts.length, 1, "it went");
  assert.doesNotMatch(e.innerHTML, /data-undo=/, "no Undo once it's sending: there's nothing left to take back here");
  assert.match(e.innerHTML, new RegExp(`data-sending="${id}"><span role="status">${ANSWER_WORDS.sending}</span>`));
  assert.match(e.innerHTML, /data-press="qitem-sending"[^>]*disabled/, "the answers are locked");
  assert.match(e.innerHTML, /data-more-in="qitem-sending"[^>]*inert/, "and so is the fold");
  land({ ok: true, outcome: "recorded", item: { ...decision(id), open: false, ask: { ...decision(id).ask, recorded: { text: "Ship it", by: { kind: "you" } } } } }); await settle();
  assert.doesNotMatch(e.innerHTML, /data-sending=/, "gone once the answer settles");
});

test("an answer still sending when the person leaves and comes back: a press on the new page starts nothing, and the card stays locked", async (t) => {
  fake(t);
  let land = (/** @type {any} */ _v) => {};
  const id = "qitem-sending-back", s = studio("v-sending-back", [decision(id)], { post: () => new Promise((r) => { land = r; }) });
  const e = await s.open({ open: id });
  await click(e, { press: id, q: "q1", o: "yes" }); await settle();
  t.mock.timers.tick(5000); await settle();
  assert.equal(s.posts.length, 1, "it went");
  const back = await s.open({ open: id });   // a new page: its own deciding set; the send is still on its way
  await click(back, { press: id, q: "q1", o: "no" }); pressA(back, id); await settle();
  assert.doesNotMatch(back.innerHTML, /data-undo=/, "no second hold behind the first send");
  t.mock.timers.tick(5000); await settle();
  assert.equal(s.posts.length, 1, "never a second answer while the first is on its way");
  assert.match(back.innerHTML, /data-press="qitem-sending-back"[^>]*disabled/, "still locked");
  land({ ok: true, outcome: "recorded", item: { ...decision(id), open: false, ask: { ...decision(id).ask, recorded: { text: "Ship it", by: { kind: "you" } } } } }); await settle();
});

test("a pick with words that an older server took alone (a rollback after the page read): the answer stands, and the words stay on its receipt to copy", async (t) => {
  fake(t);
  const id = "qitem-words-dropped";
  // The older server sends the pick by itself: Core holds the bare option for q1, and the item closes.
  const pickOnly = { ok: true, outcome: "recorded", item: { ...decision(id), open: false, ask: { ...decision(id).ask, answers: { q1: "no" }, recorded: { text: "Not yet", by: { kind: "you" } } } } };
  const s = studio("v-words-dropped", [decision(id)], { post: async () => pickOnly });
  const e = await shutWithWords(s, id);
  await click(e, { press: id, q: "q1", o: "no" }); await settle();
  t.mock.timers.tick(5000); await settle();
  assert.equal(s.posts[0].text, WORDS, "the page did send them");
  assert.ok(e.innerHTML.includes(ANSWER_WORDS.wordsDropped), "said plainly");
  assert.ok(e.innerHTML.includes(`<blockquote class="nd-unsent">${WORDS}</blockquote>`), "the words, kept");
  // With the words recorded (a current server), no such line.
  const kept = { ok: true, outcome: "recorded", item: { ...decision("qitem-words-kept"), open: false, ask: { ...decision("qitem-words-kept").ask, answers: { q1: { kind: "typed-reply", text: `Not yet: ${WORDS}` } } } } };
  const s2 = studio("v-words-kept", [decision("qitem-words-kept")], { post: async () => kept });
  const e2 = await shutWithWords(s2, "qitem-words-kept");
  await click(e2, { press: "qitem-words-kept", q: "q1", o: "no" }); await settle();
  t.mock.timers.tick(5000); await settle();
  assert.ok(!e2.innerHTML.includes(ANSWER_WORDS.wordsDropped));
});

test("a page whose server doesn't say it sends words with picks (an older one, after a rollback): a press with words sends nothing, and says why", async (t) => {
  fake(t);
  const id = "qitem-old-server", s = studio("v-old-server", [decision(id)], { read: { wordsWithPicks: undefined } });
  const e = await shutWithWords(s, id);
  await click(e, { press: id, q: "q1", o: "yes" }); await settle();
  t.mock.timers.tick(5000); await settle();
  assert.equal(s.posts.length, 0, "never the pick alone, with the words left behind");
  assert.ok(e.innerHTML.includes(ANSWER_WORDS.reloadForWords), "the card says to reload");
});

test("a press from an open fold whose Standing can't be saved (no reach to name) never says agents follow it from now on", async (t) => {
  fake(t);
  const standing = (id) => ({ ...decision(id), project: "importer", ask: { ...decision(id).ask, proposal: { title: "Ship on weekdays", kind: "standing" } } });
  // The names can't be read: Decide saves it one-time (no reach), so the hold line can't promise more.
  const id = "qitem-standing-noreach", s = studio("v-standing-noreach", [standing(id)]);
  const e = await s.open({ open: id });
  await click(e, { moreFold: id }); await settle();
  assert.match(e.innerHTML, new RegExp(`data-more-in="${id}"(?! hidden)`), "the fold is open");
  await click(e, { press: id, q: "q1", o: "yes" }); await settle();
  assert.match(e.innerHTML, /data-answering=/, "held");
  const heldWith = (/** @type {string} */ h) => /data-held-with>([^<]*)</.exec(h)?.[1] ?? "";
  assert.ok(!heldWith(e.innerHTML).includes(MORE_WORDS.standing), `no promise the save won't keep: ${heldWith(e.innerHTML)}`);
  t.mock.timers.tick(5000); await settle();
  // With the names read and a reach to show, the same press says it.
  const names = { ok: true, names: { project: "importer", mission: "m1" }, reaches: ["mission", "project"], reach: "mission" };
  const id2 = "qitem-standing-reach", s2 = studio("v-standing-reach", [standing(id2)], { read: { names } });
  const e2 = await s2.open({ open: id2 });
  await click(e2, { moreFold: id2 }); await settle();
  await s2.open({ open: id2 }, e2);
  await click(e2, { press: id2, q: "q1", o: "yes" }); await settle();
  assert.ok(heldWith(e2.innerHTML).includes(MORE_WORDS.standing), `a Standing answer that will be saved Standing says so: ${heldWith(e2.innerHTML)}`);
  t.mock.timers.tick(5000); await settle();
  assert.deepEqual(s2.posts[0]?.decision, { title: "Ship on weekdays", kind: "standing", reach: "mission" }, "and it's sent Standing, with the reach shown");
});

test("a held press sends the Standing setting its hold line showed: names that arrive during the hold don't turn it Standing", async (t) => {
  fake(t);
  const standing = (id) => ({ ...decision(id), project: "importer", ask: { ...decision(id).ask, proposal: { title: "Ship on weekdays", kind: "standing" } } });
  let arrive = (/** @type {any} */ _v) => {};
  const late = new Promise((r) => { arrive = r; });
  const id = "qitem-standing-late", s = studio("v-standing-late", [standing(id)], { read: { names: late } });
  const e = await s.open({ open: id });
  await click(e, { moreFold: id }); await settle();
  await click(e, { press: id, q: "q1", o: "yes" }); await settle();
  const heldWith = (/** @type {string} */ h) => /data-held-with>([^<]*)</.exec(h)?.[1] ?? "";
  assert.ok(!heldWith(e.innerHTML).includes(MORE_WORDS.standing), "the names aren't read yet: no Standing on the hold line");
  // The names land while the answer is held.
  arrive({ ok: true, names: { project: "importer", mission: "m1" }, reaches: ["mission", "project"], reach: "mission" }); await settle();
  t.mock.timers.tick(5000); await settle();
  assert.equal(s.posts.length, 1);
  assert.ok(!(s.posts[0].decision?.kind === "standing" && s.posts[0].decision?.reach), `sent as the hold line said, never Standing with a reach: ${JSON.stringify(s.posts[0].decision)}`);
});

test("an unconfirmed held press is sent again with the decision it first sent: names that arrive after it don't turn the automatic check or Check Standing", async (t) => {
  fake(t);
  const standing = (id) => ({ ...decision(id), project: "importer", ask: { ...decision(id).ask, proposal: { title: "Ship on weekdays", kind: "standing" } } });
  let arrive = (/** @type {any} */ _v) => {};
  const late = new Promise((r) => { arrive = r; });
  // Every write comes back without the item: unconfirmed, then not confirmed by the automatic check either, so Check is offered.
  const id = "qitem-standing-unconfirmed", s = studio("v-standing-unconfirmed", [standing(id)], { read: { names: late }, post: async () => ({ ok: true }) });
  const e = await s.open({ open: id });
  await click(e, { moreFold: id }); await settle();
  await click(e, { press: id, q: "q1", o: "yes" }); await settle();
  t.mock.timers.tick(5000); await settle();
  assert.equal(s.posts.length, 1, "the held press sent once");
  const first = s.posts[0].decision;
  assert.ok(!(first?.kind === "standing" && first?.reach), `the first write isn't Standing with a reach: ${JSON.stringify(first)}`);
  // The names land after the first write, before it's confirmed.
  arrive({ ok: true, names: { project: "importer", mission: "m1" }, reaches: ["mission", "project"], reach: "mission" }); await settle();
  t.mock.timers.tick(answerTiming.recheckMs); await settle();
  assert.equal(s.posts.length, 2, "the automatic check sent it again");
  assert.deepEqual(s.posts[1].decision, first, "the automatic check sends the decision the first write sent");
  await click(e, { check: id }); await settle();
  assert.equal(s.posts.length, 3, "Check sent it again");
  assert.deepEqual(s.posts[2].decision, first, "Check sends the decision the first write sent");
});

test("a context repair card keeps its options and Decide: no one-press row, no More ways to answer, no own words, no Decline", async (t) => {
  fake(t);
  const repairAsk = { id: "repair", question: "Apply it?", options: [{ id: "accept", label: "Accept and apply it", recommended: true }, { id: "not-now", label: "Not now" }] };
  const it = { ...decision("qitem-repair-card"), title: "Fix a dead link in what dev-build is told?", from: { kind: "agent", name: "daemon", address: "daemon@kernel" },
    contextRepair: "0123456789abcdef", ask: { intent: "decision", questions: [repairAsk], answers: {} } };
  const e = await studio("v-repair-card", [it]).open({ open: it.id });
  assert.ok(!/data-press=/.test(e.innerHTML), "no one-press row");
  assert.ok(!/data-more-fold=/.test(e.innerHTML), "no More ways to answer");
  assert.ok(!/data-own=/.test(e.innerHTML), "no own words");
  assert.ok(!/data-more="qitem-repair-card"|data-withdraw=/.test(e.innerHTML), "no Decline");
  assert.match(e.innerHTML, /data-decide="qitem-repair-card"/, "Decide answers it");
  assert.match(e.innerHTML, /Accept and apply it/, "with its options");
});

test("a card of one step is ticked as a step, never pressed: no one-press row and no More ways to answer", async (t) => {
  fake(t);
  const step = { id: "s1", question: "Rotate the backup key", options: [{ id: "done", label: "Done", recommended: true }, { id: "later", label: "Not yet" }] };
  const it = { ...decision("qitem-one-step"), ask: { intent: "decision", questions: [step], answers: {} } };
  const e = await studio("v-one-step", [it]).open({ open: it.id });
  assert.ok(!/data-press=/.test(e.innerHTML), "no one-press row");
  assert.ok(!/data-more-fold=/.test(e.innerHTML), "no More ways to answer");
  assert.match(e.innerHTML, /data-step="qitem-one-step" data-q="s1"/, "its step's own Done");
});

test("Already done on a one-press card: offered beside the presses, it locks them while it's held, and it sends no decision", async (t) => {
  fake(t);
  const it = { ...decision("qitem-press-already"), ask: { ...decision("qitem-press-already").ask, proposal: { title: "Ship on weekdays", kind: "standing" } } };
  const s = studio("v-press-already", [it]);
  const e = await s.open({ open: it.id });
  assert.match(e.innerHTML, /data-press="qitem-press-already"/, "a one-press card");
  assert.match(e.innerHTML, /data-already="qitem-press-already"/, "with Already done");
  await click(e, { already: it.id }); await settle();
  assert.match(e.innerHTML, /data-answering="qitem-press-already"/, "held with Undo");
  const presses = e.innerHTML.match(/<button[^>]*data-press="qitem-press-already"[^>]*>/g) ?? [];
  assert.ok(presses.length === 2 && presses.every((b) => / disabled/.test(b)), `the presses are locked while it's held: ${presses.join(" ")}`);
  t.mock.timers.tick(5000); await settle();
  assert.equal(s.posts.length, 1);
  assert.equal(s.posts[0].already, true);
  assert.equal(s.posts[0].decision, undefined, `no decision goes with it: ${JSON.stringify(s.posts[0].decision)}`);
});
