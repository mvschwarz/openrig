// Steps inside one card: an ask whose questions each carry an option with id "done" is a card of steps. Each step is one line
// the person ticks Done on its own; the card stays, partly done ("1 of 3 done"), until every step is ticked, or Already done settles the
// rest. A tick holds 5 s with Undo, as every quick answer does, and two steps can be held at once; then it answers that one question
// ("done") and nothing else. A question without a "done" option keeps its options and Decide. The page's own handlers on fake timers.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs, { _dropHolds, isStep, ANSWER_WORDS, answerTiming } from "../web/places/needs/index.mjs";
import { NWORDS } from "../web/places/needs/filters.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { _dropHolds(); for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const step = (id, question) => ({ id, question, options: [{ id: "done", label: "Done" }, { id: "not-yet", label: "Not yet" }] });
const STEPS = [step("nas", "Connect the NAS"), step("copy", "Copy the archive"), step("check", "Check the backup ran")];
const card = (id, over = {}) => ({ id, title: "Set up the office storage", revision: "dr-1", layer: "current", open: true, assignee: { kind: "you", address: "maya@external" },
  from: { kind: "agent", name: "dev-build", address: "dev-build@team" }, reference: { ref: "GEN-0042" }, ask: { intent: "decision", questions: STEPS, answers: { nas: "done" } }, ...over });
const el = () => fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, querySelectorAll: () => [], addEventListener(t, fn) { this.listeners[t] = fn; } });
function studio(view, items, reply = null) {
  const posts = [];
  const ctx = { api: async (/** @type {string} */ _u, /** @type {any} */ o) => (o?.method === "POST" ? (posts.push(o.body), reply ? reply(o.body) : { ok: true, outcome: "partial", item: { ...items[0], revision: "dr-2", ask: { ...items[0].ask, answers: { ...items[0].ask.answers, ...o.body.choices } } } })
    : { known: true, viewKey: view, items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true, wordsWithPicks: true }),
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } };
  let ac = null;
  const open = async (/** @type {any} */ route, e = el()) => { ac?.abort(); ac = new AbortController(); await needs.main(e, { layer: "current", stream: "all", ...route }, ctx, ac.signal); return e; };
  return { posts, open };
}
const settle = async () => { for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r)); };
const click = (e, dataset) => e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset }) } });
const fake = (t) => t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });

test("the words, and what a step is", () => {
  assert.equal(NWORDS.stepsDone(1, 3), "1 of 3 done"); assert.equal(NWORDS.stepsAll(3), "All 3 done");
  assert.equal(ANSWER_WORDS.marking(5), "Marking done in 5 s ·"); assert.equal(ANSWER_WORDS.answering(5), "Answering in 5 s ·", "every other quick answer keeps its words");
  assert.equal(isStep(STEPS[0]), true);
  assert.equal(isStep({ id: "q", question: "Ship it?", options: [{ id: "yes", label: "Ship it" }, { id: "no", label: "Not yet" }] }), false);
});

test("closed: the card says how far it is, and offers Already done and Later, never a step's options as picks", async () => {
  const id = "qitem-steps-closed";
  const e = await studio("v-st1", [card(id)]).open({});
  assert.match(e.innerHTML, /data-steps-done>1 of 3 done</);
  assert.match(e.innerHTML, new RegExp(`data-already="${id}"`));
  assert.doesNotMatch(e.innerHTML, /data-pick=/);
});

test("open: one line per step; the done one reads Done, the others tick Done on their own; no Decide for a card of steps only", async () => {
  const id = "qitem-steps-open";
  const e = await studio("v-st2", [card(id)]).open({ open: id });
  assert.match(e.innerHTML, /data-step-line="nas"[^>]*>[\s\S]*?<span class="chip ok">Done<\/span>[\s\S]*?Connect the NAS/);
  for (const q of ["copy", "check"]) assert.match(e.innerHTML, new RegExp(`data-step="${id}" data-q="${q}"[^>]*>Done</button>`), q);
  assert.doesNotMatch(e.innerHTML, /data-step="[^"]*" data-q="nas"/, "a done step has no button");
  assert.doesNotMatch(e.innerHTML, /data-decide=/, "no Decide: each step answers itself");
  assert.doesNotMatch(e.innerHTML, /data-opt=/, "no option buttons for steps");
});

test("a tick: held 5 s with Undo on its own line; two steps at once; each sends only its own 'done', once, with no decision", async (t) => {
  fake(t);
  const id = "qitem-steps-tick", s = studio("v-st3", [card(id)]);
  const e = await s.open({ open: id });
  await click(e, { step: id, q: "copy" }); await settle();
  await click(e, { step: id, q: "check" }); await settle();
  assert.match(e.innerHTML, /data-step-held="copy"[^>]*>Marking done in 5 s ·<\/span> <button class="or-link" type="button" data-undo="[^"]*">Undo</); assert.match(e.innerHTML, /data-step-held="check"/);
  t.mock.timers.tick(3000); await settle();
  await click(e, { undo: `${id}\nstep:check` }); await settle();
  t.mock.timers.tick(1999); await settle();
  assert.equal(s.posts.length, 0, "nothing before 5 s");
  t.mock.timers.tick(1); await settle();
  assert.equal(s.posts.length, 1, "only the step that wasn't taken back");
  assert.deepEqual(s.posts[0].choices, { copy: "done" }); assert.equal(s.posts[0].decision, undefined);
  t.mock.timers.tick(30_000); await settle();
  assert.equal(s.posts.length, 1);
});

test("the last tick closes the card: it reads All 3 done", async (t) => {
  fake(t);
  const id = "qitem-steps-last", it = card(id, { ask: { intent: "decision", questions: STEPS, answers: { nas: "done", copy: "done" } } });
  const s = studio("v-st4", [it], (b) => ({ ok: true, outcome: "recorded", sentTo: "dev-build@team", item: { ...it, open: false, ask: { ...it.ask, answers: { ...it.ask.answers, ...b.choices } } } }));
  const e = await s.open({ open: id });
  await click(e, { step: id, q: "check" }); await settle();
  t.mock.timers.tick(5000); await settle();
  assert.equal(s.posts.length, 1);
  assert.match(e.innerHTML, /chip ok">Done<\/span>/); assert.match(e.innerHTML, /All 3 done\./);
});

test("a card that mixes a step with a real question: the question keeps its options and Decide; the step ticks", async () => {
  const id = "qitem-steps-mixed";
  const q = { id: "where", question: "Which NAS share?", options: [{ id: "a", label: "Archive" }, { id: "b", label: "Backups" }] };
  const e = await studio("v-st5", [card(id, { ask: { intent: "decision", questions: [STEPS[1], q], answers: {} } })]).open({ open: id });
  assert.match(e.innerHTML, new RegExp(`data-step="${id}" data-q="copy"`));
  assert.match(e.innerHTML, new RegExp(`data-opt="${id}" data-q="where" data-o="a"`));
  assert.match(e.innerHTML, /data-decide=/);
  assert.match(e.innerHTML, /data-steps-done>0 of 1 done</);
});

// CodeRabbit on #5538 (12:44Z).
test("a card of ONE step draws its step line, and its Done sends (no options that send nothing)", async (t) => {
  fake(t);
  const id = "qitem-steps-one", it = card(id, { ask: { intent: "decision", questions: [STEPS[1]], answers: {} } });
  const s = studio("v-st6", [it], (b) => ({ ok: true, outcome: "recorded", sentTo: "dev-build@team", delivered: true, item: { ...it, open: false, ask: { ...it.ask, answers: { ...b.choices } } } }));
  const e = await s.open({ open: id });
  assert.match(e.innerHTML, new RegExp(`data-step="${id}" data-q="copy"`)); assert.doesNotMatch(e.innerHTML, /data-opt=/);
  await click(e, { step: id, q: "copy" }); await settle();
  t.mock.timers.tick(5000); await settle();
  assert.equal(s.posts.length, 1); assert.deepEqual(s.posts[0].choices, { copy: "done" });
  assert.match(e.innerHTML, /All 1 done\./);
});
test("a closed card of ONE step: its Done is the step's own, held 5 s with Undo (Marking done), never a pick sent at once (CodeRabbit on #5538)", async (t) => {
  fake(t);
  const id = "qitem-steps-one-closed", it = card(id, { ask: { intent: "decision", questions: [STEPS[1]], answers: {} } });
  const s = studio("v-st6c", [it], (b) => ({ ok: true, outcome: "recorded", sentTo: "dev-build@team", delivered: true, item: { ...it, open: false, ask: { ...it.ask, answers: { ...b.choices } } } }));
  const e = await s.open({});
  assert.doesNotMatch(e.innerHTML, /data-pick=/, "a step's options are never picks");
  assert.match(e.innerHTML, new RegExp(`data-step="${id}" data-q="copy"[^>]*>Done</button>`));
  assert.match(e.innerHTML, new RegExp(`data-step-opt="${id}" data-q="copy" data-o="not-yet"`), "Not yet beside it");
  // Taken back: nothing is sent.
  await click(e, { step: id, q: "copy" }); await settle();
  assert.match(e.innerHTML, /data-step-held="copy"[^>]*>Marking done in 5 s ·<\/span> <button class="or-link" type="button" data-undo="[^"]*">Undo</);
  await click(e, { undo: `${id}\nstep:copy` }); await settle();
  t.mock.timers.tick(10_000); await settle();
  assert.equal(s.posts.length, 0);
  // Again, and left: only the step's "done", after 5 s.
  await click(e, { step: id, q: "copy" }); await settle();
  t.mock.timers.tick(4999); await settle();
  assert.equal(s.posts.length, 0, "nothing before 5 s");
  t.mock.timers.tick(1); await settle();
  assert.equal(s.posts.length, 1); assert.deepEqual(s.posts[0].choices, { copy: "done" }); assert.equal(s.posts[0].decision, undefined);
});
test("a step this page ticked reads what Core holds once a read carries another answer for it, and isn't counted done (CodeRabbit on #5538)", async (t) => {
  fake(t);
  const id = "qitem-steps-core-wins", items = [card(id)];
  const s = studio("v-st6d", items);
  let e = await s.open({ open: id });
  await click(e, { step: id, q: "copy" }); await settle();
  t.mock.timers.tick(5000); await settle();
  assert.equal(s.posts.length, 1);
  // Core now holds Not yet for that step (changed after the tick, the ask still open).
  items[0] = card(id, { revision: "dr-3", ask: { intent: "decision", questions: STEPS, answers: { nas: "done", copy: "not-yet" } } });
  e = await s.open({ open: id });
  assert.match(e.innerHTML, /data-steps-done>1 of 3 done</);
  assert.match(e.innerHTML, /data-step-line="copy"[^>]*><span class="chip">Not yet<\/span>/);
});
test("a step's tick carries the ask's shape the page drew (the server takes it at Core's revision only with it)", async (t) => {
  fake(t);
  const id = "qitem-steps-shape", s = studio("v-st7", [card(id, { shape: "a1:00000000000000aa" })]);
  const e = await s.open({ open: id });
  await click(e, { step: id, q: "copy" }); await settle(); t.mock.timers.tick(5000); await settle();
  assert.equal(s.posts[0].shape, "a1:00000000000000aa");
});
test("the last tick closes a card Core holds an earlier Not yet on: it says how many were done, never All 3 done", async (t) => {
  fake(t);
  const id = "qitem-steps-notyet", it = card(id, { ask: { intent: "decision", questions: STEPS, answers: { nas: "not-yet", copy: "done" } } });
  const s = studio("v-st8", [it], (b) => ({ ok: true, outcome: "recorded", sentTo: "dev-build@team", item: { ...it, open: false, ask: { ...it.ask, answers: { ...it.ask.answers, ...b.choices } } } }));
  const e = await s.open({ open: id });
  await click(e, { step: id, q: "check" }); await settle(); t.mock.timers.tick(5000); await settle();
  assert.doesNotMatch(e.innerHTML, /All 3 done/); assert.match(e.innerHTML, /2 of 3 done\./);
  assert.doesNotMatch(e.innerHTML, /chip ok">Done<\/span><span class="sub"/, "not marked Done: a step is still Not yet");
});
test("two steps due at once go one after the other: the second waits for the first's answer, so an older partial never replaces the closed receipt", async (t) => {
  fake(t);
  const id = "qitem-steps-order", it = card(id, { ask: { intent: "decision", questions: STEPS, answers: { nas: "done" } } });
  let release; const first = new Promise((r) => { release = r; });
  const s = studio("v-st9", [it], async (b) => b.choices.copy
    ? (await first, { ok: true, outcome: "partial", item: { ...it, revision: "dr-2", ask: { ...it.ask, answers: { nas: "done", copy: "done" } } } })
    : { ok: true, outcome: "recorded", sentTo: "dev-build@team", item: { ...it, open: false, ask: { ...it.ask, answers: { nas: "done", copy: "done", check: "done" } } } });
  const e = await s.open({ open: id });
  await click(e, { step: id, q: "copy" }); await settle();
  await click(e, { step: id, q: "check" }); await settle();
  t.mock.timers.tick(5000); await settle();
  assert.equal(s.posts.length, 1, "the second waits while the first is in flight");
  release(); await settle();
  assert.equal(s.posts.length, 2);
  assert.match(e.innerHTML, /All 3 done\./, "the closed receipt stands");
});
test("an unconfirmed final tick, found landed by the page's check, keeps its steps receipt (All N done), as it would have", async (t) => {
  fake(t);
  const was = { ...answerTiming }; t.after(() => Object.assign(answerTiming, was));
  const id = "qitem-steps-recheck", it = card(id, { ask: { intent: "decision", questions: STEPS, answers: { nas: "done", copy: "done" } } });
  let n = 0;
  const s = studio("v-st10", [it], (b) => (++n === 1 ? { ok: false, outcome: "unknown", why: "not confirmed" }
    : { ok: false, outcome: "changed", item: { ...it, open: false, ask: { ...it.ask, answers: { ...it.ask.answers, ...b.choices } } } }));
  const e = await s.open({ open: id });
  await click(e, { step: id, q: "check" }); await settle(); t.mock.timers.tick(5000); await settle();
  t.mock.timers.tick(answerTiming.recheckMs); await settle();
  assert.equal(s.posts.length, 2, "the check sent it again");
  assert.match(e.innerHTML, /All 3 done\./);
});
test("a step's tick sends the answers the page drew beside its shape; a partial answer whose Decision couldn't be saved says so (CodeRabbit on #5538)", async (t) => {
  fake(t);
  const id = "qitem-steps-seen", s = studio("v-st11", [card(id, { shape: "a1:00000000000000bb" })]);
  const e = await s.open({ open: id });
  await click(e, { step: id, q: "copy" }); await settle(); t.mock.timers.tick(5000); await settle();
  assert.deepEqual(s.posts[0].seen, { nas: "done" });
  const q = { id: "where", question: "Which NAS share?", options: [{ id: "a", label: "Archive" }, { id: "b", label: "Backups" }] };
  const mixed = card("qitem-steps-why", { ask: { intent: "decision", questions: [STEPS[1], q], answers: {} } });
  const m = studio("v-st12", [mixed], () => ({ ok: true, outcome: "partial", decisionWhy: "This decision couldn't be saved to Decisions.", item: { ...mixed, revision: "dr-2", ask: { ...mixed.ask, answers: { where: "a" } } } }));
  const me = await m.open({ open: mixed.id });
  await click(me, { opt: mixed.id, q: "where", o: "a" }); await settle();
  await click(me, { decide: mixed.id }); await settle();
  assert.match(me.innerHTML, /Recorded\. The rest still waits on you\. This decision couldn't be saved to Decisions\./);
});
test("an unticked step offers its other options beside Done (Not yet), each sent as that step's answer; Not yet never reads as done (CodeRabbit on #5538)", async (t) => {
  fake(t);
  const id = "qitem-steps-notyet", s = studio("v-st13", [card(id, { shape: "a1:00000000000000cc" })]);
  const e = await s.open({ open: id });
  assert.match(e.innerHTML, /data-step-opt=[^>]*data-q="copy"[^>]*data-o="not-yet"[^>]*>Not yet</);
  await click(e, { stepOpt: id, q: "copy", o: "not-yet" }); await settle();
  assert.deepEqual(s.posts[0].choices, { copy: "not-yet" });
  assert.doesNotMatch(e.innerHTML, /data-step-line="copy"><span class="chip ok">Done/, "Not yet is never shown as done");
});
test("a confirmed Not yet shows on its step at once: no Done or Not yet left for it before the next read (CodeRabbit on #5538)", async (t) => {
  fake(t);
  const id = "qitem-steps-notyet2", s = studio("v-st14", [card(id, { shape: "a1:00000000000000dd" })]);
  const e = await s.open({ open: id });
  await click(e, { stepOpt: id, q: "copy", o: "not-yet" }); await settle();
  const line = /data-step-line="copy">([\s\S]*?)<\/div>/.exec(e.innerHTML)?.[1] ?? "";
  assert.match(line, /Not yet/); assert.doesNotMatch(line, /data-step=|data-step-opt=/, line);
});
test("an ask whose agent has left: the last step's tick closes it, and its receipt says the asker wasn't told, never 'Sent to' them (#5706 with #5538)", async (t) => {
  fake(t);
  const id = "qitem-steps-gone", c = card(id, { shape: "a1:00000000000000ff", senderGone: { note: "dev-build has left this network." },
    ask: { intent: "decision", questions: STEPS, answers: { nas: "done", copy: "done" } } });
  const s = studio("v-st15", [c], () => ({ ok: true, outcome: "recorded", sentTo: "dev-build@team", delivered: true,
    item: { ...c, open: false, revision: "dr-3", ask: { ...c.ask, answers: { nas: "done", copy: "done", check: "done" } } } }));
  const e = await s.open({ open: id });
  await click(e, { step: id, q: "check" }); await settle(); t.mock.timers.tick(5000); await settle();
  assert.equal(s.posts.length, 1);
  assert.match(e.innerHTML, /isn't here now, so it wasn't told\./); assert.doesNotMatch(e.innerHTML, /Sent to /);
});

test("a step's send never cancels Already done held on the same card: both go, the step first, then Already done (0.8.8, #5538's follow-up)", async (t) => {
  fake(t);
  const id = "qitem-steps-already", s = studio("v-st-al", [card(id)]);
  const e = await s.open({ open: id });
  await click(e, { step: id, q: "copy" }); await settle();          // the step holds 5 s
  t.mock.timers.tick(2000); await settle();
  await click(e, { already: id }); await settle();                  // Already done inside that window: its own 5 s hold
  assert.match(e.innerHTML, /data-step-held="copy"/);
  t.mock.timers.tick(3000); await settle();                          // the step sends
  assert.equal(s.posts.length, 1); assert.deepEqual(s.posts[0].choices, { copy: "done" });
  t.mock.timers.tick(2000); await settle();                          // Already done's own 5 s: it still sends
  assert.equal(s.posts.length, 2, "Already done wasn't dropped by the step's send");
  assert.equal(s.posts[1].already, true); assert.equal(s.posts[1].text, NWORDS.alreadyWords);
  assert.equal(s.posts[1].revision, "dr-2", "sent at the revision the step's answer came back with, so Core takes it");
  t.mock.timers.tick(30_000); await settle();
  assert.equal(s.posts.length, 2);
});

// 0.8.8: both intended actions go, in both orders, for Already done and for A on a card that also has a real question;
// nothing is hidden or disabled while either is held.
// A answers a card of one question with its recommended option: here a card of ONE step whose Done is recommended.
const oneStep = { id: "ship", question: "Ship the backup", options: [{ id: "done", label: "Done", recommended: true }, { id: "not-yet", label: "Not yet" }] };
const mixed = (id) => card(id, { ask: { intent: "decision", questions: [oneStep], answers: {} } });
const headOf = (/** @type {string} */ id) => { const h = { getAttribute: (/** @type {string} */ k) => (k === "data-open" ? id : null), closest: (/** @type {string} */ s) => (s === ".hd[data-open]" ? h : null) }; return h; };
const pressA = (e, id) => e.listeners.keydown({ key: "a", target: headOf(id), preventDefault() {} });

test("Already done, then a step inside its 5 s: both go, Already done first; the step's Done stays offered while Already done is held", async (t) => {
  fake(t);
  const id = "qitem-already-then-step", s = studio("v-al-st", [card(id)]);
  const e = await s.open({ open: id });
  await click(e, { already: id }); await settle();
  assert.doesNotMatch(e.innerHTML, /data-step="[^"]*"[^>]*disabled/, "no step's Done is disabled while Already done is held");
  t.mock.timers.tick(2000); await settle();
  await click(e, { step: id, q: "copy" }); await settle();
  t.mock.timers.tick(3000); await settle();
  assert.equal(s.posts.length, 1); assert.equal(s.posts[0].already, true);
  t.mock.timers.tick(2000); await settle();
  assert.equal(s.posts.length, 2, "the step's tick wasn't dropped either"); assert.deepEqual(s.posts[1].choices, { copy: "done" });
});

test("A, then a step inside its 5 s: both go, A's answer first, then the step", async (t) => {
  fake(t);
  const id = "qitem-a-then-step", s = studio("v-a-st", [mixed(id)]);
  const e = await s.open({ open: id });
  pressA(e, id); await settle();
  t.mock.timers.tick(2000); await settle();
  await click(e, { step: id, q: "ship" }); await settle();
  t.mock.timers.tick(3000); await settle();
  assert.equal(s.posts.length, 1); assert.deepEqual(s.posts[0].choices, { ship: "done" }); assert.equal(s.posts[0].revision, "dr-1");
  t.mock.timers.tick(2000); await settle();
  assert.equal(s.posts.length, 2, "the step's tick wasn't dropped"); assert.deepEqual(s.posts[1].choices, { ship: "done" });
});

test("a step, then A inside its 5 s: the step's send never cancels A, and A goes at the card's current revision", async (t) => {
  fake(t);
  const id = "qitem-step-then-a", s = studio("v-st-a", [mixed(id)]);
  const e = await s.open({ open: id });
  await click(e, { step: id, q: "ship" }); await settle();
  t.mock.timers.tick(2000); await settle();
  pressA(e, id); await settle();
  t.mock.timers.tick(3000); await settle();
  assert.equal(s.posts.length, 1); assert.deepEqual(s.posts[0].choices, { ship: "done" });
  t.mock.timers.tick(2000); await settle();
  assert.equal(s.posts.length, 2, "A wasn't dropped by the step's send"); assert.deepEqual(s.posts[1].choices, { ship: "done" });
  assert.equal(s.posts[1].revision, "dr-2", "A goes at the revision the step's answer came back with");
});
