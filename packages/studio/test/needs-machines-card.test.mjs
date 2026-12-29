// Multi-machine: a Needs you card for an ask on another machine says which one, and its answer carries that machine back to the
// host (which forwards it there). Home's own cards are unchanged. The page's own click handler and renderer, against an invented answer.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs, { keyOf } from "../web/places/needs/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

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

test("without conversations, Ask on another machine's card names the agent its note goes to; with them, the lead", async () => {
  const it = itemOf("q-laptop", { machine: "laptop" }), route = { layer: "current", stream: "all", open: keyOf(it) };   // keyed by (machine, id)
  const base = { api: async () => body([it]), href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} }, lead: "lead@team" };
  const desk = el();
  await needs.main(desk, route, { ...base, has: (cap) => cap !== "network" }, signal);
  // Where no thread can open, the note is never called Ask; it still lands on builder's row.
  assert.match(desk.innerHTML, /data-focusreply="laptop\/q-laptop"[^>]*>Add a note</, "the note box writes to builder's row on the laptop");
  assert.match(desk.innerHTML, /Add a note to this request/);
  const full = el();
  await needs.main(full, route, { ...base, has: () => true }, signal);
  assert.match(full.innerHTML, /data-ask="laptop\/q-laptop"[^>]*>Ask lead about this</, "with conversations it opens the lead's");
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

// Another machine's kernel agent sends from its own two-part address there (operator-agent@kernel): the card's Decline words name it with
// that machine, "Operator · Laptop", never this computer's "your Operator". Home's own Operator stays "your Operator".
test("Decline on another machine's card names its kernel agent with the machine, never 'your'", async () => {
  const op = { kind: "agent", name: "operator-agent", address: "operator-agent@kernel" };
  const remote = itemOf("q-op", { machine: "laptop", machineName: "Laptop", from: op }), home = itemOf("q-op-home", { from: op });
  for (const [it, want] of [[remote, "Operator · Laptop"], [home, "your Operator"]]) {
    const e = el();
    await needs.main(e, { layer: "current", stream: "all", open: keyOf(it) }, { api: async () => body([it]), href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } }, signal);
    assert.ok(e.innerHTML.includes(`Decline it. Say why; we'll tell ${want}.`), `${want}: ${(e.innerHTML.match(/Decline it\.[^<]*/) ?? [""])[0]}`);
  }
});

// CodeRabbit on #5331: the same card's reply box named that Operator "your Operator" while its Decline said "Operator · Laptop".
// One naming for both: the machine with another machine's kernel agent; home's own stays "your Operator". The address still routes.
test("the reply box names another machine's kernel agent as Decline does, 'Reply to Operator · Laptop…'; home's stays 'your Operator'", async () => {
  const op = { kind: "agent", name: "operator-agent", address: "operator-agent@kernel" };
  // A parked request (its agent waits on the person; no choices to pick): its box is the reply, with the placeholder.
  const remote = itemOf("q-op", { machine: "laptop", machineName: "Laptop", from: op, ask: null, parked: true }), home = itemOf("q-op-home", { from: op, ask: null, parked: true });
  for (const [it, want] of [[remote, "Operator · Laptop"], [home, "your Operator"]]) {
    const e = el();
    await needs.main(e, { layer: "current", stream: "all", open: keyOf(it) }, { api: async () => body([it]), href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } }, signal);
    assert.ok(e.innerHTML.includes(`placeholder="Reply to ${want}…"`), `${want}: ${(e.innerHTML.match(/placeholder="Reply to[^"]*"/) ?? [""])[0]}`);
  }
});
