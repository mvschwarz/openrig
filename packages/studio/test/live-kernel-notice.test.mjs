// Live on a fresh computer: the kernel's members read "Advisor", "Operator" and "Queue worker", never their
// pod-seats, and OpenRig's own team notice to each new seat ("Team seats and edges recorded (information only)") is not work: it is never
// asked, open or finished in Live, so it can't make "3 open" over a board of finished work.
import test from "node:test";
import assert from "node:assert/strict";
import { stepOf, applyLog, namesOf, shortName } from "../web/live-log.mjs";
import { kernelNameOf } from "../web/places/agents/kernel-team.mjs";

const NOTICE = "qitem-roster-ready-0123456789abcdef0123";
const at = (s) => `2026-12-22T14:${String(s).padStart(2, "0")}:00Z`;
const created = (id, from, to, s, extra = {}) => ({ type: "queue.created", seq: s, qitemId: id, createdAt: at(s), sourceSession: from, destinationSession: to,
  summary: "x", project: null, mission: null, slice: null, ...extra });

test("the kernel's members read by their names, from the address alone, as the roster names them", () => {
  assert.equal(kernelNameOf("advisor-lead@kernel"), "Advisor");
  assert.equal(kernelNameOf("operator-agent@kernel"), "Operator");
  assert.equal(kernelNameOf("queue-worker@kernel"), "Queue worker");
  assert.equal(kernelNameOf("advisor-lead@kernel@mac-mini"), "Advisor", "another computer's Advisor");
  for (const a of ["daemon@kernel", "human@kernel", "advisor-lead@studio", "dev-build@studio", "", null]) assert.equal(kernelNameOf(a), null, String(a));
  assert.equal(shortName("operator-agent@kernel"), "Operator");
  assert.equal(shortName("dev-build@studio"), "dev-build", "anyone else keeps its pod-seat");
});

test("two computers' Advisors read apart by their computer; this computer's own reads just 'Advisor'", () => {
  const named = namesOf(["advisor-lead@kernel", "advisor-lead@kernel@mac-mini", "operator-agent@kernel"]);
  assert.equal(named("advisor-lead@kernel"), "Advisor");
  assert.equal(named("advisor-lead@kernel@mac-mini"), "Advisor · mac-mini");
  assert.equal(named("operator-agent@kernel"), "Operator", "one Operator: no suffix");
  assert.equal(namesOf(["advisor-lead@kernel"])("advisor-lead@kernel"), "Advisor");
});

test("OpenRig's team notice is never a step, so it is never open, finished or said in the feed", () => {
  const evs = [
    created(NOTICE, "daemon@kernel", "queue-worker@kernel", 1, { summary: "Team seats and edges recorded (information only)" }),
    { type: "queue.claimed", seq: 2, qitemId: NOTICE, createdAt: at(2), destinationSession: "queue-worker@kernel" },
    { type: "queue.updated", seq: 3, qitemId: NOTICE, createdAt: at(3), fromState: "in-progress", toState: "done", closureReason: "no-follow-on" },
    created("qitem-20261222140400-aaaa", "advisor-lead@kernel", "operator-agent@kernel", 4),
    { type: "queue.updated", seq: 5, qitemId: "qitem-20261222140400-aaaa", createdAt: at(5), fromState: "pending", toState: "done", closureReason: "no-follow-on" },
  ];
  const steps = evs.map((e) => stepOf(e)).filter(Boolean);
  assert.ok(steps.every((s) => s.id !== NOTICE), "no step for the notice, created, claimed or closed");
  // Its opening-snapshot form too (an open notice at the page's first read).
  assert.equal(stepOf({ ...created(NOTICE, "daemon@kernel", "advisor-lead@kernel", 6), opening: true }), null);
  const open = [...applyLog(steps).requests.values()].filter((r) => r.st !== "done");
  assert.equal(open.length, 0, "a board of finished work says nothing is open");
  // A request whose id only looks alike is still work.
  assert.ok(stepOf(created("qitem-roster-ready-not-hex", "daemon@kernel", "advisor-lead@kernel", 7)));
});

test("Work names the kernel's members the same way (its Latest and rows: 'done, Operator', never 'operator-agent')", async () => {
  const { whoWords } = await import("../web/places/work/view.mjs");
  assert.equal(whoWords({ kind: "agent", address: "operator-agent@kernel", name: "operator-agent" }), "Operator");
  assert.equal(whoWords({ kind: "unknown", address: "advisor-lead@kernel@mac-mini" }), "Advisor");
  assert.equal(whoWords({ kind: "agent", address: "dev-build@studio", name: "dev-build" }), "dev-build", "anyone else as before");
});

test("a closer and an answerer are named the same way: Latest's 'done, Operator' comes from Core's proven closer", async () => {
  const { actorWords, provenSeat, endedWhoHtml } = await import("../web/places/work/view.mjs");
  const { toHtml } = await import("./browser/tpl-string.mjs");
  assert.equal(actorWords({ kind: "agent", address: "operator-agent@kernel", name: "operator-agent" }, "transport:v1"), "Operator");
  assert.equal(provenSeat({ kind: "unknown", address: "operator-agent@kernel" }, "transport:v1"), "Operator");
  assert.equal(provenSeat({ kind: "unknown", address: "dev-build@studio" }, "transport:v1"), "dev-build", "anyone else as before");
  // On a fresh kernel: "Name this machine · done, operator-agent".
  const h = toHtml(endedWhoHtml({ closer: { actor: { kind: "unknown", address: "operator-agent@kernel" }, provenance: "transport:v1", reason: "no-follow-on" } }, "done"));
  assert.match(h, /Operator/); assert.doesNotMatch(h.replace(/title="[^"]*"/g, ""), /operator-agent/);
});
