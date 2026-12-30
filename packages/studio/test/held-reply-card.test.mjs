// A held reply on the Needs card (CodeRabbit on #5747): its asker's wait-only copy (readOnly, heldWait) offers nothing to write or ask; the
// owner's card keeps Approve and Decline but saves no Decision (the server records none for a held reply), so no Decision controls.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs from "../web/places/needs/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const signal = new AbortController().signal;
const SEND = [{ id: "send", question: "Send this answer?", options: [{ id: "approve", label: "Approve" }, { id: "decline", label: "Decline" }] }];
const ID = "qitem-20261227183000-aaaa1111aaaa1111";
const base = { id: ID, title: "Approve helper's answer to Sam?", revision: "dr-1", layer: "current", open: true, assignee: { kind: "you", address: "maya@external" },
  from: { kind: "agent", name: "helper", address: "helper@team" }, heldReply: { for: null, asker: "sam@external", agent: "helper" } };
const page = async (item) => {
  const e = fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, addEventListener(t, fn) { this.listeners[t] = fn; } });
  const body = { known: true, viewKey: "v", items: [item], counts: { current: 1 }, workstreams: [], unregistered: [], none: 1, canWrite: true, canAnswer: true };
  await needs.main(e, { layer: "current", stream: "all", open: ID }, { api: async () => body, href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } }, signal);
  return e.innerHTML;
};

test("the asker's wait-only card: no reply box, no Send, no Ask, no Decline", async () => {
  const h = await page({ ...base, body: "Waiting for Maya to approve helper's answer", heldWait: true, readOnly: true, ask: { intent: "decision", questions: null } });
  assert.match(h, /Waiting for Maya to approve helper(?:'|&#39;)s answer/);
  for (const [what, re] of [["reply box", /data-note-box/], ["Send", /data-reply-send|data-send=/], ["Ask", /data-tstart|data-ask=|data-focusreply/], ["Decline", /data-more=/], ["Decide", /data-decide/]])
    assert.doesNotMatch(h, re, `no ${what} on the asker's copy`);
});

test("the owner's held-reply card: Approve and Decline, and no Decision to save", async () => {
  const h = await page({ ...base, body: "64", ask: { intent: "decision", questions: SEND } });
  assert.match(h, /data-opt="[^"]*"[^>]*data-q="send"|data-q="send"/, "its approval options stay");
  assert.doesNotMatch(h, /data-dkind|data-dedit|data-dshown/, "no 'Saves to Decisions as' and no 'Agents follow this from now on'");
});

test("a held reply whose asker couldn't be checked: the words, Approve and Decline, and one line that says so", async () => {
  const h = await page({ ...base, heldReply: { for: "qitem-20261227182000-bbbb2222bbbb2222", asker: null, agent: "helper" }, heldAskerUnknown: true, body: "64", ask: { intent: "decision", questions: SEND } });
  assert.match(h, /data-held-asker-unknown>Couldn(?:'|&#39;)t check who asked this\.</);
  assert.match(h, /data-q="send"/, "its approval options stay");
});
