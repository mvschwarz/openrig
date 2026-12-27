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

/** Opens one card on the page with this ctx; returns the page and a click helper. */
async function openCard(t, item, extra) {
  const closed = { ...item, open: false, ask: { ...item.ask, recorded: { text: "Normalize", by: { kind: "you" } } } };
  const data = { known: true, viewKey: item.id, items: [item], counts: { current: 1 }, workstreams: [], unregistered: [], none: 1, canWrite: true, canAnswer: true };
  const ctx = { api: async (u, o) => (o?.method === "POST" ? (data.items = [], { ok: true, outcome: "recorded", item: closed, sentTo: item.from.address }) : u.includes("/conversation") ? { ok: true, messages: [] } : data),
    href: (x) => (x.agent ? `/agents/${encodeURIComponent(x.agent)}?tab=${x.tab}` : "/needs"), badge() {}, go() {}, store: { get: () => null, set() {} }, ...extra };
  const el = fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, querySelectorAll: () => [], addEventListener(type, fn) { this.listeners[type] = fn; } });
  const ac = new AbortController(); t.after(() => ac.abort());
  const key = keyOf(item);
  await needs.main(el, { layer: "current", stream: "all", open: key }, ctx, ac.signal); await settle();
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
