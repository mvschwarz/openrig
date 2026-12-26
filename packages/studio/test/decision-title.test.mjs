// The card's "Saves as" is the server's own title rule (web/places/needs/decision-title.mjs, the one
// rule; recordFromAnswer mirrors it). How far a Standing decision applies (reachOf).
import test from "node:test";
import assert from "node:assert/strict";
import { savedTitle, subjectOf, decisionText } from "../web/places/needs/decision-title.mjs";
import { decisionOf, reachOf, namesNote, onceWhy, ONCE_WORDS } from "../web/places/needs/index.mjs";

test("savedTitle: the server's rule: a topic is completed, a full title or the person's edit is kept, else '<subject>: <answer>'", () => {
  // No proposal; the subject loses its trailing '?'.
  assert.equal(savedTitle({ subject: subjectOf("Importer test DB: SQLite or Postgres?"), decision: "SQLite" }), "Importer test DB: SQLite or Postgres: SQLite");
  assert.equal(savedTitle({ proposal: { title: "Retry policy", topicOnly: true }, sent: "Retry policy", decision: "3 tries" }), "Retry policy: 3 tries", "a topic sent back unchanged is completed");
  assert.equal(savedTitle({ proposal: { title: "Retry policy", topicOnly: true }, sent: "My own title", decision: "3 tries" }), "My own title", "an edit wins");
  assert.equal(savedTitle({ proposal: { title: "Retry policy: 3 tries" }, sent: "Retry policy: 3 tries", decision: "3 tries" }), "Retry policy: 3 tries", "a full proposed title is kept when its answer is the one given");
  // The lead proposed "Workspace scripts: Node"; the owner answered Python, and the record was saved
  // "Workspace scripts: Node" with decision "Python".
  assert.equal(savedTitle({ proposal: { title: "Workspace scripts: Node" }, sent: "Workspace scripts: Node", decision: "Python" }), "Workspace scripts: Python", "another answer takes the proposal's topic");
  assert.equal(savedTitle({ proposal: { title: "Workspace scripts: Node" }, decision: "Python" }), "Workspace scripts: Python", "the same when no title was sent");
  assert.equal(savedTitle({ proposal: { title: "Workspace scripts: Node" }, sent: "Workspace scripts: node.", decision: "node" }), "Workspace scripts: node.", "an edit is the person's, kept");
  assert.equal(savedTitle({ proposal: { title: "Workspace scripts: Node" }, sent: "Workspace scripts: Node", decision: "node." }), "Workspace scripts: Node", "case and an end stop aside, the same answer");
  assert.equal(savedTitle({ proposal: { title: "Retry policy: 3 tries" }, sent: "My own title", decision: "5 tries" }), "My own title", "an edit wins over a full title too");
  assert.equal(savedTitle({ proposal: { title: "Nightly sync: 02:00 UTC" }, decision: "03:00 UTC" }), "Nightly sync: 03:00 UTC", "a time's colon isn't the topic's");
  assert.equal(savedTitle({ proposal: { title: "Importer: test DB: SQLite" }, decision: "Postgres" }), "Importer: test DB: Postgres", "the topic is everything before the last ': '");
  assert.equal(subjectOf(null, "Which DB?"), "Which DB"); assert.equal(subjectOf(null, null), "Decision");
  assert.equal(decisionText(["A", "B"]), "A; B"); assert.equal(decisionText([], "  in my   words "), "in my words");
  assert.equal(savedTitle({ subject: "x".repeat(70), decision: "y".repeat(80) }).length, 120);
});

const item = (extra = {}) => ({ id: "qitem-20261123000009-cccccccc", title: "Importer test DB: SQLite or Postgres?", kind: "Decide",
  ask: { intent: "decide", questions: [{ id: "q1", question: "Which?", options: [{ id: "a", label: "SQLite" }, { id: "b", label: "Postgres" }] }] }, ...extra });
const notesOf = (o = {}) => new Map(Object.entries(o));

test("decisionOf: the line follows what Decide sends: the picked option when there is one, else the typed answer; nothing chosen shows no dangling ': '", () => {
  const k = "qitem-20261123000009-cccccccc";
  assert.equal(decisionOf(item(), notesOf(), { q1: "a" })?.shown, "Importer test DB: SQLite or Postgres: SQLite");
  assert.equal(decisionOf(item(), notesOf({ [`own:${k}`]: "Neither, use the fixture" }), { q1: "a" })?.shown, "Importer test DB: SQLite or Postgres: SQLite", "a pick is sent, so it's what's saved");
  assert.equal(decisionOf(item(), notesOf({ [`own:${k}`]: "Neither, use the fixture" }), {})?.shown, "Importer test DB: SQLite or Postgres: Neither, use the fixture", "nothing picked: the words");
  assert.equal(decisionOf(item(), notesOf(), {})?.shown, "Importer test DB: SQLite or Postgres");
  const topic = item({ ask: { ...item().ask, proposal: { title: "Importer test DB", topicOnly: true, kind: "standing" } } });
  const d = decisionOf(topic, notesOf(), { q1: "b" });
  assert.equal(d?.shown, "Importer test DB: Postgres"); assert.equal(d?.title, "Importer test DB", "the card sends the topic; the server completes it");
  assert.equal(d?.kind, "one-time", "the agent proposed Standing, but only the person turns it on");
  // A full proposed title shows the answer given, and the card still sends the proposal, which the server completes the same way.
  const full = item({ ask: { ...item().ask, proposal: { title: "Importer test DB: SQLite", kind: "standing" } } });
  assert.equal(decisionOf(full, notesOf(), { q1: "b" })?.shown, "Importer test DB: Postgres"); assert.equal(decisionOf(full, notesOf(), { q1: "b" })?.title, "Importer test DB: SQLite");
  assert.equal(decisionOf(full, notesOf(), { q1: "a" })?.shown, "Importer test DB: SQLite");
});

test("reachOf: only levels in reaches with a name; the mission by default, else the widest; a pick is kept; unread or none: no line", () => {
  const k = "qitem-20261123000009-cccccccc", names = { slice: "Importer", mission: "Data platform", project: "Shop" };
  const read = (o, extra = {}) => notesOf({ [`dnames:${k}`]: o, ...extra });
  assert.deepEqual(reachOf(item(), read({ names, reaches: ["slice", "mission", "project"] })), { level: "mission", levels: ["slice", "mission", "project"], names });
  assert.equal(reachOf(item(), read({ names, reaches: ["slice", "mission", "project"] }, { [`dreach:${k}`]: "project" }))?.level, "project");
  assert.deepEqual(reachOf(item(), read({ names: { project: "Shop" }, reaches: ["project"] }))?.levels, ["project"], "a project-only ask offers just the project");
  assert.equal(reachOf(item(), read({ names: { project: "Shop" }, reaches: ["project"] }, { [`dreach:${k}`]: "slice" }))?.level, "project", "an unoffered pick falls back");
  assert.equal(reachOf(item(), notesOf()), null, "not read yet"); assert.equal(reachOf(item(), read("none")), null, "no project / a failed read");
  // An untagged ask whose asker has no tagged work reaches its rig, and only when the answer says so.
  assert.deepEqual(reachOf(item(), read({ names: { rig: "shop" }, reaches: [], reach: "rig" })), { level: "rig", levels: ["rig"], names: { rig: "shop" } });
  assert.equal(reachOf(item(), read({ names: { rig: "shop" }, reaches: [] })), null, "no reach:'rig', no line");
  assert.equal(reachOf(item(), read({ names: {}, reaches: [], reach: "rig" })), null, "no rig named, no line");
});

// The card keeps the names answer through namesNote; reach "rig" must survive it, or reachOf never shows the rig line.
test('namesNote keeps reach "rig" from the answer for an untagged ask, so the card shows it', () => {
  const k = 'qitem-x';
  const rigAnswer = { ok: true, names: { rig: 'shop' }, reaches: [], area: null, reach: 'rig' };   // server/places/decisions.mjs
  const notes = new Map([[`dnames:${k}`, namesNote(rigAnswer)]]);
  assert.deepEqual(reachOf({ id: k }, notes), { level: 'rig', levels: ['rig'], names: { rig: 'shop' } });
  assert.deepEqual(namesNote({ ok: true, names: { project: 'Shop' }, reaches: ['project'] }), { names: { project: 'Shop' }, reaches: ['project'] });
  assert.equal(namesNote({ ok: false }), 'none'); assert.equal(namesNote(null), 'none');
});

// The cases an options-only rule missed, and the asker's added words kept when
// they agree with the answer given.
test("savedTitle: a proposed answer that isn't the one given gives way; one that starts with it at a word boundary is kept", () => {
  const t = (title, decision, sent) => savedTitle({ proposal: { title }, sent, decision });
  assert.equal(t("Retry policy: 3 tries", "5 tries"), "Retry policy: 5 tries", "typed, on an ask with no options");
  assert.equal(t("Nightly sync: 02:00 UTC", "03:00 UTC"), "Nightly sync: 03:00 UTC", "a time's colon isn't the split");
  assert.equal(t("Workspace scripts: Node.js", "Python"), "Workspace scripts: Python", "worded unlike the option");
  assert.equal(t("Importer database: SQLite (in-memory for tests)", "Postgres"), "Importer database: Postgres");
  assert.equal(t("Importer database: SQLite (in-memory for tests)", "SQLite"), "Importer database: SQLite (in-memory for tests)", "the asker's added words, kept when they agree");
  assert.equal(t("Workspace scripts: Node.js", "Node"), "Workspace scripts: Node.js", "'Node.js' starts with 'Node' at a word boundary");
  assert.equal(t("Retry policy: Node", "No"), "Retry policy: No", "'Node' isn't 'No' then more words");
  // A plain yes accepts the proposal as it stands; a no, or yes with words of its own, is the person's answer.
  assert.equal(t("Retry policy: 3 tries then backoff", "Yes"), "Retry policy: 3 tries then backoff", "a yes keeps what was agreed to");
  assert.equal(t("Retry policy: 3 tries then backoff", "approve."), "Retry policy: 3 tries then backoff", "case and an end stop aside");
  assert.equal(t("Retry policy: 3 tries then backoff", "No"), "Retry policy: No", "a no never keeps the proposed answer");
  assert.equal(t("Retry policy: 3 tries then backoff", "Yes, but 5 tries"), "Retry policy: Yes, but 5 tries", "a yes with words of its own is theirs");
  assert.equal(t("Workspace scripts: Node", "Python", "Scripts stay in Node for now"), "Scripts stay in Node for now", "the person's edit wins");
  assert.equal(t("Workspace scripts", "Python"), "Workspace scripts", "no ': ' and not marked topicOnly: kept, as before");
});

// "Which font for the Crumb Cafe menu page? (plus: do you have the menu i: B, Lora. I don't have the real menu
// yet, so use" was cut mid-word twice. A cut lands on a word boundary with "…"; a long last word is still cut at the cap, never dropped.
test("a long title is cut at a word boundary with an ellipsis, never mid-word; a long last word is cut, never dropped", async () => {
  const { clip } = await import("../web/places/needs/decision-title.mjs");
  const subject = subjectOf("Which font for the Crumb Cafe menu page? (plus: do you have the menu items yet?)");
  assert.equal(subject, "Which font for the Crumb Cafe menu page? (plus: do you have the menu…");
  const t = savedTitle({ subject, decision: "B, Lora. I don't have the real menu yet, so use a sample menu with five dishes and prices for now" });
  assert.equal(t, "Which font for the Crumb Cafe menu page? (plus: do you have the menu…: B, Lora. I don't have the real menu yet, so use…");
  assert.ok(t.length <= 120);
  assert.equal(clip("short", 10), "short");
  assert.equal(clip("Pick the menu typeface for the website", 30), "Pick the menu typeface for…", "never mid-word ('the w…')");
  assert.equal(clip("x".repeat(70) + ": " + "y".repeat(80), 120).length, 120, "one long word: cut at the cap");
});

// A kernel's ask: a mission and slice, no project. The card keeps the server's reach (askReach, the one the Decide saves with) and starts there.
test("namesNote keeps the server's default reach, and reachOf starts on it (a kernel's mission, no project)", () => {
  const names = { mission: "Booking", slice: "Classes page" };
  const note = namesNote({ ok: true, names, reaches: ["slice", "mission"], reach: "mission" });
  assert.deepEqual(note, { names, reaches: ["slice", "mission"], reach: "mission" });
  const notes = new Map(), i = { id: "queue:qitem-20261123044100-aaaaaaaa", mission: "m1", slice: "s1" };
  notes.set(`dnames:${i.id}`, namesNote({ ok: true, names, reaches: ["slice", "mission", "project"], reach: "slice" }));
  assert.equal(reachOf(i, notes)?.level, "slice", "the server's default, not the card's own");
});

// A card that can't name where a Standing answer applies saves it one-time (recordFromAnswer); it says so, never "Agents follow this".
test("onceWhy: once the names are read and name no reach, the card says the answer is saved for this question only, and why", () => {
  const k = "qitem-20261123000009-cccccccc";
  const read = (o) => notesOf({ [`dnames:${k}`]: o });
  assert.equal(onceWhy(item(), notesOf()), null, "not read yet: nothing said");
  assert.equal(onceWhy(item(), read(Promise.resolve())), null, "while the read is out: nothing said");
  assert.equal(onceWhy(item(), read({ names: { project: "Shop" }, reaches: ["project"] })), null, "a reach is shown");
  assert.equal(onceWhy(item(), read({ names: { rig: "shop" }, reaches: [], reach: "rig" })), null, "the rig is shown");
  assert.equal(onceWhy(item(), read("noarea")), ONCE_WORDS.noArea);
  assert.equal(onceWhy(item(), read("none")), ONCE_WORDS.unread, "a failed read");
  assert.equal(onceWhy(item(), read(namesNote({ ok: true, names: {}, reaches: [], area: null, unread: true }))), ONCE_WORDS.unread, "the asker's work couldn't be read");
  assert.equal(onceWhy(item(), read({ names: {}, reaches: [] })), ONCE_WORDS.unnamed);
});
