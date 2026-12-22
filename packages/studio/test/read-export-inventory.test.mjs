import test from "node:test";
import assert from "node:assert/strict";
import { inventory, initialTargets, CAPS } from "./fixtures/messy-queue/read-export-inventory.mjs";

test("initial capture targets match the actual Studio parameter order and encoding", () => {
  const targets = initialTargets("maya");
  assert.ok(targets.includes("/api/queue/list?destinationSession=maya%40external&activeOnly=1&limit=1000&sort=updated"));
  assert.ok(targets.includes("/api/queue/list?sort=updated&compact=1&limit=2000&activeOnly=1&destinationSession=maya%40external"));
  assert.ok(targets.includes("/api/queue/list?sort=updated&compact=1&limit=2000&state=done"));
  assert.equal(new Set(targets).size, targets.length);
  assert.ok(inventory("maya").queries.every((q) => q.method === "GET"));
  assert.throws(() => initialTargets(""), /existing selected person/);
});

test("browse selection is finite, uses observed data, and never adds activeOnly to tag or agent reads", () => {
  const activeTarget = "/api/queue/list?sort=updated&compact=1&limit=2000&activeOnly=1";
  const rows = Array.from({ length: 1000 }, (_, n) => ({ qitemId: `invented-${n}`, destinationSession: `qa${n}@team`, state: n % 2 ? "pending" : "odd-state",
    tags: [`project:p${n}`, `mission:m${n}`, `slice:s${n}`, `workstream:w${n}`], blockedOn: `blocked-${n}` }));
  const responses = new Map([["/api/rigs", { status: 200, body: Array.from({ length: 250 }, (_, id) => ({ id: `r${id}` })) }],
    [activeTarget, { status: 200, body: rows }],
    ["/api/attention?view=maya", { status: 200, body: { items: rows.slice(0, 100).map((r) => ({ kind: "action", id: `queue:${r.qitemId}` })) } }]]);
  const out = inventory("maya", responses), targets = out.queries.map((q) => q.requestTarget);
  assert.equal(out.selected.rigs, CAPS.rigs); assert.equal(out.selected.agents, CAPS.agents);
  assert.equal(out.selected.workItems, CAPS.workItems); assert.equal(out.selected.attentionOnly, CAPS.attentionOnly); assert.equal(out.selected.blockers, CAPS.blockers);
  assert.equal(targets.filter((p) => p.includes("&tag=")).length, 8);
  assert.ok(targets.filter((p) => p.includes("&tag=") || p.includes("destinationSession=qa")).every((p) => !p.includes("activeOnly")));
  assert.equal(targets.filter((p) => p.endsWith("/transitions")).length, CAPS.workItems);
  assert.ok(targets.length <= 350, "a large export does not become an unbounded history crawl");
  assert.equal(responses.get(activeTarget).body, rows, "selection leaves responses untouched");
});

test("attention rows absent from the person list get captured, and known rows do not consume that allowance", () => {
  const ownTarget = initialTargets("maya")[4];
  const out = inventory("maya", new Map([[ownTarget, { status: 200, body: [{ qitemId: "already-here" }] }],
    ["/api/attention?view=maya", { status: 200, body: { items: ["already-here", "parked-here"].map((id) => ({ kind: "action", id: `queue:${id}` })) } }],
    ["/api/queue/parked-here", { status: 200, body: { qitemId: "parked-here", blockedOn: "one-hop" } }]]));
  assert.equal(out.selected.attentionOnly, 1); assert.equal(out.selected.blockers, 1);
  assert.ok(out.queries.some((q) => q.requestTarget === "/api/queue/parked-here"));
  assert.ok(out.queries.some((q) => q.requestTarget === "/api/queue/one-hop"));
  assert.ok(!out.queries.some((q) => q.requestTarget.endsWith("/one-hop/transitions")), "blockedOn closure stays one hop");
});

test("one-hop closure follows the captured full item when its blocker changed after the list read", () => {
  const target = "/api/queue/list?sort=updated&compact=1&limit=2000&activeOnly=1";
  const row = { qitemId: "work-item", state: "blocked", blockedOn: "earlier-blocker", destinationSession: "qa@team", tags: [] };
  const responses = new Map([[target, { status: 200, body: [row] }],
    ["/api/queue/work-item", { status: 200, body: { ...row, blockedOn: "detail-blocker" } }]]);
  const queries = inventory("maya", responses).queries.map((q) => q.requestTarget);
  assert.ok(queries.includes("/api/queue/detail-blocker"));
  assert.ok(!queries.includes("/api/queue/earlier-blocker"));
  assert.equal(responses.get(target).body[0].blockedOn, "earlier-blocker", "neither captured response is rewritten");
});
