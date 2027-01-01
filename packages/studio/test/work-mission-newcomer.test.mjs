// A mission's page for someone meeting it for the first time: its own name (never the scaffold's "Mission — " prefix), a first-step line
// on a mission with nothing started (taught once on this browser, then folded), and progress in plain words. Text invented.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import * as plan from "../web/places/work/plan.mjs";
import { levelLine } from "../web/places/work/live-work.mjs";
import * as teaching from "../web/places/work/teaching.mjs";
import { reduceExecution } from "../server/places/lib/exec-view.mjs";

const ctx = { href: (t) => JSON.stringify(t), lead: "lead@w" };
const text = (h) => h.replace(/<[^>]*>/g, " ").replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
const NAME = "Garden Club Zine", scaffold = { id: "zine", title: `Mission — ${NAME}`, project: "p" };
const NEW_WORDS = "A mission is a piece of work with a finish line, and its slices are the steps. Your agents add the slices as they plan, and this page fills in as they work. To get it moving, tell your Advisor what this mission is for.";
// A page load forgets the teaching state (kept for a page's life).
const _forgetTaught = () => teaching._forgetTaught?.();
const page = (d) => toHtml(plan.spacePage(d, ctx, { table: () => "", items: [], kind: "mission" }));

/** This browser's storage for one call, as a fresh page load (the teaching state is kept for a page's life). */
function withStorage(storage, fn) {
  const was = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage, writable: true });
  _forgetTaught();
  try { return fn(); } finally { if (was) Object.defineProperty(globalThis, "localStorage", was); else delete globalThis.localStorage; _forgetTaught(); }
}
const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); } }; };

test("a mission's page and its level line say its own name, without the scaffold's 'Mission — ' prefix", () => {
  const h = page({ mission: scaffold, slices: [] });
  assert.match(h, new RegExp(`<h2 class="t"[^>]*>${NAME}</h2>`));
  assert.doesNotMatch(h, /Mission —/);
  const line = toHtml(levelLine({ at: 2, project: "p", projectTitle: "P", mission: scaffold.id, missionTitle: scaffold.title, r: {}, ctx }));
  assert.match(line, new RegExp(`aria-current="page"><span class="lab">Mission</span><b>${NAME}</b>`));
  assert.doesNotMatch(line, /Mission —/);
  // On its slice's page too, where the mission's name is the way back.
  const s = toHtml(plan.slicePage({ mission: scaffold, slice: { key: "01-a", title: "First issue", rows: [], openWork: [] } }, ctx));
  assert.match(s, new RegExp(`<span>${NAME}</span></a>`)); assert.doesNotMatch(s, /Mission —/);
  // A title without the prefix stays as written.
  assert.match(page({ mission: { ...scaffold, title: "Menu — the spring one" }, slices: [] }), /<h2 class="t"[^>]*>Menu — the spring one<\/h2>/);
});

test("a new mission (no slices yet) leads with one first-step block, open on this browser's first look, folded after", () => {
  withStorage(memory(), () => {
    const first = page({ mission: scaffold, slices: [] });
    assert.equal(teaching.TEACH_NEW_MISSION, NEW_WORDS);
    assert.match(first, /<details class="wk-teach[^"]*"[^>]* open[^>]*>/, "first look: open");
    assert.ok(text(first).includes(NEW_WORDS));
    assert.doesNotMatch(first, /How the work runs/, "in place of How the work runs");
    // Redrawn in the same page life it stays as it was (a background redraw never folds it while the person reads it).
    assert.match(page({ mission: scaffold, slices: [] }), /<details class="wk-teach[^"]*"[^>]* open[^>]*>/);
    _forgetTaught();   // a later page load
    const later = page({ mission: scaffold, slices: [] });
    assert.match(later, /<details class="wk-teach[^"]*"[^>]*>/); assert.doesNotMatch(later, /<details class="wk-teach[^"]*"[^>]* open[^>]*>/, "after: folded");
    assert.ok(text(later).includes(NEW_WORDS), "still one click away");
  });
});

test("a mission whose slices are all planned (none started, none done) gets the block; one with work started gets How the work runs", () => {
  withStorage(memory(), () => {
    const planned = [{ key: "01-a", title: "Slice 01 — First issue" }, { key: "02-b", title: "Second issue" }];
    assert.ok(text(page({ mission: scaffold, slices: planned })).includes(NEW_WORDS));
    const started = [{ ...planned[0], run: { open: 1 } }, planned[1]];
    const h = page({ mission: scaffold, slices: started });
    assert.ok(!text(h).includes(NEW_WORDS)); assert.match(h, /How the work runs/);
    const proven = [{ ...planned[0], scope: { paired: 2, total: 2 } }, planned[1]];
    assert.ok(!text(page({ mission: scaffold, slices: proven })).includes(NEW_WORDS), "one done: not new");
    // A slice whose work wasn't read isn't known to be unstarted: never the new-mission block.
    assert.ok(!text(page({ mission: scaffold, slices: [{ ...planned[0], runUnknown: true }] })).includes(NEW_WORDS));
  });
});

test("a paired machine's mission whose execution view Core couldn't supply keeps its notice; it is never taught as new", () => {
  // Unknown is never "not started": with no view and Core's reason for it, the page says that reason, not "tell your Advisor".
  const why = "This mission's diagram is on Mac mini and can't be shown here yet.";
  const away = { mission: { ...scaffold, executionWhy: why }, slices: [] };
  assert.equal(plan.missionUnstarted(away), false);
  withStorage(memory(), () => {
    const h = page(away);
    assert.ok(text(h).includes(why), "the paired-machine notice is gone");
    assert.ok(!text(h).includes(NEW_WORDS), "the new-mission lesson replaced the notice");
  });
});

test("a mission whose work Studio couldn't read in full is never taught as new: unread rows could be the work that's started", () => {
  // One unreadable row: the server says itemsKnown false, and each slice's run comes only from the rows it could read.
  const planned = [{ key: "01-a", title: "First issue" }, { key: "02-b", title: "Second issue" }];
  assert.equal(plan.missionUnstarted({ mission: scaffold, slices: planned, itemsKnown: false }), false);
  assert.equal(plan.missionUnstarted({ mission: scaffold, slices: [], itemsKnown: false }), false, "no slices yet, work unread");
  assert.equal(plan.missionUnstarted({ mission: scaffold, slices: planned, itemsKnown: true }), true, "control: read in full, nothing started");
  withStorage(memory(), () => {
    const h = page({ mission: scaffold, slices: planned, itemsKnown: false });
    assert.ok(!text(h).includes(NEW_WORDS)); assert.match(h, /How the work runs/);
  });
});

test("a product term is taught once, where the person first meets it: a second new mission's lesson is folded, and still opens in one click", () => {
  withStorage(memory(), () => {
    assert.match(page({ mission: scaffold, slices: [] }), /<details class="wk-teach[^"]*"[^>]* open[^>]*>/, "the first new mission opens it");
    _forgetTaught();   // a later page load, on another new mission
    const other = page({ mission: { id: "bake-sale", title: "Mission — Bake Sale", project: "p" }, slices: [] });
    assert.doesNotMatch(other, /<details class="wk-teach[^"]*"[^>]* open[^>]*>/, "the term isn't taught again");
    assert.ok(text(other).includes(NEW_WORDS), "its first step is one click away");
  });
});

test("a mission Core's execution view shows underway is not new, even while its slice rows still read Planned", () => {
  // Work not tied to a slice yet: the slice rows say Planned, but the execution view has work now (or a slice done).
  const planned = [{ key: "01-a", title: "First issue" }, { key: "02-b", title: "Second issue" }];
  assert.equal(plan.missionUnstarted({ mission: scaffold, slices: planned }), true, "control: all planned, nothing recorded");
  assert.equal(plan.missionUnstarted({ mission: { ...scaffold, execution: { now: [{ key: "01-a" }], complete: 0 } }, slices: planned }), false, "work now");
  assert.equal(plan.missionUnstarted({ mission: { ...scaffold, execution: { now: [], complete: 1 } }, slices: planned }), false, "a slice done");
});

test("the new-mission lesson has its own key: having seen the missions line elsewhere, the first new mission still opens it", () => {
  const seen = memory();
  seen.setItem("openrig.studio.work.missions-taught", "1");
  withStorage(seen, () => {
    assert.match(page({ mission: scaffold, slices: [] }), /<details class="wk-teach[^"]*"[^>]* open[^>]*>/, "the new mission's lesson folded because the missions line was seen");
  });
});

test("progress in plain words: '<done> of <total> slices done', then working and waiting only when there are any; never 'proof unknown'", () => {
  const x = { complete: 0, total: 3, working: 0, waiting: 0, proofUnknown: 3 };
  assert.equal(plan.EXEC_WORDS.progressLine(x), "0 of 3 slices done");
  assert.equal(plan.EXEC_WORDS.progressLine({ ...x, complete: 1, working: 1 }), "1 of 3 slices done · 1 working");
  assert.equal(plan.EXEC_WORDS.progressLine({ ...x, waiting: 2 }), "0 of 3 slices done · 2 waiting");
  assert.equal(plan.EXEC_WORDS.progressLine({ ...x, working: 1, waiting: 2 }), "0 of 3 slices done · 1 working · 2 waiting");
});

test("How the work runs says what Core recorded in plain words, and nothing for what it didn't", () => {
  const W = plan.EXEC_WORDS;
  assert.equal(W.open, "In progress"); assert.equal(W.complete, "Done"); assert.equal(W.nowNone, "Nothing in progress right now.");
  assert.equal(W.after(null), "—"); assert.equal(W.after([]), "nothing"); assert.equal(W.after(["M.1", "M.2"]), "M.1, M.2");
  const rung = (v) => ({ value: v, basis: "b" });
  const ladder = (dir, id, word = "active", bucket = "active") => ({ slice_id: id, dir, recorded_status: { word, bucket, basis: "b" }, locked: rung(false),
    built: { candidate_sha: "INDETERMINATE", basis: "b" }, reviewed: rung("INDETERMINATE"), folded: rung("INDETERMINATE"), adopted: rung("NOT_APPLICABLE") });
  const seq = (dir, id, o = {}) => ({ slice_id: id, dir, depends_on: [], next_up: false, blocked_on_rows: [], work_rows: [], planned_owners: [], ...o });
  // Next: a slice with no recorded reason reads by its name alone.
  const one = reduceExecution({ q4_ladder: [ladder("01-a", "M.1")], q2_sequencing: [seq("01-a", "M.1", { depends_on: "INDETERMINATE", next_up: "INDETERMINATE" })] });
  assert.equal(one.next.dir, "01-a"); assert.equal(one.next.words, null);
  const h = toHtml(plan.executionHtml({ mission: { id: "m", execution: one }, slices: [{ key: "01-a", id: "M.1", title: "First" }] }, ctx));
  assert.doesNotMatch(h, /eligibility|in this read|declared/);
  assert.match(text(h), /Now Nothing in progress right now\. Next First/);
  // The Progress cell says the count once, as rendered: the bar, then "0 of 1 slices done" (it said "1 of 5 [bar] 1 of 5 slices done").
  assert.equal(text(h).split("0 of 1").length - 1, 1, `the Progress cell repeats its count: ${text(h)}`);
  // Nothing next: every slice done (its outcome accepted); the work in progress; or nothing lined up (a closed slice alone isn't done).
  const done = reduceExecution({ q4_ladder: [ladder("01-a", "M.1")], q2_sequencing: [seq("01-a", "M.1")],
    readiness: { slices: [{ scope: "01-a", readiness: { configured: true, state: "ready", items: [{ state: "accepted" }] } }] } });
  assert.equal(done.next, null); assert.equal(done.nextWhy, "Every slice is done.");
  const shut = reduceExecution({ q4_ladder: [ladder("01-a", "M.1", "closed", "closed")], q2_sequencing: [seq("01-a", "M.1")] });
  assert.equal(shut.next, null); assert.equal(shut.nextWhy, "Nothing lined up next yet.");
  const busy = reduceExecution({ q4_ladder: [ladder("01-a", "M.1")], q2_sequencing: [seq("01-a", "M.1", { work_rows: [{ qitem_id: "q", seat: "a@w", state: "in-progress" }] })] });
  assert.equal(busy.nextWhy, "Waiting on the work in progress.");
  assert.equal(reduceExecution({ q4_ladder: [] }).nextWhy, "Nothing lined up next yet.");
});
