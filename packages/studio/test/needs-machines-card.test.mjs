// Multi-machine: a Needs you card for an ask on another machine says which one, and its answer carries that machine back to the
// host (which forwards it there). Home's own cards are unchanged. The page's own click handler and renderer, against an invented answer.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs, { keyOf } from "../web/places/needs/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";
import { answerTiming as decideTiming } from "../web/places/needs/index.mjs";
// What Decide sends, not its hold (needs-quick-hold.test.mjs): here it sends at once.
decideTiming.decideHoldMs = 0;

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const signal = new AbortController().signal;
const q1 = { id: "q1", question: "Merge?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] };
const itemOf = (id, extra = {}) => ({ id, title: `Plan ${id}`, revision: "r1", layer: "current", open: true, assignee: { kind: "you", address: "maya@external" },
  from: { kind: "agent", name: "builder", address: "builder@team" }, reference: { ref: "GEN-0001" }, ask: { intent: "decision", questions: [q1], answers: {} }, ...extra });
const body = (items) => ({ known: true, viewKey: "maya", items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true });
const el = () => fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, addEventListener(t, fn) { this.listeners[t] = fn; } });

test("another machine's card says 'on <machine>'; home's doesn't", async () => {
  const e = el(), items = [itemOf("q-home"), itemOf("q-laptop", { machine: "laptop" })];
  await needs.main(e, { layer: "current", stream: "all" }, { api: async () => body(items), href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } }, signal);
  assert.match(e.innerHTML, /from builder[^<]*· on laptop/);
  assert.equal((e.innerHTML.match(/· on laptop/g) ?? []).length, 1, "only the laptop's card names a machine");
});

test("Ask on another machine's card asks the agent there inside the card, with or without this Studio's conversations (an Ask row there)", async () => {
  const it = itemOf("q-laptop", { machine: "laptop" }), route = { layer: "current", stream: "all", open: keyOf(it) };   // keyed by (machine, id)
  const base = { api: async () => body([it]), href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} }, lead: "lead@team" };
  const desk = el();
  await needs.main(desk, route, { ...base, has: (cap) => cap !== "network" }, signal);
  // The card's question goes to builder on the laptop as an Ask row (machineask), which needs no conversation here.
  assert.match(desk.innerHTML, /data-tstart="laptop\/q-laptop"[^>]*>Ask builder</, "builder, by name, inside the card");
  const full = el();
  await needs.main(full, route, { ...base, has: () => true }, signal);
  assert.match(full.innerHTML, /data-tstart="laptop\/q-laptop"[^>]*>Ask builder</, "the same with conversations: never this Studio's lead");
  assert.doesNotMatch(full.innerHTML, /Ask lead about this/);
});

test("its answer carries its machine; home's answer carries none", async () => {
  for (const [it, want] of [[itemOf("q-laptop", { machine: "laptop" }), "laptop"], [itemOf("q-home"), undefined]]) {
    const posts = [], e = el(), route = { layer: "current", stream: "all", open: keyOf(it) };   // the page keys cards by (machine, id)
    const ctx = { api: async (_u, o) => { if (o?.method === "POST") { posts.push(o.body); return { ok: true, outcome: "recorded", item: { ...it, open: false } }; } return body([it]); },
      href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } };
    await needs.main(e, route, ctx, signal);
    await e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { opt: keyOf(it), q: "q1", o: "yes" } }) } });
    await e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { decide: keyOf(it) } }) } });
    assert.equal(posts.length, 1, it.id);
    assert.equal(posts[0].machine, want, it.id);
    assert.equal(posts[0].id, it.id);
  }
});

test("another machine's card never resolves its paths against home's Files; home's card still does", async () => {
  for (const [it, remote] of [[itemOf("q-ev-laptop", { machine: "laptop", evidence: "/srv/out/shot.png", body: "See /srv/out/report.md for the run." }), true], [itemOf("q-ev-home", { evidence: "/srv/out/shot.png" }), false]]) {
    const resolves = [], e = el();
    const ctx = { api: async (u) => { if (String(u).startsWith("/api/studio/files/resolve")) { resolves.push(u); return { ok: true, file: { root: "work", path: "out/shot.png" } }; } return body([it]); },
      href: (t) => (t.file ? `/files/${t.file.path}` : "/needs"), badge() {}, go() {}, store: { get: () => null, set() {} } };
    await needs.main(e, { layer: "current", stream: "all", open: keyOf(it) }, ctx, signal);
    if (remote) {
      assert.equal(resolves.length, 0, resolves.join(" "));
      assert.match(e.innerHTML, /Evidence on laptop/);
      assert.doesNotMatch(e.innerHTML, /<img /, "no home picture shown as the laptop's evidence");
    } else {
      assert.ok(resolves.length > 0, "home's evidence still resolves");
      assert.match(e.innerHTML, /<img /);
    }
  }
});
