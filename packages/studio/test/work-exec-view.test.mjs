// How a mission's work runs: Core's execution view (GET /api/views/execution), reduced the way Core's TUI does
// (execution-model.ts: joins, state words, problems, next steps, waves in plan order), and drawn on the mission page. The row copies Core's
// field shapes (q1_lanes, q2_sequencing, q3_care, q4_ladder, q4_records, q5_park, readiness); the text is invented.
import test from "node:test";
import assert from "node:assert/strict";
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
  assert.deepEqual([x.complete, x.total, x.working, x.waiting], [1, 5, 1, 1], "the closed slice counts as complete, as the TUI counts it");
  assert.deepEqual(x.now.map((n) => n.dir), ["02-prices", "03-fonts"]);
  assert.equal(x.next.dir, "01-menu"); assert.equal(x.next.words, "dependency eligibility unknown");
  assert.equal(by["02-prices"].ladder.find((r) => r.rung === "built").state, "not recorded");
  assert.equal(by["02-prices"].ladder.find((r) => r.rung === "live").state, "not applicable");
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
  assert.match(t, /How the work runs · Outcomes open · 5 slices/);
  // The glance's Progress cell: the count with its bar, then the TUI's own progress line. Core has no readiness configured here, so the
  // slice this page shows as Proven (Launch, 2 of 2) counts as complete beside the closed one.
  assert.match(t, /Progress 2 of 5 2\/5 outcomes complete · 1 working · 1 waiting · 4 proof unknown/);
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

test("with Core's readiness unconfigured, the glance counts the slices the page shows as Proven, so it never disagrees with the slice table", () => {
  const ctx = { href: (t) => JSON.stringify(t) };
  const row = { derived_at: "2026-12-16T05:00:00Z", q2_sequencing: [seq("01-menu", "M.1")], q3_care: [care("M.1", "spring")], q4_ladder: [ladder("01-menu", "M.1")], q1_lanes: [], q5_park: [], readiness: { slices: [] } };
  const page = (scope) => ({ mission: { id: "m", title: "Menu", project: "p", execution: reduceExecution(row) }, slices: [{ key: "01-menu", id: "M.1", title: "Menu", scope }] });
  const text = (d) => toHtml(plan.executionHtml(d, ctx)).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  const proven = text(page({ paired: 4, total: 4 }));
  assert.match(proven, /How the work runs · Outcomes complete · 1 slice /, "one slice, said in the singular");
  assert.doesNotMatch(proven, /1 slices/);
  assert.match(proven, /Progress 1 of 1 1\/1 outcomes complete · 0 working/);
  assert.doesNotMatch(proven, /proof unknown/, "the slice the table shows as Proven isn't an unknown proof");
  assert.match(proven, /Next outcomes complete; release decision separate/, "nothing next once every slice is proven");
  // Not proven on the page: Core's numbers stand.
  const open = text(page({ paired: 1, total: 4 }));
  assert.match(open, /Outcomes open · 1 slice /);
  assert.match(open, /Progress 0 of 1 0\/1 outcomes complete · 0 working · 1 proof unknown/);
  // Core reports readiness for it (configured, not yet accepted): Core's count decides, whatever the page shows.
  const told = { ...row, readiness: { slices: [{ scope: "01-menu", readiness: { configured: true, state: "pending", items: [{ state: "proposed" }] } }] } };
  const core = text({ ...page({ paired: 4, total: 4 }), mission: { id: "m", title: "Menu", project: "p", execution: reduceExecution(told) } });
  assert.match(core, /Progress 0 of 1 0\/1 outcomes complete · 0 working/);
});

test("what a slice waits on reads in Work's words, never a raw address or id", () => {
  const f = (/** @type {string} */ v) => problemOf({ seq: { blocked_on_rows: [{ blocked_on: v }] }, lane: null, park: null, work: [] });
  assert.equal(f("coord-lead@team-x"), "waits on coord-lead", "a seat by its name, without its rig");
  assert.equal(f("qitem-20261216033131-0000000000000012"), "waits on another item", "an item id never shows");
  assert.equal(f("external:vendor-reply"), "waits on something outside the team", "a recorded label: the kind of wait");
  assert.equal(f("gate:qa"), "waits on qa");
  for (const v of ["coord-lead@team-x", "qitem-20261216033131-0000000000000012"]) assert.doesNotMatch(f(v), /@|qitem-/);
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


test("the Next that replaces a slice the page shows as Proven is chosen in Core's slice order, not the waves' grouping", () => {
  const ctx = { href: (t) => JSON.stringify(t) };
  // Core's order is A, B, C; the waves group them spring (A, C), summer (B). A is Proven on the page, so Next is B, as Core's rule picks.
  const row = { derived_at: "2026-12-16T05:00:00Z", q2_sequencing: [seq("01-a", "M.1"), seq("02-b", "M.2"), seq("03-c", "M.3")],
    q3_care: [care("M.1", "spring"), care("M.2", "summer"), care("M.3", "spring")],
    q4_ladder: [ladder("01-a", "M.1"), ladder("02-b", "M.2"), ladder("03-c", "M.3")], q1_lanes: [], q5_park: [], readiness: { slices: [] } };
  const ex = reduceExecution(row);
  assert.equal(ex.next?.dir, "01-a", "Core's own Next is A");
  const d = { mission: { id: "m", title: "Menu", project: "p", execution: ex }, slices: [
    { key: "01-a", id: "M.1", title: "Alpha", scope: { paired: 4, total: 4 } }, { key: "02-b", id: "M.2", title: "Bravo", scope: { paired: 0, total: 4 } },
    { key: "03-c", id: "M.3", title: "Charlie", scope: { paired: 0, total: 4 } }] };
  const t = toHtml(plan.executionHtml(d, ctx)).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  assert.match(t, /Next Bravo/, t.slice(0, 400));
});
