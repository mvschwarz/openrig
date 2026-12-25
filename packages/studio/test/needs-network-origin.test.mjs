// A network item's decision card says where the ask came from, "from <agent> via the network", else
// "from the network", in place of the connector's own seat. Other cards keep "from <seat>".
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs from "../web/places/needs/index.mjs";
import { fakeEl } from './browser/tpl-string.mjs';   // Needs draws with lit-html; this keeps its HTML as text

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const signal = new AbortController().signal;
const q1 = { id: "q1", question: "Approve?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] };
const itemOf = (id, extra = {}) => ({ id, title: `Plan ${id}`, revision: "dr-1", layer: "current", open: true, assignee: { kind: "you", address: "maya@external" },
  from: { kind: "unknown", address: "daemon@kernel" }, reference: { ref: "GEN-0001" }, ask: { intent: "decision", questions: [q1], answers: null }, ...extra });
const body = (items) => ({ known: true, viewKey: "v-net", items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true });
const draw = async (items) => {
  const e = fakeEl({ innerHTML: "", contains: () => true, querySelector: () => null, addEventListener() {} });
  await needs.main(e, { layer: "current", stream: "all" }, { api: async () => body(items), href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } }, signal);
  return e.innerHTML;
};

test("a network item's card says it came from the network agent, by name or not; others keep 'from <seat>'", async () => {
  const named = await draw([itemOf("n1", { network: { from: "ChatGPT" } })]);
  assert.match(named, /from ChatGPT via the network/);
  assert.doesNotMatch(named, /from daemon|from someone/);
  const unnamed = await draw([itemOf("n2", { network: { from: null } })]);
  assert.match(unnamed, /from the network/);
  const local = await draw([itemOf("l1", { from: { kind: "agent", name: "impl", address: "impl@team" } })]);
  assert.match(local, /from impl/); assert.doesNotMatch(local, /via the network/);
});

// The network web app's shape: "From <name>" plus the asker's address, muted monospace. A row whose asker the network doesn't list now
// (its connection is known, its address may be another agent's since) has no address to show.
test("a network ask says who it's from by name, then the asker's address in muted monospace", async () => {
  const h = await draw([itemOf("n3", { network: { from: "Advisor", fromId: "advisor-lead@kernel@cloud1", fromAddress: "advisor-lead@kernel@cloud1" } })]);
  assert.match(h, /from Advisor via the network <span class="or-address" data-agent-address>advisor-lead@kernel@cloud1<\/span>/);
  const none = await draw([itemOf("n4", { network: { from: "Advisor" } })]);
  assert.match(none, /from Advisor via the network/); assert.doesNotMatch(none, /data-agent-address/);
  const flat = await draw([itemOf("n5", { network: { from: "Old", fromAddress: "old-lead@n-net7f3a9c" } })]);
  assert.doesNotMatch(flat, /@n-net7f3a9c/, "never the flat form");
});
