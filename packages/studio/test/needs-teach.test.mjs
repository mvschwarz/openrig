// "Fewer like this · More like this" under a card of the person's own: one signal for their Needs you notes, from Studio's feedback route.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { canTeach, teachRow, TEACH_WORDS } from "../web/places/needs/index.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const mine = { id: "qitem-20261226010000-aaaaaaaaaaaaaaaa", assignee: { kind: "you" }, open: false };
const data = { canAnswer: true, canWrite: true };

test("the pair shows on the person's own card here, open or answered; never on someone else's, another machine's, a link, or a read-only Studio", () => {
  assert.equal(canTeach(mine, data, true), true);
  assert.equal(canTeach({ ...mine, assignee: { kind: "agent" } }, data, true), false);
  assert.equal(canTeach({ ...mine, machine: "station-b" }, data, true), false);
  assert.equal(canTeach({ ...mine, link: { id: "x" } }, data, true), false);
  assert.equal(canTeach(mine, { ...data, canWrite: false }, true), false);
  // An update telling them their notes changed isn't a card to have fewer or more of: pressing would record nothing.
  assert.equal(canTeach({ ...mine, notesChange: { person: "maya", revision: "0123456789abcdef" } }, data, true), false);
  assert.equal(canTeach(mine, data, false), false);
  // A context repair comes from OpenRig's context check, which doesn't read the notes: "fewer like this" would say what isn't true.
  assert.equal(canTeach({ ...mine, contextRepair: "0123456789abcdef" }, data, true), false);
});

test("the pair, then the line that says it was noted, or why it wasn't", () => {
  const notes = new Map();
  const html = toHtml(teachRow(mine, notes));
  assert.match(html, /data-signal="fewer"[^>]*>Fewer like this<\/button> · <button[^>]*data-signal="more"[^>]*>More like this<\/button>/);
  notes.set(`teach:${mine.id}`, { ok: true, signal: "fewer" });
  assert.match(toHtml(teachRow(mine, notes)), new RegExp(TEACH_WORDS.noted("fewer").replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/'/g, "(&#39;|')")));
  notes.set(`teach:${mine.id}`, { ok: false, why: "That wasn't recorded. Try again in a moment." });
  assert.match(toHtml(teachRow(mine, notes)), /That wasn(&#39;|')t recorded/);
});

test("the page draws the pair in the full card and sends a press to the feedback route with the view it was drawn for", () => {
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.match(src, /canTeach\(i, data, data\.canWrite !== false\) \? teachRow\(i, notes\) : nothing/);
  assert.match(src, /if \(ds\.signal\) \{[^\n]*writeApi\("\/api\/places\/needs\/feedback", \{ method: "POST", body: \{ id: it\?\.id \?\? ds\.id, signal: ds\.signal, viewKey: viewOf\(it\) \} \}\)/);
});

// An update saying an agent changed the person's notes: Undo by the revision it names, and the way to What I bring you.
import { toItem } from "../server/places/lib/items.mjs";
import { notesChangeRow, NOTES_CHANGE_WORDS } from "../web/places/needs/index.mjs";

test("a person-notes update carries the change to undo; any other row, or one without a revision, carries none", () => {
  const row = { qitemId: "qitem-20261226020000-bbbbbbbbbbbbbbbb", state: "pending", humanIntent: "update", summary: "I'll group routine build updates.", body: "x",
    sourceSession: "operator-agent@kernel", destinationSession: "maya@external", tags: ["person-notes", "person-notes-revision:def456"] };
  assert.deepEqual(toItem(row, { who: { person: { entityId: "maya" } } }).notesChange, { person: "maya", revision: "def456" });
  assert.equal(toItem({ ...row, tags: ["person-notes"] }).notesChange, undefined);
  assert.equal(toItem({ ...row, humanIntent: "decision" }).notesChange, undefined);
  assert.equal(toItem({ ...row, destinationSession: "dev-build@lab" }).notesChange, undefined);
});

test("its card: Undo it and See what I bring you, then what came of the Undo", () => {
  const i = { id: "qitem-20261226020000-bbbbbbbbbbbbbbbb", notesChange: { person: "maya", revision: "def456" } }, notes = new Map();
  const h = toHtml(notesChangeRow(i, notes, { href: () => "/settings/notes" }));
  assert.match(h, /data-notes-undo="qitem-20261226020000-bbbbbbbbbbbbbbbb" data-person="maya" data-of="def456">Undo it<\/button> <a class="or-link" href="\/settings\/notes">See what I bring you<\/a>/);
  notes.set(`notes-undo:${i.id}`, { ok: true });
  assert.match(toHtml(notesChangeRow(i, notes, null)), new RegExp(`${NOTES_CHANGE_WORDS.undone.replace(/\./g, "\\.")} <a`));
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(ds\.notesUndo\) \{[^\n]*writeApi\("\/api\/places\/settings\/notes\/undo", \{ method: "POST", body: \{ person: ds\.person, of: ds\.of \} \}\)/);
  assert.match(src, /i\.notesChange && i\.assignee\?\.kind === "you" && data\.canWrite !== false \? notesChangeRow\(i, notes, ctx\) : nothing/);
});
