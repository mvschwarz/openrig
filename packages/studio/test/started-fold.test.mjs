// A seat's start, folded: everything before its first message to the person (the startup files Core
// types in, which drew as the person's own bubble; OpenRig's identity notice; the seat's own setup lines) is one muted "Started 9:02 AM"
// line. A person's own send never folds, and the seat's first real message always shows.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startupRun, STARTED_WORDS } from "../web/places/agents/index.mjs";

const startup = { from: "me", text: "# Your first move (Chief of staff)\n\n1. Your FIRST action is this command…", at: "2026-12-13T20:39:50Z" };
const identity = { from: "other", sender: "OpenRig", text: "OpenRig-generated identity context (not a project task): …", at: "2026-12-13T20:39:49Z" };
const promise = { from: "agent", text: "Your organizer is reading your Claude sessions. Your first projects appear in Work in a few minutes.", at: "2026-12-13T20:40:20Z" };

test("the Chief's first look: identity, startup files and nothing else fold; its promise shows", () => {
  const ms = [identity, startup, promise];
  assert.equal(startupRun(ms), 2);
  assert.equal(STARTED_WORDS.started("8:39 PM"), "Started 8:39 PM");
  assert.equal(STARTED_WORDS.started(""), "Started");
});

test("the seat's own setup lines before its first message to the person fold too (the Agents card's upkeep rule)", () => {
  const ms = [identity, startup, { from: "agent", text: "I'm staff-lead@staff, the chief of staff.", at: "t1" }, { from: "agent", text: "rig watchdog list --json returned []", at: "t2" }, promise];
  assert.equal(startupRun(ms), 4);
});

test("before the seat says anything to the person, everything so far folds", () => {
  assert.equal(startupRun([identity, startup]), 2);
  assert.equal(startupRun([]), 0);
  assert.equal(startupRun([promise]), 0, "a seat that speaks first folds nothing");
});

test("a person's own send never folds: the fold ends at Studio's mark (sent, by, byName) or an About line", () => {
  for (const mark of [{ sent: true }, { by: "you" }, { byName: "Sam" }, { about: { item: "qitem-x" } }]) {
    assert.equal(startupRun([identity, startup, { from: "me", text: "# Even a heading of theirs", at: "t1", ...mark }, promise]), 2, JSON.stringify(mark));
  }
  // After the seat's first message, the person's words are the conversation: the fold never reaches them.
  assert.equal(startupRun([identity, startup, promise, { from: "me", text: "thanks", sent: true }]), 2);
});

test("words typed straight into the seat's terminal before it spoke never fold: only the notice and the startup file do", () => {
  assert.equal(startupRun([identity, startup, { from: "me", text: "please look at X", at: "t1" }]), 2, "the seat hasn't spoken yet");
  assert.equal(startupRun([identity, startup, { from: "me", text: "please look at X", at: "t1" }, promise]), 2);
  assert.equal(startupRun([identity, { from: "me", text: "hi", at: "t1" }, startup, promise]), 1, "the fold ends at the person's line, even with a startup file after it");
});

test("a teammate's or another agent's message before the seat speaks ends the fold: only OpenRig's own notices belong in a start", () => {
  const ask = { from: "other", sender: "dev-lead@team", text: "Pick up the client deck", at: "t1", handoff: true };
  assert.equal(startupRun([identity, startup, ask]), 2);
  assert.equal(startupRun([identity, startup, ask, promise]), 2);
  assert.equal(startupRun([identity, { from: "other", sender: "OpenRig", text: "OpenRig: your digests skill has just changed.", at: "t1" }, startup, promise]), 3, "OpenRig's own notices still fold");
});

test("a conversation that doesn't open with OpenRig's notice folds nothing: the person typing in the terminal first keeps their words", () => {
  assert.equal(startupRun([{ from: "me", text: "hi there", at: "t0" }, promise]), 0);
  assert.equal(startupRun([startup, promise]), 0, "no identity notice first: not a session OpenRig started, as far as the page can tell");
  assert.equal(startupRun([{ from: "other", sender: "dev-lead@team", text: "From a teammate", at: "t0" }, promise]), 0, "a teammate's message isn't OpenRig's");
});

test("the page draws it as one muted line that opens, its time the first message's, every message as its usual row", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /const entries = foldThread\(view, keys, gap\);/, "the whole thread drawn: pages read above the newest window, then it");
  assert.match(src, /const lead = gap > 0 \? Math\.min\(startupRun\(messages\), gap\) : startupRun\(messages\);[\s\S]*?return lead \? \[\{ key: `started:\$\{keys\[0\]\}`, started: messages\.slice\(0, lead\) \}, \.\.\.rest\] : rest;/, "its startup run first (foldThread)");
  assert.match(src, /<div class="msg other event" data-started=\$\{e\.started\.length\}><details class="orig"><summary class="sub">\$\{STARTED_WORDS\.started\(e\.started\[0\]\?\.at \? when\(e\.started\[0\]\.at\) : ""\)\}<\/summary>\$\{e\.started\.map\(\(m\) => row\(m\)\)\}<\/details><\/div>/);
  assert.match(src, /e\.started \? startedEntry\(e\)/);
});
