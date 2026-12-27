// Live's structure uses the step board's own rule (web/places/work/plan.mjs sliceStep), never a second one: each slice where its records
// put it, from the fields the missions read carries (scope, run, stage, runUnknown, reviewLinked, qaLinked).
import test from "node:test";
import assert from "node:assert/strict";
import { sliceStep, sliceClosed, slicePaused, sliceUnread } from "../web/places/work/plan.mjs";

test("sliceStep: proven, in QA, in review, building, planned, from the records only", () => {
  assert.equal(sliceStep({ scope: { total: 3, paired: 3 } }), "proven");
  assert.equal(sliceStep({ run: { open: 1 }, qaLinked: true }), "qa", "open work waiting at a QA gate");
  assert.equal(sliceStep({ run: { awaitingProof: true } }), "qa", "done, its proof not recorded yet");
  assert.equal(sliceStep({ run: { open: 2 }, reviewLinked: true }), "review");
  assert.equal(sliceStep({ run: { open: 2 } }), "building");
  assert.equal(sliceStep({}), "planned");
  assert.equal(sliceStep({}, { owners: ["maker@ops"] }), "building", "Core's execution view names an owner");
});

test("the folds: closed, paused (moved then quiet, no one on it), unread", () => {
  assert.equal(sliceClosed({ key: "s1", scope: { status: "shipped" } }), true);
  assert.equal(sliceClosed({ key: "s1" }, new Set(["s1"])), true);
  assert.equal(sliceClosed({ key: "s1" }), false);
  assert.equal(slicePaused({ run: { noOne: true } }), true);
  assert.equal(slicePaused({ run: { noOne: true } }, { owners: ["a@b"] }), false);
  assert.equal(sliceUnread({ runUnknown: true }), true);
  assert.equal(sliceUnread({ runUnknown: true, qaLinked: true }), false);
});

test("since when a slice has been in its step: from the records that set it; Proven and Planned have none", async () => {
  const { runOf } = await import("../server/places/lib/scope-read.mjs");
  const { sliceStepSince } = await import("../web/places/work/plan.mjs");
  const items = [
    { id: "a", open: true, state: "in-progress", gates: [], createdAt: "2026-12-19T09:00:00.000Z", updatedAt: "2026-12-19T10:00:00.000Z" },
    { id: "b", open: true, state: "pending", gates: ["review"], createdAt: "2026-12-20T08:00:00.000Z", updatedAt: "2026-12-20T08:00:00.000Z" },
    { id: "c", open: false, state: "done", gates: [], createdAt: "2026-12-18T09:00:00.000Z", updatedAt: "2026-12-18T12:00:00.000Z" },
  ];
  const run = runOf(items);
  assert.deepEqual(run.since, { building: "2026-12-19T09:00:00.000Z", review: "2026-12-20T08:00:00.000Z", qa: null, finished: "2026-12-18T12:00:00.000Z" });
  assert.equal(sliceStepSince({ run, reviewLinked: true }), "2026-12-20T08:00:00.000Z");
  assert.equal(sliceStepSince({ run: { ...run, open: 1 } }), "2026-12-19T09:00:00.000Z");
  assert.equal(sliceStepSince({ run: { awaitingProof: true, since: run.since } }), "2026-12-18T12:00:00.000Z", "awaiting proof: since its last item finished");
  assert.equal(sliceStepSince({ scope: { total: 1, paired: 1 }, run }), null, "proven: no recorded time");
});

test("structureOf: missions as rows of slice cards by step, services as lanes, a mission's Not in a slice, and the unfiled pile", async () => {
  const { structureOf, stepCol, squareCol } = await import("../web/places/work/live-structure.mjs");
  const missions = [
    { id: "launch", recordedId: "m-launch", title: "Launch", workshape: "sdlc", slices: [
      { key: "01-site", id: "s-site", title: "The site", run: { open: 2 }, reviewLinked: true },
      { key: "02-docs", title: "Docs", scope: { total: 2, paired: 2 } },
      { key: "03-old", title: "Old", scope: { status: "shipped" } },
      { key: "04-idea", title: "Idea", proposed: { by: "x" } }] },
    { id: "press", title: "The Press", workshape: "service", slices: [] },
  ];
  const req = (id, mission, slice) => ({ id, mission, slice, st: "wait" });
  const requests = new Map([["a", req("a", "launch", "01-site")], ["b", req("b", "m-launch", "s-site")], ["c", req("c", "launch", null)],
    ["d", req("d", "press", "posts")], ["e", req("e", null, null)], ["f", req("f", "elsewhere", null)]]);
  const s = structureOf(missions, requests);
  assert.deepEqual(s.missions[0].slices.map((c) => [c.key, c.step, c.requests.map((r) => r.id)]), [["01-site", "review", ["a", "b"]], ["02-docs", "proven", []]]);
  assert.deepEqual(s.missions[0].notInSlice.map((r) => r.id), ["c"]);
  assert.deepEqual(s.services.map((x) => [x.id, x.requests.map((r) => r.id)]), [["press", ["d"]]]);
  assert.deepEqual(s.unfiled.map((r) => r.id), ["e", "f"], "no mission, or one this Studio doesn't know");
  assert.deepEqual(s.folded, [{ mission: "launch", key: "03-old", title: "Old", why: "closed" }]);
  assert.deepEqual([stepCol("planned"), stepCol("proven"), squareCol({ st: "claim" })], [0, 4, 1]);
});

test("the board: cards in step columns keep their lanes across draws; squares in their thirds; a stopped card; the side column", async () => {
  const { toHtml } = await import("./browser/tpl-string.mjs");
  const { structureOf } = await import("../web/places/work/live-structure.mjs");
  const { boardTpl, cardState, squaresOf } = await import("../web/places/work/live-board.mjs");
  const NOW = Date.parse("2026-12-20T12:00:00Z"), H = 3_600_000;
  const missions = [{ id: "launch", title: "Launch", slices: [{ key: "a", title: "Site", run: { open: 1 } }, { key: "b", title: "Docs" }] },
    { id: "press", title: "The Press", workshape: "service", slices: [] }];
  const req = (id, o) => ({ id, title: `Job ${id}`, mission: "launch", slice: "a", st: "wait", since: NOW - 10 * 60_000, backs: 0, ...o });
  const requests = new Map([["1", req("1", {})], ["2", req("2", { st: "claim" })], ["3", req("3", { st: "done" })], ["4", req("4", { mission: "press", slice: null })], ["5", req("5", { mission: null, slice: null })]]);
  const lanes = new Map(), o = { now: NOW, isLate: () => false, href: (id) => `/work/item/${id}`, lanes };
  const h = toHtml(boardTpl(structureOf(missions, requests), o));
  assert.match(h, /style="--c:1;--l:0"/, "Site is Building, lane 0"); assert.match(h, /style="--c:0;--l:1"/, "Docs is Planned, lane 1");
  assert.match(h, /The Press/); assert.match(h, /Not in a mission or service/); assert.match(h, /Job 5/);
  assert.deepEqual(squaresOf([...requests.values()].slice(0, 3)).map((x) => [x.c, x.k]), [[0, 0], [1, 0], [2, 0]]);
  // A new slice takes the next lane; the old ones keep theirs.
  const more = [{ ...missions[0], slices: [{ key: "c", title: "New" }, ...missions[0].slices] }, missions[1]];
  const h2 = toHtml(boardTpl(structureOf(more, requests), o));
  assert.match(h2, /aria-label="New[^"]*"[^>]*|style="--c:0;--l:2"/); assert.match(h2, /style="--c:1;--l:0"/);
  assert.deepEqual(cardState({ requests: [req("x", { since: NOW - 2 * H })] }, NOW, () => false), { need: false, stop: true, late: false }, "nothing moved for an hour: stopped");
  assert.deepEqual(cardState({ requests: [req("y", { need: true })] }, NOW, () => false).need, true);
});
