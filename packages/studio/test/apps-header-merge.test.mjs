// The header half an app declares, as the shell contract says (contract/shell-protocol.md, "The header splits in half"): fields MERGE across
// messages, an action may carry a tooltip (title) and disabled, only the app on screen may write the header, and actions are cleared when
// the shown app changes (a kept app gets back what it declared). The six-action limit and its header-overflow reply stay.
import test from "node:test";
import assert from "node:assert/strict";
import * as A from "../web/places/apps/index.mjs";
const headerState = (d) => A.headerState(d), mergeHeader = (p, d) => { assert.equal(typeof A.mergeHeader, "function", "the place merges header messages"); return A.mergeHeader(p, d); };
import { page, ORIGIN } from "./apps-frame-harness.mjs";

const BOARD = { id: "board", name: "Board", sub: "The plan", frame: "/surfaces/board.html", archived: false };
const NOTES = { id: "notes", name: "Notes", sub: "", frame: "/surfaces/notes.html", archived: false };

test("mergeHeader: a later message with only a crumb keeps the title and actions declared before; a field sent again replaces it", () => {
  const first = mergeHeader(null, { t: "header", title: "CUTDOWN", actions: [{ id: "export", label: "EXPORT" }] });
  const later = mergeHeader(first, { t: "header", crumb: "take-04.mov" });
  assert.deepEqual(later, { t: "header", title: "CUTDOWN", crumb: "take-04.mov", actions: [{ id: "export", label: "EXPORT" }] });
  assert.deepEqual(mergeHeader(later, { t: "header", actions: [] }).actions, [], "an empty list is a declaration: no actions");
  assert.equal(mergeHeader(later, { t: "header", crumb: "" }).crumb, "", "an empty crumb clears it");
  assert.deepEqual(Object.keys(mergeHeader(null, { t: "header", title: "X", other: 1 })).sort(), ["t", "title"], "only the header's own fields");
});

test("headerState: an action's tooltip and disabled are kept; absent, they aren't there at all", () => {
  const h = headerState({ t: "header", actions: [{ id: "save", label: "SAVE", title: "Save the draft", disabled: true }, { id: "grid", label: "GRID", on: true, title: 7, disabled: "yes" }] });
  assert.deepEqual(h.actions, [{ id: "save", label: "SAVE", on: false, title: "Save the draft", disabled: true }, { id: "grid", label: "GRID", on: true }]);
});

test("in the place: messages merge, a tooltip and a disabled action are drawn", async (t) => {
  const p = page([BOARD, NOTES]); t.after(() => p.done());
  await p.open("board"); const win = p.frame("Board").contentWindow;
  p.send(win, { t: "header", title: "PLAN", actions: [{ id: "save", label: "SAVE", title: "Save the plan", disabled: true }, { id: "grid", label: "GRID", on: true }] });
  p.send(win, { t: "header", crumb: "3 items" });
  assert.equal(p.part("#apptitle").textContent, "PLAN", "the title stays after a crumb-only message");
  assert.equal(p.part("#appcrumb").textContent, "3 items");
  const acts = p.part("#appactions").html;
  assert.match(acts, /<button class="or-btn small" type="button" data-header-action="save" title="Save the plan" disabled="">SAVE<\/button>/);
  assert.match(acts, /<button class="or-btn small" type="button" data-header-action="grid" aria-pressed="true">GRID<\/button>/, "no title or disabled when none was declared");
  p.send(win, { t: "header", title: "PLAN v2" });
  assert.match(p.part("#appactions").html, /data-header-action="save"/, "a title-only message keeps the actions");
});

test("only the app on screen writes the header; a switch clears the actions, and a kept app gets its own declaration back", async (t) => {
  const p = page([BOARD, NOTES]); t.after(() => p.done());
  await p.open("board"); const board = p.frame("Board").contentWindow;
  p.send(board, { t: "header", title: "PLAN", crumb: "3 items", actions: [{ id: "save", label: "SAVE" }] });
  await p.open("notes"); const notes = p.frame("Notes").contentWindow;
  assert.equal(p.part("#appactions").html, "", "Board's actions aren't on Notes' page");
  p.send(board, { t: "header", title: "STOLEN", actions: [{ id: "x", label: "X" }] });
  assert.equal(p.part("#apptitle").textContent, "", "a background app can't write the header");
  assert.equal(p.part("#appactions").html, "");
  p.send(notes, { t: "header", title: "NOTES" });
  assert.equal(p.part("#apptitle").textContent, "NOTES");
  await p.open("board");
  assert.equal(p.part("#apptitle").textContent, "PLAN", "Board declared once on load and isn't asked to again");
  assert.equal(p.part("#appcrumb").textContent, "3 items");
  assert.match(p.part("#appactions").html, /data-header-action="save"/);
  assert.doesNotMatch(p.part("#appactions").html, /data-header-action="x"/, "what it said while in the background was never taken");
  // Nor is a message from another origin, or from a window that isn't one of this Studio's app frames.
  p.send(p.frame("Board").contentWindow, { t: "header", title: "ELSEWHERE" }, "https://other.example");
  p.send({ postMessage() {} }, { t: "header", title: "STRAY" });
  assert.equal(p.part("#apptitle").textContent, "PLAN");
});

test("more than six: six show, the console names the rest, and header-overflow goes back to that app only, once per message", async (t) => {
  const p = page([BOARD]); t.after(() => p.done());
  const warned = []; const warn = console.warn; console.warn = (m) => warned.push(String(m)); t.after(() => { console.warn = warn; });
  await p.open("board"); const win = p.frame("Board").contentWindow;
  p.send(win, { t: "header", actions: Array.from({ length: 8 }, (_, i) => ({ id: `a${i}`, label: `A${i}` })) });
  assert.equal((p.part("#appactions").html.match(/data-header-action=/g) ?? []).length, 6);
  assert.deepEqual(win.sent, [[{ t: "header-overflow", limit: 6, declared: 8, dropped: ["a6", "a7"] }, ORIGIN]]);
  assert.equal(warned.length, 1); assert.match(warned[0], /Board: the header shows at most 6 actions; dropped a6, a7/);
  p.send(win, { t: "header", crumb: "later" });
  assert.equal(win.sent.length, 1, "a message without actions doesn't report the old overflow again");
  assert.equal((p.part("#appactions").html.match(/data-header-action=/g) ?? []).length, 6);
});

// A new document in the same frame (a link inside the app, a reload) is a new declaration: it starts from nothing, never with an action
// only the old document declared, whether it's on screen when it speaks or the app is shown again after it loaded.
test("a new document in the app's frame starts its header from nothing; the old document's actions never carry over", async (t) => {
  const p = page([BOARD, NOTES]); t.after(() => p.done());
  await p.open("board"); const el = p.frame("Board"), win = el.contentWindow;
  el.contentDocument = { id: "first" };
  p.send(win, { t: "header", title: "PLAN", actions: [{ id: "delete", label: "DELETE" }] });
  assert.match(p.part("#appactions").html, /data-header-action="delete"/);
  el.contentDocument = { id: "second" };
  p.send(win, { t: "header", title: "READ ONLY" });
  assert.equal(p.part("#apptitle").textContent, "READ ONLY");
  assert.doesNotMatch(p.part("#appactions").html, /data-header-action="delete"/, "the new document never declared Delete");
  p.send(win, { t: "header", crumb: "page 2" });
  assert.equal(p.part("#apptitle").textContent, "READ ONLY", "the new document's own fields still merge");
  await p.open("notes");
  el.contentDocument = { id: "third" };
  await p.open("board");
  assert.ok(!/READ ONLY|PLAN/.test(p.part("#apptitle").textContent), "shown again after another load: not the old document's header");
  assert.equal(p.part("#appactions").html, "");
});
