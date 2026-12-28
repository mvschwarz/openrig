// Needs you in a Studio with network context, and in one with no machine of its own (info machine: false, such as a network-only Studio):
// no card offers a terminal there is none of, and an answerable card's note box can be opened directly beside Ask. Invented fixtures only.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { fakeEl } from "./browser/tpl-string.mjs";
import needs, { keyOf, localAgentSender } from "../web/places/needs/index.mjs";

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => Object.assign(globalThis, saved));

const settle = async () => { for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r)); };
const itemOf = (id) => ({ id, title: "Choose word matching", revision: "dr-1", layer: "current", open: true,
  from: { kind: "agent", name: "dev-build", address: "dev-build@starter" },
  ask: { intent: "decision", questions: [{ id: "matching", question: "Matching?", options: [{ id: "normalize", label: "Normalize", recommended: true }] }], answers: {} } });

/** Opens one card on the page with this ctx (closed when open is false); returns the page and a click helper. `reads` answers other
 *  reads by URL (a POST by its URL too); anything else is the card's page, and an answer is recorded. */
async function openCard(t, item, extra, { open = true, reads = {} } = {}) {
  const closed = { ...item, open: false, ask: { ...item.ask, recorded: { text: "Normalize", by: { kind: "you" } } } };
  const data = { known: true, viewKey: item.id, items: [item], counts: { current: 1 }, workstreams: [], unregistered: [], none: 1, canWrite: true, canAnswer: true };
  const read = (u) => Object.entries(reads).find(([k]) => u.includes(k))?.[1];
  const ctx = { api: async (u, o) => (read(u) !== undefined ? read(u) : o?.method === "POST" ? (data.items = [], { ok: true, outcome: "recorded", item: closed, sentTo: item.from.address }) : u.includes("/conversation") ? { ok: true, messages: [] } : data),
    href: (x) => (x.agent ? `/agents/${encodeURIComponent(x.agent)}?tab=${x.tab}` : "/needs"), badge() {}, go() {}, store: { get: () => null, set() {} }, ...extra };
  const el = fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, querySelectorAll: () => [], addEventListener(type, fn) { this.listeners[type] = fn; } });
  const ac = new AbortController(); t.after(() => ac.abort());
  const key = keyOf(item);
  await needs.main(el, { layer: "current", stream: "all", open: open ? key : "" }, ctx, ac.signal); await settle();
  const click = async (dataset) => { await el.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset }) } }); await settle(); };
  return { el, key, click };
}

test("a Studio with no machine of its own offers no terminal for the agent that sent a card, open or answered; the address stays", async (t) => {
  const item = itemOf("qitem-no-machine-terminal");
  assert.equal(localAgentSender(item)?.address, "dev-build@starter", "the sender and its address are still known");
  const info = { network: true, machine: false };
  const { el, key, click } = await openCard(t, item, { has: (k) => info[k] === true, lacks: (k) => info[k] === false });
  assert.doesNotMatch(el.innerHTML, /data-sender-terminal|tab=term/, "the open card");
  assert.match(el.innerHTML, /data-tstart=/, "Ask still has the agent to ask");
  await click({ opt: key, q: "matching", o: "normalize" });
  await click({ decide: key });
  assert.match(el.innerHTML, /Answered/);
  assert.doesNotMatch(el.innerHTML, /data-sender-terminal|tab=term/, "the answered receipt");
});

// Every other way a card offers a terminal, in a Studio with none: a permission prompt asked in conversation, a question asked in the
// terminal, a prompt that ended before the pick reached it, and the card's Ask thread. The question, Ask, the address and the words stay.
const lacking = () => { const info = { network: true, machine: false }; return { has: (k) => info[k] === true, lacks: (k) => info[k] === false }; };
const withMachine = () => ({ has: (k) => k === "network" });
const promptOf = (id) => ({ ...itemOf(id), permission: { lead: "dev-build asks to run:", command: "npm test" }, askedIn: "conversation", answerAs: "maya@external",
  asker: { kind: "agent", name: "dev-build", address: "dev-build@starter" } });
const inTerminalOf = (id) => ({ ...itemOf(id), inTerminal: true });

test("no machine: a permission prompt asked in conversation answers here, with no terminal link; with a machine the link is there", async (t) => {
  const none = await openCard(t, promptOf("qitem-prompt-none"), lacking());
  assert.match(none.el.innerHTML, /data-opt=/, "its options answer it here");
  assert.doesNotMatch(none.el.innerHTML, /tab=term/);
  const control = await openCard(t, promptOf("qitem-prompt-machine"), withMachine());
  assert.match(control.el.innerHTML, /<a class="lnk" data-answer-there href="\/agents\/dev-build%40starter\?tab=term">/);
});

test("no machine: a question asked in the terminal keeps its question and says where it's answered, with no link, open or closed", async (t) => {
  for (const open of [true, false]) {
    const none = await openCard(t, inTerminalOf(`qitem-interm-none-${open}`), lacking(), { open });
    assert.doesNotMatch(none.el.innerHTML, /tab=term|data-answer-there(?!-words)/, open ? "open" : "closed");
    assert.doesNotMatch(none.el.innerHTML, /data-answer-open=/, "no Answer that opens a card with nothing to answer");
    if (open) {
      assert.match(none.el.innerHTML, /<span class="lab">Matching\?<\/span><p class="sub">Normalize<\/p>/, "the question and its options");
      assert.match(none.el.innerHTML, /data-answer-there-words>Answer in its terminal\.<\/p>/, "where it's answered, in words");
    }
    const control = await openCard(t, inTerminalOf(`qitem-interm-machine-${open}`), withMachine(), { open });
    assert.match(control.el.innerHTML, /<a (?=[^>]*data-answer-there)(?=[^>]*href="\/agents\/dev-build%40starter\?tab=term")[^>]*>/, open ? "open, with a machine" : "closed, with a machine");
  }
});

test("no machine: a pick that reached an ended prompt says so in words, with no terminal link", async (t) => {
  const ended = (item) => ({ ok: false, status: 409, outcome: "ended", why: "Couldn't answer from here.", terminalOf: "dev-build@starter", item: { ...item, open: false } });
  for (const [extra, link] of [[lacking(), false], [withMachine(), true]]) {
    const it = promptOf(`qitem-ended-${link}`);
    const { el, key, click } = await openCard(t, it, extra, { reads: { "/answer": ended(it) } });
    await click({ opt: key, q: "matching", o: "normalize" });
    assert.match(el.innerHTML, /data-prompt-ended>/, "the ended line");
    if (link) assert.match(el.innerHTML, /<a class="lnk" href="\/agents\/dev-build%40starter\?tab=term" data-answer-there>answer in its terminal →<\/a>/);
    else { assert.match(el.innerHTML, /If it(?:&#39;|')s still waiting, answer in its terminal\.<\/p>/); assert.doesNotMatch(el.innerHTML, /tab=term/); }
  }
});

test("no machine: the card's Ask thread says its agent is waiting at a choice, or a send was refused for one, with no terminal link", async (t) => {
  for (const [extra, link] of [[lacking(), false], [withMachine(), true]]) {
    const it = itemOf(`qitem-thread-${link}`);
    const reads = { "/api/studio/agents/dev-build%40starter/conversation": { ok: true, canSend: true, messages: [{ from: "me", text: "Which?", about: { item: it.id } }] },
      "/api/studio/agents/dev-build%40starter/send": { ok: false, status: 409, waiting: true },
      "/api/studio/agents": { agents: [{ id: "dev-build@starter", about: { activity: "needs-input" } }] } };
    const { el, key, click } = await openCard(t, it, extra, { reads });
    await click({ tstart: key });
    assert.match(el.innerHTML, /dev-build is waiting on a choice in its terminal and can(?:&#39;|')t carry on until you answer it there\. Your question is still with it\./);
    assert.equal(/Your question is still with it\. <a class="lnk" href="[^"]*tab=term">Open its terminal →/.test(el.innerHTML), link, "the needs-input line");
    el.querySelector = (q) => (q.startsWith("textarea[data-tq") ? { value: "Which one?" } : null);
    await click({ tsend: key });
    assert.match(el.innerHTML, /Not sent\. dev-build is waiting on a choice in its terminal\. Answer it there, then ask again\./);
    assert.equal(/then ask again\. <a class="lnk" href="[^"]*tab=term">Open its terminal →/.test(el.innerHTML), link, "the refused send's line");
    assert.match(el.innerHTML, /tab=conv">Open the conversation →/, "the conversation stays");
  }
});

test("the flag absent: the sender's terminal is offered as before", async (t) => {
  const { el } = await openCard(t, itemOf("qitem-machine-terminal"), { has: (k) => k === "network" });
  assert.match(el.innerHTML, /data-sender-terminal><a class="lnk" href="\/agents\/dev-build%40starter\?tab=term">/);
});

test("with network context an answerable card offers Add a note beside Ask, which opens its note box", async (t) => {
  const { el, key, click } = await openCard(t, itemOf("qitem-network-note"), { has: (k) => k === "network" });
  const box = () => el.innerHTML.match(new RegExp(`<div data-note-box="${key}"( hidden)?`));
  assert.ok(box()?.[1], "the note box starts folded");
  assert.match(el.innerHTML, /data-tstart="[^"]+">Ask dev-build<\/button>/, "Ask opens the conversation, as before");
  assert.match(el.innerHTML, new RegExp(`<button class="btn ghost" type="button" data-focusreply="${key}">Add a note</button>`));
  await click({ focusreply: key });
  assert.ok(box() && !box()[1], "Add a note opens it");
  assert.doesNotMatch(el.innerHTML, /data-focusreply="[^"]+">Add a note/, "open, the opener goes");
});

test("without network context the card's buttons are as before: no second Add a note", async (t) => {
  const { el } = await openCard(t, itemOf("qitem-plain-note"), {});
  assert.doesNotMatch(el.innerHTML, /data-focusreply/);
});
