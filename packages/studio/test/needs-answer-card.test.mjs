// The page's own answer callback and card renderer, against the outcomes the
// repaired server returns. Decided only when the item Core returns after the answer is closed; an open item keeps its remaining questions
// usable; a sent answer whose item couldn't be read afterwards is unconfirmed, never Decided. Checked after the response and again after a
// same-session redraw.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs, { answerTiming, holdsAnswer, answerWords, ANSWER_WORDS, readDraft, decisionOf } from "../web/places/needs/index.mjs";
import * as needsPage from "../web/places/needs/index.mjs";
import { fakeEl } from './browser/tpl-string.mjs';   // Needs draws with lit-html; this keeps its HTML as text

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const signal = new AbortController().signal;
const q1 = { id: "q1", question: "Approve?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] };
const q2 = { id: "q2", question: "When?", options: [{ id: "now", label: "Now" }, { id: "later", label: "Later" }] };
const itemOf = (id, extra = {}) => ({ id, title: `Plan ${id}`, revision: "dr-1", layer: "current", open: true, assignee: { kind: "you", address: "maya@external" },
  from: { kind: "agent", name: "impl", address: "impl@team" }, reference: { ref: "GEN-0001" },
  ask: { intent: "decision", questions: [q1, q2], answers: { q1: "yes" } }, ...extra });
const body = (viewKey, items) => ({ known: true, viewKey, items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true });
const ctxOf = (viewKey, items, answer) => ({ api: async (_u, o) => (o?.method === "POST" ? answer : body(viewKey, items)), href: () => "/needs", badge() {}, go() {},
  store: { get: () => null, set() {} } });
const el = () => fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, addEventListener(t, fn) { this.listeners[t] = fn; } });

test("a confirmed cross-person answer keeps its declared attribution through the receipt redraw", async () => {
  const i = itemOf("qitem-cross-person-receipt");
  const recorded = { ...i, open: false, answeredFor: { kind: "person", name: "Maya" },
    ask: { ...i.ask, recorded: { text: "Yes", by: { kind: "person", name: "Sam" }, provenance: null } } };
  const draws = await answered("maya", [i], { ok: true, outcome: "recorded", item: recorded }, []);
  for (const html of draws) assert.match(html, /For Maya · answered as Sam/);
});

test("a collapsed Decided card names both the addressee and declared answerer", async () => {
  const i = itemOf("qitem-cross-person-decided", { open: false, answeredFor: { kind: "person", name: "Maya" },
    ask: { recorded: { text: "Recorded", by: { kind: "person", name: "Sam" }, provenance: null } } });
  const e = el();
  await needs.main(e, { layer: "decided", stream: "all" }, ctxOf("maya", [i], null), signal);
  assert.match(e.innerHTML, /For Maya · answered as Sam/);
});
// Answer q1 on the open card through the page's own click handler, as a person does: its option, then Decide (the button pressed is
// `press`). A seat's permission prompt in the person's conversation answers on the option itself.
const decideYes = async (/** @type {any} */ e, /** @type {string} */ k, /** @type {any} */ press = {}, prompt = false) => {
  const opt = e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset: { opt: k, q: "q1", o: "yes" } }) } });
  if (prompt) return opt;
  await opt;
  return e.listeners.click({ target: { closest: () => Object.assign(press, { disabled: false, dataset: { decide: k } }) } });
};
// Answer q1, then draw the view again the way the shell does (twice: the same-session redraw).
async function answered(viewKey, items, answer, after = items) {
  const e = el(), route = { layer: "current", stream: "all", open: items[0].id };
  await needs.main(e, route, ctxOf(viewKey, items, answer), signal);
  await decideYes(e, items[0].id, {}, !!items[0].permission && items[0].askedIn === "conversation");
  const draws = [];
  for (let n = 0; n < 2; n++) { await needs.main(e, route, ctxOf(viewKey, after, answer), signal); draws.push(e.innerHTML); }
  return draws;
}

test("an 'already' answer on an open two-question item keeps q2 usable, never Decided, across redraws", async () => {
  const it = itemOf("ask-open-already");
  for (const html of await answered("v-already", [it], { ok: true, outcome: "already", item: { ...it } })) {
    assert.doesNotMatch(html, /chip ok">Answered/, "not Decided while q2 waits");
    assert.match(html, /data-opt="ask-open-already" data-q="q2"/, "q2's options are still usable");
    assert.match(html, /already answered\. The rest still waits on you\./);
  }
});

test("a 'recorded' answer whose item couldn't be read afterwards is unconfirmed, with Check, never Decided", async () => {
  const it = itemOf("ask-unread", { ask: { intent: "decision", questions: [q1], answers: null } });
  for (const html of await answered("v-unread", [it], { ok: true, outcome: "recorded", item: null })) {
    assert.doesNotMatch(html, /chip ok">Answered/);
    assert.match(html, /Not confirmed yet\. Checking whether your answer was saved/, "the page's own escaped words");
    assert.match(html, /data-check="ask-unread"/);
  }
});

test("a 'recorded' answer whose item Core holds closed is Decided, and stays Decided after the item leaves the list", async () => {
  const it = itemOf("ask-closed", { ask: { intent: "decision", questions: [q1], answers: null } });
  for (const html of await answered("v-closed", [it], { ok: true, outcome: "recorded", item: { ...it, open: false, state: "done" } }, [])) {
    assert.match(html, /chip ok">Answered/); assert.match(html, /Plan ask-closed/);
  }
});

test("an unconfirmed answer stays visible with Check when the item leaves the waiting list", async () => {
  const it = itemOf("ask-unread-closed", { ask: { intent: "decision", questions: [q1], answers: null } });
  for (const html of await answered("v-unread-closed", [it], { ok: true, outcome: "recorded", item: null }, [])) {
    assert.doesNotMatch(html, /chip ok">Answered/);
    assert.match(html, /Plan ask-unread-closed/);
    assert.match(html, /Not confirmed yet\. Checking whether your answer was saved/);
    assert.match(html, /data-check="ask-unread-closed"/);
    assert.doesNotMatch(html, /data-decide="ask-unread-closed"/, "no second answer from a retained status");
  }
});

// An ok:false unknown answer (a timeout after sending) keeps its receipt when Core closed the item and the list drops it.
test("an unknown answer (ok:false) stays visible with Check when the item leaves the waiting list", async () => {
  const it = itemOf("ask-timeout-closed", { ask: { intent: "decision", questions: [q1], answers: null } });
  for (const html of await answered("v-timeout-closed", [it], { ok: false, outcome: "unknown", why: "Your answer isn't confirmed. Check the item before answering again." }, [])) {
    assert.doesNotMatch(html, /chip ok">Answered/);
    assert.match(html, /Plan ask-timeout-closed/);
    assert.match(html, /Not confirmed yet\. Checking whether your answer was saved/);
    assert.match(html, /data-check="ask-timeout-closed"/);
    assert.doesNotMatch(html, /data-decide="ask-timeout-closed"/);
  }
});

// With the daemon overloaded, a Decide waited with no word on the page, and the
// tunnel's 524 read as 'refused'. Now a gateway error is unconfirmed, the page checks once on its own by sending the same answer again
// (same operation id and revision), and says plainly whether it was saved.
async function answeredThen(viewKey, items, answers) {
  const e = el(), route = { layer: "current", stream: "all", open: items[0].id };
  let n = 0;
  const ctx = { ...ctxOf(viewKey, items, null), api: async (_u, o) => (o?.method === "POST" ? answers[Math.min(n++, answers.length - 1)] : body(viewKey, items)) };
  await needs.main(e, route, ctx, signal);
  await decideYes(e, items[0].id);
  await needs.main(e, route, ctx, signal); const first = e.innerHTML;
  for (let k = 0; k < 50 && n < 2; k++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 10));
  await needs.main(e, route, ctx, signal);
  return { first, after: e.innerHTML, posts: n };
}

test("a gateway timeout on Decide is unconfirmed (never 'refused'); the check that finds it closed shows it Decided", async () => {
  const was = answerTiming.recheckMs; answerTiming.recheckMs = 0;
  try {
    const it = itemOf("ask-524", { ask: { intent: "decision", questions: [q1] } });
    const closedItem = { ...it, open: false, ask: { ...it.ask, answers: { q1: "yes" }, recorded: { text: "Yes", by: { kind: "you" }, provenance: null } } };
    const r = await answeredThen("v-524", [it], [{ ok: false, status: 524, why: "This couldn't be loaded right now." }, { ok: false, status: 409, outcome: "changed", why: "This is done now.", item: closedItem }]);
    assert.match(r.first, /Not confirmed yet\. Checking whether your answer was saved/);
    assert.doesNotMatch(r.first, /couldn(?:&#39;|')t be loaded right now/, "a 524 isn't shown as a refusal");
    assert.equal(r.posts, 2, "checked once, by sending the same answer again");
    assert.match(r.after, /chip ok">Answered/, "the first answer had landed: Decided");
  } finally { answerTiming.recheckMs = was; }
});

test("when the check can't confirm either, the card says so and to try again; nothing else is sent", async () => {
  const was = answerTiming.recheckMs; answerTiming.recheckMs = 0;
  try {
    const it = itemOf("ask-still-down", { ask: { intent: "decision", questions: [q1] } });
    const r = await answeredThen("v-down", [it], [{ ok: false, status: 0, why: "This machine isn't answering." }, { ok: false, status: 0, why: "This machine isn't answering." }]);
    assert.match(r.after, /Not confirmed: OpenRig isn(?:&#39;|')t answering right now\. Your choice is kept here\. Press Decide to try again; it won(?:&#39;|')t be saved twice\./);
    assert.equal(r.posts, 2, "one automatic check, no more");
    assert.doesNotMatch(r.after, /chip ok">Answered/);
  } finally { answerTiming.recheckMs = was; }
});

// The server answers EVERY closed item 'changed', whoever closed it. The check shows Decided only when Core's
// closed item holds this answer; closed some other way, the card says the server's why and keeps the choice.
test("the check never shows Decided for an item someone else closed: another option, or another person's words", async () => {
  const was = answerTiming.recheckMs; answerTiming.recheckMs = 0;
  try {
    const it = itemOf("ask-closed-by-other", { ask: { intent: "decision", questions: [q1] } });
    const otherwise = { ...it, open: false, ask: { ...it.ask, answers: { q1: "no" }, recorded: { text: "No", by: { kind: "person", name: "Sam" }, provenance: null } } };
    const r = await answeredThen("v-other", [it], [{ ok: false, status: 524 }, { ok: false, status: 409, outcome: "changed", why: "This is done now.", item: otherwise }]);
    assert.equal(r.posts, 2);
    assert.doesNotMatch(r.after, /chip ok">Answered/, "not Decided: Core recorded No, from Sam");
    assert.match(r.after, /This is done now\./, "the server's why");
  } finally { answerTiming.recheckMs = was; }
});

test("holdsAnswer: every chosen option, or the same typed words; nothing else", () => {
  const item = (answers, text) => ({ open: false, ask: { answers, recorded: text == null ? null : { text } } });
  assert.equal(holdsAnswer(item({ q1: "yes", q2: "now" }), { choices: { q1: "yes", q2: "now" } }), true);
  assert.equal(holdsAnswer(item({ q1: "yes", q2: "later" }), { choices: { q1: "yes", q2: "now" } }), false, "one option differs");
  assert.equal(holdsAnswer(item(null), { choices: { q1: "yes" } }), false, "no answers recorded");
  assert.equal(holdsAnswer(item(null, "Python, but Node for the web UI"), { text: " Python, but Node for the web UI " }), true);
  assert.equal(holdsAnswer(item(null, "Node"), { text: "Python" }), false);
  assert.equal(holdsAnswer(item(null, null), { text: "Python" }), false);
});

// The server now answers a closed ask of the person's 'changed' WITH the item on any send, so an answer
// that already landed (a second tab, a re-send) is Decided on the first try, and a canceled ask's words stay on the page with Copy.
test("a first send that finds THIS answer already recorded (another tab) is Decided, not refused", async () => {
  const it = itemOf("ask-other-tab", { ask: { intent: "decision", questions: [q1], answers: null } });
  const closedItem = { ...it, open: false, ask: { ...it.ask, answers: { q1: "yes" }, recorded: { text: "Yes", by: { kind: "you" }, provenance: null } } };
  for (const html of await answered("v-other-tab", [it], { ok: false, status: 409, outcome: "changed", why: "This was already answered, so your answer wasn't sent.", item: closedItem }, [])) {
    assert.match(html, /chip ok">Answered/);
    assert.doesNotMatch(html, /data-not-sent/);
  }
});

// A queue ask answered differently meanwhile (another tab, another person, Slack): Core doesn't say where, so the card names no place,
// but says when and shows the words given; what the person chose here stays with Copy. Never "Already answered in elsewhere".
test("a queue ask answered differently meanwhile: 'Already answered', when, the words given there, and this answer to copy", async () => {
  const it = itemOf("ask-answered-elsewhere", { ask: { intent: "decision", questions: [q1], answers: null } });
  const at = new Date(Date.now() - 3 * 60_000).toISOString();
  const closedItem = { ...it, open: false, ask: { ...it.ask, answers: { q1: "no" }, recorded: { text: "No", at, by: { kind: "person", name: "Sam" }, provenance: null } } };
  for (const html of await answered("v-elsewhere", [it], { ok: false, status: 409, outcome: "changed", why: "This was already answered, so your answer wasn't sent.", item: closedItem,
    already: { place: "elsewhere", at, words: "No" } }, [])) {
    assert.match(html, /data-answered-elsewhere/);
    assert.match(html, /Already answered · 3 min ago/);
    assert.doesNotMatch(html, /answered in elsewhere|Already answered in ·/);
    assert.match(html, /<div class="nd-words">No<\/div>/);
    assert.match(html, /<blockquote class="nd-unsent">Yes<\/blockquote>/, "the person's choice here, not sent");
    assert.match(html, /data-copy="Yes">/);
  }
});

test("an ask canceled after the page loaded: the card says so and keeps the person's words to copy; nothing is answered", async () => {
  const it = itemOf("ask-canceled", { ask: { intent: "decision", questions: [q1], answers: null } });
  const canceled = { ...it, open: false, canceled: true, ask: { ...it.ask, answers: {} } };
  for (const html of await answered("v-canceled", [it], { ok: false, status: 409, outcome: "changed", why: "This was canceled, so your answer wasn't sent.", item: canceled }, [])) {
    assert.doesNotMatch(html, /chip ok">Answered/);
    assert.match(html, /data-not-sent/);
    assert.match(html, /Plan ask-canceled/);
    assert.match(html, /This was canceled, so your answer wasn(?:&#39;|')t sent\./);
    assert.match(html, /<blockquote class="nd-unsent">Yes\.<\/blockquote>/, "the person's choice, as words");
    assert.match(html, /data-copy="Yes\.">Copy your answer/);
    assert.doesNotMatch(html, /data-decide="ask-canceled"/, "a closed item is never answered from here");
  }
});

test("part of an answer recorded, then another tab answered the rest and closed the ask: the card keeps the unsent part to copy", async () => {
  const it = itemOf("ask-partly-closed", { ask: { intent: "decision", questions: [q1], answers: null } });
  const closedElsewhere = { ...it, open: false, ask: { ...it.ask, answers: { q1: "no" } } };
  for (const html of await answered("v-partly", [it], { ok: false, status: 409, outcome: "refused", partlySent: true,
    why: "Part of your answer was recorded; Approve? has an answer already, so the rest wasn't sent. Your words are still here.", item: closedElsewhere }, [])) {
    assert.match(html, /data-not-sent/, "kept as a receipt after the list drops the closed card");
    assert.match(html, /Part of your answer was recorded/);
    assert.match(html, /<blockquote class="nd-unsent">Yes\.<\/blockquote>/, "what wasn't sent, to copy");
    assert.match(html, /data-copy="Yes\.">Copy your answer/);
  }
});

// An answer whose reply was lost, then an automatic check that couldn't read its machine: the card leaves the list (the ask closed with
// this answer there) and only Check is left. Check sends the same answer again, so it's found closed with this answer and shown Decided;
// a plain re-read would only see the card gone.
test("Check on an unconfirmed answer whose card left the list sends the same answer again; the answer that landed shows Decided", async () => {
  const was = answerTiming.recheckMs; answerTiming.recheckMs = 0;
  try {
    const it = itemOf("ask-landed-unheard", { machine: "laptop", ask: { intent: "decision", questions: [q1] } });
    const closedItem = { ...it, open: false, ask: { ...it.ask, answers: { q1: "yes" }, recorded: { text: "Yes", by: { kind: "you" }, provenance: null } } };
    const answers = [{ ok: false, status: 0, why: "Lost." }, { ok: false, status: 503, outcome: "unread", why: "This item couldn't be read, so nothing was sent." },
      { ok: false, status: 409, outcome: "changed", why: "This is done now.", item: closedItem }];
    let items = [it], n = 0; const sent = [];
    const k0 = `laptop/${it.id}`, e = el(), route = { layer: "current", stream: "all", open: k0 };
    const kept = new Map();   // the page's own store, as in a browser: an answer's operation id is kept per intended answer
    const ctx = { ...ctxOf("v-lu", items, null), store: { get: (k) => kept.get(k) ?? null, set: (k, v) => { kept.set(k, v); } }, api: async (_u, o) => { if (o?.method === "POST") { sent.push(o.body); return answers[Math.min(n++, answers.length - 1)]; } return body("v-lu", items); } };
    await needs.main(e, route, ctx, signal);
    await decideYes(e, k0);
    for (let k = 0; k < 50 && n < 2; k++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 10));
    items = []; await needs.main(e, route, ctx, signal);
    assert.equal(n, 2, "the send and one automatic check");
    assert.match(e.innerHTML, /Not confirmed: OpenRig isn(?:&#39;|')t answering right now\. Your choice is kept here\. Press Check to try again/);
    assert.match(e.innerHTML, /data-check="laptop\/ask-landed-unheard"/);
    const key = k0;
    await e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { check: key } }) } });
    for (let k = 0; k < 50 && n < 3; k++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 10));
    // In place, as a person sees it right after Check (no reload): Decided, not "isn't waiting on you any more".
    assert.match(e.innerHTML, /chip ok">Answered/, "in place after Check: " + e.innerHTML.slice(0, 600));
    assert.doesNotMatch(e.innerHTML, /isn(?:&#39;|')t waiting on you any more/);
    await needs.main(e, route, ctx, signal);
    assert.equal(n, 3, "Check sent it once more");
    const ops = new Set(sent.map((b) => (typeof b === "string" ? JSON.parse(b) : b).operationId));
    assert.equal(ops.size, 1, "the same operation id every time, so Core takes it at most once");
    assert.match(e.innerHTML, /chip ok">Answered/, "found closed with this answer: Decided");
  } finally { answerTiming.recheckMs = was; }
});

// A pick that reached a seat's permission prompt after it ended: never a silent no-op. The line names the agent and links its terminal, and it
// stays as a receipt when the prompt's card leaves the list (it was answered in the terminal, or its window ended).
test("a late pick on a seat's permission prompt: 'Couldn't answer from here', its terminal linked, kept after the card leaves the list", async () => {
  const it = itemOf("prompt-late", { permission: { lead: "dev-review asks to run:", command: "npm test" }, askedIn: "conversation", answerAs: "maya@external",
    asker: { kind: "agent", name: "dev-review", address: "dev-review@starter" }, ask: { intent: "decision", questions: [q1], answers: null } });
  const res = { ok: false, status: 409, outcome: "ended", why: "Couldn't answer from here: dev-review's prompt moved on. If it's still waiting, answer in its terminal.",
    terminalOf: "dev-review@starter", item: { ...it, open: false } };
  for (const html of await answered("v-late", [it], res, [])) {
    assert.match(html, /data-not-sent/, "kept as a receipt");
    assert.match(html, /<p class="warn" role="status" data-prompt-ended>Couldn(?:&#39;|')t answer from here: dev-review(?:&#39;|')s prompt moved on\. If it(?:&#39;|')s still waiting, <a class="lnk" href="[^"]*" data-answer-there>answer in its terminal →<\/a><\/p>/);
    assert.doesNotMatch(html, /chip ok">Answered/);
  }
});

// The same late pick through the page's real fetch (web/shell/api.mjs), not a stubbed ctx.api: the host's 409 keeps terminalOf, so the line
// can link the terminal. A malformed one is dropped (it becomes an href).
test("a late pick's terminalOf survives the page's real api(); a malformed one doesn't", async () => {
  const { api } = await import("../web/shell/api.mjs");
  const real = globalThis.fetch;
  const host = { ok: false, outcome: "ended", why: "Couldn't answer from here: dev-review's prompt moved on. If it's still waiting, answer in its terminal.",
    item: { id: "prompt-late", open: false }, terminalOf: "dev-review@starter" };
  try {
    globalThis.fetch = async () => new Response(JSON.stringify(host), { status: 409, headers: { "content-type": "application/json" } });
    const r = await api("/api/studio/needs/answer", { method: "POST", body: {} });
    assert.equal(r.outcome, "ended"); assert.equal(r.terminalOf, "dev-review@starter"); assert.equal(r.why, host.why);
    globalThis.fetch = async () => new Response(JSON.stringify({ ...host, terminalOf: "javascript:alert(1)" }), { status: 409, headers: { "content-type": "application/json" } });
    assert.equal((await api("/api/studio/needs/answer", { method: "POST", body: {} })).terminalOf, undefined);
  } finally { globalThis.fetch = real; }
});

// A press says Sending… at once, and once the
// answer is in, the card turns Answered in place: the view is never entered again (which blanked the list and waited on a fresh read).
test("an answer: Sending… on Decide, then Answered · just now in place, with no re-entry of the view", async () => {
  const i = itemOf("qitem-in-place", { ask: { intent: "decision", questions: [q1] } });
  const closed = { ...i, open: false, ask: { ...i.ask, recorded: { text: "Yes", by: { kind: "you" } } } };
  let gone = 0, release;
  const posted = new Promise((r) => { release = r; });
  const e = el(), k0 = i.id;
  const ctx = { ...ctxOf("maya", [i], null), go() { gone++; }, api: async (_u, o) => (o?.method === "POST" ? (await posted, { ok: true, outcome: "recorded", item: closed }) : body("maya", [i])) };
  await needs.main(e, { layer: "current", stream: "all", open: k0 }, ctx, signal);
  const button = { textContent: "Decide", attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const clicked = decideYes(e, k0, button);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(button.textContent, "Sending…"); assert.equal(button.disabled, true); assert.equal(button.attrs["aria-busy"], "true");
  release(); await clicked; await new Promise((r) => setTimeout(r, 10));
  assert.match(e.innerHTML, /chip ok">Answered<\/span><span class="sub" style="display:inline">just now/);
  assert.equal(gone, 0, "the view isn't entered again");
});

// An answer takes its card out of Current at once: one line says what was decided and who it went to. A click leaves that line where the
// card was and opens nothing, so the page doesn't jump; the triage keys still move on. Later does the same, with Undo; an answer has none
// (it has already gone to the agent).
test("an answer by click leaves Current at once, its line where the card was says what and to whom, and no other card opens", async () => {
  const a = itemOf("qitem-ct-a", { ask: { intent: "decision", questions: [q1] } }), b = itemOf("qitem-ct-b", { ask: { intent: "decision", questions: [q1] } });
  const closed = { ...a, open: false, ask: { ...a.ask, recorded: { text: "Yes", by: { kind: "you" } } } };
  const went = [];
  const ctx = { ...ctxOf("maya-ct", [a, b], { ok: true, outcome: "recorded", item: closed, sentTo: "harbor-lead@harbor" }),
    href: (t) => `/needs?${new URLSearchParams(Object.entries(t.needs ?? {}).filter(([, v]) => v !== undefined && v !== "")).toString()}`, go(u) { went.push(u); } };
  const e = el();
  await needs.main(e, { layer: "current", stream: "all", open: a.id }, ctx, signal);
  await decideYes(e, a.id);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(went.length, 0, "no move: the page stays where it is");
  assert.doesNotMatch(e.innerHTML, /data-open="qitem-ct-a"/, "the answered card isn't in the list");
  assert.match(e.innerHTML, /<article class="ask-card nd-doneat" data-line-for="qitem-ct-a">[\s\S]*data-answered-line[\s\S]*Plan qitem-ct-a[\s\S]*Yes\.[\s\S]*Sent to harbor-lead\.[\s\S]*In History ›[\s\S]*data-open="qitem-ct-b"/, "what was decided, and who it went to, where the card was");
  assert.doesNotMatch(e.innerHTML, /aria-expanded="true"/, "no card is open");
});

test("Later takes the card out with one line and Undo; Undo puts it back in Current", async () => {
  const a = itemOf("qitem-lt-a"), b = itemOf("qitem-lt-b");
  const posts = [], went = [];
  const ctx = { ...ctxOf("maya-lt", [a, b], null), go(u) { went.push(u); },
    api: async (_u, o) => { if (o?.method === "POST") { posts.push(o.body); return { ok: true, id: o.body.id, record: { layer: o.body.layer } }; } return body("maya-lt", [a, b]); } };
  const e = el();
  await needs.main(e, { layer: "current", stream: "all", open: "" }, ctx, signal);
  await e.listeners.click({ target: { closest: () => ({ disabled: false, closest: () => ({}), dataset: { layer: "later", id: a.id } }) } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(posts[0].layer, "later");
  assert.doesNotMatch(e.innerHTML, /data-open="qitem-lt-a"/, "out of Current at once");
  assert.match(e.innerHTML, /data-saved-line>Saved for later: Plan qitem-lt-a\. <button class="or-link" type="button" data-unlater="qitem-lt-a">Undo<\/button>/);
  await e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { unlater: a.id } }) } });
  assert.deepEqual([posts[1].id, posts[1].layer], [a.id, "current"], "Undo moves it back");
  assert.equal(went.length, 1, "and reads Current again");
});

test("Decline takes the card out with its own line: Declined, the title, and who is told", async () => {
  const a = itemOf("qitem-dc-a"), b = itemOf("qitem-dc-b");
  const ctx = { ...ctxOf("maya-dc", [a, b], null), go() {},
    api: async (_u, o) => (o?.method === "POST" ? { ok: true, id: o.body.id, record: { layer: "withdrawn" }, tell: { told: true } } : body("maya-dc", [a, b])) };
  const e = el();
  await needs.main(e, { layer: "current", stream: "all", open: "" }, ctx, signal);
  await e.listeners.click({ target: { closest: () => ({ disabled: false, closest: () => ({}), dataset: { withdraw: a.id } }) } });
  await new Promise((r) => setTimeout(r, 10));
  assert.doesNotMatch(e.innerHTML, /data-open="qitem-dc-a"/, "out of Current at once");
  assert.match(e.innerHTML, /data-declined-line><span class="chip">Declined<\/span> <b>Plan qitem-dc-a<\/b>\. [^<]+ is told you won't answer it\./);
});

// A gone asker: Decline tells nobody, so its line never says the agent is being told, or was.
test("Decline on a gone asker's card says it wasn't told, at once and after", async () => {
  const a = { ...itemOf("qitem-dg-a"), senderGone: { note: "It left." } }, b = itemOf("qitem-dg-b");
  let release; const held = new Promise((r) => { release = r; });
  const ctx = { ...ctxOf("maya-dg", [a, b], null), go() {},
    api: async (_u, o) => (o?.method === "POST" ? held : body("maya-dg", [a, b])) };
  const e = el();
  await needs.main(e, { layer: "current", stream: "all", open: "" }, ctx, signal);
  const click = e.listeners.click({ target: { closest: () => ({ disabled: false, closest: () => ({}), dataset: { withdraw: a.id } }) } });
  await new Promise((r) => setTimeout(r, 5));
  assert.match(e.innerHTML, /data-declined-line><span class="chip">Declined<\/span> <b>Plan qitem-dg-a<\/b>\. [^<]+ isn(?:'|&#39;)t here now, so it wasn(?:'|&#39;)t told\./, "at once");
  assert.doesNotMatch(e.innerHTML, /Telling the asker/);
  release({ ok: true, id: a.id, record: { layer: "withdrawn" }, tell: { told: false, why: "It wasn't told. Tell it yourself in Talk." } });
  await click; await new Promise((r) => setTimeout(r, 10));
  assert.match(e.innerHTML, /data-declined-line><span class="chip">Declined<\/span> <b>Plan qitem-dg-a<\/b>\. [^<]+ isn(?:'|&#39;)t here now, so it wasn(?:'|&#39;)t told\./, "and after");
  assert.doesNotMatch(e.innerHTML, /is told you won|Tell it yourself in Talk/);
});

// The Decline line stays on screen from the click to its last words, while the asker is told (it used to blank between the answer from
// the server and the next read).
test("Decline's line never blanks: 'Telling the asker…' at once, then its last words where the card was", async () => {
  const a = itemOf("qitem-dk-a"), b = itemOf("qitem-dk-b");
  const defer = () => { let go; const p = new Promise((r) => { go = r; }); return { p, go }; };
  const post = defer(), went = [];
  const ctx = { ...ctxOf("maya-dk", [a, b], null), href: (t) => `/needs?${new URLSearchParams(Object.entries(t.needs ?? {}).filter(([, v]) => v !== undefined && v !== "")).toString()}`,
    go(u) { went.push(u); }, api: async (_u, o) => (o?.method === "POST" ? post.p : body("maya-dk", [a, b])) };
  const e = el();
  await needs.main(e, { layer: "current", stream: "all", open: a.id }, ctx, signal);
  const click = e.listeners.click({ target: { closest: () => ({ disabled: false, closest: () => ({}), dataset: { withdraw: a.id } }) } });
  await new Promise((r) => setTimeout(r, 5));
  assert.match(e.innerHTML, /data-declined-line><span class="chip">Declined<\/span> <b>Plan qitem-dk-a<\/b>\. Telling the asker…/, "at once, while the asker is told");
  post.go({ ok: true, id: a.id, record: { layer: "withdrawn" }, tell: { told: true } });
  await click; await new Promise((r) => setTimeout(r, 5));
  // By click: no other card opens and the page doesn't enter itself again, so the line stays where the card was, with its last words.
  assert.equal(went.length, 0, "no move");
  assert.match(e.innerHTML, /data-line-for="qitem-dk-a"><p class="nd-done" role="status" data-declined-line><span class="chip">Declined<\/span> <b>Plan qitem-dk-a<\/b>\. [^<]+ is told you won't answer it\./, "its last words, in its place");
  assert.doesNotMatch(e.innerHTML, /aria-expanded="true"/, "no card is open");
});

// An update's Acknowledge and Hide say what they did in one plain line, as Later does (no Undo); the newest line shows.
test("an update's Acknowledge and Hide each get their own line: 'Acknowledged: <title>.' and 'Hidden: <title>.'", async () => {
  const up = (id) => itemOf(id, { update: true, layer: "fyi", open: false, ask: null });
  const a = up("qitem-up-a"), b = up("qitem-up-b"), c = up("qitem-up-c");
  const posts = [];
  const ctx = { ...ctxOf("maya-up", [a, b, c], null), go() {},
    api: async (_u, o) => { if (o?.method === "POST") { posts.push(o.body); return { ok: true, id: o.body.id, record: { layer: o.body.layer === "later" ? "acknowledged" : "hidden", at: "2026-12-15T01:00:00Z" } }; } return body("maya-up", [a, b, c]); } };
  const e = el();
  await needs.main(e, { layer: "fyi", stream: "all", open: "" }, ctx, signal);
  assert.match(e.innerHTML, /data-layer="later" data-id="qitem-up-a">Acknowledge<\/button><button class="btn ghost sm" type="button" data-layer="withdrawn" data-id="qitem-up-a">Hide</, "an update's two buttons");
  await e.listeners.click({ target: { closest: () => ({ disabled: false, closest: () => ({}), dataset: { layer: "later", id: a.id } }) } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(posts[0].layer, "later");
  assert.doesNotMatch(e.innerHTML, /data-open="qitem-up-a"/, "out of the list at once");
  assert.match(e.innerHTML, /<p class="nd-done" role="status" data-update-line>Acknowledged: Plan qitem-up-a\.<\/p>/);
  assert.doesNotMatch(e.innerHTML, /data-saved-line|data-unlater/, "never 'Saved for later', and no Undo");
  await new Promise((r) => setTimeout(r, 2));   // a later click, a later line
  await e.listeners.click({ target: { closest: () => ({ disabled: false, closest: () => ({}), dataset: { layer: "withdrawn", id: b.id } }) } });
  await new Promise((r) => setTimeout(r, 10));
  assert.match(e.innerHTML, /<p class="nd-done" role="status" data-update-line>Hidden: Plan qitem-up-b\.<\/p>/, "the newest line shows");
  assert.doesNotMatch(e.innerHTML, /Acknowledged: Plan qitem-up-a/, "one line, never two");
});

test("the Declined view says Declined (never Answered), with the person's reason", async () => {
  const d = itemOf("qitem-dv", { open: false, layer: "withdrawn", readOnly: true, declined: { reason: "Not this quarter", at: "2026-12-15T01:00:00Z" },
    ask: { intent: "decision", questions: [q1], answers: null, recorded: { text: "Declined by maya: Not this quarter", by: { kind: "you" } } } });
  const e = el();
  await needs.main(e, { layer: "withdrawn", stream: "all", open: "" }, ctxOf("maya-dv", [d], null), signal);
  assert.match(e.innerHTML, /<span class="chip ">Declined<\/span>/);
  assert.doesNotMatch(e.innerHTML, /chip ok">Answered/);
  assert.match(e.innerHTML, /data-declined-why>Your reason: Not this quarter</);
});

test("a To-do gets a one-click Done, sent to the asker as the answer 'Done.'", async () => {
  const t = itemOf("qitem-todo", { ask: { intent: null, questions: [] } });
  const posts = [];
  const ctx = { ...ctxOf("maya-td", [t], null), api: async (_u, o) => { if (o?.method === "POST") { posts.push(o.body); return { ok: true, outcome: "recorded", item: { ...t, open: false } }; } return body("maya-td", [t]); } };
  const e = el();
  await needs.main(e, { layer: "current", stream: "all", open: "" }, ctx, signal);
  assert.match(e.innerHTML, /data-done="qitem-todo">Done</);
  const btn = { disabled: false, textContent: "Done", setAttribute() {}, dataset: { done: t.id } };
  await e.listeners.click({ target: { closest: () => btn } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(posts.length, 1); assert.equal(posts[0].text, "Done.");
  // Its line says Done, never "Answered in your words.".
  const after = el();
  await needs.main(after, { layer: "current", stream: "all", open: "" }, ctx, signal);
  assert.match(after.innerHTML, /data-answered-line[\s\S]*chip ok">Done<\/span>[\s\S]*Done\./);
  assert.doesNotMatch(after.innerHTML, /Answered in your words/);
  // An OPEN To-do has Done too, beside Send.
  const t2 = itemOf("qitem-todo-open", { ask: { intent: null, questions: [] } });
  const o = el();
  await needs.main(o, { layer: "current", stream: "all", open: t2.id }, { ...ctxOf("maya-td2", [t2], null) }, signal);
  assert.match(o.innerHTML, /data-done="qitem-todo-open">Done</);
});

test("the receipt names each pick by its own question's option, when two questions share an option id", () => {
  const qa = { id: "qa", question: "Ship it?", options: [{ id: "yes", label: "Ship it" }, { id: "no", label: "Not yet" }] };
  const qb = { id: "qb", question: "Tell the beta list?", options: [{ id: "yes", label: "Tell them" }, { id: "no", label: "Keep quiet" }] };
  const it = itemOf("ask-shared-ids", { ask: { intent: "decision", questions: [qa, qb], answers: {} } });
  assert.equal(answerWords(it, { choices: { qb: "yes" } }), "Tell them.");
  assert.equal(answerWords(it, { choices: { qa: "no", qb: "yes" } }), "Not yet, Tell them.");
  assert.match(answerWords(it, { choices: { qb: "yes" }, text: "Only the beta list.", textFor: "qb" }), /^Tell them\. /);
});

// A pick with words on a card with more questions open: the reply is partial (the item stays open). What Core holds for the words'
// question says whether the words landed (a current server keeps "Label: words"), and the box is cleared only for words that went.
async function partialWithWords(viewKey, reply, { typedMeanwhile = null, thenAnswer = null, title = null, proposal = null, rename = null, reloadAs = null, leaves = false } = {}) {
  const it = itemOf(viewKey, { ...(title ? { title } : {}), ask: { intent: "decision", questions: [q1, q2], answers: {}, ...(proposal ? { proposal } : {}) } });
  const box = { value: "Only after the review.", focus() {} };
  const e = fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelectorAll: () => [], addEventListener(t, fn) { this.listeners[t] = fn; },
    querySelector: (/** @type {string} */ s) => (s.startsWith("textarea[data-own=") ? box : null) });
  const route = { layer: "current", stream: "all", open: it.id };
  let land = (/** @type {any} */ _v) => {};
  const posts = [];
  // The box's text is a DOM property, so the test reads what the card keeps for it: its draft (what a redraw or a reload puts back).
  const kept = new Map(), was = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) };
  let listed = [it];
  const ctx = { ...ctxOf(viewKey, [it], null), api: async (_u, o) => (o?.method === "POST" ? (posts.push(o.body), new Promise((r) => { land = r; }))
    : { ...body(viewKey, listed), wordsWithPicks: true }) };
  await needs.main(e, route, ctx, signal);
  // The person renames what the decision saves as (the card's title field).
  if (rename !== null) e.listeners.input({ target: { closest: (s) => (s === "input[data-dtitle]" ? { dataset: { dtitle: it.id }, value: rename } : null) } });
  await e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset: { opt: it.id, q: "q1", o: "yes" } }) } });
  const sent = e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { decide: it.id, wq: "q1" } }) } });
  for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r));
  if (typedMeanwhile !== null) { box.value = typedMeanwhile; e.listeners.input({ target: { closest: (s) => (s === "textarea[data-own]" ? Object.assign(box, { dataset: { own: it.id } }) : null) } }); }
  land(reply(it)); await sent;
  // leaves: the next read no longer lists the card (answered or closed in another session).
  if (leaves) listed = [];
  await needs.main(e, route, ctx, signal);
  const between = e.innerHTML;
  let goneDismissed = "", goneKeptAfter = null;
  if (leaves) {
    // Dismiss, with the rendered button's own values, after the card has left the list: the words go from the page and from this browser.
    const btn = /<button[^>]*data-kept-dismiss="([^"]*)" data-kept-text="([^"]*)"/.exec(between);
    if (btn) await e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset: { keptDismiss: btn[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"), keptText: btn[2].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&") } }) } });
    await needs.main(e, route, ctx, signal); goneDismissed = e.innerHTML; goneKeptAfter = needsPage.readKept?.(it) ?? null;
  }
  // A reload: a new page (its own view state) over the same browser's storage, the item as Core holds it now.
  let reloaded = "", dismissed = "", keptAfter = null;
  if (reloadAs) { const r2 = el(), now = reply(it).item, c2 = { ...ctxOf(reloadAs, [now], null), api: async () => ({ ...body(reloadAs, [now]), wordsWithPicks: true }) };
    await needs.main(r2, { ...route }, c2, signal); reloaded = r2.innerHTML;
    // Dismiss: the person is done with them; they go from the card and from this browser. The click carries the rendered button's own
    // attribute values (decoded as the browser's dataset would), never values the test makes up.
    const btn = /<button[^>]*data-kept-dismiss="([^"]*)" data-kept-text="([^"]*)"/.exec(reloaded);
    assert.ok(btn, "the reloaded card has its Dismiss button");
    const raw = (/** @type {string} */ v) => v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    await r2.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset: { keptDismiss: raw(btn[1]), keptText: raw(btn[2]) } }) } });
    await needs.main(r2, { ...route }, c2, signal); dismissed = r2.innerHTML; keptAfter = typeof needsPage.readKept === "function" ? needsPage.readKept(it) : null; }
  // Then the next question's answer, which may close the ask (thenAnswer: Core's reply to it).
  if (thenAnswer) {
    // The box shows what the card kept for it (the draft), as a redraw puts it back.
    box.value = readDraft(it)?.text ?? "";
    await e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset: { opt: it.id, q: "q2", o: "now" } }) } });
    const next = e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { decide: it.id } }) } });
    for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r));
    const res = thenAnswer(it); if (res.item?.open === false) listed = [];
    land(res); await next;
    await needs.main(e, route, ctx, signal);
  }
  const draft = readDraft(it);
  if (was === undefined) delete globalThis.localStorage; else globalThis.localStorage = was;
  return { html: e.innerHTML, between, reloaded, dismissed, keptAfter, goneDismissed, goneKeptAfter, posts, it, box: draft?.text ?? "" };
}
const WORDS2 = "Only after the review.";

test("a pick with words that an older server took alone, the ask still open: the words leave the box for the card, which says they didn't go, with Copy", async () => {
  const r = await partialWithWords("ask-partial-dropped", (it) => ({ ok: true, outcome: "recorded", item: { ...it, ask: { ...it.ask, answers: { q1: "yes" } } } }));
  assert.equal(r.posts[0].textFor, "q1");
  assert.ok(r.html.includes(ANSWER_WORDS.wordsDropped), "said plainly");
  assert.match(r.html, /data-copy="Only after the review\.">/, "with Copy");
  assert.match(r.html, /<blockquote class="nd-unsent">Only after the review\.<\/blockquote>/, "kept on the card");
  assert.equal(r.box, "", "out of the box, so the next Decide can't send them as another question's answer");
});

test("a partial reply that can't show the words' question (an older snapshot): the words are kept to copy, with no claim they were dropped", async () => {
  const r = await partialWithWords("ask-partial-unknown", (it) => ({ ok: true, outcome: "recorded", item: { ...it } }));
  assert.ok(!r.html.includes(ANSWER_WORDS.wordsDropped), "unknown isn't dropped");
  assert.ok(r.html.includes(ANSWER_WORDS.wordsUnknown), "it says it can't tell");
  assert.match(r.html, /data-copy="Only after the review\.">/, "the words, to copy");
  assert.equal(r.box, "");
});

test("words that landed leave the box; words changed while the answer was on its way are kept apart, with Copy, not left in the box", async () => {
  const landed = (it) => ({ ok: true, outcome: "recorded", item: { ...it, ask: { ...it.ask, answers: { q1: { kind: "typed-reply", text: `Yes: ${WORDS2}` } } } } });
  const went = await partialWithWords("ask-partial-landed", landed);
  assert.equal(went.box, "", "sent words leave the box");
  assert.ok(!went.html.includes(ANSWER_WORDS.wordsDropped));
  const newer = await partialWithWords("ask-partial-newer", landed, { typedMeanwhile: "And tell the team on Monday." });
  assert.equal(newer.box, "", "words changed on their way were for the question that's answered now: not left in the box for another one");
  assert.match(newer.html, /data-copy="And tell the team on Monday\.">/, "kept on the card, with Copy");
});

// Words edited while their answer was on its way were meant for that answer's question. When it lands, the next question's Decide never
// sends them as its own answer, whatever the Saves as line shows: a renamed decision, a proposed title with a colon in it ("02:00"), or a
// title long enough to be clipped can all leave the words out of that line.
for (const [name, opts] of [
  ["a renamed decision", { rename: "Backup window" }],
  ["a proposed title with a colon and no space", { proposal: { title: "Nightly backup at 02:00" } }],
  ["a long title that's clipped", { title: `Choose when the nightly backup runs ${"and which disks it covers ".repeat(6)}` }],
]) test(`edited words stay with their question, never sent as the next question's answer: ${name}`, async () => {
  const landed = (it) => ({ ok: true, outcome: "recorded", item: { ...it, ask: { ...it.ask, answers: { q1: { kind: "typed-reply", text: `Yes: ${WORDS2}` } } } } });
  const r = await partialWithWords(`ask-edited-${name.length}`, landed, { ...opts, typedMeanwhile: "Only after the review, and tell ops.",
    thenAnswer: (it) => ({ ok: true, outcome: "recorded", item: { ...it, open: false, ask: { ...it.ask, answers: { q1: { kind: "typed-reply", text: `Yes: ${WORDS2}` }, q2: "now" } } } }) });
  assert.ok(!("text" in r.posts[1]) && !("textFor" in r.posts[1]), `the next question's answer carries none of them: ${JSON.stringify(r.posts[1])}`);
  assert.equal(r.posts.length, 2);
  assert.match(r.between, /data-copy="Only after the review, and tell ops\.">/, "before the next Decide, the card shows them apart, with Copy");
  assert.match(r.html, /data-copy="Only after the review, and tell ops\.">/, "still there to copy after it");
});

test("words an older server didn't keep are still on the card, with Copy, after a reload", async () => {
  const dropped = (it) => ({ ok: true, outcome: "recorded", item: { ...it, ask: { ...it.ask, answers: { q1: "yes" } } } });
  const r = await partialWithWords("ask-partial-reload", dropped, { reloadAs: "ask-partial-reload-2" });
  assert.ok(r.reloaded.includes(ANSWER_WORDS.wordsDropped), "said after the reload");
  assert.match(r.reloaded, /data-copy="Only after the review\.">/, "with Copy");
  assert.equal(r.box, "", "and never back in the box");
  assert.ok(!r.dismissed.includes(ANSWER_WORDS.wordsDropped) && !/data-copy="Only after the review\.">/.test(r.dismissed), "Dismiss takes them off the card");
  assert.deepEqual(r.keptAfter, [], "and out of this browser");
});

test("words typed while an answer that closes the ask is on its way go on its receipt, with Copy, never lost with the draft", async () => {
  const closes = (it) => ({ ok: true, outcome: "recorded", item: { ...it, open: false, ask: { ...it.ask, answers: { q1: { kind: "typed-reply", text: `Yes: ${WORDS2}` }, q2: "now" } } } });
  const r = await partialWithWords("ask-closing-typed", closes, { typedMeanwhile: "Also tell ops before the release." });
  assert.equal(r.posts.length, 1);
  assert.match(r.html, /data-answered-line/, "answered");
  assert.ok(r.html.includes(ANSWER_WORDS.wordsEdited), "the receipt says they changed on the way and weren't sent");
  assert.match(r.html, /<blockquote class="nd-unsent">Also tell ops before the release\.<\/blockquote>/, "the words, on the receipt");
  assert.match(r.html, /data-copy="Also tell ops before the release\.">/, "with Copy");
  assert.equal(r.box, "", "the draft is retired with the answer");
  // Words that went with the answer aren't repeated as unsent.
  const same = await partialWithWords("ask-closing-same", closes);
  assert.ok(!same.html.includes(ANSWER_WORDS.wordsEdited), "nothing typed meanwhile: no note");
});

test("words that didn't go stay shown, with Copy and Dismiss, when a later read no longer lists their card (answered in another session)", async () => {
  const dropped = (it) => ({ ok: true, outcome: "recorded", item: { ...it, ask: { ...it.ask, answers: { q1: "yes" } } } });
  const r = await partialWithWords("ask-partial-gone", dropped, { leaves: true });
  assert.ok(!/data-own=/.test(r.between), "the card itself has left the list");
  assert.match(r.between, /data-kept-gone="ask-partial-gone"/, "its words are drawn on their own");
  assert.match(r.between, /<b>Plan ask-partial-gone<\/b>/, "under the card's title");
  assert.ok(r.between.includes(ANSWER_WORDS.wordsDropped), "saying they didn't go");
  assert.match(r.between, /data-copy="Only after the review\.">/, "with Copy");
  assert.match(r.between, /data-kept-dismiss="ask-partial-gone"/, "and Dismiss");
  assert.ok(!/data-kept-gone=/.test(r.goneDismissed) && !/data-copy="Only after the review\.">/.test(r.goneDismissed), "Dismiss takes them off the page");
  assert.deepEqual(r.goneKeptAfter, [], "and out of this browser");
});

const droppedQ1 = (it) => ({ ok: true, outcome: "recorded", item: { ...it, ask: { ...it.ask, answers: { q1: "yes" } } } });
test("words that didn't go stay on the card, with Copy, after the next answer replaces its status", async () => {
  const open = await partialWithWords("ask-partial-then", droppedQ1, { thenAnswer: () => ({ ok: false, outcome: "refused", why: "OpenRig didn't take that answer." }) });
  assert.equal(open.posts.length, 2);
  assert.ok(!("text" in open.posts[1]) && !("textFor" in open.posts[1]), "the next answer carries no words: the card kept them");
  assert.ok(open.html.includes(ANSWER_WORDS.wordsDropped), "still said on the open card");
  assert.match(open.html, /data-copy="Only after the review\.">/, "still with Copy");
});

test("words that didn't go move to the receipt, with Copy, when a later answer closes the ask", async () => {
  const closed = await partialWithWords("ask-partial-closed", droppedQ1, { thenAnswer: (it) => ({ ok: true, outcome: "recorded", item: { ...it, open: false, ask: { ...it.ask, answers: { q1: "yes", q2: "now" } } } }) });
  assert.equal(closed.posts.length, 2);
  assert.ok(!("text" in closed.posts[1]) && !("textFor" in closed.posts[1]), "the closing answer carries no words: only the card kept them");
  assert.match(closed.html, /data-answered-line/);
  assert.ok(closed.html.includes(ANSWER_WORDS.wordsDropped), "on the receipt");
  assert.match(closed.html, /data-copy="Only after the review\.">/, "with Copy");
});

test("the Saves as line shows words with a pick at their question, as the Decision saves them; with more open questions, the picks until Decide asks", () => {
  const one = itemOf("ask-saves-words", { ask: { intent: "decision", questions: [q1], answers: {}, proposal: { title: "Release", topicOnly: true } } });
  const notes = new Map([["own:ask-saves-words", "Only weekdays"]]);
  assert.equal(decisionOf(one, notes, { q1: "yes" }).decision, "Yes: Only weekdays");
  const two = itemOf("ask-saves-two", { ask: { intent: "decision", questions: [q1, q2], answers: {} } });
  assert.equal(decisionOf(two, new Map([["own:ask-saves-two", "Only weekdays"]]), { q1: "yes" }).decision, "Yes");
});

// Two answers to one card in flight: an older one's reply that comes back last decides nothing unless it landed.
async function lateAfterNewer(viewKey, late, newer) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const it = itemOf(viewKey, { ask: { intent: "decision", questions: [q1] } });
  const e = el(), route = { layer: "current", stream: "all", open: it.id };
  let n = 0;
  const replies = [async () => ({ ok: false, status: 0, why: "This machine isn't answering." }), async () => { await sleep(150); return late(it); }, async () => newer(it)];
  const ctx = { ...ctxOf(viewKey, [it], null), api: async (_u, o) => (o?.method === "POST" ? replies[Math.min(n++, replies.length - 1)]() : body(viewKey, [it])) };
  await needs.main(e, route, ctx, signal);
  await decideYes(e, it.id);   // Yes: not confirmed, so its own check goes out
  await sleep(50);             // the check is still on its way when No is decided
  await e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset: { opt: it.id, q: "q1", o: "no" } }) } });
  await e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset: { decide: it.id } }) } });
  await sleep(200);
  await needs.main(e, route, ctx, signal);
  return { html: e.innerHTML, posts: n };
}
const closedWith = (it, o, text) => ({ ...it, open: false, ask: { ...it.ask, answers: { q1: o }, recorded: { text, by: { kind: "you" }, provenance: null } } });

test("an older answer's check that comes back unconfirmed after a newer answer was recorded leaves the newer answer's receipt", async () => {
  const was = answerTiming.recheckMs; answerTiming.recheckMs = 20;
  try {
    const r = await lateAfterNewer("v-late-unknown", () => ({ ok: false, status: 0, why: "This machine isn't answering." }), (it) => ({ ok: true, outcome: "recorded", item: closedWith(it, "no", "No") }));
    assert.equal(r.posts, 3);
    assert.doesNotMatch(r.html, /Not confirmed/, "No was recorded; Yes's late check changes nothing");
    assert.match(r.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "), /No\. Answered as you/, "No's receipt stays, and the card stays answered");
  } finally { answerTiming.recheckMs = was; }
});

test("an older answer's check that finds it landed still says so when a newer answer came back as not sent", async () => {
  const was = answerTiming.recheckMs; answerTiming.recheckMs = 20;
  try {
    const r = await lateAfterNewer("v-late-landed", (it) => ({ ok: false, status: 409, outcome: "changed", why: "This is done now.", item: closedWith(it, "yes", "Yes") }),
      (it) => ({ ok: false, status: 409, outcome: "changed", why: "This is closed now, so your answer wasn't sent.", item: closedWith(it, "yes", "Yes") }));
    assert.equal(r.posts, 3);
    assert.doesNotMatch(r.html, /wasn(?:&#39;|')t sent/, "Yes landed: never 'your answer wasn't sent'");
    assert.match(r.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "), /Yes\. Answered as you/, "Yes's own receipt");
  } finally { answerTiming.recheckMs = was; }
});

test("'Still checking' comes back 30 minutes after the team check finished, however often the page is drawn in between", async () => {
  const now0 = Date.now, T = Date.parse("2026-12-29T03:00:00Z");
  try {
    const it = itemOf("ask-check-window", { ask: { intent: "decision", questions: [q1] } });
    const read = (over) => ({ ...ctxOf("v-check-window", [it], null), api: async () => ({ ...body("v-check-window", [it]), ...over }) });
    const e = el(), route = { layer: "current", stream: "all", open: it.id };
    Date.now = () => T;
    await needs.main(e, route, read({}), signal);   // the team check is done
    Date.now = () => T + 20 * 60_000;                 // a draw with no new read (a choice picked on the open card)
    await e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset: { opt: it.id, q: "q1", o: "yes" } }) } });
    Date.now = () => T + 45 * 60_000;                 // the server checks again, and it's been 45 minutes since the check finished
    await needs.main(e, route, read({ conditionsRefreshing: true }), signal);
    assert.match(e.innerHTML, /Still checking whether any of your agents is stuck/);
  } finally { Date.now = now0; }
});
