// A held reply is never hidden: an agent holding its answer for its owner's
// approval files one row per held answer to that owner (tags held-reply, held-for:<request row> or held-for:chat:<asker>; question 'send';
// the exact answer as its body). Needs you shows it as "Approve <agent>'s answer to <person>?" with the answer; the asker's conversation
// says "Waiting for <owner> to approve <agent>'s answer", with no buttons. Only the tag AND the 'send' question make one.
import test from "node:test";
import assert from "node:assert/strict";
import { toItem, heldReplyOf } from "../server/places/lib/items.mjs";
import { askCardTpl } from "../web/places/agents/agent-page.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const SEND = [{ id: "send", question: "Send this answer?", options: [{ id: "approve", label: "Approve" }, { id: "decline", label: "Decline" }] }];
const row = (extra = {}) => ({ qitemId: "qitem-20261227183000-aaaa1111", state: "pending", destinationSession: "kim@external", sourceSession: "helper@team",
  summary: "Approve reply?", body: "64", humanIntent: "decision", humanQuestions: SEND, tags: ["held-reply", "held-for:chat:ana@external"], ...extra });
const who = { people: [{ id: "ana", name: "Ana" }, { id: "kim", name: "Kim" }] };

test("only the tag and the 'send' question together make a held reply; its asker from a chat, or its request row's id", () => {
  assert.deepEqual(heldReplyOf(["held-reply", "held-for:chat:ana@external"], SEND), { for: null, asker: "ana@external" });
  assert.deepEqual(heldReplyOf(["held-reply", "held-for:qitem-20261227182000-bbbb2222"], SEND), { for: "qitem-20261227182000-bbbb2222", asker: null });
  assert.equal(heldReplyOf(["held-reply"], [{ id: "refund", question: "refund ?", options: SEND[0].options }]), null, "a plain decision tagged held-reply isn't one");
  assert.equal(heldReplyOf(["held-for:chat:ana@external"], SEND), null);
  assert.deepEqual(heldReplyOf(["held-reply", "held-for:chat:not an address"], SEND), { for: null, asker: null });
});

test("Needs you: the card asks for the approval itself, by the agent and the person, with the exact answer as its body", () => {
  const it = toItem(row(), { who });
  assert.equal(it.title, "Approve helper's answer to Ana?");
  assert.equal(it.body, "64");
  assert.deepEqual(it.heldReply, { for: null, asker: "ana@external", agent: "helper" });
  assert.deepEqual(it.ask.questions[0].options.map((o) => o.label), ["Approve", "Decline"]);
  // Its asker on a request row is named once that row is read; until then, the agent alone.
  assert.equal(toItem(row({ tags: ["held-reply", "held-for:qitem-20261227182000-bbbb2222"] }), { who }).title, "Approve helper's answer to the person who asked?");
  // Not a held reply: its own title, as before.
  assert.equal(toItem(row({ tags: ["held-reply"], humanQuestions: [{ id: "q1", question: "refund ?", options: SEND[0].options }] }), { who }).title, "Approve reply?");
});

test("the asker's conversation: 'Waiting for <owner> to approve <agent>'s answer', quietly, with no buttons; everyone else gets the card", () => {
  const ctx = { lead: "lead@team", workspace: "harbor", href: (t) => JSON.stringify(t), has: () => false };
  const agent = { id: "helper@team", name: "helper", capabilities: { conversation: true, terminal: true }, about: {} };
  const it = { ...toItem(row(), { who }), assignee: { kind: "person", address: "kim@external", name: "Kim" }, layer: "current", revision: "r1" };
  // Its asker's copy (the server's heldWait, context hideHeld): the wait, no buttons.
  const waiting = toHtml(askCardTpl({ ...it, heldWait: true, readOnly: true, ask: { ...it.ask, questions: null } }, agent, ctx));
  assert.match(waiting, /data-held-wait/); assert.match(waiting, /Waiting for Kim to approve helper's answer/);
  assert.doesNotMatch(waiting, /data-inline-choice|Approve<\/button>/);
  const owner = toHtml(askCardTpl({ ...it, assignee: { kind: "you", address: "kim@external" } }, agent, ctx));
  assert.match(owner, /class="v2a-asktitle">Approve helper's answer to Ana\?</); assert.match(owner, /data-inline-choice="approve"/);
  // Anyone else (a third member, not the owner) gets the card too, words and buttons.
  const third = toHtml(askCardTpl(it, agent, ctx));
  assert.match(third, /data-inline-choice="approve"/); assert.doesNotMatch(third, /data-held-wait/);
});
