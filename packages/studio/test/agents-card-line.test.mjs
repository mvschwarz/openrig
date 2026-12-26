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

test("the page's Now: reads the same way (saysOf), and a read that's only upkeep keeps the line it had", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/agent-page.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("if (x.chat?.changed && Array.isArray(x.chat.messages)) { const s = saysOf(x.chat.messages).says; if (s) said = s; }"));
});

// A turn that names a queue id but also tells the person something is their news, not bookkeeping: it stays on the card. Only a turn
// that's queue bookkeeping and nothing more ("I closed that reminder row (qitem-…). Done.") is passed over.
test("a turn that closes a row and also says something to the person stays on the card; bookkeeping alone doesn't", () => {
  const work = said("The label page is built: four cards on one Letter page.");
  const mixed = "I closed qitem-parked-unclaimed-0000abcd. Your pottery site is ready; please approve the import.";
  assert.equal(saysOf([work, said(mixed)]).says, sayOf(mixed), "the mixed turn is the line");
  assert.equal(saysOf([work, said("I closed that reminder row (qitem-parked-unclaimed-0000abcd). Done.")]).says, "The label page is built: four cards on one Letter page.");
});
