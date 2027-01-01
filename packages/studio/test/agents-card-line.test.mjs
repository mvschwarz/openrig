// An agent's card line and its page's "Now:" say what it's doing for the person, in plain words, or nothing. An owner's Agents
// page showed "Skill list updated. I'll read the current instructions…" and "I closed that reminder row (qitem-parked-unclaimed-…" as
// cards' lines, and a page's Now: showed raw Markdown with a path on the server. Invented agents and words.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { saysOf } from "../web/places/agents/locations.mjs";
import { sayOf } from "../web/places/agents/everything.mjs";

const said = (text) => ({ from: "agent", text, at: "2026-12-10T01:00:00Z" });
const openrig = (text) => ({ from: "other", sender: "OpenRig", handoff: false, text, at: "2026-12-10T01:00:00Z" });
const person = (text) => ({ from: "me", by: "you", text, at: "2026-12-10T01:00:00Z" });

test("the card line skips upkeep: a notice's answer, OpenRig's own notices and queue bookkeeping; the work's line stays", () => {
  const work = said("The label page is built: four cards on one Letter page.");
  assert.equal(saysOf([work, openrig("OpenRig: this seat's skills. This list replaces any earlier OpenRig skill list."), said("Skill list updated. I'll read the current instructions when each skill applies.")]).says,
    "The label page is built: four cards on one Letter page.", "the reply to OpenRig's skill list is upkeep");
  assert.equal(saysOf([work, said("I closed that reminder row (qitem-parked-unclaimed-0000abcd).")]).says, "The label page is built: four cards on one Letter page.", "queue bookkeeping");
  assert.equal(saysOf([work, openrig("OpenRig: your hosted-digests skill has just changed.\nLoad it."), said("Got it: hosted-digests.")]).says,
    "The label page is built: four cards on one Letter page.", "a guidance notice's one-line answer (folded in the Conversation)");
  assert.equal(saysOf([openrig("OpenRig: this seat's skills. x"), said("Skill list updated.")]).says, "", "nothing else said: nothing, never the upkeep");
  assert.equal(saysOf([work, person("Make it A4"), said("Switched it to A4.")]).says, "Switched it to A4.", "the newest work line");
  // After a notice, a turn that's for the person (a question, a link, or long) is still its line.
  assert.equal(saysOf([openrig("OpenRig: this seat's skills. x"), said("Which paper size do you want?")]).says, "Which paper size do you want?");
  assert.equal(saysOf([work, openrig("OpenRig: this seat's skills. x"), said("Deploy failed; rotate the password.")]).says, "Deploy failed; rotate the password.", "news right after a notice is still its line");
  assert.deepEqual(saysOf([work, said("I closed that reminder row (qitem-parked-unclaimed-0000abcd).")]).log.map((l) => l.text), ["The label page is built: four cards on one Letter page."], "its last-activity lines skip it too");
});

test("one line reads as words: a link as its text, a path on the machine as its file's name", () => {
  assert.equal(sayOf("Your page is ready: [Pottery classes](/agents/lead@kernel?peek=file:project:pottery/index.html). Open it."), "Your page is ready: Pottery classes. Open it.");
  assert.equal(sayOf("Wrote /home/lease/projects/seed-labels/index.html (one page)."), "Wrote index.html (one page).");
  assert.equal(sayOf("Saved ~/projects/notes/plan.md"), "Saved plan.md");
  assert.equal(sayOf("**Done**: see `notes.md`"), "Done: see notes.md");
  assert.equal(sayOf("Rate is 3/4 of the time, 50/50 on weekends"), "Rate is 3/4 of the time, 50/50 on weekends", "a slash in words isn't a path");
  assert.equal(sayOf("See https://example.com/a for the docs"), "See https://example.com/a for the docs", "a web address stays as written");
});

// The page's Now: reads the same way (saysOf). A later read with only upkeep keeps the line it had; the same read sent again with its
// notice marked (the server's `<cursor>.m`) replaces it, even with nothing, when the marked notice folds the reply it showed.
test("the page's Now: keeps its line through a later upkeep-only read, and drops a line the marked notice folds", async () => {
  const { nowLine, NOW_READ } = await import("../web/places/agents/agent-page.mjs");
  const notice = (mark) => ({ from: "other", sender: "OpenRig", handoff: true, envelopeFrom: "daemon@kernel", qitemId: "qitem-network-instructions-fedcba9876543210-76543210",
    summary: "OpenRig: your standing instructions for the network Acme (acme)", at: "2026-12-25T10:00:00Z", ...(mark ? { notice: "instructions" } : {}),
    text: "Queue handoff: qitem-network-instructions-fedcba9876543210-76543210 - check your queue. Summary: OpenRig: your standing instructions for the network Acme (acme)" });
  const run = async (answers) => {
    const ET = globalThis.EventTarget, el = new ET(), painted = [], c = new AbortController(), a = { id: "advisor@kernel", state: "running", capabilities: { conversation: true }, about: {} };
    let i = 0; const ctx = { api: async () => ({ agents: [{ id: a.id, chat: answers[Math.min(i++, answers.length - 1)] }] }) };
    nowLine(el, a, ctx, c.signal, null, { win: { document: { visibilityState: "visible" } }, everyMs: 600_000, paint: (_, t) => painted.push(t) });
    for (let k = 1; k < answers.length; k++) { await new Promise((r) => setTimeout(r, 10)); el.dispatchEvent(new Event(NOW_READ)); }
    await new Promise((r) => setTimeout(r, 20)); c.abort(); return painted;
  };
  // The marked copy of the same read: "I read the row." was the notice's answer, so the line goes.
  const fixed = await run([{ cursor: "c1", changed: true, messages: [notice(false), said("I read the row.")] },
    { cursor: "c1.m", changed: true, messages: [notice(true), said("I read the row.")] }]);
  assert.equal(fixed.at(0), "I read the row.", "unmarked at first: shown");
  assert.equal(fixed.at(-1), "", "the marked copy folds it: no line");
  // A later read whose messages are only upkeep: the line it had stays.
  const kept = await run([{ cursor: "c1", changed: true, messages: [said("The label page is built: four cards on one Letter page.")] },
    { cursor: "c2", changed: true, messages: [said("Got it: skills.")] }]);
  assert.equal(kept.at(-1), "The label page is built: four cards on one Letter page.");
  // The marked copy corrects only its own read: c1 kept c0's line (only upkeep), so c1.m saying nothing leaves c0's line.
  const earlier = await run([{ cursor: "c0", changed: true, messages: [said("The label page is built: four cards on one Letter page.")] },
    { cursor: "c1", changed: true, messages: [notice(false), said("Got it: skills.")] },
    { cursor: "c1.m", changed: true, messages: [notice(true), said("Got it: skills.")] }]);
  assert.equal(earlier.at(-1), "The label page is built: four cards on one Letter page.", "a line an earlier read set isn't the correction's to clear");
});

// A turn that names a queue id but also tells the person something is their news, not bookkeeping: it stays on the card. Only a turn
// that's queue bookkeeping and nothing more ("I closed that reminder row (qitem-…). Done.") is passed over.
test("a turn that closes a row and also says something to the person stays on the card, short or in the same sentence; bookkeeping alone doesn't", () => {
  const work = said("The label page is built: four cards on one Letter page.");
  const mixed = "I closed qitem-parked-unclaimed-0000abcd. Your pottery site is ready; please approve the import.";
  assert.equal(saysOf([work, said(mixed)]).says, sayOf(mixed), "the mixed turn is the line");
  assert.equal(saysOf([work, said("I closed that reminder row (qitem-parked-unclaimed-0000abcd). Done.")]).says, "The label page is built: four cards on one Letter page.");
  // Short news after a row action, and news in the same sentence as an id, are news: both are the line.
  for (const t of ["I closed qitem-parked-unclaimed-0000abcd. Deployment failed.", "Your deployment failed for qitem-parked-unclaimed-0000abcd."])
    assert.equal(saysOf([work, said(t)]).says, sayOf(t), t);
  // News in the very sentence that closes the row is news too.
  const fail = "I closed qitem-parked-unclaimed-0000abcd, but your deployment failed.";
  assert.equal(saysOf([said("Your deployment succeeded."), said(fail)]).says, sayOf(fail), "the failure is the line, not the earlier success");
  // A sentence that names an id but isn't recognisably a row action shows: when the card can't tell, it shows.
  const due = "The payment for qitem-parked-unclaimed-0000abcd is due today.";
  assert.equal(saysOf([said("Nothing is due today."), said(due)]).says, sayOf(due), "the deadline is the line");
  // A row action with anything else in the sentence shows: only an exact bare row action is passed over.
  for (const t of ["I closed qitem-parked-unclaimed-0000abcd, but the server crashed.", "I closed qitem-parked-unclaimed-0000abcd, should we deploy",
    "I closed qitem-parked-unclaimed-0000abcd and the site is ready.", "Marked qitem-parked-unclaimed-0000abcd done after the deploy crashed.",
    "Sent qitem-parked-unclaimed-0000abcd to accounting, due Friday.", "Closed qitem-parked-unclaimed-0000abcd: the site is live.",
    "Sent qitem-parked-unclaimed-0000abcd to the lead, should I wait"])
    assert.equal(saysOf([work, said(t)]).says, sayOf(t), t);
  // A bare row action whose own words carry news, words to the person or a number shows too.
  for (const t of ["Marked qitem-parked-unclaimed-0000abcd as failed.", "Created qitem-parked-unclaimed-0000abcd for you.", "Parked qitem-parked-unclaimed-0000abcd for today.",
    "Marked qitem-parked-unclaimed-0000abcd as blocked.", "Sent qitem-parked-unclaimed-0000abcd to shift2.", "I closed the broken build (qitem-parked-unclaimed-0000abcd)."])
    assert.equal(saysOf([work, said(t)]).says, sayOf(t), t);
  // Queue chatter that's recognisably a row action and says nothing more is passed over.
  for (const t of ["Sent qitem-parked-unclaimed-0000abcd to the lead.", "Created qitem-parked-unclaimed-0000abcd for QA."])
    assert.equal(saysOf([work, said(t)]).says, "The label page is built: four cards on one Letter page.", t);
});

// A line that names a command in backticks but also speaks to the person is theirs: on the card. A command line alone is still tooling.
test("a turn that names a command and also speaks to the person stays on the card; the command line alone doesn't", () => {
  const work = said("The label page is built: four cards on one Letter page.");
  const mixed = "I ran `npm test`. Your pottery site is ready; please approve the import.";
  assert.equal(saysOf([work, said(mixed)]).says, sayOf(mixed));
  // Command talk alone, narrated, stays off the card; a one-sentence result that names the command is the person's news and shows.
  assert.equal(saysOf([work, said("Let me run `npm test` first.")]).says, "The label page is built: four cards on one Letter page.");
  assert.equal(saysOf([work, said("I ran `npm test` and it passed.")]).says, sayOf("I ran `npm test` and it passed."));
});
