// "Already done": a card whose work got done some other way is cleared in one press, beside Later, on every card that can be
// answered here. It holds 5 s with Undo as every quick answer does, then answers with the words "Already done." (the server's own), which
// Core sends to the asker as its answer, so the asker wakes and checks. A To-do keeps its Done (the same meaning); a permission prompt, an
// update, a row parked on an agent, a card answered in a terminal and a link request get none. The page's own handlers on fake timers.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs, { _dropHolds } from "../web/places/needs/index.mjs";
import { NWORDS } from "../web/places/needs/filters.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { _dropHolds(); for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const q1 = { id: "q1", question: "Connect the NAS?", options: [{ id: "yes", label: "Connect it", recommended: true }, { id: "no", label: "Not yet" }] };
const q2 = { id: "q2", question: "Copy the archive?", options: [{ id: "copy", label: "Copy it" }, { id: "skip", label: "Skip" }] };
const decision = (id, over = {}) => ({ id, title: "Set up the office storage", revision: "dr-1", layer: "current", open: true, assignee: { kind: "you", address: "maya@external" },
  from: { kind: "agent", name: "dev-build", address: "dev-build@team" }, reference: { ref: "GEN-0042" }, ask: { intent: "decision", questions: [q1], answers: {} }, ...over });
const el = () => fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, querySelectorAll: () => [], addEventListener(t, fn) { this.listeners[t] = fn; } });
function studio(view, items, extra = { delivered: true }) {
  const posts = [];
  const closed = { ...items[0], open: false, ask: { ...items[0].ask, recorded: { text: "Already done.", by: { kind: "you" } } } };
  const ctx = { api: async (/** @type {string} */ _u, /** @type {any} */ o) => (o?.method === "POST" ? (posts.push(o.body), { ok: true, outcome: "recorded", item: closed, sentTo: "dev-build@team", ...extra })
    : { known: true, viewKey: view, items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true, wordsWithPicks: true }),
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } };
  let ac = null;
  const open = async (/** @type {any} */ route, e = el()) => { ac?.abort(); ac = new AbortController(); await needs.main(e, { layer: "current", stream: "all", ...route }, ctx, ac.signal); return e; };
  return { posts, open };
}
const settle = async () => { for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r)); };
const click = (e, dataset) => e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset }) } });
const fake = (t) => t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
const button = (id) => new RegExp(`data-already="${id}">Already done<`);

test("the words", () => {
  assert.equal(NWORDS.alreadyDone, "Already done");
  assert.equal(NWORDS.alreadyWords, "Already done.");
  assert.equal(NWORDS.alreadyTold("dev-build"), "dev-build has been told.");
});

test("a Decide card, closed: Already done sits beside Later; held 5 s with Undo, then one send naming it already done; the card says the asker was told", async (t) => {
  fake(t);
  const id = "qitem-already-closed", s = studio("v-ad1", [decision(id)]);
  const e = await s.open({});
  assert.match(e.innerHTML, button(id));
  assert.match(e.innerHTML, new RegExp(`data-already="${id}">Already done</button><button class="or-btn small" type="button" data-layer="later" data-id="${id}">Later<`), "beside Later, nothing new in between");
  await click(e, { already: id }); await settle();
  assert.match(e.innerHTML, new RegExp(`data-held="${id}"`), "held, with Undo");
  assert.doesNotMatch(e.innerHTML, button(id), "while it's held, Already done isn't offered again");
  t.mock.timers.tick(4999); await settle();
  assert.equal(s.posts.length, 0, "nothing before 5 s");
  t.mock.timers.tick(1); await settle();
  assert.equal(s.posts.length, 1);
  assert.equal(s.posts[0].already, true); assert.equal(s.posts[0].text, "Already done.");
  assert.equal(s.posts[0].choices, undefined, "never the recommendation");
  assert.match(e.innerHTML, /chip ok">Done<\/span>/);
  assert.match(e.innerHTML, /Marked already done\./); assert.match(e.innerHTML, /dev-build has been told\./);
  assert.doesNotMatch(e.innerHTML, /Saved to Decisions/);
});

test("Undo before 5 s: nothing is sent", async (t) => {
  fake(t);
  const id = "qitem-already-undo", s = studio("v-ad2", [decision(id)]);
  const e = await s.open({});
  await click(e, { already: id }); await settle();
  t.mock.timers.tick(2000); await settle();
  await click(e, { undo: id }); await settle();
  t.mock.timers.tick(30_000); await settle();
  assert.equal(s.posts.length, 0);
  assert.match(e.innerHTML, button(id), "the card as it was");
});

test("the open card: Already done beside Later in its own row; a card in two parts has it too", async () => {
  const one = "qitem-already-open", two = "qitem-already-two";
  const e = await studio("v-ad3", [decision(one)]).open({ open: one });
  assert.match(e.innerHTML, new RegExp(`data-already="${one}">Already done</button><button class="btn ghost" type="button" data-layer="later" data-id="${one}">Later<`));
  const f = await studio("v-ad4", [decision(two, { ask: { intent: "decision", questions: [q1, q2], answers: {} } })]).open({});
  assert.match(f.innerHTML, button(two));
});

test("none where it doesn't belong: a To-do (its Done), a permission prompt, an update, a row parked on an agent, a card for a terminal", async () => {
  const todo = "qitem-already-todo";
  const e = await studio("v-ad5", [decision(todo, { ask: { intent: null, questions: [] } })]).open({});
  assert.match(e.innerHTML, new RegExp(`data-done="${todo}">Done<`)); assert.doesNotMatch(e.innerHTML, /data-already=/);
  const others = [
    decision("qitem-already-prompt", { title: null, askedIn: "conversation", permission: { lead: "dev-build asks to run:", command: "npm test" } }),
    decision("qitem-already-update", { ask: { intent: "update", questions: [] }, update: true }),
    decision("qitem-already-parked", { parked: true, assignee: { kind: "agent", address: "dev-build@team" } }),
    decision("qitem-already-term", { askedIn: "conversation", inTerminal: true, permission: { lead: "dev-build asks to run:", command: "npm test" } }),
  ];
  for (const it of others) {
    const f = await studio(`v-${it.id}`, [it]).open({});
    assert.doesNotMatch(f.innerHTML, /data-already=/, it.id);
    const g = await studio(`v-o-${it.id}`, [it]).open({ open: it.id });
    assert.doesNotMatch(g.innerHTML, /data-already=/, `${it.id}, open`);
  }
});

// CodeRabbit A2 on #5538: "has been told" only when Core returned the answer to the asker. Core keeps it on the ask when this OpenRig doesn't
// know the asker's rig, and the receipt says that instead; with neither said (an older answer path), it claims nothing.
test("Already done: 'has been told' only when Core delivered it; kept on the ask is said as kept; unknown says nothing about telling", async (t) => {
  for (const [extra, want, not] of [[{ kept: true }, /It's kept on the ask: this OpenRig doesn't know dev-build's team, so it wasn't passed on\./, /has been told/],
    [{}, null, /has been told|kept on the ask/]]) {
    fake(t);
    const id = `qitem-already-${Object.keys(extra)[0] ?? "none"}`, s = studio(`v-ad-${id}`, [decision(id)], extra);
    const e = await s.open({});
    await click(e, { already: id }); await settle();
    t.mock.timers.tick(5000); await settle();
    assert.match(e.innerHTML, /Marked already done\./);
    if (want) assert.match(e.innerHTML, want);
    assert.doesNotMatch(e.innerHTML, not);
    t.mock.timers.reset(); _dropHolds();
  }
});

test("a permission prompt never offers Already done, wherever it comes from: another machine's native prompt carries no conversation routing (CodeRabbit on #5538)", async () => {
  const id = "qitem-already-perm";
  const perm = decision(id, { permission: { lead: "Run", command: "rm -rf build/" }, machine: "laptop", machineName: "Laptop" });
  // Another machine's card is keyed "<machine>/<id>": no Already done under any key.
  const e = await studio("v-adp", [perm]).open({});
  assert.match(e.innerHTML, /data-pick=/, "its picks are there"); assert.doesNotMatch(e.innerHTML, /data-already=/);
  const open = await studio("v-adp2", [perm]).open({ open: `laptop/${id}` });
  assert.doesNotMatch(open.innerHTML, /data-already=/);
});

test("an ask whose agent has left: Already done is still recorded, and its receipt says the asker wasn't told, never 'has been told' (#5706 with #5538)", async (t) => {
  fake(t);
  const id = "qitem-already-gone", s = studio("v-adg", [decision(id, { senderGone: { note: "dev-build has left this network." } })]);
  const e = await s.open({ open: id });
  assert.match(e.innerHTML, button(id), "still offered: the answer is still recorded");
  await click(e, { already: id }); await settle(); t.mock.timers.tick(5000); await settle();
  assert.equal(s.posts.length, 1); assert.equal(s.posts[0].already, true);
  assert.match(e.innerHTML, /Marked already done\./);
  assert.match(e.innerHTML, /dev-build isn't here now, so it wasn't told\./); assert.doesNotMatch(e.innerHTML, /has been told/);
});
