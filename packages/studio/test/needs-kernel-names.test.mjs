// Needs you named the kernel's seats by their addresses ("Ask advisor-lead", "Sent to advisor-lead", "Open advisor-lead's terminal")
// under a card that already said "from your Advisor". A seat whose listed name is only its seat is
// now named as people know it; a name of its own is kept; a sentence that starts with it starts with a capital.
import test from "node:test";
import assert from "node:assert/strict";
import { agentName, NWORDS, choseWords } from "../web/places/needs/filters.mjs";
import { sentToLine } from "../web/places/needs/index.mjs";

test("a kernel seat by its role, a named agent by its name, anything else by its seat", () => {
  assert.equal(agentName({ name: "advisor-lead", address: "advisor-lead@kernel" }), "your Advisor");
  assert.equal(agentName({ address: "operator-agent@kernel" }), "your Operator");
  assert.equal(agentName({ name: "queue-worker", address: "queue-worker@kernel" }), "your Queue worker", "each kernel seat by its own name");
  assert.equal(agentName({ name: "helper-x", address: "helper-x@kernel" }), "helper-x", "a seat the kernel doesn't name keeps its own");
  assert.equal(agentName({ name: "Trip planner", address: "maya-claude1@chats@claude" }), "Trip planner");
  assert.equal(agentName({ name: "dev-build", address: "dev-build@starter" }), "dev-build");
  assert.equal(agentName({}), "an agent");
  assert.equal(NWORDS.senderTerminal(agentName({ address: "advisor-lead@kernel" })), "Open your Advisor's terminal →");
  assert.equal(sentToLine({ sentTo: "advisor-lead@kernel" }), " Sent to your Advisor.");
  assert.match(NWORDS.decidedFor("your Operator", "Deny", "", ""), /^Your Operator decided for you/);
  assert.match(NWORDS.passedOn("Trip planner", "", ""), /^Trip planner passed on/, "a name of its own is left as it is");
});

test("the sidebar's chose line names a kernel seat as people know it, with a capital", () => {
  const ask = (by) => ({ ask: { recorded: { by }, answers: { q: "no" }, questions: [{ id: "q", options: [{ id: "no", label: "Deny" }] }] } });
  assert.equal(choseWords(ask({ kind: "agent", name: "advisor-lead", address: "advisor-lead@kernel" })), "Your Advisor chose: Deny");
  assert.equal(choseWords(ask({ kind: "agent", name: "Trip planner", address: "maya-claude1@chats@claude" })), "Trip planner chose: Deny");
  assert.equal(choseWords(ask({ kind: "you" })), "You chose: Deny");
});

test("an answer in the person's words opens with the agent's name, with a capital", () => {
  assert.match(NWORDS.wordsSent("your Operator", "only docs", ""), /^Your Operator answered: “only docs”\. /);
  assert.match(NWORDS.wordsEnded("your Operator", "only docs", "", true), /^Your Operator answered: “only docs”\. /);
});
