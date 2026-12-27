// An agent's card can read its startup greeting, as advisor-lead's might: "I'm advisor.lead in the kernel rig. I've run rig
// whoami --json and I'm waiting for you…". An agent that speaks before anyone wrote to it, opening with who it is, is greeting: the card
// line passes over it (the Conversation still shows it).
import test from "node:test";
import assert from "node:assert/strict";
import { saysOf } from "../web/places/agents/locations.mjs";

const at = (n) => `2026-12-13T0${n}:00:00Z`;
test("a startup greeting before anyone has written isn't the card line; the agent's real words after a message are", () => {
  const greet = { from: "agent", at: at(1), text: "I'm advisor.lead in the kernel rig. I've run rig whoami --json and I'm waiting for you. I won't greet, because operator-agent leads." };
  assert.equal(saysOf([greet]).says, "", "the greeting alone: no card line (the state shows instead)");
  const asked = { from: "me", at: at(2), text: "Plan the digest." }, work = { from: "agent", at: at(3), text: "Plan written: three steps, the first is done." };
  assert.equal(saysOf([greet, asked, work]).says, "Plan written: three steps, the first is done.");
  // After someone has written, "I'm …" is a real reply.
  assert.equal(saysOf([asked, { from: "agent", at: at(3), text: "I'm on it: the plan is half written." }]).says, "I'm on it: the plan is half written.");
  // An agent speaking first about work, not itself, still shows.
  assert.equal(saysOf([{ from: "agent", at: at(1), text: "The intake is empty; nothing waiting." }]).says, "The intake is empty; nothing waiting.");
  assert.equal(saysOf([{ from: "agent", at: at(1), text: "I'm building the page now." }]).says, "I'm building the page now.", "no seat named: real work");
  assert.equal(saysOf([{ from: "agent", at: at(1), text: "I'm workshop-lead@hosted. I've built your app: [Run Log](/apps/run-log)." }]).says.startsWith("I'm workshop-lead"), true, "a link: a real reply");
});

test("a greeting after an OpenRig notice is still the agent's first turn; command narration isn't the card line, news is", async () => {
  const { isUpkeepLine } = await import("../web/places/agents/locations.mjs");
  const notice = { from: "other", at: at(1), text: "OpenRig: Team seats and edges recorded (information only)." };
  const greet = { from: "agent", at: at(2), text: "I'm advisor.lead, the advisor for your kernel rig. I turn what you want into a plan." };
  assert.equal(saysOf([notice, greet]).says, "", "its first turn, whoever wrote before it");
  // Only the first: a later "I'm advisor.lead…" is a real turn.
  const later = { from: "agent", at: at(4), text: "I'm advisor.lead, and the plan is half written." };
  assert.equal(saysOf([notice, greet, { from: "me", at: at(3), text: "Plan it." }, later]).says, "I'm advisor.lead, and the plan is half written.");
  assert.equal(isUpkeepLine("rig stream list --limit 20 returned [] and the intake is empty."), true);
  assert.equal(isUpkeepLine("rig whoami --json says I am advisor.lead."), true);
  assert.equal(isUpkeepLine("git push failed, so the site is not live yet."), false, "news stays");
  assert.equal(isUpkeepLine("npm test: 2 failures in the checkout page."), false, "news stays");
  assert.equal(isUpkeepLine("The rig is ready for the demo."), false, "the word rig alone isn't a command");
  assert.equal(isUpkeepLine("I ran the tests: all 40 pass."), false);
});

test("a staff team: greetings by role and setup narration aren't the card line; the Chief's line for the person is", async () => {
  const { isUpkeepLine } = await import("../web/places/agents/locations.mjs");
  for (const g of ["I'm the Chief of staff for your Claude work. I keep your projects in order.", "I'm your Organizer: I read your Claude sessions and file the work."])
    assert.equal(saysOf([{ from: "agent", at: at(1), text: g }]).says, "", `its first turn: ${g}`);
  for (const t of ["Let me check `rig watchdog list --json` first.", "Checking the watchdog list for an artifact-pool-ready job.",
    "Registered the Organizer's wake (artifact-pool-ready) and the daily sweep.", "rig watchdog list --json returned []"]) assert.equal(isUpkeepLine(t), true, t);
  for (const t of ["Your organizer is reading your Claude sessions: 12 of 48 so far.", "Let me know which font you want.", "The rig is ready for the demo.",
    "git push failed, so the site is not live yet."]) assert.equal(isUpkeepLine(t), false, t);
});

// A reply that mentions a command among its news is the person's: only a turn whose every sentence is command talk is upkeep. Mentioning
// `npm test` once never hides "the site is live" from the card and the activity log.
test("a reply that names a command but carries news stays on the card; only a turn that's all command talk is upkeep", async () => {
  const { isUpkeepLine } = await import("../web/places/agents/locations.mjs");
  for (const t of ["I closed qitem-abcdef. I ran `npm test`. Your pottery site is ready; please approve the import.",
    "I ran `npm test` and all 40 tests pass. The pottery site is live at pottery.example.",
    "I ran `npm test`. The import is done and the site is live."]) assert.equal(isUpkeepLine(t), false, t);
  for (const t of ["Let me check `rig watchdog list --json` first. rig watchdog list --json returned []", "`npm test` returned nothing"])
    assert.equal(isUpkeepLine(t), true, `all command talk: ${t}`);
});

// A sentence is command talk by how it's narrated (it opens with a command, "Let me …", setup with a key, a raw empty result), never because it
// names a command or a watchdog in passing: a one-sentence reply with news stays. A bare acknowledgement beside command talk stays upkeep.
test("a one-sentence reply that names a command among its news stays; a bare 'Done.' after command talk is still upkeep", async () => {
  const { isUpkeepLine } = await import("../web/places/agents/locations.mjs");
  for (const t of ["Done: `npm test` passes.", "I ran `npm test` and all 40 tests pass.", "The watchdog page now loads in Studio.", "Deployed the pottery site; `git push` went through.", "Done."])
    assert.equal(isUpkeepLine(t), false, t);
  for (const t of ["Let me check `rig queue list` first. Done.", "rig ps returned nothing", "Let me check `rig ps` first. `rig ps` returned []"])
    assert.equal(isUpkeepLine(t), true, t);
});

// The Advisor's card line was its greeting, because the greeting ended with a question. A question in its
// first turn doesn't make it a reply when nobody but OpenRig wrote before it; after the person wrote, it does. Core's start-up identity
// check is a greeting too. A link always makes it a reply.
test("a greeting that asks a question, before anyone wrote, isn't the card line; Core's identity check isn't either; after the person wrote, it is", () => {
  const greetQ = { from: "agent", at: at(1), text: "I'm advisor.lead, the advisor seat in your kernel rig. What would you like to work on?" };
  assert.equal(saysOf([greetQ]).says, "", "alone: the greeting");
  const notice = { from: "other", sender: "OpenRig", at: at(1), text: "OpenRig: Team seats and edges recorded (information only)." };
  assert.equal(saysOf([notice, { ...greetQ, at: at(2) }]).says, "", "after an OpenRig notice: still the greeting");
  const ident = { from: "agent", at: at(2), text: "I've confirmed my identity: I'm `advisor.lead` on the kernel rig." };
  assert.equal(saysOf([greetQ, ident]).says, "", "the identity check: not the card line");
  const asked = { from: "me", at: at(3), text: "Hello?" }, reply = { from: "agent", at: at(4), text: "I'm advisor.lead. Want me to catch you up?" };
  assert.equal(saysOf([asked, reply]).says, "I'm advisor.lead. Want me to catch you up?", "after the person wrote: a real reply");
  assert.equal(saysOf([{ from: "agent", at: at(1), text: "I'm workshop-lead@hosted. Want to see it? [Run Log](/apps/run-log)" }]).says.startsWith("I'm workshop-lead"), true, "a link: a real reply");
  const handoff = { from: "other", sender: "dev-build", handoff: true, at: at(1), text: "Here's the brief." };
  assert.equal(saysOf([handoff, { from: "agent", at: at(2), text: "I'm dev-review@starter. Which file first?" }]).says, "I'm dev-review@starter. Which file first?", "answering a handoff: a real reply");
});

// The identity check hid a later reply. "I've confirmed my identity: …" answering the person or a colleague,
// or carrying news, is a reply; only the start-up line, before anyone wrote, is a greeting.
test("an identity-check line that answers someone, or carries news, stays the card line; only the start-up one is passed over", () => {
  const done = { from: "agent", at: at(1), text: "The first task is complete." };
  const asked = { from: "me", at: at(2), text: "Check who you are and explain the failed deployment." };
  const reply = { from: "agent", at: at(3), text: "I've confirmed my identity: builder@team. The deployment failed because the account has no access." };
  assert.equal(saysOf([done, asked, reply]).says, reply.text, "answering the person: the reply");
  assert.ok(saysOf([done, asked, reply]).log.some((l) => l.text === reply.text), "and in the log");
  const handoff = { from: "other", sender: "dev-build", handoff: true, at: at(2), text: "Please verify and redeploy." };
  const r2 = { from: "agent", at: at(3), text: "I've verified my identity: dev-review@starter. Redeploy done." };
  assert.equal(saysOf([done, handoff, r2]).says, r2.text, "answering a colleague: the reply");
  const notice = { from: "other", sender: "OpenRig", at: at(2), text: "OpenRig: your guidance has just changed." };
  const news = { from: "agent", at: at(3), text: "I've confirmed my identity. The nightly sync failed again." };
  assert.equal(saysOf([notice, news]).says, news.text, "news: the reply, whoever started the turn");
  const boot = { from: "agent", at: at(2), text: "I've confirmed my identity: I'm `advisor.lead` on the kernel rig." };
  assert.equal(saysOf([{ from: "agent", at: at(1), text: "I'm advisor.lead, the advisor seat in your kernel rig." }, boot]).says, "", "start-up: passed over");
});
