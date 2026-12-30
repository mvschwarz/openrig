// The answered card for another machine's question says what happened next there (the server's `next`): where the agent stands with the
// answer, the work the question was holding up, and one link to that work on its machine. An older home Core or a machine that can't be
// read says so plainly, never an empty line.
import test from "node:test";
import assert from "node:assert/strict";
import { nextLines, NEXT_WORDS } from "../web/places/needs/index.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const base = { machine: "laptop", machineName: "Maya's laptop", asker: "builder@team" };

test("picked up: the agent is working on it, the held work is back in the queue, and Open the work lands on that row on its machine", () => {
  const h = toHtml(nextLines({ ...base, reply: { id: "qitem-human-answer-01", state: "in-progress" }, held: [{ id: "qitem-20261209005900-bbbbbbbb", title: "Build the importer", state: "pending" }] }));
  assert.match(h, /builder has your answer and is working on it\./);
  assert.match(h, /Build the importer: back in the queue\./);
  assert.ok(h.includes('href="/agents/m%3Alaptop%3Abuilder%40team?tab=work&amp;item=qitem-20261209005900-bbbbbbbb"'), h);
  assert.match(h, /Open the work →/);
});

test("not picked up yet, with nothing held: the link opens the answer's own row", () => {
  const h = toHtml(nextLines({ ...base, reply: { id: "qitem-human-answer-01", state: "pending" }, held: [] }));
  assert.match(h, /builder has your answer\. It hasn't picked it up yet\./);
  assert.match(h, /item=qitem-human-answer-01/);
});

test("an older home Core and a machine that can't be read say so by the machine's name; no link to nothing", () => {
  const older = toHtml(nextLines({ ...base, older: true }));
  assert.ok(older.includes(NEXT_WORDS.older("Maya's laptop")), older);
  assert.doesNotMatch(older, /href=/);
  assert.match(toHtml(nextLines({ ...base, unreadable: true })), /couldn.t be read just now, so what happened next isn.t shown yet\./);
  assert.equal(toHtml(nextLines(null)), "", "a home answer has no next lines");
});

test("each state reads as a person would say it", () => {
  assert.equal(NEXT_WORDS.reply("builder", "done"), "builder has your answer and has finished with it.");
  assert.equal(NEXT_WORDS.held("Build the importer", "in-progress"), "Build the importer: being worked on.");
  assert.equal(NEXT_WORDS.held("Build the importer", "blocked"), "Build the importer: still waiting.");
  assert.equal(NEXT_WORDS.held("Build the importer", "done"), "Build the importer: done.");
});

test("a row parked on the person on another machine says where to answer it", () => {
  assert.equal(NEXT_WORDS.parkedThere("builder", "Maya's laptop"), "Waiting on you. builder on Maya's laptop can't go on until you answer it there.");
  assert.equal(NEXT_WORDS.parkedOpen, "Answer it in its work →");
});

test("Decide sends the picked options when there are any; the person's own words go when nothing is picked, and both is said", async () => {
  const fs = await import("node:fs");
  const page = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.match(page, /const picked = Object\.keys\(ch\)\.length > 0;[\s\S]*?const body = picked \? \{ choices: ch \} : \{ text: own \}, opts = picked && own \? \{ wordsKept: own \} : \{\};\n\s+const send = async \(\) => \{ deciding\.add\(k\); try \{ await act\(\(\) => answer\(i, body, opts\)\); \}/);
  assert.match(page, /const pressed = \(t\) => \{ t\.disabled = true; t\.setAttribute\?\.\("aria-busy", "true"\); t\.textContent = ANSWER_WORDS\.sending; \};/, "Sending… at once");
  // The words that weren't sent stay on the card, to copy (the box is cleared once the answer is recorded).
  assert.match(page, /data-words-kept>\$\{DECIDED_WORDS\.wordsKept\}<\/span><blockquote class="nd-unsent">\$\{n\.wordsKept\}<\/blockquote><button class="or-link" type="button" data-copy=\$\{n\.wordsKept\}>\$\{NWORDS\.copyAnswer\}<\/button>/, "as an unsent answer's words show elsewhere");
  const { DECIDED_WORDS } = await import("../web/places/needs/index.mjs");
  assert.equal(DECIDED_WORDS.wordsKept, "Your choice was sent. Your own words weren't sent with it.");
  // A parked row on another machine links to its own work there, never to a home conversation.
  assert.match(page, /: i\.parked && i\.machine \? html`<p class="muted" data-parked-there>\$\{NEXT_WORDS\.parkedThere\(nameIn\(i\.assignee, named, whoWords\(i\.assignee\)\), i\.machineName \?\? i\.machine\)\} <a class="lnk" href=\$\{seatWorkHref\(i\.machine, i\.assignee\.address, i\.id\)\}>/);
});

test("a Decided answer whose machine can't be read now says so, by the machine's name, and still offers Open the work", async () => {
  const { workAtLink } = await import("../web/places/needs/index.mjs");
  const h = toHtml(workAtLink({ machine: "laptop", machineName: "Maya's laptop", unreadNow: true, workAt: { machine: "laptop", seat: "builder@team", item: null } }));
  assert.ok(h.includes("Maya's laptop couldn't be read just now. This is what you answered there."), h);
  assert.ok(h.includes('href="/agents/m%3Alaptop%3Abuilder%40team?tab=work"'), h);
  assert.equal(toHtml(workAtLink({ id: "home" })), "");
});

test("after an unconfirmed answer or note, 'couldn't be read first' stays unconfirmed: an earlier send may have landed", async () => {
  const fs = await import("node:fs");
  const page = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.match(page, /const recheck = again \|\| notes\.get\(keyOf\(i\)\)\?\.answerUnconfirmed === true;\n\s+const res = recheck && sent\?\.outcome === "unread" \? \{ \.\.\.sent, outcome: "unknown" \} : sent;/);
  assert.match(page, /reusedOp = ctx\.store\.get\(k\) != null/);
  assert.match(page, /const uncertain = \(res\.outcome !== "unread" \|\| reusedOp\) && \(/);
});
