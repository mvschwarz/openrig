// Core puts a request to link this machine into another Studio in Needs you as a human gate whose evidenceRef
// is 'pair-request:<id>'. An answer given in Needs you is recorded and nothing is granted, so the card has no answer of its own: one action,
// the link request page (/agents/add-machine). Another machine's request points to that machine's own Studio.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs, { linkRequestOf, recOf } from "../web/places/needs/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const signal = new AbortController().signal;
const q = { id: "decision", question: "Approve this link?", options: [{ id: "approve", label: "Approve", recommended: true }, { id: "deny", label: "Deny" }] };
const itemOf = (id, extra = {}) => ({ id, title: "Host pairing request 4F2K from vps", revision: "dr-1", layer: "current", open: true,
  assignee: { kind: "you", address: "maya@external" }, from: { kind: "agent", name: "daemon", address: "daemon@kernel" }, reference: { ref: "GEN-0002" },
  evidence: "pair-request:pr-123", ask: { intent: "decision", questions: [q] }, ...extra });
const data = (items) => ({ known: true, viewKey: "maya", items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true });
const href = (t) => (t.agent ? `/agents/${t.agent}` : "/needs");
const ctxOf = (items) => ({ api: async () => data(items), href, badge() {}, go() {}, store: { get: () => null, set() {} } });
const el = () => fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, addEventListener(t, fn) { this.listeners[t] = fn; } });
const draw = async (items, open = "") => { const e = el(); await needs.main(e, { layer: "current", stream: "all", open }, ctxOf(items), signal); return e.innerHTML; };

test("only an evidenceRef starting 'pair-request:' is a link request", () => {
  assert.equal(linkRequestOf(itemOf("a")), true);
  assert.equal(linkRequestOf(itemOf("b", { evidence: "docs/pair-request:x.md" })), false);
  assert.equal(linkRequestOf(itemOf("c", { evidence: null })), false);
});

test("a link request has no recommendation to accept, so neither the quick button nor the A key answers it", () => {
  assert.equal(recOf(itemOf("a"), data([])), null);
  assert.ok(recOf(itemOf("b", { evidence: null }), data([])), "the same ask without the pair-request evidence keeps its recommendation");
});

test("closed: the card offers 'Open the link request' and no Approve", async () => {
  const html = await draw([itemOf("qitem-pair-1")]);
  assert.match(html, /<a class="btn sec sm" href="\/agents\/add-machine" data-link-request>Open the link request<\/a>/);
  assert.doesNotMatch(html, /data-snap=|data-pick=/, "no one-click recommendation, and no option to pick here");
});

test("opened: one way on, to the link request page; no options, own words, note box, Send or Decline", async () => {
  const html = await draw([itemOf("qitem-pair-1")], "qitem-pair-1");
  assert.match(html, /Accept or refuse this link on its own page, which says what the other Studio could then do on this machine\./);
  assert.match(html, /href="\/agents\/add-machine" data-link-request>Open the link request →/);
  for (const re of [/data-opt=/, /data-own=/, /data-decide=/, /data-note-box=/, /nd-withdraw/, /data-wd=/, /data-tstart=/, /data-ask=/, /data-focusreply=/])
    assert.doesNotMatch(html, re);
  assert.doesNotMatch(html, /href="pair-request:/, "the pair-request id isn't drawn as an evidence link");
});

test("another machine's link request points to that machine's own Studio, not this one's link page", async () => {
  const it = itemOf("qitem-pair-2", { machine: "mac-mini", machineName: "Mac mini" });
  const closed = await draw([it]);
  assert.doesNotMatch(closed, /data-link-request/);
  const opened = await draw([it], "mac-mini/qitem-pair-2");
  assert.match(opened, /This link request is for Mac mini\. Open Mac mini's own Studio to accept or refuse it\./);
  assert.doesNotMatch(opened, /add-machine|data-opt=|data-decide=/);
});

test("an ordinary decision keeps its options and Send", async () => {
  const html = await draw([itemOf("qitem-plain", { evidence: null })], "qitem-plain");
  // One question with options: its options answer in one press; Decide sits under "More ways to answer".
  assert.match(html, /data-press="qitem-plain"/);
  assert.match(html, /data-decide="qitem-plain"/);
  assert.doesNotMatch(html, /data-link-request/);
});
