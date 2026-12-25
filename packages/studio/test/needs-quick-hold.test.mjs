// A on an open Needs you card, a closed card's option and a To-do's Done hold their answer 5 s with Undo before it sends ("Answering in 5 s ·
// Undo"): Core can't reopen an answered ask. A press on a list a newer read just moved does nothing.
// The send is the one A made before: the option the person chose, else the recommendation, the same body. Undo sends nothing and puts the
// card back as it was. The hold lives outside the page, so moving within Studio (a new main(), the old signal aborted: another card, the
// list) never drops it; only Undo does. A permission pick still sends at once; the full form's Decide holds too. The page's own key and click
// handlers on fake timers; the answer is counted at the page's api.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs, { answerTiming, ANSWER_WORDS, _dropHolds, flushHolds } from "../web/places/needs/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { _dropHolds(); for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const q1 = { id: "q1", question: "Ship it?", options: [{ id: "yes", label: "Ship it", recommended: true }, { id: "no", label: "Not yet" }] };
// Each test its own item and view: the page keeps a view's answers for the session.
const decision = (id) => ({ id, title: "Ship the release?", revision: "dr-1", layer: "current", open: true, assignee: { kind: "you", address: "maya@external" },
  from: { kind: "agent", name: "dev-build", address: "dev-build@team" }, reference: { ref: "GEN-0042" }, ask: { intent: "decision", questions: [q1], answers: {} } });
const prompt = (id) => ({ ...decision(id), title: null, askedIn: "conversation", permission: { lead: "dev-build asks to run:", command: "npm test" },
  ask: { intent: "decision", questions: [{ id: "q1", question: "Allow?", options: [{ id: "allow", label: "Allow once", recommended: true }, { id: "deny", label: "Deny" }] }], answers: {} } });
const el = () => fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, querySelectorAll: () => [], addEventListener(t, fn) { this.listeners[t] = fn; } });
/** A Studio page source: its ctx (counting posts) and main() on a route, each call a new page (its own signal), as a navigation is. */
function studio(view, items) {
  const posts = [];
  const closed = { ...items[0], open: false, ask: { ...items[0].ask, recorded: { text: "Ship it", by: { kind: "you" } } } };
  const inits = [];
  const ctx = { api: async (/** @type {string} */ u, /** @type {any} */ o) => (o?.method === "POST" ? (posts.push(o.body), inits.push(o), { ok: true, outcome: "recorded", item: closed })
    : { known: true, viewKey: view, items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true }),
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } };
  let ac = null;
  const open = async (/** @type {any} */ route, e = el()) => { ac?.abort(); ac = new AbortController(); await needs.main(e, { layer: "current", stream: "all", ...route }, ctx, ac.signal); return e; };
  return { posts, inits, open };
}
const settle = async () => { for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r)); };
const headOf = (/** @type {string} */ id) => { const h = { getAttribute: (/** @type {string} */ k) => (k === "data-open" ? id : null), closest: (/** @type {string} */ s) => (s === ".hd[data-open]" ? h : null) }; return h; };
const pressA = (e, id) => e.listeners.keydown({ key: "a", target: headOf(id), preventDefault() {} });
const click = (e, dataset) => e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset }) } });
const heldRow = (id) => new RegExp(`<div class="nd-quick" data-held="${id}"><span role="status" data-answering="${id}">Answering in 5 s ·</span> <button class="or-link" type="button" data-undo="${id}">Undo</button> to change it\.</div>`);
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

test("the option the person chose goes, not the recommendation", async (t) => {
  fake(t);
  const id = "qitem-hold-chosen", s = studio("v-chosen", [decision(id)]);
  const e = await s.open({ open: id });
  await click(e, { opt: id, q: "q1", o: "no" });
  pressA(e, id); await settle();
  t.mock.timers.tick(5000); await settle();
  assert.equal(s.posts.length, 1);
  assert.deepEqual(s.posts[0].choices, { q1: "no" });
});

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

// A closed card's recommended option once recorded an answer the person never gave, as the list moved under the pointer. A closed card's
// option still answers in one click, held 5 s with Undo as A is.
test("a closed card's option: held at once with Undo, that option; nothing at 4999 ms; one one-time send at 5000 ms", async (t) => {
  fake(t);
  const id = "ask-hold-pick", s = studio("v-pick", [decision(id)]);
  const e = await s.open({});
  assert.match(e.innerHTML, new RegExp(`data-pick="${id}" data-q="q1" data-o="no"`), "the closed card offers its options");
  await click(e, { pick: id, q: "q1", o: "no" }); await settle();
  assert.match(e.innerHTML, heldRow(id));
  assert.doesNotMatch(e.innerHTML, /data-pick=/, "while it's held, nothing else to press on the card");
  t.mock.timers.tick(4999); await settle();
  assert.equal(s.posts.length, 0, "nothing before 5 s");
  t.mock.timers.tick(1); await settle();
  assert.equal(s.posts.length, 1, "one send");
  assert.deepEqual(s.posts[0].choices, { q1: "no" }, "the option pressed, not the recommendation");
  assert.equal(s.posts[0].decision?.kind ?? "one-time", "one-time");
  t.mock.timers.tick(30_000); await settle();
  assert.equal(s.posts.length, 1, "never a second send");
});

test("a closed card's option, then Undo: nothing is sent, and its options are back", async (t) => {
  fake(t);
  const id = "ask-hold-pick-undo", s = studio("v-pick-undo", [decision(id)]);
  const e = await s.open({});
  const before = e.innerHTML;
  await click(e, { pick: id, q: "q1", o: "yes" }); await settle();
  t.mock.timers.tick(2000); await settle();
  await click(e, { undo: id }); await settle();
  assert.equal(e.innerHTML, before, "the card as it was");
  t.mock.timers.tick(30_000); await settle();
  assert.equal(s.posts.length, 0, "nothing sent");
});

test("a To-do's Done: held with Undo too, then one send of 'Done.'", async (t) => {
  fake(t);
  const id = "ask-hold-done", s = studio("v-done", [{ ...decision(id), ask: { intent: null, questions: [] } }]);
  const e = await s.open({});
  assert.match(e.innerHTML, new RegExp(`data-done="${id}">Done<`));
  await click(e, { done: id }); await settle();
  assert.match(e.innerHTML, heldRow(id));
  t.mock.timers.tick(4999); await settle();
  assert.equal(s.posts.length, 0);
  t.mock.timers.tick(1); await settle();
  assert.equal(s.posts.length, 1);
  assert.equal(s.posts[0].text, "Done.");
});

test("a newer read that moves the cards: a press on an option within 700 ms does nothing; after that it answers (held)", async (t) => {
  fake(t);
  const gone = "ask-moved-gone", stays = "ask-moved-stays";
  let items = [decision(gone), decision(stays)];
  const posts = [];
  const ctx = { api: async (/** @type {string} */ _u, /** @type {any} */ o) => (o?.method === "POST" ? (posts.push(o.body), { ok: true, outcome: "recorded", item: null })
    : { known: true, viewKey: "v-moved", items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true }),
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } };
  globalThis.document = { querySelector: () => ({}), visibilityState: "visible" };
  const e = el();
  await needs.main(e, { layer: "current", stream: "all" }, ctx, new AbortController().signal);
  // The card above retires: the next poll's read draws the list without it, and the other card moves up under a resting pointer.
  items = [decision(stays)];
  t.mock.timers.tick(60_000); await settle();
  assert.doesNotMatch(e.innerHTML, new RegExp(`data-pick="${gone}"`), "the retired card has left the list");
  await click(e, { pick: stays, q: "q1", o: "yes" }); await settle();
  assert.doesNotMatch(e.innerHTML, /data-held=/, "a press on the moved list does nothing");
  t.mock.timers.tick(30_000); await settle();
  assert.equal(posts.length, 0, "nothing sent");
  // Long after it moved, the same press is a deliberate one: held with Undo, then sent.
  await click(e, { pick: stays, q: "q1", o: "yes" }); await settle();
  assert.match(e.innerHTML, heldRow(stays));
  t.mock.timers.tick(5000); await settle();
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].choices, { q1: "yes" });
});

test("a new-card banner moves the existing cards: a press during the settling period does nothing", async (t) => {
  fake(t);
  const stays = "ask-banner-stays", added = "ask-banner-added";
  let items = [decision(stays)];
  const posts = [];
  const ctx = { api: async (_u, o) => (o?.method === "POST" ? (posts.push(o.body), { ok: true, outcome: "recorded", item: null })
    : { known: true, viewKey: "v-banner", items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true }),
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } };
  globalThis.document = { querySelector: () => ({}), visibilityState: "visible" };
  const e = el();
  await needs.main(e, { layer: "current", stream: "all" }, ctx, new AbortController().signal);
  items = [decision(added), decision(stays)];
  t.mock.timers.tick(60_000); await settle();
  assert.match(e.innerHTML, /data-showheld/, "the new-card banner arrived above the existing cards");
  assert.doesNotMatch(e.innerHTML, new RegExp(`data-pick="${added}"`), "the new card itself is still held out of the list");
  await click(e, { pick: stays, q: "q1", o: "yes" }); await settle();
  assert.doesNotMatch(e.innerHTML, /data-held=/, "the existing card moved with the banner, so the immediate press is ignored");
  t.mock.timers.tick(30_000); await settle();
  assert.equal(posts.length, 0);
  await click(e, { pick: stays, q: "q1", o: "yes" }); await settle();
  assert.match(e.innerHTML, heldRow(stays), "a later press works normally");
});

test("a permission pick sends at once; the full form's Decide holds 5 s with Undo, then sends the same answer", async (t) => {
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
  await click(e, { decide: id }); await settle();
  assert.match(e.innerHTML, heldRow(id), "Decide holds, with Undo");
  t.mock.timers.tick(4999); await settle();
  assert.equal(d.posts.length, 0, "nothing before 5 s");
  t.mock.timers.tick(1); await settle();
  assert.equal(d.posts.length, 1, "then one send");
  assert.deepEqual(d.posts[0].choices, { q1: "no" });
});

test("Decide's Undo sends nothing and leaves the card as it was, its pick still chosen; Decide again holds again", async (t) => {
  fake(t);
  const id = "ask-hold-decide-undo", d = studio("v-decide-undo", [decision(id)]);
  const e = await d.open({ open: id });
  await click(e, { opt: id, q: "q1", o: "no" });
  await click(e, { decide: id }); await settle();
  assert.match(e.innerHTML, heldRow(id));
  await click(e, { undo: id }); await settle();
  assert.doesNotMatch(e.innerHTML, /data-held=/);
  t.mock.timers.tick(30_000); await settle();
  assert.equal(d.posts.length, 0, "Undo: nothing sent");
  await click(e, { decide: id }); await settle();
  t.mock.timers.tick(5000); await settle();
  assert.deepEqual(d.posts.map((b) => b.choices), [{ q1: "no" }], "the same pick, once");
});

// Every draw that moves the cards starts the settle window, not only a newer read's. The header's working count (a roster read, not the
// Needs read) grows a line and moves the cards down; a permission prompt's Allow once, which sends at once, is the remaining phantom
// answer it guards.
test("a background draw that moves the cards (the working count): a permission pick within 700 ms does nothing; after, it sends", async (t) => {
  fake(t);
  const id = "ask-moved-working";
  const posts = [];
  let busy = 0;
  const ctx = { api: async (/** @type {string} */ u, /** @type {any} */ o) => {
    if (o?.method === "POST") { posts.push(o.body); return { ok: true, outcome: "recorded", item: null }; }
    if (u === "/api/studio/agents") return { agents: Array.from({ length: busy }, (_, n) => ({ id: `a${n}`, state: "working" })) };
    return { known: true, viewKey: "v-moved-working", items: [prompt(id)], counts: { current: 1 }, workstreams: [], unregistered: [], none: 1, canWrite: true, canAnswer: true };
  }, href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } };
  globalThis.document = { querySelector: () => ({}), visibilityState: "visible" };
  // The card's head sits lower once the header says agents are working (layout, as a browser measures it).
  const e = el();
  const head = { getAttribute: () => id, getBoundingClientRect: () => ({ x: 0, y: / working</.test(e.innerHTML) || /agents? working/.test(e.innerHTML) ? 64 : 40, width: 600, height: 48 }) };
  e.querySelectorAll = (/** @type {string} */ s) => (s.includes(".hd[data-open]") ? [head] : []);
  await needs.main(e, { layer: "current", stream: "all", open: id }, ctx, new AbortController().signal);
  await settle();
  assert.doesNotMatch(e.innerHTML, /agents? working/, "nobody working yet");
  // An agent starts working; the next roster read (30 s apart) draws the header's count, and the card moves down.
  busy = 1;
  t.mock.timers.tick(60_000); await settle();
  assert.match(e.innerHTML, /1 agent working/);
  await click(e, { opt: id, q: "q1", o: "allow" }); await settle();
  assert.equal(posts.length, 0, "a press on the moved card does nothing");
  t.mock.timers.tick(700); await settle();
  await click(e, { opt: id, q: "q1", o: "allow" }); await settle();
  assert.equal(posts.length, 1, "a press after it settled sends at once");
  assert.deepEqual(posts[0].choices, { q1: "allow" });
});

// When an open card moves on (an answer from the open card, or Later), the page enters itself again with the next card
// open (reenter). That first draw isn't the person's own navigation, so it starts the window: a permission prompt that just slid under
// the pointer doesn't take a press meant for the card before.
test("the page entering itself again with the next card open: its Allow once within 700 ms does nothing; after, it sends", async (t) => {
  fake(t);
  const first = "ask-reenter-first", next = "ask-reenter-next";
  const posts = [];
  let items = [decision(first), prompt(next)];
  const ctx = { api: async (/** @type {string} */ u, /** @type {any} */ o) => {
    if (o?.method === "POST" && /later|layer/.test(u)) { items = [prompt(next)]; return { ok: true, id: first, record: { layer: "later" } }; }
    if (o?.method === "POST") { posts.push(o.body); return { ok: true, outcome: "recorded", item: null }; }
    return { known: true, viewKey: "v-reenter", items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true };
  }, href: (/** @type {any} */ x) => `/needs?open=${x?.needs?.open ?? ""}`, badge() {}, go() {}, store: { get: () => null, set() {} }, refreshSidebar: async () => {} };
  const e = el();
  await needs.main(e, { layer: "current", stream: "all", open: first }, ctx, new AbortController().signal);
  // Later on the open card (a button inside its card).
  const btn = { disabled: false, textContent: "Later", setAttribute() {}, dataset: { layer: "later", id: first } };
  /** @type {any} */ (btn).closest = (/** @type {string} */ s) => (s === ".ask-card" ? {} : btn);
  await e.listeners.click({ target: btn }); await settle();
  // The router enters the page again with the next card open (the move reentered it); the prompt is where the first card was.
  const e2 = el();
  await needs.main(e2, { layer: "current", stream: "all", open: next }, ctx, new AbortController().signal);
  await click(e2, { opt: next, q: "q1", o: "allow" }); await settle();
  assert.equal(posts.length, 0, "a press right after the page entered itself again does nothing");
  t.mock.timers.tick(700); await settle();
  await click(e2, { opt: next, q: "q1", o: "allow" }); await settle();
  assert.equal(posts.length, 1, "after it settled, Allow once sends at once");
  assert.deepEqual(posts[0].choices, { q1: "allow" });
});

test("the page going away (pagehide) sends a held answer at once, once, as a keepalive request; the countdown then sends nothing more", async (t) => {
  fake(t);
  const id = "ask-hold-leave", d = studio("v-leave", [decision(id)]);
  const e = await d.open({ open: id });
  await click(e, { opt: id, q: "q1", o: "no" });
  await click(e, { decide: id }); await settle();
  assert.match(e.innerHTML, heldRow(id), "held, with Undo");
  assert.equal(d.posts.length, 0);
  flushHolds(); await settle();
  assert.equal(d.posts.length, 1, "sent at once, never dropped");
  assert.deepEqual(d.posts[0].choices, { q1: "no" }, "exactly the answer that was held");
  assert.equal(d.inits[0].keepalive, true, "a request that outlives the page");
  t.mock.timers.tick(10_000); await settle();
  assert.equal(d.posts.length, 1, "the countdown sends nothing a second time");
  globalThis.dispatchEvent?.(new Event("pageshow"));   // back from the page cache: ordinary sends again
});
