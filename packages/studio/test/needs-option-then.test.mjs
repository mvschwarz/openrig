// An option's then: one line on what happens next if the person picks it, shown muted under its label.
// No then means nothing more: the card looks as it does today. A then wins over the card text's own line for that option.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs, { _dropHolds } from "../web/places/needs/index.mjs";
import { toItem } from "../server/places/lib/items.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { _dropHolds(); for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const KEEP = "Support keeps answering refunds the way it does now.", SHORT = "Support updates the help page and answers new requests with 14 days, from today.";
const options = (thens) => [{ id: "keep", label: "Keep 30 days", recommended: true, ...(thens[0] ? { then: thens[0] } : {}) }, { id: "short", label: "Move to 14 days", ...(thens[1] ? { then: thens[1] } : {}) }];
const card = (id, thens, body = "") => ({ id, title: "Refund window", revision: "dr-1", layer: "current", open: true, assignee: { kind: "you", address: "maya@external" }, body,
  from: { kind: "agent", name: "support", address: "support@team" }, ask: { intent: "decision", questions: [{ id: "window", question: "Which refund window?", options: options(thens) }], answers: {} } });
async function open(item) {
  const e = fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, querySelectorAll: () => [], addEventListener(t, fn) { this.listeners[t] = fn; } });
  const ctx = { api: async () => ({ known: true, viewKey: "v-then", items: [item], counts: { current: 1 }, workstreams: [], unregistered: [], none: 1, canWrite: true, canAnswer: true, wordsWithPicks: true }),
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } };
  await needs.main(e, { layer: "current", stream: "all", open: item.id }, ctx, new AbortController().signal);
  return e.innerHTML;
}
const resultOf = (html, label) => html.match(new RegExp(`<b>${label}<[\\s\\S]*?</button>`))?.[0]?.match(/data-opt-result>([^<]*)</)?.[1] ?? null;

test("Core's option then reaches the card (cut to one line's length); an option without one has no then key", () => {
  const row = { qitemId: "qitem-20261225000000-aaaaaaaa", summary: "Refund window", state: "pending", destinationSession: "maya@external", sourceSession: "support@team",
    tags: [], tsUpdated: "2026-01-05T00:00:00Z", decisionRevision: "dr1-x", humanIntent: "decision",
    humanQuestions: [{ id: "window", question: "Which refund window?", options: [{ id: "keep", label: "Keep 30 days", recommended: true, then: KEEP }, { id: "short", label: "Move to 14 days", then: "x".repeat(400) }, { id: "later", label: "Ask legal" }] }] };
  const opts = toItem(row, { who: { person: { entityId: "maya" } } }).ask.questions[0].options;
  assert.equal(opts[0].then, KEEP);
  assert.ok(opts[1].then.length <= 160, "never longer than Core allows");
  assert.deepEqual(Object.keys(opts[2]), ["id", "label", "recommended"], "an option without a then is as before");
});

test("each option with a then shows its label, and the then under it, muted; Recommended keeps its tag", async () => {
  const html = await open(card("qitem-then-all", [KEEP, SHORT]));
  assert.equal(resultOf(html, "Keep 30 days"), KEEP);
  assert.equal(resultOf(html, "Move to 14 days"), SHORT);
  assert.match(html, /Keep 30 days<[\s\S]*?Recommended/);
});

test("an option without a then shows only its label, beside ones that have one", async () => {
  const html = await open(card("qitem-then-some", [KEEP, null]));
  assert.equal(resultOf(html, "Keep 30 days"), KEEP);
  assert.equal(resultOf(html, "Move to 14 days"), null);
});

test("no then anywhere: the card is today's, with no result lines", async () => {
  const html = await open(card("qitem-then-none", [null, null]));
  assert.doesNotMatch(html, /data-opt-result/);
});

test("a then wins over the card text's own line for that option; the text's line still shows for an option without one", async () => {
  const body = "**The problem:** Refunds take a month.\n\n**Question:** Which window?\n\n**What each answer leads to:**\n- Keep 30 days: the text's line for keep.\n- Move to 14 days: the text's line for short.";
  const html = await open(card("qitem-then-text", [KEEP, null], body));
  assert.equal(resultOf(html, "Keep 30 days"), KEEP);
  assert.match(resultOf(html, "Move to 14 days") ?? "", /the text's line for short/i);
});
