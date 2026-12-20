// Work reads a mission's slices the way OpenRig projects them (Core's scopes view), plus who's on each from the queue. The replies below
// copy Core's own shapes (GET /api/scopes?mission=, /api/scopes/slice, /api/scopes/narrative) field for field; the text is invented.
import test from "node:test";
import assert from "node:assert/strict";
import { forgetProven } from "../server/places/lib/scope-read.mjs";
import { missionScopes, sliceScope, runOf, notInSlice, currentStateOf } from "../server/places/lib/scope-read.mjs";

const READINESS = { configured: false, revision: "r1", state: "legacy", history: [], items: [], issues: [], policy: null, attention: { scope: "/x", revision: "r1" } };
const SUMMARY = (dirName, paired, total, stage = "wip") => ({ readiness: READINESS, dirName, id: `M.1.${dirName.slice(0, 2)}`, displayName: dirName, status: "active", stage,
  locks: { spec: null, delivery: null }, proof: { paired, total }, sourcePath: `/w/missions/m/slices/${dirName}/SPEC.md` });
const DETAIL = { ...SUMMARY("02-menu", 1, 2), intent: "A guest reads the menu on a phone.", miniRequirements: ["The menu fits a phone.", "Prices show in euros."],
  proofContract: [
    { id: "item-a", text: "A phone capture of the menu.", index: 1, source: { file: "SPEC.md", line: 20 }, paired: true, drops: [{ file: "proof/C1-qa.md", artifactType: "qa", verdict: "PASS", media: ["menu.png"] }] },
    { id: "item-b", text: "Prices read in euros.", index: 2, source: { file: "SPEC.md", line: 21 }, paired: false, drops: [] }],
  progressPath: "/w/missions/m/slices/02-menu/PROGRESS.md", specShaShort: "abc1234", prdExists: false };
const NARRATIVE = { path: DETAIL.progressPath, content: "# Progress\n\n## Current state\n\nMenu page built; waiting on QA's phone walk.\n\n## Outcomes\n\n- older\n" };

const daemon = (replies) => { const asked = []; return { asked, d: async (u) => { asked.push(u); const k = Object.keys(replies).find((x) => u.startsWith(x)); return k ? { status: 200, body: replies[k] } : { status: 404, body: { error: "not_found" } }; } }; };

test("a mission's slices: stage, status and proof pairing by folder, as Core projects them; an older Core reads as unknown", async () => {
  forgetProven();
  const f = daemon({ "/api/scopes?": { mission: "m", slices: [SUMMARY("01-plan", 0, 3), SUMMARY("02-menu", 1, 2, "provisional")] }, "/api/scopes/slice?": DETAIL });
  const m = await missionScopes(f.d, { project: "p", mission: "m" });
  assert.deepEqual(m.get("02-menu"), { stage: "provisional", status: "active", paired: 1, dropped: 1, total: 2, readiness: "legacy" });
  assert.equal(f.asked[0], "/api/scopes?mission=m&project=p");
  assert.deepEqual(f.asked.slice(1), ["/api/scopes/slice?mission=m&slice=02-menu&project=p"], "a verdict read only for the slice that has drops");
  assert.equal(await missionScopes(daemon({}).d, { project: "p", mission: "m" }), null, "no projection: Studio keeps its own reading");
});

test("a slice: INTENT, PLAN (its mini-requirements), DELIVERED (each contract item with its proof, or not yet), and PROGRESS's current state", async () => {
  const f = daemon({ "/api/scopes/slice?": DETAIL, "/api/scopes/narrative?": NARRATIVE });
  const s = await sliceScope(f.d, { project: "p", mission: "m", slice: "02-menu" });
  assert.equal(s.intent, "A guest reads the menu on a phone.");
  assert.deepEqual(s.plan, ["The menu fits a phone.", "Prices show in euros."]);
  assert.deepEqual(s.delivered.map((x) => [x.n, x.paired, x.proofs.map((p) => p.verdict)]), [[1, true, ["PASS"]], [2, false, []]]);
  assert.equal(s.now, "Menu page built; waiting on QA's phone walk.");
  assert.deepEqual([s.paired, s.total, s.stage], [1, 2, "wip"]);
  assert.equal(currentStateOf("## Current state\n\n[Record the current delivery state and the next action.]\n"), null, "the scaffold's placeholder isn't a state");
});

const it = (id, o = {}) => ({ id, title: `Item ${id}`, open: true, state: "pending", slices: [], updatedAt: "2026-12-16T03:00:00Z", assignee: { kind: "agent", name: "dev-build", address: "dev-build@w" }, ...o });
test("who's on a slice: the agent on its open work, the next step (stuck first) and who it waits on; nothing open and not proven reads 'No one on this'", () => {
  const r = runOf([it("a", { updatedAt: "2026-12-16T02:00:00Z" }), it("b", { stuck: { why: "unclaimed" }, assignee: { kind: "you" } }), it("c", { open: false, state: "done" })]);
  assert.equal(r.next.id, "b", "stuck first"); assert.equal(r.next.who.kind, "you");
  assert.deepEqual(r.owner, { kind: "agent", name: "dev-build", address: "dev-build@w" });
  assert.deepEqual([r.open, r.needsYou, r.stuck, r.noOne], [2, 1, 1, false]);
  // Its work closed as done, nothing open, not proven: finished work awaiting its proof, never "No one on this" (a built,
  // tested slice read "Paused · No one on this"). Work that closed without finishing (canceled, failed) is still the drift.
  const done = runOf([it("d", { open: false, state: "done" })]);
  assert.deepEqual([done.awaitingProof, done.noOne], [true, false]);
  assert.deepEqual([runOf([it("h", { open: false, state: "handed-off" })]).awaitingProof, runOf([it("h", { open: false, state: "handed-off" })]).noOne], [true, false]);
  for (const x of [{ state: "canceled", canceled: true }, { state: "done", canceled: true }, { state: "failed" }, { state: "denied" }]) {
    const r2 = runOf([it("c", { open: false, ...x })]);
    assert.deepEqual([r2.awaitingProof, r2.noOne], [false, true], JSON.stringify(x));
  }
  assert.deepEqual([runOf([it("d", { open: false, state: "done" })], { proven: true }).awaitingProof, runOf([it("d", { open: false, state: "done" }), it("o", { open: true, state: "in-progress" })]).awaitingProof], [false, false], "proven, or still open: not awaiting proof");
  assert.equal(runOf([], { proven: true }).noOne, false, "proven and finished is done, not abandoned");
  assert.deepEqual(runOf([], { recordedOwner: "harbor-lead" }).owner, { kind: "recorded", name: "harbor-lead" });
  assert.equal(runOf([]).noOne, false, "never started: just planned, not abandoned");
  assert.equal(runOf([], { started: true }).noOne, true, "some proof in, nothing open: no one on it");
});

test("'Not in a slice': a mission's work with no slice tag, or one that names no slice of this mission", () => {
  const slices = [{ key: "01-plan", id: "M.1.01", aliases: ["plan"] }];
  const got = notInSlice([it("x", { slices: ["01-plan"] }), it("y", { slices: ["plan"] }), it("z"), it("w", { slices: ["99-gone"] })], slices);
  assert.deepEqual(got.map((i) => i.id), ["z", "w"]);
});

import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { handle as work } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
test("an item page's breadcrumb gets the project's, mission's and slice's titles, never their raw tag values", async (t) => {
  t.after(() => { _closeStores(); _resetAgents(); });
  const x = fs.mkdtempSync(path.join(os.tmpdir(), "crumb-")); t.after(() => fs.rmSync(x, { recursive: true, force: true }));
  const proj = path.join(x, "northwind"), sl = path.join(proj, "missions/zines/slices/01-research"); fs.mkdirSync(sl, { recursive: true });
  fs.writeFileSync(path.join(proj, "project.yaml"), "apiVersion: openrig.project/v0alpha1\nschema: openrig.project/v0alpha1\nmetadata:\n  id: northwind\n  title: Northwind Zines\n");
  fs.writeFileSync(path.join(proj, "missions/zines/SPEC.md"), "# Quarterly zines\n");
  fs.writeFileSync(path.join(sl, "SPEC.md"), "# Reader research\n");
  const ID = "qitem-20261216040000-abcdef12";
  const row = { qitemId: ID, summary: "Interview five readers", body: "x", state: "pending", sourceSession: "dev-lead@w", destinationSession: "dev-build@w",
    tags: ["project:northwind", "mission:zines", "slice:01-research"], tsCreated: "2026-12-16T04:00:00Z", tsUpdated: "2026-12-16T04:00:00Z" };
  const daemon = async (u) => (u === `/api/queue/${ID}` ? { status: 200, body: row } : { status: 404, body: null });
  let body;
  await work({ method: "GET", url: `http://x/api/places/work/item/${ID}` }, {}, { path: `item/${ID}`, viewer: { owner: true, entityId: "sam" }, daemon,
    cfg: { daemon: `http://f-${path.basename(x)}`, dataDir: path.join(x, "data"), daemonId: "d-crumb", roots: { work: x } }, json: (_r, _s, b) => { body = b; return true; } });
  assert.equal(body.ok, true, JSON.stringify(body).slice(0, 300));
  assert.equal(body.names.mission, "Quarterly zines"); assert.equal(body.names.slice, "Reader research");
});

test("proven means a passing verdict: a NOT-CLEAR drop pairs a promise but never proves it", async () => {
  forgetProven();
  const drop = (/** @type {string} */ v) => ({ file: `proof/${v}.md`, artifactType: "qa", verdict: v, media: [] });
  const detail = { ...DETAIL, proof: { paired: 3, total: 3 }, proofContract: [
    { id: "a", text: "One.", index: 1, paired: true, drops: [drop("NOT-CLEAR"), drop("NOT-CLEAR")] },
    { id: "b", text: "Two.", index: 2, paired: true, drops: [drop("PASS"), drop("NOT-CLEAR")] },
    { id: "c", text: "Three.", index: 3, paired: true, drops: [drop("CLEAR")] }] };
  const s = await sliceScope(daemon({ "/api/scopes/slice?": detail, "/api/scopes/narrative?": NARRATIVE }).d, { project: "p", mission: "m", slice: "02-menu" });
  assert.deepEqual([s.paired, s.dropped, s.total], [2, 3, 3], "two proven (PASS, CLEAR), three with drops");
  const m = await missionScopes(daemon({ "/api/scopes?": { mission: "m", slices: [SUMMARY("02-menu", 3, 3)] }, "/api/scopes/slice?": detail }).d, { project: "p", mission: "m" });
  assert.deepEqual([m.get("02-menu").paired, m.get("02-menu").dropped], [2, 3]);
  // Kept for a minute by Core's counts: the same counts read no detail again; a new drop (Core's count moves) reads it at once.
  const again = daemon({ "/api/scopes?": { mission: "m", slices: [SUMMARY("02-menu", 3, 3)] }, "/api/scopes/slice?": detail });
  assert.equal((await missionScopes(again.d, { project: "p", mission: "m" })).get("02-menu").paired, 2); assert.deepEqual(again.asked.filter((u) => u.startsWith("/api/scopes/slice")), []);
  const moved = daemon({ "/api/scopes?": { mission: "m", slices: [SUMMARY("02-menu", 2, 3)] }, "/api/scopes/slice?": detail });
  await missionScopes(moved.d, { project: "p", mission: "m" }); assert.equal(moved.asked.filter((u) => u.startsWith("/api/scopes/slice")).length, 1);
  forgetProven();
  // A detail that can't be read proves nothing.
  const blind = await missionScopes(daemon({ "/api/scopes?": { mission: "m", slices: [SUMMARY("02-menu", 3, 3)] } }).d, { project: "p", mission: "m" });
  assert.deepEqual([blind.get("02-menu").paired, blind.get("02-menu").dropped], [0, 3]);
});

test("a slice's owner is the seat on its moving work: in progress before pending before parked, build before a review or QA gate; recency only breaks ties", () => {
  const builder = it("goal", { state: "in-progress", updatedAt: "2026-12-16T05:00:00Z", assignee: { kind: "agent", name: "builder-1", address: "builder-1@w" } });
  const walker = it("check", { state: "blocked", updatedAt: "2026-12-16T07:00:00Z", assignee: { kind: "agent", name: "test-lead", address: "test-lead@w" } });
  assert.equal(runOf([builder, walker]).owner.name, "builder-1", "the newer parked check row doesn't make its seat the owner");
  const review = it("rev", { state: "in-progress", gates: ["review"], updatedAt: "2026-12-16T08:00:00Z", assignee: { kind: "agent", name: "reviewer-1", address: "reviewer-1@w" } });
  const build = it("bld", { state: "in-progress", updatedAt: "2026-12-16T06:00:00Z", assignee: { kind: "agent", name: "builder-2", address: "builder-2@w" } });
  assert.equal(runOf([review, build]).owner.name, "builder-2", "build work before a review-gated row");
  assert.equal(runOf([walker]).owner.name, "test-lead", "the only open work: its seat is the owner");
  const newer = it("n", { state: "in-progress", updatedAt: "2026-12-16T09:00:00Z", assignee: { kind: "agent", name: "builder-3", address: "builder-3@w" } });
  assert.equal(runOf([builder, newer]).owner.name, "builder-3", "two in progress: the newer");
});
