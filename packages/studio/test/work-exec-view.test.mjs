// How a mission's work runs: Core's execution view (GET /api/views/execution), reduced the way Core's TUI does
// (execution-model.ts: joins, state words, problems, next steps, waves in plan order), and drawn on the mission page. The row copies Core's
// field shapes (q1_lanes, q2_sequencing, q3_care, q4_ladder, q4_records, q5_park, readiness); the text is invented.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { reduceExecution, readExecution, problemOf } from "../server/places/lib/exec-view.mjs";
import { toHtml } from "./browser/tpl-string.mjs";
import * as plan from "../web/places/work/plan.mjs";

const rung = (v, basis = "basis text") => ({ value: v, basis });
const ladder = (dir, id, word = "active", bucket = "active") => ({ slice_id: id, dir, recorded_status: { word, bucket, basis: "SPEC status" },
  locked: rung(false), built: { candidate_sha: "INDETERMINATE", basis: "no candidate row" }, reviewed: { value: "INDETERMINATE", basis: "none", legs: [] },
  folded: rung("INDETERMINATE"), adopted: rung("NOT_APPLICABLE") });
const seq = (dir, id, o = {}) => ({ slice_id: id, dir, depends_on: [], next_up: false, next_up_basis: "deps", next_up_rank: null, soft_after: [], blocked_on_rows: [], work_rows: [], planned_owners: [], ...o });
const care = (id, wave, review = "MEDIUM: one review") => ({ slice_id: id, build_wave: wave, review_model: review, planning_dial: "INDETERMINATE", source: {} });
const ROW = {
  derived_at: "2026-12-16T05:00:00Z", q4_records: { basis: "no slice has a candidate row, so built, reviewed and merged read INDETERMINATE" },
  q2_sequencing: [
    seq("01-menu", "M.1", { depends_on: "INDETERMINATE", next_up: "INDETERMINATE", next_up_basis: "depends_on absent from frontmatter" }),
    seq("02-prices", "M.2", { work_rows: [{ qitem_id: "q-a", seat: "dev-build@w", state: "in-progress", summary: "Build the prices page", blocked_on: null }] }),
    seq("03-fonts", "M.3", { blocked_on_rows: [{ qitem_id: "q-b", blocked_on: "external:client-pick" }], work_rows: [{ qitem_id: "q-b", seat: "dev-design@w", state: "blocked", summary: "Pick fonts" }] }),
    seq("04-launch", "M.4", { depends_on: ["M.2", "M.3"] }),
    seq("05-old", "M.5"),
  ],
  q3_care: [care("M.1", "INDETERMINATE", "INDETERMINATE"), care("M.2", "spring"), care("M.3", "spring"), care("M.4", "spring"), care("M.5", "spring")],
  q4_ladder: [ladder("05-old", "M.5", "closed-stale", "closed"), ladder("04-launch", "M.4", "placeholder", "draft"), ladder("01-menu", "M.1"), ladder("02-prices", "M.2"), ladder("03-fonts", "M.3")],
  q1_lanes: [{ qitem_id: "q-a", slice: "02-prices", seat: "dev-build@w", activity: { activity: "working", needs_input: { count: 0, reason: null } } },
    { qitem_id: "q-b", slice: "03-fonts", seat: "dev-design@w", activity: { activity: "idle-at-prompt", needs_input: { count: 0, reason: null } } }],
  q5_park: [{ qitem_id: "q-b", pickup_state: "parked", park_kind: "deliberate-with-wake", age_minutes: 40 }],
  readiness: { slices: [{ scope: "02-prices", readiness: { state: "legacy" } }] },
};

test("Core's execution view reduced as the TUI does: plan order, states, problems, next steps, waves, closed folded out", () => {
  const x = reduceExecution(ROW);
  assert.deepEqual(x.waves.map((w) => [w.wave, w.slices.map((s) => s.dir)]), [[null, ["01-menu"]], ["spring", ["02-prices", "03-fonts", "04-launch"]]], "plan order, the closed one out");
  const by = Object.fromEntries(x.waves.flatMap((w) => w.slices).map((s) => [s.dir, s]));
  assert.equal(by["02-prices"].state, "working"); assert.equal(by["02-prices"].mark, "●"); assert.deepEqual(by["02-prices"].owners, ["dev-build"]);
  assert.equal(by["03-fonts"].state, "blocked"); assert.equal(by["03-fonts"].problem, "waits on something outside the team", "in Work's words: a recorded label is the kind of wait, never the label");
  assert.equal(by["04-launch"].next, "after M.2, M.3"); assert.equal(by["04-launch"].state, "planned");
  assert.equal(by["01-menu"].after, null, "depends_on not recorded reads unknown, never none");
  assert.deepEqual(x.closed, [{ id: "M.5", dir: "05-old", state: "closed" }]);
  assert.equal(x.waves[1].reviewModel, "MEDIUM: one review");
  assert.deepEqual([x.complete, x.total, x.working, x.waiting], [0, 5, 1, 1], "a closed slice with no accepted outcome isn't done, as the TUI counts it");
  assert.deepEqual(x.now.map((n) => n.dir), ["02-prices", "03-fonts"]);
  assert.equal(x.next.dir, "01-menu"); assert.equal(x.next.words, null, "no reason recorded: just the slice, never a guessed one");
  assert.equal(by["02-prices"].ladder.find((r) => r.rung === "built").state, "not recorded");
  assert.equal(by["02-prices"].ladder.find((r) => r.rung === "live").state, "not applicable");
});

// One meaning of done in Studio and the TUI (execution-model.ts outcomeComplete): a slice is done when its outcome is accepted. Closed or
// declared done without that reads as closed, not done; a closed slice whose outcome was accepted is done.
test("a slice is done only when its outcome is accepted, as the TUI counts it: closed or declared done alone isn't done", () => {
  const accepted = { configured: true, state: "ready", items: [{ state: "accepted" }] };
  const row = (dirs) => ({ derived_at: "2026-12-16T05:00:00Z", q1_lanes: [], q3_care: [], q5_park: [],
    q2_sequencing: dirs.map(([dir, id]) => seq(dir, id)), q4_ladder: dirs.map(([dir, id, word, bucket]) => ladder(dir, id, word, bucket)),
    readiness: { slices: dirs.filter((d) => d[4]).map(([dir]) => ({ scope: dir, readiness: accepted })) } });
  // Closed with an accepted outcome: done. Closed without one, and declared done without one: not done.
  const mixed = reduceExecution(row([["01-a", "M.1", "closed-stale", "closed", true], ["02-b", "M.2", "closed-stale", "closed"], ["03-c", "M.3", "done", "done"]]));
  assert.deepEqual([mixed.complete, mixed.total, mixed.open], [1, 3, true]);
  assert.notEqual(mixed.nextWhy, "Every slice is done.");
  assert.equal(plan.EXEC_WORDS.progressLine(mixed), "1 of 3 slices done");
  // Every slice closed, none accepted: the mission is still in progress, never "Done".
  const shut = reduceExecution(row([["01-a", "M.1", "closed-stale", "closed"], ["02-b", "M.2", "closed-stale", "closed"]]));
  assert.deepEqual([shut.complete, shut.open], [0, true]);
  assert.notEqual(shut.nextWhy, "Every slice is done.");
  // Every outcome accepted (one of them also closed): Done.
  const all = reduceExecution(row([["01-a", "M.1", "closed-stale", "closed", true], ["02-b", "M.2", "active", "active", true]]));
  assert.deepEqual([all.complete, all.open, all.next, all.nextWhy], [2, false, null, "Every slice is done."]);
});

test("the route: mission and project as written; an older Core or a refusal reads as no view", async () => {
  const asked = []; const d = async (u) => { asked.push(u); return { status: 200, body: { viewName: "execution", rowCount: 1, rows: [ROW] } }; };
  assert.ok(await readExecution(d, { project: "p", mission: "m" })); assert.equal(asked[0], "/api/views/execution?mission=m&project=p");
  assert.equal(await readExecution(async () => ({ status: 409, body: { error: "project_changed" } }), { project: "p", mission: "m" }), null);
  assert.equal(reduceExecution({ rows: [] }), null);
});

test("the mission page leads with how the work runs: Now / Next / Progress, then the step board, each slice in the column its records put it in", () => {
  const ctx = { href: (t) => JSON.stringify(t) }, x = reduceExecution(ROW);
  const sl = (key, id, title, o = {}) => ({ key, id, title, ...o });
  const slices = [sl("01-menu", "M.1", "Menu"), sl("02-prices", "M.2", "Prices on a phone"), sl("03-fonts", "M.3", "Fonts", { run: { open: 1, stuck: 0 } }),
    sl("04-launch", "M.4", "Launch", { scope: { paired: 2, total: 2 } }), sl("05-old", "M.5", "Old one")];
  const d = { mission: { id: "m", title: "Menu", project: "p", execution: x }, slices };
  const h = toHtml(plan.executionHtml(d, ctx)), t = h.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  assert.match(t, /How the work runs · In progress · 5 slices/);
  // The glance's Progress cell: the count with its bar, then the TUI's own progress line.
  assert.match(t, /Progress 0 of 5 slices done · 1 working · 1 waiting/, "the closed slice has no accepted outcome, so it is not done");
  // The board: the process left to right, every step shown with its count.
  assert.deepEqual([...h.matchAll(/data-step="([a-z]+)"/g)].map((m) => m[1]), ["planned", "building", "review", "qa", "proven"]);
  const col = (k) => h.slice(h.indexOf(`data-step="${k}"`), h.indexOf("data-step=", h.indexOf(`data-step="${k}"`) + 10) >>> 0 || undefined);
  assert.match(col("planned"), /data-step-slice="01-menu"/, "nothing open, nothing proven: planned");
  const words = (k) => col(k).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  assert.match(words("building"), /Prices on a phone ● working dev-build/, "its agent at work: building, in the TUI's word");
  assert.match(words("building"), /Fonts ⚑ blocked · waits on something outside the team dev-design/, "blocked work waits, in its column");
  assert.match(h, /class="wk-bcard wait" data-step-slice="03-fonts"/);
  assert.match(col("proven"), /data-step-slice="04-launch"/, "every promise proven: proven");
  assert.match(h, /<summary class="h3s">Closed \(1\)<\/summary>/, "the closed one folds away");
  assert.doesNotMatch(col("building"), /05-old/);
  assert.equal(plan.executionHtml({ mission: { id: "m" }, slices: [] }, ctx), "", "no view and no slices: nothing drawn");
});

test("what a slice waits on reads in Work's words, never a raw address or id", () => {
  const f = (/** @type {string} */ v) => problemOf({ seq: { blocked_on_rows: [{ blocked_on: v }] }, lane: null, park: null, work: [] });
  assert.equal(f("coord-lead@team-x"), "waits on coord-lead", "a seat by its name, without its rig");
  assert.equal(f("qitem-20261216033131-0000000000000012"), "waits on another item", "an item id never shows");
  assert.equal(f("external:vendor-reply"), "waits on something outside the team", "a recorded label: the kind of wait");
  assert.equal(f("gate:qa"), "waits on qa");
  for (const v of ["coord-lead@team-x", "qitem-20261216033131-0000000000000012"]) assert.doesNotMatch(f(v), /@|qitem-/);
});

test("a slice not in this read is named by its folder, never Core's dotted id", async () => {
  const { EXEC_WORDS } = await import("../web/places/work/plan.mjs");
  // Rendered: a slice with work that isn't in this read is named by its folder, never Core's dotted id; one with no folder is "a slice".
  const ctx = { href: (t) => JSON.stringify(t) };
  const slices = [{ key: "01-menu", id: "M.1", title: "Menu" }, { key: "03-fonts", id: "M.3", title: "Fonts" }];   // "02-prices" (M.2) isn't here
  const glanceOf = (execution) => { const h = toHtml(plan.executionHtml({ mission: { id: "m", title: "Menu", project: "p", execution }, slices }, ctx));
    return h.slice(h.indexOf("wk-xglance"), h.indexOf("</div>", h.indexOf(EXEC_WORDS.now)) + 6).replace(/<[^>]*>/g, " ").replace(/\s+/g, " "); };
  const x = reduceExecution(ROW);
  const named = glanceOf(x);
  assert.match(named, /Prices/i, "by its folder's name"); assert.doesNotMatch(named, /M\.2/, "never the dotted id");
  const noFolder = glanceOf({ ...x, now: x.now.map((n) => (n.id === "M.2" ? { ...n, dir: undefined } : n)) });
  assert.match(noFolder, /a slice/); assert.doesNotMatch(noFolder, /M\.2/);
});

test("a card's After names the slices it comes after, with the id only where the mission has no slice by it", () => {
  const ctx = { href: (t) => JSON.stringify(t) };
  const row = { ...ROW, q2_sequencing: ROW.q2_sequencing.map((s) => (s.dir === "04-launch" ? { ...s, depends_on: ["M.2", "03-fonts", "OTHER.9"] } : s)) };
  const slices = [{ key: "01-menu", id: "M.1", title: "Menu" }, { key: "02-prices", id: "M.2", title: "Slice 2: Prices on a phone" }, { key: "03-fonts", id: "M.3", title: "Fonts" },
    { key: "04-launch", id: "M.4", title: "Launch", scope: { paired: 2, total: 2 } }, { key: "05-old", id: "M.5", title: "Old one" }];
  const h = toHtml(plan.executionHtml({ mission: { id: "m", title: "Menu", project: "p", execution: reduceExecution(row) }, slices }, ctx));
  const card = h.slice(h.indexOf('data-step-slice="04-launch"'));
  const t = card.slice(0, card.indexOf("</div></div>") + 12).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  assert.match(t, /After Prices on a phone, Fonts, OTHER\.9/, "by id, by folder, and an id no slice here has");
  assert.doesNotMatch(t, /After M\.2/);
});

test("After names a slice only when exactly one is meant: an exact folder wins over an id, and an id two slices share stays as written", () => {
  const ctx = { href: (t) => JSON.stringify(t) };
  const row = { ...ROW, q2_sequencing: ROW.q2_sequencing.map((s) => (s.dir === "04-launch" ? { ...s, depends_on: ["03-fonts", "M.9"] } : s)) };
  // Slice "02-prices" carries id "03-fonts" (an id that is another slice's folder), and two slices share id M.9.
  const slices = [{ key: "01-menu", id: "M.9", title: "Menu" }, { key: "02-prices", id: "03-fonts", title: "Prices on a phone" }, { key: "03-fonts", id: "M.3", title: "Fonts" },
    { key: "04-launch", id: "M.4", title: "Launch", scope: { paired: 2, total: 2 } }, { key: "05-old", id: "M.9", title: "Old one" }];
  const h = toHtml(plan.executionHtml({ mission: { id: "m", title: "Menu", project: "p", execution: reduceExecution(row) }, slices }, ctx));
  const card = h.slice(h.indexOf('data-step-slice="04-launch"'));
  const t = card.slice(0, card.indexOf("</div></div>") + 12).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  assert.match(t, /After Fonts, M\.9/, "the exact folder 03-fonts is Fonts, never the slice whose id is 03-fonts; M.9 is two slices, so it stays");
  assert.doesNotMatch(t, /Prices on a phone|Menu|Old one/);
});


// Inactive members (#5949's follow-up): Core's execution view puts each shown slice's own outcome on its ladder row, inactive ones too,
// while mission readiness stays active-only. Work counts done from the row, as the TUI does (the same snapshots, tui/test).
const inactive = () => JSON.parse(fs.readFileSync(new URL("./fixtures/inactive-slice-outcomes.json", import.meta.url), "utf8")).fixtures;
const counts = (/** @type {any} */ x) => ({ complete: x.complete, total: x.total, state: x.open ? "in-progress" : "done", next: x.nextWhy });

test("an inactive member's accepted outcome counts it done in Work, as in the TUI; closed-only and unconfigured ones don't", () => {
  for (const f of inactive()) assert.deepEqual(counts(reduceExecution(f.execution)), f.expected, f.name);
});

test("inactive members' controls: a rejected outcome isn't done, an older Core without the row's outcome counts active ones only, and no active members still counts what's shown", () => {
  const [mixed, whole] = inactive();
  const rejected = structuredClone(mixed);
  for (const it of rejected.execution.q4_ladder.find((/** @type {any} */ l) => l.dir === "two").readiness.items) it.state = "rejected";
  assert.deepEqual(counts(reduceExecution(rejected.execution)), { complete: 1, total: 3, state: "in-progress", next: "Nothing lined up next yet." });
  // An older Core sends no outcome on the ladder row: Work reads mission readiness, which names active members only.
  const older = structuredClone(whole);
  for (const l of older.execution.q4_ladder) delete l.readiness;
  assert.deepEqual(counts(reduceExecution(older.execution)), { complete: 1, total: 2, state: "in-progress", next: "Nothing lined up next yet." });
  // No active members: mission readiness has no slices, and the rows' own outcomes still say what's done.
  const resting = structuredClone(whole);
  resting.execution.readiness = { ...resting.execution.readiness, activeSlices: 0, slices: [], state: "not-ready" };
  assert.deepEqual(counts(reduceExecution(resting.execution)), { complete: 2, total: 2, state: "done", next: "Every slice is done." });
});
