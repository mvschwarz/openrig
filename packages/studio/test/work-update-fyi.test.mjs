// An update to a person, like dev-build's "Your winter-hours page is ready" (Core humanIntent "update", pending, to owner@external),
// is something to read, in Work as in Needs you (quietly under FYI, with no count): "For you · FYI", and never waiting on them anywhere.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { toItem } from "../server/places/lib/items.mjs";
import { derive, parseSpec, parseProof } from "../server/places/lib/planproof.mjs";

const row = (o = {}) => ({ qitemId: "qitem-20261208031520-0000000000000015", state: "pending", sourceSession: "dev-build@starter", destinationSession: "owner@external",
  summary: "Your winter-hours page is ready in ~/bakery/index.html", humanIntent: "update", tags: [], tsCreated: "2026-12-08T03:15:20Z", tsUpdated: "2026-12-08T03:15:20Z", ...o });
const who = { person: { entityId: "owner", name: "Owner" }, agents: new Set(["dev-build@starter"]), personAddresses: [], people: [] };

test("an update to you reads 'For you · FYI' and is marked fyi; an ask still reads 'Waiting on you'", () => {
  const u = toItem(row(), { who });
  assert.equal(u.stateWords, "For you · FYI"); assert.equal(u.fyi, true); assert.equal(u.assignee.kind, "you", "Needs you's FYI list still finds it as yours");
  const a = toItem(row({ humanIntent: "decision" }), { who });
  assert.equal(a.stateWords, "Waiting on you"); assert.equal(a.fyi, undefined);
});

test("Work's waiting-on-you checks leave fyi items out (counts, chips, tone, words)", () => {
  const src = (f) => fs.readFileSync(new URL(f, import.meta.url), "utf8");
  assert.ok(src("../server/places/work.mjs").includes('"needs-you": [...items, ...folded].filter((i) => i.assignee.kind === "you" && !i.fyi).length,'));
  assert.ok(src("../server/places/work.mjs").includes('needsYou: open.filter((i) => i.assignee?.kind === "you" && !i.fyi).length,'));
  assert.ok(src("../web/places/work/list.mjs").includes('const you = i?.assignee?.kind === "you" && !i.fyi && !!i.open,'));
  assert.ok(src("../web/places/work/index.mjs").includes('const stateTone = (i) => (i.assignee?.kind === "you" && !i.fyi && i.open ? "warn" :'));
});

test("a slice's Needs you leaves an update out; an area's open table doesn't colour it as waiting on you", () => {
  const items = [{ id: "u", title: "ready", open: true, state: "pending", assignee: { kind: "you" }, fyi: true }, { id: "q", title: "ask", open: true, state: "pending", assignee: { kind: "you" } }];
  assert.deepEqual(derive(parseSpec("# Slice\n\n## Requirements\n\n- R1: a thing\n"), parseProof(""), items).needsYou.map((i) => i.id), ["q"]);
  const src = fs.readFileSync(new URL("../web/places/work/services.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('stateChipOf({ ...i, kind: i.assignee?.kind === "you" && !i.fyi ? "you" : "" })'));
});

test("an open FYI is never open work: a slice's next step, owner and counts, and its stage, read as if it weren't there", async () => {
  const { runOf } = await import("../server/places/lib/scope-read.mjs");
  const { healthOf } = await import("../server/places/work.mjs");
  const fyi = { id: "u", title: "Your page is ready", open: true, state: "pending", assignee: { kind: "you" }, fyi: true, createdAt: "2026-12-08T03:15:20Z", updatedAt: "2026-12-08T03:15:20Z" };
  const done = { id: "d", title: "Build the page", open: false, state: "done", assignee: { kind: "agent", name: "dev-build", address: "dev-build@starter" }, createdAt: "2026-12-08T02:00:00Z", updatedAt: "2026-12-08T03:00:00Z" };
  // The slice band: with only an FYI open, nothing waits on anyone (never "Waits on you" beside "Nothing is waiting on anyone").
  const run = runOf([fyi, done], { proven: true, started: true });
  assert.equal(run.next, null, "no next step waits on you"); assert.equal(run.open, 0); assert.equal(run.needsYou, 0);
  const h = healthOf([fyi, done]);
  assert.deepEqual([h.open, h.needsYou, h.oldest], [0, 0, null]);
  // Proven, with an FYI still open: Done, not building.
  const spec = parseSpec("# Slice\n\n## Requirements\n- **R1.** A thing. *Observable:* seen.\n");
  const proof = parseProof("## R1\nVerdict: Proven\nEvidence: proof/a.png\nHow: seen.\n");
  const withFyi = derive(spec, proof, [done, fyi]);
  assert.equal(derive(spec, proof, [done]).stage.key, "done");
  assert.equal(withFyi.stage.key, "done", "an FYI left open doesn't hold a proven slice in building");
  assert.deepEqual(withFyi.openWork, []);
  // Real open work still counts.
  const ask = { ...fyi, id: "q", fyi: undefined };
  assert.equal(runOf([fyi, ask]).next?.id, "q"); assert.equal(healthOf([fyi, ask]).open, 1);
  assert.equal(derive(spec, proof, [done, ask]).stage.key, "build", "an ask still holds it");
});

test("an open FYI alone doesn't move an unproven slice to Prove: with no work it stays at the plan, and finished work still proves", () => {
  const spec = parseSpec("# Slice\n\n## Requirements\n- **R1.** A thing. *Observable:* seen.\n");
  const fyi = { id: "u", title: "Your page is ready", open: true, state: "pending", assignee: { kind: "you" }, fyi: true };
  const done = { id: "d", title: "Build the page", open: false, state: "done", assignee: { kind: "agent", name: "dev-build", address: "dev-build@starter" } };
  assert.equal(derive(spec, parseProof(""), []).stage.key, "plan");
  assert.equal(derive(spec, parseProof(""), [fyi]).stage.key, "plan", "an update to read is no work");
  assert.equal(derive(spec, parseProof(""), [done, fyi]).stage.key, "prove", "finished work still proves");
});
