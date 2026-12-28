// Live's one log (web/live-log.mjs): daemon events become the page's steps, and applying them up to any moment gives the same state and the
// same lanes every time; cards only move sideways, and a freed lane is the next request's.
import test from "node:test";
import assert from "node:assert/strict";
import { stepOf, applyLog, mergeSteps } from "../web/live-log.mjs";

const at = (m) => `2026-12-20 01:${String(m).padStart(2, "0")}:00`;
const ev = (seq, m, e) => ({ seq, createdAt: at(m), ...e });
const log = [
  ev(1, 0, { type: "queue.created", qitemId: "q1", sourceSession: "lead@orders", destinationSession: "maker@orders", summary: "Draft", mission: "launch", slice: "s1" }),
  ev(2, 1, { type: "queue.created", qitemId: "q2", sourceSession: "lead@orders", destinationSession: "maker@orders", summary: "Edit", mission: "launch", slice: "s1" }),
  ev(3, 2, { type: "queue.claimed", qitemId: "q1", destinationSession: "maker@orders" }),
  ev(4, 3, { type: "queue.created", qitemId: "q3", sourceSession: "maker@orders", destinationSession: "rosa@external", summary: "Which logo?", mission: "launch" }),
  ev(5, 4, { type: "queue.updated", qitemId: "q1", fromState: "in-progress", toState: "done", actorSession: "maker@orders" }),
  ev(6, 5, { type: "queue.created", qitemId: "q4", sourceSession: "lead@orders", destinationSession: "maker@orders", summary: "Ship", mission: "launch" }),
  ev(7, 6, { type: "queue.claimed", qitemId: "q2", destinationSession: "maker@orders" }),
  ev(8, 7, { type: "queue.unclaimed", qitemId: "q2", destinationSession: "maker@orders", reason: "x" }),
  ev(9, 8, { type: "queue.answer_recorded", qitemId: "q3", actorSession: "rosa@external", complete: true }),
  ev(10, 9, { type: "rig.created", rigId: "r" }),
];
const isPerson = (a) => a.endsWith("@external");
const steps = log.map((e) => stepOf(e, { isPerson })).filter(Boolean);

test("stepOf: the page's steps, with mission and slice from the event and Needs you for a person", () => {
  assert.deepEqual(steps.map((s) => s.k), ["ask", "ask", "claim", "need", "done", "ask", "claim", "back", "answer"]);
  assert.deepEqual([steps[0].mission, steps[0].slice, steps[0].t], ["launch", "s1", Date.parse("2026-12-20T01:00:00Z")]);
  assert.equal(stepOf({ type: "queue.answer_recorded", qitemId: "q", complete: false, createdAt: at(1) }), null, "a partial answer isn't the answer");
});

test("a filing moves the request into its mission's row, keeping its state", () => {
  const filed = [stepOf(ev(1, 0, { type: "queue.created", qitemId: "f1", sourceSession: "a@t", destinationSession: "b@t", summary: "Loose" })),
    stepOf(ev(2, 1, { type: "queue.claimed", qitemId: "f1", destinationSession: "b@t" })),
    stepOf(ev(3, 2, { type: "queue.updated", qitemId: "f1", fromState: "in-progress", toState: "in-progress", mission: "launch", slice: "s1" }))];
  assert.equal(filed[2].k, "file");
  const st = applyLog(filed);
  assert.deepEqual([st.requests.get("f1").mission, st.requests.get("f1").slice, st.requests.get("f1").st], ["launch", "s1", "claim"]);
  assert.deepEqual([st.rows.get(""), st.rows.get("launch")], [[null], ["f1"]], "it leaves the unfiled area for its mission's row");
});

test("applyLog: state at any moment; lanes dealt in log order and freed when a request leaves; the same log, the same lanes", () => {
  const mid = applyLog(steps, Date.parse("2026-12-20T01:03:00Z"));
  assert.deepEqual([...mid.requests.values()].map((r) => [r.id, r.st, r.lane]), [["q1", "claim", 0], ["q2", "wait", 1], ["q3", "wait", 2]]);
  assert.equal(mid.requests.get("q3").need, true);
  const end = applyLog(steps);
  assert.deepEqual([...end.requests.values()].map((r) => [r.id, r.st, r.lane, r.how]),
    [["q1", "done", 0, "done"], ["q2", "wait", 1, null], ["q3", "done", 2, "answered"], ["q4", "wait", 0, null]], "q4 took q1's freed lane");
  assert.equal(end.requests.get("q2").backs, 1, "sent back once");
  assert.deepEqual(end.rows.get("launch"), ["q4", "q2", null]);
  assert.deepEqual(applyLog(steps), end, "a reload gives the same state and lanes");
  const twice = applyLog([...steps.slice(0, 2), steps[0], ...steps.slice(2)]);
  assert.deepEqual(twice.rows.get("launch"), end.rows.get("launch"), "a replayed ask deals no second lane");
});

test("placed at creation by the default is kept apart from a later filing", () => {
  const steps = [stepOf(ev(1, 0, { type: "queue.created", qitemId: "i1", sourceSession: "a@t", destinationSession: "b@t", summary: "Auto", mission: "m", slice: "s",
    scopeInherited: { tags: ["mission:m", "slice:s"], from: ["q9"], basis: "work" } })),
    stepOf(ev(2, 1, { type: "queue.created", qitemId: "i2", sourceSession: "a@t", destinationSession: "b@t", summary: "Loose" })),
    stepOf(ev(3, 2, { type: "queue.updated", qitemId: "i2", fromState: "pending", toState: "pending", mission: "m", slice: "s", actorSession: "op@kernel", filedFrom: {} }))];
  const st = applyLog(steps);
  assert.deepEqual(st.requests.get("i1").inherited, { from: ["q9"], basis: "work" }); assert.equal(st.requests.get("i1").filed, null);
  assert.equal(st.requests.get("i2").inherited, null); assert.equal(st.requests.get("i2").filed.by, "op@kernel");
});


test("old persisted asks keep the open snapshot's stored project, and project-only filing updates it", () => {
  const real = stepOf(ev(101, 0, { type: "queue.created", qitemId: "scoped", mission: "release", slice: "draft" }));
  const snap = { ...real, seq: 0, project: "green" };
  const merged = mergeSteps([snap], [real]);
  assert.equal(merged.length, 1);
  assert.equal(applyLog(merged).requests.get("scoped").project, "green");
  const filed = stepOf(ev(102, 1, { type: "queue.updated", qitemId: "scoped", fromState: "pending", toState: "pending", project: "blue" }));
  assert.equal(filed.k, "file");
  assert.equal(applyLog([...merged, filed]).requests.get("scoped").project, "blue");
});

test("gates from the log: asked with, added later, and unknown when an older daemon's event has no gates field", () => {
  const e = (o) => ({ createdAt: "2026-12-20T10:00:00Z", sourceSession: "a@x", destinationSession: "b@x", ...o });
  const steps = [stepOf(e({ seq: 1, type: "queue.created", qitemId: "g", gates: ["review"] })), stepOf(e({ seq: 2, type: "queue.created", qitemId: "n", gates: [] })),
    stepOf(e({ seq: 3, type: "queue.created", qitemId: "old" })),
    stepOf(e({ seq: 4, type: "queue.updated", qitemId: "n", fromState: "pending", toState: "pending", actorSession: "lead@x", gates: ["qa"], createdAt: "2026-12-20T11:00:00Z" }))];
  const at10 = applyLog(steps, Date.parse("2026-12-20T10:30:00Z")).requests, at11 = applyLog(steps).requests;
  assert.deepEqual([at10.get("g").gates, at10.get("n").gates, at10.get("old").gates], [["review"], [], null], "an absent field is unknown, never 'no gates'");
  assert.deepEqual(at11.get("n").gates, ["qa"], "a gate added later counts from its own event");
});
