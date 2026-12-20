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
