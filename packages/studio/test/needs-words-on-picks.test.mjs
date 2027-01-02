// A person's typed words are never dropped by a pick that answers at once: a closed card's option, a permission prompt's option, or a
// one-press card's Decide reading picks the card doesn't show.
// - A closed card holding the person's words (kept from before): its option opens the card instead of answering, so the words show and
//   go with a press there.
// - A permission prompt with words in its box: the pick says the words can't go with it, and nothing is sent (the words stay, for Decide).
// - A one-press card doesn't take an older draft's picks back (its form never shows them): Decide sends the words alone, not
//   "<hidden pick>: <words>".
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs, { _dropHolds, answerTiming, writeDraft, PICK_WORDS } from "../web/places/needs/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

// What a press or Decide sends, not its hold (needs-quick-hold.test.mjs covers the hold).
const timing = { ...answerTiming };
const Q1 = { id: "q1", question: "Post the reply?", options: [{ id: "post", label: "Post" }, { id: "change", label: "Change" }, { id: "heart", label: "Heart only" }] };
const card = (id, extra = {}) => ({ id, title: "A reply", revision: "dr-1", layer: "current", open: true, assignee: { kind: "you", address: "maya@external" },
  from: { kind: "agent", name: "desk", address: "desk@team" }, ask: { intent: "decision", questions: [Q1], answers: {} }, ...extra });

let saved = /** @type {Record<string, any>} */ ({});
const mem = new Map();
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS, localStorage: globalThis.localStorage };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s };
  mem.clear(); globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k), key: (n) => [...mem.keys()][n] ?? null, get length() { return mem.size; } };
  answerTiming.undoMs = 0; if ("decideHoldMs" in answerTiming) answerTiming.decideHoldMs = 0; });
afterEach(() => { _dropHolds(); Object.assign(answerTiming, timing); for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

/** The page; `box` is the card's words box when it's open (null: no box on the page, as on a closed card). */
function page(items, box = /** @type {{ value: string } | null} */ (null)) {
  const posts = [], gone = [];
  const ctx = { api: async (/** @type {string} */ _u, /** @type {any} */ o) => (o?.method === "POST" ? (posts.push(o.body), { ok: true, outcome: "recorded", item: { ...items[0], open: false } })
    : { known: true, viewKey: "v-1", items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true }),
    href: (/** @type {any} */ o) => `/needs?open=${o?.needs?.open ?? ""}`, badge() {}, go: (/** @type {string} */ u) => gone.push(u), store: { get: () => null, set() {} } };
  const e = fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelectorAll: () => [], addEventListener(t, fn) { this.listeners[t] = fn; },
    querySelector: (/** @type {string} */ s) => (box && s.startsWith("textarea[data-own=") ? box : null) });
  const show = async (/** @type {string} */ open) => { await needs.main(e, { layer: "current", stream: "all", open }, ctx, new AbortController().signal); return e; };
  return { posts, gone, show, e };
}
const settle = async () => { for (let n = 0; n < 30; n++) await new Promise((r) => setTimeout(r, 0)); };
const click = (e, dataset) => e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, matches: () => false, dataset }), matches: () => false } });

test("a closed card holding the person's words: its option opens the card, and nothing is sent", async () => {
  const id = "qitem-closed-words", it = card(id);
  writeDraft(it, "Thank them, and link the guide.");
  const s = page([it]);
  const e = await s.show("");
  await click(e, { pick: id, q: "q1", o: "post" }); await settle();
  assert.equal(s.posts.length, 0, "the pick alone never goes while the card holds words");
  assert.deepEqual(s.gone, [`/needs?open=${id}`], "the card opens instead, where the words show");
});

test("a closed card with no words: its option still answers in one click", async () => {
  const id = "qitem-closed-plain", s = page([card(id)]);
  const e = await s.show("");
  await click(e, { pick: id, q: "q1", o: "post" }); await settle();
  assert.equal(s.posts.length, 1);
  assert.deepEqual(s.posts[0].choices, { q1: "post" });
  assert.deepEqual(s.gone, []);
});

const prompt = (id) => card(id, { permission: true, askedIn: "conversation",
  ask: { intent: "decision", questions: [{ id: "q1", question: "Allow this command?", options: [{ id: "once", label: "Allow once" }, { id: "deny", label: "Deny" }] }], answers: {} } });

test("a permission prompt with words in its box: the pick says the words can't go with it, and sends nothing", async () => {
  const id = "qitem-prompt-words", box = { value: "Only in the test folder." }, s = page([prompt(id)], box);
  const e = await s.show(id);
  await click(e, { opt: id, q: "q1", o: "once" }); await settle();
  assert.equal(s.posts.length, 0, "no pick goes that would leave the words behind");
  assert.ok(e.innerHTML.includes(PICK_WORDS.prompt), "the card says why");
  assert.equal(box.value, "Only in the test folder.", "the words stay");
});

test("a permission prompt with an empty box: the pick answers at once, as before", async () => {
  const id = "qitem-prompt-plain", s = page([prompt(id)], { value: "  " });
  const e = await s.show(id);
  await click(e, { opt: id, q: "q1", o: "deny" }); await settle();
  assert.equal(s.posts.length, 1);
  assert.deepEqual(s.posts[0].choices, { q1: "deny" });
});

test("a one-press card doesn't take an older draft's picks back: Decide sends the words alone", async () => {
  const id = "qitem-one-press-draft", it = card(id);
  writeDraft(it, "", { q1: "heart" });   // an older draft's pick, which the one-press form never shows
  const s = page([it], { value: "Say thanks, nothing more." });
  const e = await s.show(id);
  await click(e, { decide: id }); await settle();
  assert.equal(s.posts.length, 1);
  assert.deepEqual(s.posts[0].choices ?? {}, {}, "no hidden pick goes");
  assert.equal(s.posts[0].text, "Say thanks, nothing more.");
  assert.doesNotMatch(JSON.stringify(s.posts[0]), /heart/);
});

// A to-do's Done is a pick too: it never leaves the person's words behind.
const todo = (id) => card(id, { title: "Tidy the release notes", ask: { intent: null, questions: null, answers: null } });

test("a to-do that isn't open, holding the person's words: Done opens the card, and nothing is sent", async () => {
  const id = "qitem-todo-closed-words", it = todo(id);
  writeDraft(it, "Done, but the changelog still needs a date.");
  const s = page([it]);
  const e = await s.show("");
  await click(e, { done: id }); await settle();
  assert.equal(s.posts.length, 0, "Done alone never goes while the card holds words");
  assert.deepEqual(s.gone, [`/needs?open=${id}`], "the card opens instead, where the words show and Decide sends them");
});

test("an open to-do with words in its box: Done says so and sends nothing; the words stay", async () => {
  const id = "qitem-todo-open-words", box = { value: "Done, but the changelog still needs a date." }, s = page([todo(id)], box);
  const e = await s.show(id);
  await click(e, { done: id }); await settle();
  assert.equal(s.posts.length, 0);
  assert.ok(e.innerHTML.includes(PICK_WORDS.done), "the card says why");
  assert.equal(box.value, "Done, but the changelog still needs a date.");
});

test("a to-do with no words: Done answers \"Done.\", as before", async () => {
  const id = "qitem-todo-plain", s = page([todo(id)]);
  const e = await s.show("");
  await click(e, { done: id }); await settle();
  assert.equal(s.posts.length, 1);
  assert.equal(s.posts[0].text, "Done.");
});
