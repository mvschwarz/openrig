// Ask about a Needs you card inside the card, on a card from another machine (the usual case once machines are paired): the question goes to
// the agent who owns the work there (an Ask row tagged with the card, server/places/machineask.mjs), the thread is that machine's Ask rows
// for the card with their answers, and it's there again after a reload. The page's own renderer and click handler, against invented answers.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs, { keyOf } from "../web/places/needs/index.mjs";
import { remoteAskeeOf, rowsOfLines, threadWhy, peekWhy, askOutcome, cardThreadUrl, cardAskUrl, closedNote } from "../web/places/needs/card-thread.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const signal = new AbortController().signal;
const q1 = { id: "q1", question: "Merge?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] };
const CARD = "item-20261225050000-0123456789abcdef";
const card = (extra = {}) => ({ id: CARD, machine: "parent", title: "Ship the retry fix?", revision: "r1", layer: "current", open: true,
  assignee: { kind: "you", address: "maya@external" }, from: { kind: "agent", name: "builder", address: "builder@team" }, asker: { kind: "agent", name: "builder", address: "builder@team" },
  reference: { ref: "GEN-0001" }, ask: { intent: "decision", questions: [q1], answers: {} }, ...extra });
const body = (items) => ({ known: true, viewKey: "maya", items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true });
const el = () => fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, addEventListener(t, fn) { this.listeners[t] = fn; } });

test("who a card on another machine asks: its owner there, else its asker, else that machine's Advisor; a home card isn't this module's", () => {
  assert.deepEqual(remoteAskeeOf(card()), { kind: "agent", name: "builder", address: "builder@team", machine: "parent" });
  assert.deepEqual(remoteAskeeOf(card({ assignee: { kind: "agent", name: "fixer", address: "fixer@team" } })).address, "fixer@team", "the agent holding it first");
  assert.deepEqual(remoteAskeeOf(card({ asker: null, from: { kind: "person", name: "Sam" } })), { kind: "agent", name: "Advisor · parent", address: "advisor-lead@kernel", machine: "parent" }, "that machine's Advisor, named as the product names one that isn't the default");
  assert.equal(remoteAskeeOf({ ...card(), machine: undefined }), null);
  assert.equal(remoteAskeeOf({ ...card(), machine: "../x" }), null);
  assert.equal(cardThreadUrl({ machine: "parent" }, CARD), `/api/places/machineask/parent/thread?card=${CARD}`);
  assert.equal(cardAskUrl({ machine: "parent" }), "/api/places/machineask/parent");
});

test("the thread's lines as chat rows: yours as You, a teammate's by name, each answer after its question", () => {
  const rows = rowsOfLines([
    { q: "What changed, exactly?", mine: true, by: "maya@external", at: "2026-12-25T05:01:00Z", answer: "The retry waits 2 s now.", answeredAt: "2026-12-25T05:02:00Z" },
    { q: "Tests?", mine: false, by: "Omar", at: "2026-12-25T05:03:00Z", answer: null }, { q: "Who?", mine: false, by: "439f6f043a8fa1eb362574e8@external", at: "2026-12-25T05:04:00Z", answer: null }]);
  assert.deepEqual(rows.map((r) => [r.from, r.by ?? null, r.text]), [["me", null, "What changed, exactly?"], ["agent", null, "The retry waits 2 s now."], ["person", "Omar", "Tests?"], ["person", "A teammate", "Who?"]]);
  // The machine by name, the next step, and a raw reason only when it's a person's sentence.
  assert.equal(threadWhy({ ok: true, state: "fresh", lines: [] }, "Mac mini"), null);
  assert.equal(threadWhy({ ok: true, state: "unreadable", lines: [] }, "Mac mini"), "Mac mini couldn't be reached just now, so this card's conversation can't be shown here. It's still kept on Mac mini.");
  assert.equal(threadWhy({ ok: true, state: "older" }, "Mac mini"), "Mac mini needs a newer OpenRig to show this card's conversation here. Update OpenRig there, and it shows.");
  assert.equal(threadWhy(null), "This card's conversation couldn't be read just now. Check again in a moment.");
  assert.equal(threadWhy({ ok: false, why: "read_through_failed" }), "This card's conversation couldn't be read just now. Check again in a moment.", "a code is never shown");
  assert.equal(threadWhy({ ok: false, why: "That machine isn't connected to your Studio." }), "That machine isn't connected to your Studio.");
  assert.deepEqual(askOutcome({ ok: true, outcome: "sent" }, "Builder"), { status: null, warn: false, sent: true });
  const maybe = askOutcome({ ok: false, outcome: "unknown" }, "Builder");
  assert.equal(maybe.sent, undefined, "maybe sent: the words stay");
  assert.equal(maybe.status, "Not confirmed yet: Builder may not have your question. It's still in the box. Check again shows whether it arrived.");
  assert.equal(askOutcome({ ok: false, outcome: "refused", why: "That agent isn't on Parent now." }, "Builder").status, "Builder couldn't take your question. That agent isn't on Parent now. Try again.");
  assert.equal(askOutcome({ ok: false, outcome: "refused", why: "seat_gone" }, "Builder").status, "Builder couldn't take your question. Try again.", "no code in the words");
});

test("on another machine's card: Ask opens the thread inside the card, the question goes there tagged with the card, and the answer shows", async () => {
  const it = card(), route = { layer: "current", stream: "all", open: keyOf(it) };
  const calls = [];
  let lines = [];
  const ctx = { api: async (u, o) => {
    calls.push([String(u), o?.method ?? "GET", o?.body ?? null]);
    if (String(u).startsWith("/api/places/machineask/parent/thread")) return { ok: true, state: "fresh", lines };
    if (String(u) === "/api/places/machineask/parent" && o?.method === "POST") {
      lines = [{ id: "item-a", q: o.body.text, mine: true, by: "maya@external", at: "2026-12-25T05:01:00Z", answer: null }];
      return { ok: true, outcome: "sent", id: "item-a" };
    }
    return body([it]);
  }, href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} }, has: () => true, lead: "lead@home" };
  const e = el();
  await needs.main(e, route, ctx, signal);
  assert.match(e.innerHTML, /data-tstart="parent\/item-20261225050000-0123456789abcdef"[^>]*>Ask builder</);
  assert.doesNotMatch(e.innerHTML, /your lead|Ask lead@home/);
  await e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { tstart: keyOf(it) } }) } });
  assert.ok(calls.some(([u]) => u === `/api/places/machineask/parent/thread?card=${CARD}`), "the thread is read from the card's machine");
  assert.match(e.innerHTML, /class="thread"/);
  assert.ok(!calls.some(([u]) => u.includes("/api/studio/agents/")), "never home's conversations for another machine's agent");
  // Type and Ask: the box's words go as an Ask row with the card's id.
  e.querySelector = (sel) => (sel.startsWith("textarea[data-tq=") ? { value: "What changed, exactly?" } : null);
  await e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { tsend: keyOf(it) } }) } });
  const sent = calls.find(([u, m]) => u === "/api/places/machineask/parent" && m === "POST");
  assert.deepEqual(sent[2], { seat: "builder@team", text: "What changed, exactly?", card: CARD });
  assert.match(e.innerHTML, /What changed, exactly\?/);
  assert.match(e.innerHTML, /Waiting for builder to answer/);
  // The agent answers (closes its Ask row): the next read shows it under the question.
  lines = [{ ...lines[0], answer: "The retry waits 2 s now. Diff: https://example.com/pr/1", answeredAt: "2026-12-25T05:02:00Z" }];
  await e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { tcheck: keyOf(it) } }) } });
  assert.match(e.innerHTML, /The retry waits 2 s now/);
  assert.match(e.innerHTML, /Ask a follow-up/);
  assert.match(e.innerHTML, /Open builder's work →/);
});

test("the thread is saved with the card: reopening it after a reload shows every question and answer, a teammate's by name", async () => {
  const it = card(), route = { layer: "current", stream: "all", open: keyOf(it) };
  const lines = [{ id: "item-a", q: "What changed?", mine: false, by: "Omar", at: "2026-12-25T05:01:00Z", answer: "Just the retry.", answeredAt: "2026-12-25T05:02:00Z" }];
  const ctx = { api: async (u) => (String(u).startsWith("/api/places/machineask/parent/thread") ? { ok: true, state: "fresh", lines } : body([it])),
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} }, has: () => true };
  const e = el();
  await needs.main(e, route, ctx, signal);
  for (let n = 0; n < 20 && !/Just the retry/.test(e.innerHTML); n++) await new Promise((r) => setTimeout(r, 5));
  assert.match(e.innerHTML, /Omar[^<]*<\/span><div class="tx">What changed\?/, "a teammate's question, by name");
  assert.match(e.innerHTML, /Just the retry\./);
  // A card nobody asked about opens no thread (its own card: the page keeps its notes for the visit, as a reload wouldn't).
  const other = card({ id: "item-20261225060000-fedcba9876543210" }), quiet = el();
  await needs.main(quiet, { ...route, open: keyOf(other) }, { ...ctx, api: async (u) => (String(u).startsWith("/api/places/machineask/") ? { ok: true, state: "fresh", lines: [] } : body([other])) }, signal);
  await new Promise((r) => setTimeout(r, 20));
  assert.doesNotMatch(quiet.innerHTML, /class="thread"/);
});

// Before: a question closed without an answer said "Waiting…" for good; one failed read hid the conversation; an
// answer's path was looked up in home's Files.
test("a question closed without an answer, or passed on, says so and the thread stops waiting; a held-up one still waits", () => {
  const q = { q: "What changed?", mine: true, at: "2026-12-25T05:01:00Z", answer: null };
  assert.deepEqual(rowsOfLines([{ ...q, state: "handed-off", closure: "handed_off_to" }], "Builder").at(-1), { from: "note", text: "Builder passed this on to someone else.", at: "" });
  for (const st of ["done", "canceled", "failed"]) assert.deepEqual(rowsOfLines([{ ...q, state: st }], "Builder").at(-1), { from: "note", text: "Builder closed this without an answer.", at: "", again: true, q: "What changed?" }, st);
  assert.deepEqual(closedNote({ state: "blocked" }, "Builder"), { from: "note", text: "Builder is held up on this.", at: "", waiting: true });
  assert.equal(closedNote({ state: "pending" }, "Builder"), null);
  assert.equal(rowsOfLines([{ ...q, state: "done", answer: "Just the retry." }], "Builder").at(-1).from, "agent", "an answer is never a note");
});

test("on another machine's card: a closed question stops the wait, a failed re-read keeps what was read, and an answer's path is never home's file", async () => {
  const it = card({ id: "item-20261225070000-1111111111111111" }), route = { layer: "current", stream: "all", open: keyOf(it) };
  let res = { ok: true, state: "fresh", lines: [{ id: "item-a", q: "Which file?", mine: true, at: "2026-12-25T05:01:00Z", state: "done",
    answer: "See /home/ada/gift-cards/tests.txt for the run.", answeredAt: "2026-12-25T05:02:00Z" }] };
  const homeReads = [];
  const ctx = { api: async (u) => { if (String(u).startsWith("/api/places/machineask/parent/thread")) return res;
      if (String(u).startsWith("/api/studio/files/")) { homeReads.push(String(u)); return { ok: true, file: { root: "work", path: "tests.txt" } }; } return body([it]); },
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} }, has: () => true };
  const e = el();
  await needs.main(e, route, ctx, signal);
  await e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { tstart: keyOf(it) } }) } });
  assert.match(e.innerHTML, /See \/home\/ada\/gift-cards\/tests\.txt for the run\./);
  assert.equal(homeReads.length, 0, "never looked up in home's Files");
  // The machine goes away: Check again keeps the question and answer, with the line underneath.
  res = { ok: true, state: "unreadable", lines: [] };
  await e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { tcheck: keyOf(it) } }) } });
  assert.match(e.innerHTML, /Which file\?/); assert.match(e.innerHTML, /gift-cards/);
  assert.match(e.innerHTML, /parent couldn't be reached just now\. This is the conversation as last read\./, "never 'can't be shown' over what's shown");
  assert.doesNotMatch(e.innerHTML, /can't be shown here/);
  // A question the agent closed with no words: said, never "Waiting…".
  res = { ok: true, state: "fresh", lines: [{ id: "item-b", q: "And the tests?", mine: true, at: "2026-12-25T05:03:00Z", state: "done", answer: null }] };
  await e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { tcheck: keyOf(it) } }) } });
  assert.match(e.innerHTML, new RegExp(`builder closed this without an answer\\. <button class="or-link" type="button" data-tagain="${keyOf(it)}" data-q="And the tests\\?">Ask again\\?</button>`), "the seat named as written; Ask again is a control carrying the question");
  // Pressed: that question is back in the box, ready to edit and send.
  const box = { value: "", focus() { this.focused = true; } };
  e.querySelector = (sel) => (sel.startsWith("textarea[data-tq=") ? box : null);
  await e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { tagain: keyOf(it), q: "And the tests?" } }) } });
  assert.equal(box.value, "And the tests?"); assert.equal(box.focused, true);
  // Words already typed stay: it fills only an empty box.
  box.value = "Actually, ship it if"; box.focused = false;
  await e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { tagain: keyOf(it), q: "And the tests?" } }) } });
  assert.equal(box.value, "Actually, ship it if"); assert.equal(box.focused, true);
  assert.doesNotMatch(e.innerHTML, /Waiting for builder to answer/);
  assert.doesNotMatch(e.innerHTML, /couldn't be reached just now/, "a good read clears the line");
});

// Each of these failed before its fix.
const click = (e, ds) => e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: ds }) } });
const settle = async (e, re) => { for (let n = 0; n < 20 && !re.test(e.innerHTML); n++) await new Promise((r) => setTimeout(r, 5)); };

test("home's no-conversation for an address never takes Ask away from another machine's agent with that address", async () => {
  const home = card({ id: "item-20261225080000-2222222222222222", machine: undefined }), lap = card({ id: "item-20261225080000-3333333333333333", machine: "laptop" });
  const calls = [];
  const ctx = { api: async (u) => { calls.push(String(u)); if (String(u).includes("/conversation")) return { ok: false };
      if (String(u).startsWith("/api/places/machineask/laptop/thread")) return { ok: true, state: "fresh", lines: [{ id: "item-l", q: "Laptop question?", mine: true, at: "2026-12-25T05:01:00Z", state: "done", answer: "Laptop answer.", answeredAt: "2026-12-25T05:02:00Z" }] }; return body([home, lap]); },
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} }, has: (m) => m !== "network", lead: "lead@home" };
  const e = el();
  await needs.main(e, { layer: "current", stream: "all", open: keyOf(home) }, ctx, signal);
  await click(e, { tstart: keyOf(home) });
  assert.ok(calls.some((u) => u === "/api/studio/agents/builder%40team/conversation"), "home's card probes home's conversation");
  const e2 = el();
  await needs.main(e2, { layer: "current", stream: "all", open: keyOf(lap) }, ctx, signal);
  await settle(e2, /Laptop answer\./);
  assert.match(e2.innerHTML, /Laptop answer\./, "its saved thread opens by itself, as any card's does (home's no-conversation isn't the laptop's)");
  const before = calls.length;
  await click(e2, { tcheck: keyOf(lap) });
  assert.ok(!calls.slice(before).some((u) => u.includes("/conversation")), "no home conversation probe for another machine's card");
  assert.ok(calls.slice(before).some((u) => u.startsWith("/api/places/machineask/laptop/thread")), "its thread opens");
});

test("another machine's agent is never read from home's roster; an answered card keeps reading, so a teammate's later question shows by itself", async (t) => {
  const it = card({ id: "item-20261225080000-4444444444444444" }), route = { layer: "current", stream: "all", open: keyOf(it) };
  let reads = 0;
  let lines = [{ id: "item-a", q: "Done?", mine: true, at: "2026-12-25T05:01:00Z", state: "done", answer: "Yes, merged.", answeredAt: "2026-12-25T05:02:00Z" }];
  const ctx = { api: async (u) => { if (String(u) === "/api/studio/agents") return { agents: [{ id: "builder@team", about: { activity: "needs-input" } }] };
      if (String(u).startsWith("/api/places/machineask/parent/thread")) { reads++; return { ok: true, state: "fresh", lines }; } return body([it]); },
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} }, has: () => true };
  const e = el();
  await needs.main(e, route, ctx, signal);
  await settle(e, /Yes, merged\./);
  t.mock.timers.enable({ apis: ["setTimeout"] });   // before the read that would schedule the next one
  await click(e, { tcheck: keyOf(it) });
  assert.match(e.innerHTML, /Yes, merged\./);
  assert.doesNotMatch(e.innerHTML, /waiting on a choice in its terminal/, "home's builder@team at a choice is someone else");
  assert.match(e.innerHTML, new RegExp(`data-tcheck="${keyOf(it)}"`), "Check again, as for an idle agent");
  // A teammate asks in another Studio: the open card shows it without Check again.
  lines = [...lines, { id: "item-b", q: "And the docs?", mine: false, by: "Omar", at: "2026-12-25T05:03:00Z", state: "pending", answer: null }];
  const n = reads;
  for (let k = 0; k < 4; k++) { t.mock.timers.tick(30000); await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); }
  t.mock.timers.reset();
  assert.ok(reads > n, "another machine's card keeps reading while it's open");
  assert.match(e.innerHTML, /And the docs\?/);
  assert.doesNotMatch(e.innerHTML, /waiting on a choice in its terminal/);
});

test("a teammate's question last in the thread is still waiting on the agent", async () => {
  const it = card({ id: "item-20261225080000-5555555555555555" }), route = { layer: "current", stream: "all", open: keyOf(it) };
  const lines = [{ id: "item-a", q: "Tests green?", mine: false, by: "Omar", at: "2026-12-25T05:01:00Z", state: "pending", answer: null }];
  const ctx = { api: async (u) => (String(u).startsWith("/api/places/machineask/parent/thread") ? { ok: true, state: "fresh", lines } : body([it])),
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} }, has: () => true };
  const e = el();
  await needs.main(e, route, ctx, signal);
  await click(e, { tstart: keyOf(it) });
  assert.match(e.innerHTML, /Omar[^<]*<\/span><div class="tx">Tests green\?/);
  assert.match(e.innerHTML, /Waiting for builder to answer/);
});

test("an unconfirmed Ask says so, and once the thread shows the question arrived, that line goes", async () => {
  const it = card({ id: "item-20261225080000-6666666666666666" }), route = { layer: "current", stream: "all", open: keyOf(it) };
  let lines = [];
  const ctx = { api: async (u, o) => { if (String(u).startsWith("/api/places/machineask/parent/thread")) return { ok: true, state: "fresh", lines };
      if (o?.method === "POST") return { ok: false, outcome: "unknown" }; return body([it]); },
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} }, has: () => true };
  const e = el();
  await needs.main(e, route, ctx, signal);
  await click(e, { tstart: keyOf(it) });
  e.querySelector = (sel) => (sel.startsWith("textarea[data-tq=") ? { value: "Ready to ship?" } : null);
  await e.listeners.input({ target: { closest: (sel) => (sel === "textarea[data-tq]" ? { dataset: { tq: keyOf(it) }, value: "Ready to ship?" } : null) } });
  await click(e, { tsend: keyOf(it) });
  assert.match(e.innerHTML, /Not confirmed yet: builder may not have your question\./);
  assert.match(e.innerHTML, new RegExp(`data-tsend="${keyOf(it)}"[^>]*>Ask</button> <button class="or-link" type="button" data-tcheck="${keyOf(it)}">Check again<`), "Check again beside Ask, as the words say");

  lines = [{ id: "item-a", q: "Ready to ship?", mine: true, at: "2026-12-25T05:01:00Z", state: "pending", answer: null }];
  await click(e, { tcheck: keyOf(it) });
  assert.match(e.innerHTML, /Ready to ship\?/);
  assert.doesNotMatch(e.innerHTML, /Not confirmed yet/, "it arrived");
  // It arrived: no Check again beside Ask (the box's words go too; .value isn't in the Node markup, the same `arrived` clears both).
  assert.doesNotMatch(e.innerHTML, new RegExp(`data-tcheck="${keyOf(it)}">Check again<`));
});

// A passed-on question is the new agent's.
test("a passed-on question: who passed it to whom, the wait and the answer under the new agent's name", () => {
  const base = { q: "Up to how much?", mine: true, at: "2026-12-25T05:01:00Z", passedFrom: "payments-lead@team", to: "risk@team" };
  assert.deepEqual(rowsOfLines([{ ...base, state: "pending", answer: null }], "payments-lead").slice(1),
    [{ from: "note", text: "payments-lead passed this to risk.", at: "", waiting: true, who: "risk" }]);
  assert.deepEqual(rowsOfLines([{ ...base, state: "done", answer: "Yes, up to $250.", answeredAt: "2026-12-25T05:05:00Z" }], "payments-lead").slice(1),
    [{ from: "note", text: "payments-lead passed this to risk.", at: "" }, { from: "agent", text: "Yes, up to $250.", at: "2026-12-25T05:05:00Z", by: "risk" }]);
  assert.equal(rowsOfLines([{ ...base, state: "canceled", answer: null }], "payments-lead").at(-1).text, "risk closed this without an answer.");
  assert.deepEqual(rowsOfLines([{ ...base, state: "blocked", answer: null }], "payments-lead").at(-1), { from: "note", text: "risk is held up on this.", at: "", waiting: true, who: "risk" });
});

test("on the card: a passed-on question waits on the new agent by name and shows its answer under that name", async () => {
  const it = card({ id: "item-20261225090000-7777777777777777" }), route = { layer: "current", stream: "all", open: keyOf(it) };
  let lines = [{ id: "item-a", q: "Up to how much?", mine: true, at: "2026-12-25T05:01:00Z", state: "pending", answer: null, passedFrom: "builder@team", to: "risk@team" }];
  const ctx = { api: async (u) => (String(u).startsWith("/api/places/machineask/parent/thread") ? { ok: true, state: "fresh", lines } : body([it])),
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} }, has: () => true };
  const e = el();
  await needs.main(e, route, ctx, signal);
  await click(e, { tstart: keyOf(it) });
  assert.match(e.innerHTML, /builder passed this to risk\./);
  assert.match(e.innerHTML, /Waiting for risk to answer/);
  assert.doesNotMatch(e.innerHTML, /Waiting for builder to answer/);
  lines = [{ ...lines[0], state: "done", answer: "Yes, up to $250.", answeredAt: "2026-12-25T05:05:00Z" }];
  await click(e, { tcheck: keyOf(it) });
  assert.match(e.innerHTML, /<b>risk<\/b>[^<]*<\/span><div class="tx">[^]*Yes, up to \$250\./, "the answer under risk's name");
});

test("a closed question keeps its note while the card keeps reading; a 'couldn't be reached' clears once the machine is back; the work link names the card only for its holder", async (t) => {
  const it = card({ id: "item-20261225090000-8888888888888888" }), route = { layer: "current", stream: "all", open: keyOf(it) };
  let reads = 0, down = false;
  const lines = [{ id: "item-a", q: "Still needed?", mine: true, at: "2026-12-25T05:01:00Z", state: "canceled", answer: null }];
  const ctx = { api: async (u) => { if (String(u).startsWith("/api/places/machineask/parent/thread")) { reads++; return down ? { ok: true, state: "unreadable", lines: [] } : { ok: true, state: "fresh", lines }; } return body([it]); },
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} }, has: () => true };
  const e = el();
  await needs.main(e, route, ctx, signal);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await click(e, { tstart: keyOf(it) });
  assert.match(e.innerHTML, /builder closed this without an answer\. <button[^>]*data-tagain=[^>]*data-q="Still needed\?"[^>]*>Ask again\?<\/button>/);
  // The machine goes away and comes back: the line comes and goes on the card's own reads (it used to stay until asked).
  down = true;
  for (let k = 0; k < 2; k++) { t.mock.timers.tick(30000); await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); }
  assert.match(e.innerHTML, /parent couldn't be reached just now\. This is the conversation as last read\./);
  down = false;
  for (let k = 0; k < 2; k++) { t.mock.timers.tick(30000); await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); }
  t.mock.timers.reset();
  assert.doesNotMatch(e.innerHTML, /couldn't be reached just now/, "cleared without Check again");
  assert.match(e.innerHTML, /closed this without an answer/, "the closed note stays");
  // builder asked this card (it isn't holding it): its work link doesn't claim the card is there.
  assert.match(e.innerHTML, /href="\/agents\/m%3Aparent%3Abuilder%40team\?tab=work"/);
  const held = card({ id: "item-20261225090000-9999999999999999", assignee: { kind: "agent", name: "builder", address: "builder@team" } }), e2 = el();
  await needs.main(e2, { ...route, open: keyOf(held) }, { ...ctx, api: async (u) => (String(u).includes("/thread") ? { ok: true, state: "fresh", lines } : body([held])) }, signal);
  await click(e2, { tstart: keyOf(held) });
  assert.match(e2.innerHTML, new RegExp(`tab=work&amp;item=${held.id}`), "the agent holding it: its work, at this card");
});

test("opening a card whose machine can't be reached says so on the card, before anyone presses Ask", async () => {
  const it = card({ id: "item-20261225100000-aaaaaaaaaaaaaaaa" }), route = { layer: "current", stream: "all", open: keyOf(it) };
  let res = { ok: true, state: "unreadable", lines: [] };
  const ctx = { api: async (u) => (String(u).startsWith("/api/places/machineask/parent/thread") ? res : body([it])),
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} }, has: () => true };
  const e = el();
  await needs.main(e, route, ctx, signal);
  await settle(e, /data-peek-why/);
  assert.match(e.innerHTML, /data-peek-why>parent couldn't be reached just now, so any questions about this card can't be shown here\.<\/p>/);
  assert.match(e.innerHTML, new RegExp(`data-tstart="${keyOf(it)}"[^>]*>Ask builder<`), "Ask is still there");
  assert.equal(peekWhy({ ok: true, state: "older", lines: [] }, "Mac mini"), "Mac mini needs a newer OpenRig to show questions about this card here. Update OpenRig there, and they show.");
  assert.equal(peekWhy(null, "Mac mini"), "Questions about this card couldn't be read just now. Check again in a moment.");
  assert.equal(peekWhy({ ok: true, state: "fresh", lines: [] }, "Mac mini"), null);
});
