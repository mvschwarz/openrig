// An answer another machine refused: the refusal is said under the card's title, where "Answering in 5 s" was, never at the foot of a
// long card (read as sent); and a machine that refused someone because it doesn't know them
// says so on its other cards before anyone chooses. The page's own handlers drive a fake ctx.api.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs, { _dropHolds, keyOf } from "../web/places/needs/index.mjs";
import { NWORDS } from "../web/places/needs/filters.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";
import { answerTiming } from "../web/places/needs/index.mjs";
answerTiming.decideHoldMs = 0;

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { _dropHolds(); for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const q1 = { id: "q1", question: "Which headline?", options: [{ id: "a", label: "Plans that grow with you" }, { id: "b", label: "Pay as you go" }] };
const card = (id) => ({ id, machine: "mac-mini", machineName: "Mac mini", title: "Pricing page: which headline?", revision: "dr-1", layer: "current", open: true,
  assignee: { kind: "you", address: "owner@external" }, from: { kind: "agent", name: "site-impl", address: "site-impl@work" }, asker: { kind: "agent", name: "site-impl", address: "site-impl@work" },
  reference: { ref: "GEN-0101" }, ask: { intent: "decision", questions: [q1], answers: {} } });
const el = () => fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, querySelectorAll: () => [], addEventListener(t, fn) { this.listeners[t] = fn; } });
const settle = async () => { for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r)); };
const click = (e, dataset) => e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset }) } });
const WHY = "Mac mini didn't record your answer. Usually that's because it doesn't know you as a person yet: whoever runs it can add you there with the same id you use here.";

test("a refused answer is said under the card's title, and that machine's other cards say it before anyone chooses", async () => {
  const one = card("item-20261225091000-1111111111111111"), two = card("item-20261225091000-2222222222222222");
  const items = [one, two];
  const ctx = { api: async (u, o) => {
    if (o?.method === "POST" && u === "/api/places/needs/answer") return { ok: false, outcome: "refused", unknownPerson: true, why: WHY };
    if (String(u).includes("/machineask/")) return { ok: true, state: "fresh", lines: [] };
    return { known: true, viewKey: "v-refused", items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true };
  }, href: () => "/needs", badge() {}, go() {}, store: { get: (_k, d = null) => d, set() {} }, has: () => true };
  const e = el();
  await needs.main(e, { layer: "current", stream: "all", open: keyOf(one) }, ctx, new AbortController().signal);
  await click(e, { opt: keyOf(one), q: "q1", o: "a" });
  await click(e, { decide: keyOf(one) }); await settle();
  // Under the head, before the card's body.
  const at = e.innerHTML.indexOf(WHY.slice(0, 40)), bd = e.innerHTML.indexOf('<div class="bd">');
  assert.ok(at > 0, "the refusal is shown");
  assert.ok(at < bd, "under the title, above the card's body (never at its foot)");
  // The other card from that machine says it before anyone chooses.
  const e2 = el();
  await needs.main(e2, { layer: "current", stream: "all", open: keyOf(two) }, ctx, new AbortController().signal); await settle();
  assert.ok(e2.innerHTML.includes(NWORDS.unknownPerson("Mac mini").replace(/'/g, "&#39;")) || e2.innerHTML.includes(NWORDS.unknownPerson("Mac mini")));
});
