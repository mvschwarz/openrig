import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "../src/db/connection.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WorkflowRuntime } from "../src/domain/workflow-runtime.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const BUILD = `workflow:
  id: build-with-signoff
  version: 1
  entry: {role: owner}
  loop_guards: {max_hops: 7}
  roles:
    owner: {preferred_targets: [owner@rig]}
  exception_routing: {orchestrator_role: owner}
  steps:
    - id: implement
      actor_role: owner
      depends_on: []
      allowed_exits: [handoff, failed]
    - id: code_review_codex
      actor_role: owner
      depends_on: [implement]
      allowed_exits: [handoff, failed]
      next_hop: {on: {failed: implement}}
    - id: code_review_claude
      actor_role: owner
      depends_on: [implement]
      allowed_exits: [handoff, failed]
      next_hop: {on: {failed: implement}}
    - id: ship_signoff
      actor_role: owner
      depends_on: [code_review_codex, code_review_claude]
      allowed_exits: [done, failed]
      gate: {target: human@host, summary: Ship sign-off, evidence_ref: proof/build.md}
      next_hop: {on: {failed: implement}}
`;

const STRAIGHT = `workflow:
  id: straight-through
  version: 1
  entry: {role: owner}
  roles:
    owner: {preferred_targets: [owner@rig]}
  exception_routing: {orchestrator_role: owner}
  steps:
    - id: a
      actor_role: owner
      depends_on: []
      allowed_exits: [handoff]
    - id: b
      actor_role: owner
      depends_on: [a]
      allowed_exits: [handoff]
    - id: c
      actor_role: owner
      depends_on: [b]
      allowed_exits: [handoff]
    - id: gate
      actor_role: owner
      depends_on: [b, c]
      allowed_exits: [done]
      gate: {target: human@host, summary: Sign-off, evidence_ref: proof/straight.md}
`;

const SINGLE = `workflow:
  id: single-successor
  version: 1
  entry: {role: owner}
  loop_guards: {max_hops: 7}
  roles:
    owner: {preferred_targets: [owner@rig]}
  steps:
    - id: implement
      actor_role: owner
      depends_on: []
      allowed_exits: [handoff]
    - id: verify
      actor_role: owner
      depends_on: [implement]
      allowed_exits: [done, failed]
      next_hop: {on: {failed: implement}}
`;


// Fan-outs with gated successors: a gated step's owner is its gate's destination, so an explicit owner applies only to
// the successors without a gate.
const fanOut = (id: string, successors: Array<{ id: string; gated: boolean }>) => `workflow:
  id: ${id}
  version: 1
  entry: {role: owner}
  roles:
    owner: {preferred_targets: [owner@rig]}
  steps:
    - id: implement
      actor_role: owner
      depends_on: []
      allowed_exits: [handoff]
${successors.map((step) => `    - id: ${step.id}
      actor_role: owner
      depends_on: [implement]
      allowed_exits: [done]
${step.gated ? `      gate: {target: human@host, summary: Sign-off, evidence_ref: proof/${step.id}.md}\n` : ""}`).join("")}`;
const MIXED = fanOut("mixed-successors", [{ id: "review", gated: false }, { id: "signoff", gated: true }]);
const ALL_GATED = fanOut("gated-successors", [{ id: "legal_signoff", gated: true }, { id: "ship_signoff", gated: true }]);
const TWO_OPEN_ONE_GATED = fanOut("two-open-one-gated", [
  { id: "review_a", gated: false }, { id: "review_b", gated: false }, { id: "signoff", gated: true }]);

// One owner, the exits handoff and done, and failed where a step routes it. `on` maps an exit to the step it goes to.
type GraphStep = { id: string; dependsOn: string[]; on?: { handoff?: string; done?: string; failed?: string } };
const graph = (id: string, steps: GraphStep[], maxHops?: number) => `workflow:
  id: ${id}
  version: 1
  entry: {role: owner}
${maxHops === undefined ? "" : `  loop_guards: {max_hops: ${maxHops}}\n`}  roles:
    owner: {preferred_targets: [owner@rig]}
  steps:
${steps.map((step) => `    - id: ${step.id}
      actor_role: owner
      depends_on: [${step.dependsOn.join(", ")}]
      allowed_exits: [handoff, done${step.on?.failed ? ", failed" : ""}]
${step.on ? `      next_hop: {on: {${Object.entries(step.on).map(([exit, target]) => `${exit}: ${target}`).join(", ")}}}\n` : ""}`).join("")}`;
// docs fails back to implement; release needs package and docs.
const RELEASE: GraphStep[] = [{ id: "implement", dependsOn: [] }, { id: "build", dependsOn: ["implement"] },
  { id: "package", dependsOn: ["build"] }, { id: "docs", dependsOn: ["implement"], on: { failed: "implement" } },
  { id: "release", dependsOn: ["package", "docs"] }];
// d fails back to a, and a's done exit goes straight to c, past b.
const A_DONE_TO_C: GraphStep[] = [{ id: "a", dependsOn: [], on: { done: "c" } }, { id: "b", dependsOn: ["a"] },
  { id: "c", dependsOn: ["b"] }, { id: "d", dependsOn: ["c"], on: { failed: "a" } }];
// The same route, and d also needs f, which the route doesn't pass through.
const D_ALSO_NEEDS_F: GraphStep[] = [{ id: "a", dependsOn: [], on: { done: "c" } }, { id: "b", dependsOn: ["a"] },
  { id: "f", dependsOn: ["a"] }, { id: "c", dependsOn: ["b"] }, { id: "d", dependsOn: ["c", "f"], on: { failed: "a" } }];
const D_ALSO_NEEDS_F_ROUND = ["a.handoff", "b.handoff", "f.handoff", "c.handoff", "d.failed", "a.done"];
// The same, and x's done or handoff exit also goes to f; x stays live from the first round.
const dAlsoNeedsFAndX = (exit: "done" | "handoff"): GraphStep[] => [...D_ALSO_NEEDS_F.slice(0, 3),
  { id: "x", dependsOn: ["a"], on: { [exit]: "f" } }, ...D_ALSO_NEEDS_F.slice(3)];
// D_ALSO_NEEDS_F where f has its own owner, pinned to codex, and c has the ready successors listed.
const fWithItsOwner = (cSuccessors: string[]) => `workflow:
  id: f-with-its-owner-${cSuccessors.length}
  version: 1
  entry: {role: owner}
  loop_guards: {max_hops: 20}
  roles:
    owner: {preferred_targets: [owner@rig]}
    f_owner: {preferred_targets: [f-owner@rig]}
  steps:
    - id: a
      actor_role: owner
      depends_on: []
      allowed_exits: [handoff, done]
      next_hop: {on: {done: c}}
    - id: b
      actor_role: owner
      depends_on: [a]
      allowed_exits: [handoff, done]
    - id: f
      actor_role: f_owner
      harness: codex
      depends_on: [a]
      allowed_exits: [handoff, done]
    - id: c
      actor_role: owner
      depends_on: [b]
      allowed_exits: [handoff, done]
${cSuccessors.map((id) => `    - id: ${id}
      actor_role: owner
      depends_on: [c]
      allowed_exits: [handoff, done]
`).join("")}    - id: d
      actor_role: owner
      depends_on: [c, f]
      allowed_exits: [handoff, done, failed]
      next_hop: {on: {failed: a}}
`;

describe("dependency graph re-entry through a routed exit", () => {
  let db: ReturnType<typeof createDb>;
  let runtime: WorkflowRuntime;
  let queue: QueueRepository;
  let dir: string;
  // Unset means real time. A test sets it to move the workflow clock by hand.
  let clock: Date | undefined;
  beforeEach(() => {
    db = createAllMigrationsTestDb();
    db.prepare("INSERT INTO rigs(id,name) VALUES('rig','rig')").run();
    const bus = new EventBus(db);
    queue = new QueueRepository(db, bus, { validateRig: () => true, transport: {
      send: async () => ({ ok: false, reason: "controlled terminal is stopped" }),
    } });
    queue.attachOutbox(new OutboxHandler(db));
    clock = undefined;
    runtime = new WorkflowRuntime({ db, eventBus: bus, queueRepo: queue, now: () => clock ?? new Date() });
    dir = mkdtempSync(join(tmpdir(), "dependency-reentry-"));
  });
  afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

  async function start(source: string) {
    const specPath = join(dir, "workflow.yaml"); writeFileSync(specPath, source);
    const started = await runtime.instantiate({ specPath, rootObjective: "re-run dependents after a routed exit", createdBySession: "owner@rig" });
    return { id: started.instance.instanceId, entry: started.entryQitemId };
  }
  const project = (instanceId: string, packet: string, exit: "handoff" | "done" | "failed") =>
    runtime.project({ instanceId, currentPacketId: packet, actorSession: "owner@rig", exit });
  const packetFor = (result: { nextStepIds: string[]; nextQitemIds: string[] }, stepId: string) =>
    result.nextQitemIds[result.nextStepIds.indexOf(stepId)]!;

  it("honors explicit owners for a single handoff and a failed verification retry", async () => {
    const run = await start(SINGLE);
    const review = await runtime.project({ instanceId: run.id, currentPacketId: run.entry,
      actorSession: "owner@rig", exit: "handoff", nextOwnerSession: "reviewer@rig" });
    expect(review.nextOwnerSession).toBe("reviewer@rig");
    expect(queue.getById(review.nextQitemId!)?.destinationSession).toBe("reviewer@rig");
    expect(queue.getById(run.entry)?.closureTarget).toBe("reviewer@rig");

    const retry = await runtime.project({ instanceId: run.id, currentPacketId: review.nextQitemId!,
      actorSession: "reviewer@rig", exit: "failed", nextOwnerSession: "builder@rig" });
    expect(retry.nextStepId).toBe("implement");
    expect(retry.nextOwnerSession).toBe("builder@rig");
    expect(queue.getById(retry.nextQitemId!)?.destinationSession).toBe("builder@rig");
  });

  it("rejects an ambiguous owner override before closing a branching packet", async () => {
    const run = await start(BUILD);
    const packetBefore = queue.getById(run.entry);
    const countBefore = db.prepare("SELECT COUNT(*) AS count FROM queue_items").get();
    await expect(runtime.project({ instanceId: run.id, currentPacketId: run.entry,
      actorSession: "owner@rig", exit: "handoff", nextOwnerSession: "reviewer@rig" }))
      .rejects.toMatchObject({ code: "next_owner_ambiguous", details: { stepIds: ["code_review_codex", "code_review_claude"] },
        message: expect.stringContaining("omit --next-owner to use each step's configured owner") });
    expect(queue.getById(run.entry)).toEqual(packetBefore);
    expect(db.prepare("SELECT COUNT(*) AS count FROM queue_items").get()).toEqual(countBefore);
    expect(runtime.trailLog.listForInstance(run.id)).toEqual([]);
  });

  it("gives an explicit owner to the one ungated successor, and the gated one keeps its owner and park", async () => {
    const run = await start(MIXED);
    const fanned = await runtime.project({ instanceId: run.id, currentPacketId: run.entry,
      actorSession: "owner@rig", exit: "handoff", nextOwnerSession: "reviewer@rig" });
    expect([...fanned.nextStepIds!].sort()).toEqual(["review", "signoff"]);
    expect(queue.getById(packetFor(fanned as { nextStepIds: string[]; nextQitemIds: string[] }, "review"))?.destinationSession).toBe("reviewer@rig");
    expect(queue.getById(packetFor(fanned as { nextStepIds: string[]; nextQitemIds: string[] }, "signoff"))).toMatchObject({
      destinationSession: "owner@rig", state: "blocked", blockedOn: "human@host",
    });
  });

  it("keeps every gate's owner and park when all the successors are gated", async () => {
    const run = await start(ALL_GATED);
    const fanned = await runtime.project({ instanceId: run.id, currentPacketId: run.entry,
      actorSession: "owner@rig", exit: "handoff", nextOwnerSession: "reviewer@rig" });
    expect([...fanned.nextStepIds!].sort()).toEqual(["legal_signoff", "ship_signoff"]);
    for (const step of ["legal_signoff", "ship_signoff"]) {
      expect(queue.getById(packetFor(fanned as { nextStepIds: string[]; nextQitemIds: string[] }, step))).toMatchObject({
        destinationSession: "owner@rig", state: "blocked", blockedOn: "human@host",
      });
    }
  });

  it("names only the ungated successors when an explicit owner is ambiguous, and writes nothing", async () => {
    const run = await start(TWO_OPEN_ONE_GATED);
    const packetBefore = queue.getById(run.entry);
    const countBefore = db.prepare("SELECT COUNT(*) AS count FROM queue_items").get();
    await expect(runtime.project({ instanceId: run.id, currentPacketId: run.entry,
      actorSession: "owner@rig", exit: "handoff", nextOwnerSession: "reviewer@rig" }))
      .rejects.toMatchObject({ code: "next_owner_ambiguous", details: { stepIds: ["review_a", "review_b"] } });
    expect(queue.getById(run.entry)).toEqual(packetBefore);
    expect(db.prepare("SELECT COUNT(*) AS count FROM queue_items").get()).toEqual(countBefore);
    expect(runtime.trailLog.listForInstance(run.id)).toEqual([]);
  });

  it("retains the human gate's role owner and park when an owner override is supplied", async () => {
    const source = SINGLE.replace("      next_hop:",
      "      gate: {target: human@host, summary: Sign-off, evidence_ref: proof/review.md}\n      next_hop:");
    const run = await start(source);
    const review = await runtime.project({ instanceId: run.id, currentPacketId: run.entry,
      actorSession: "owner@rig", exit: "handoff", nextOwnerSession: "reviewer@rig" });
    expect(review.nextOwnerSession).toBe("owner@rig");
    expect(queue.getById(review.nextQitemId!)).toMatchObject({
      destinationSession: "owner@rig", state: "blocked", blockedOn: "human@host",
    });
  });

  it("checks the explicitly chosen owner's harness before writing", async () => {
    for (const [name, harness] of [["owner", "codex"], ["reviewer", "claude-code"]]) {
      db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES(?, 'rig', ?, ?)").run(name, name, harness);
      db.prepare("INSERT INTO sessions(id,node_id,session_name,status) VALUES(?, ?, ?, 'running')")
        .run(`session-${name}`, name, `${name}@rig`);
    }
    const run = await start(SINGLE.replace("      next_hop:", "      harness: codex\n      next_hop:"));
    const packetBefore = queue.getById(run.entry);
    await expect(runtime.project({ instanceId: run.id, currentPacketId: run.entry,
      actorSession: "owner@rig", exit: "handoff", nextOwnerSession: "reviewer@rig" }))
      .rejects.toMatchObject({ code: "harness_pin_unsatisfied" });
    expect(queue.getById(run.entry)).toEqual(packetBefore);
    expect(runtime.trailLog.listForInstance(run.id)).toEqual([]);
  });

  it("re-runs both reviews and reopens the gate after the sign-off sends implement back", async () => {
    const run = await start(BUILD);
    const firstImplement = await project(run.id, run.entry, "handoff");
    expect(firstImplement.nextStepIds).toEqual(["code_review_codex", "code_review_claude"]);
    await project(run.id, packetFor(firstImplement, "code_review_codex"), "handoff");
    const firstReviews = await project(run.id, packetFor(firstImplement, "code_review_claude"), "handoff");
    expect(firstReviews.nextStepIds).toEqual(["ship_signoff"]);
    const sentBack = await project(run.id, packetFor(firstReviews, "ship_signoff"), "failed");
    expect(sentBack.nextStepIds).toEqual(["implement"]);

    const fixRound = await project(run.id, packetFor(sentBack, "implement"), "handoff");
    expect(fixRound.nextStepIds).toEqual(["code_review_codex", "code_review_claude"]);
    expect(fixRound.instance.status).toBe("active");

    const codexAgain = await project(run.id, packetFor(fixRound, "code_review_codex"), "handoff");
    expect(codexAgain.nextStepIds).toEqual([]);
    expect(codexAgain.instance.status).toBe("active");
    const claudeAgain = await project(run.id, packetFor(fixRound, "code_review_claude"), "handoff");
    expect(claudeAgain.nextStepIds).toEqual(["ship_signoff"]);
    expect(claudeAgain.instance.status).toBe("waiting");

    const shipped = await project(run.id, packetFor(claudeAgain, "ship_signoff"), "done");
    expect(shipped.instance.status).toBe("completed");
    expect(runtime.trailLog.listForInstance(run.id).map((entry) => entry.stepId).reverse()).toEqual([
      "implement", "code_review_codex", "code_review_claude", "ship_signoff",
      "implement", "code_review_codex", "code_review_claude", "ship_signoff",
    ]);
  });

  it("completes a run with no routed exit exactly once", async () => {
    const run = await start(BUILD);
    const implemented = await project(run.id, run.entry, "handoff");
    await project(run.id, packetFor(implemented, "code_review_codex"), "handoff");
    const reviewed = await project(run.id, packetFor(implemented, "code_review_claude"), "handoff");
    const shipped = await project(run.id, packetFor(reviewed, "ship_signoff"), "done");
    expect(shipped.nextStepIds).toEqual([]);
    expect(shipped.instance.status).toBe("completed");
    expect(runtime.trailLog.listForInstance(run.id)).toHaveLength(4);
  });

  it("moves the frontier to the step a waiting exit routes to, so that step can close", async () => {
    const run = await start(`workflow:
  id: waiting-route
  version: 1
  entry: {role: owner}
  roles:
    owner: {preferred_targets: [owner@rig]}
  steps:
    - id: implement
      actor_role: owner
      depends_on: []
      allowed_exits: [handoff]
    - id: review
      actor_role: owner
      depends_on: [implement]
      allowed_exits: [done, waiting]
      next_hop: {on: {waiting: chase}}
    - id: chase
      actor_role: owner
      depends_on: [review]
      allowed_exits: [done]
`);
    const implemented = await project(run.id, run.entry, "handoff");
    const reviewPacket = packetFor(implemented, "review");
    const routed = await runtime.project({ instanceId: run.id, currentPacketId: reviewPacket,
      actorSession: "owner@rig", exit: "waiting" });
    expect(routed.nextStepIds).toEqual(["chase"]);
    const chasePacket = packetFor(routed, "chase");
    expect(routed.instance.currentFrontier).toEqual([chasePacket]);
    expect(routed.instance.status).toBe("active");

    const chased = await project(run.id, chasePacket, "done");
    expect(chased.instance.status).toBe("completed");
  });

  it("opens the gate when the clock steps back in a run with no routed exit", async () => {
    clock = new Date("2026-10-05T10:00:00.000Z");
    const run = await start(STRAIGHT);
    const afterA = await project(run.id, run.entry, "handoff");
    expect(afterA.nextStepIds).toEqual(["b"]);

    clock = new Date("2026-10-05T09:00:00.000Z");
    const afterB = await project(run.id, packetFor(afterA, "b"), "handoff");
    expect(afterB.nextStepIds).toEqual(["c"]);
    clock = new Date("2026-10-05T09:00:01.000Z");
    const afterC = await project(run.id, packetFor(afterB, "c"), "handoff");
    expect(afterC.nextStepIds).toEqual(["gate"]);
    expect(afterC.instance.status).toBe("waiting");
    expect(afterC.emittedEventTypes).not.toContain("workflow.completed");
  });

  // Closes the live packet of each "step.exit" in turn, with "<step> result" as its note. Fails at once if a step would
  // have two live packets, or if the instance's frontier differs from the packets the projections returned.
  async function drive(run: { id: string; entry: string }, moves: string[], live = new Map([[moves[0]!.split(".")[0]!, run.entry]])) {
    const results: Array<Awaited<ReturnType<typeof project>>> = [];
    for (const move of moves) {
      const [stepId, exit] = move.split(".") as [string, "handoff" | "done" | "failed"];
      const packet = live.get(stepId);
      expect(packet, `${move}: no live packet`).toBeDefined();
      live.delete(stepId);
      const projected = await runtime.project({ instanceId: run.id, currentPacketId: packet!, actorSession: "owner@rig",
        exit, resultNote: `${stepId} result ${results.length + 1}` });
      projected.nextStepIds.forEach((next, index) => {
        expect(live.has(next), `${move}: a second live packet of ${next}`).toBe(false);
        live.set(next, projected.nextQitemIds[index]!);
      });
      expect(runtime.instanceStore.listFrontierBindings(run.id).map((binding) => binding.stepId).sort(), move)
        .toEqual([...live.keys()].sort());
      results.push(projected);
    }
    return { results, result: results.at(-1)!, live };
  }
  // Every packet the run created for a step, oldest first.
  const packetsOf = (instanceId: string, stepId: string) => (db.prepare(`SELECT qitem_id FROM queue_items
    WHERE EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)
    ORDER BY rowid`).all(`instance:${instanceId}`, `step:${stepId}`) as Array<{ qitem_id: string }>).map((row) => row.qitem_id);

  it("holds the release join until build and package run again after implement, then releases once", async () => {
    const run = await start(graph("release-join", RELEASE, 20));
    const { results, live } = await drive(run, ["implement.handoff", "build.handoff", "package.handoff", "docs.failed",
      "implement.handoff", "docs.handoff", "build.handoff", "package.handoff"]);
    expect(results.map((result) => result.nextStepIds)).toEqual([["build", "docs"], ["package"], [], ["implement"],
      ["build", "docs"], [], ["package"], ["release"]]);
    expect(results[5]!.instance.status).toBe("active");

    const released = await project(run.id, live.get("release")!, "done");
    expect(released.instance.status).toBe("completed");
    expect(packetsOf(run.id, "release")).toHaveLength(1);
  });

  it("re-runs build and package before release when implement.done goes straight to docs", async () => {
    const run = await start(graph("release-join-routed", RELEASE.map((step) =>
      step.id === "implement" ? { ...step, on: { done: "docs" } } : step), 20));
    const { results, live } = await drive(run, ["implement.handoff", "build.handoff", "package.handoff", "docs.failed",
      "implement.done", "docs.handoff", "build.handoff", "package.handoff"]);
    expect(results.slice(4).map((result) => result.nextStepIds)).toEqual([["docs"], ["build"], ["package"], ["release"]]);
    expect(results[5]!.instance.status).toBe("active");

    const released = await project(run.id, live.get("release")!, "done");
    expect(released.instance.status).toBe("completed");
    expect(packetsOf(run.id, "release")).toHaveLength(1);
  });

  it("lets c finish and queue d once after a.done goes straight to c, past b", async () => {
    const run = await start(graph("routed-past-b", A_DONE_TO_C, 20));
    const { results, live } = await drive(run, ["a.handoff", "b.handoff", "c.handoff", "d.failed", "a.done", "c.handoff"]);
    expect(results.map((result) => result.nextStepIds)).toEqual([["b"], ["c"], ["d"], ["a"], ["c"], ["d"]]);
    expect(results.at(-1)!.instance.status).toBe("active");

    const finished = await project(run.id, live.get("d")!, "done");
    expect(finished.instance.status).toBe("completed");
    expect(packetsOf(run.id, "b")).toHaveLength(1);
    expect(packetsOf(run.id, "d")).toHaveLength(2);
  });

  it("runs a stale f again before d when a.done goes straight to c and d also needs f", async () => {
    const run = await start(graph("d-also-needs-f", D_ALSO_NEEDS_F, 20));
    const { results, live } = await drive(run, [...D_ALSO_NEEDS_F_ROUND, "c.handoff"]);
    const cAgain = results.at(-1)!;
    // The route skipped b, so c counts; f ran before the re-run of a, so it runs again before d.
    expect(cAgain.nextStepIds).toEqual(["f"]);
    expect(cAgain.instance.status).toBe("active");
    expect(cAgain.emittedEventTypes).not.toContain("workflow.completed");
    const freshF = live.get("f")!;
    expect(packetsOf(run.id, "f")).toEqual([expect.any(String), freshF]);

    const { result: fAgain } = await drive(run, ["f.handoff"], live);
    expect(fAgain.nextStepIds).toEqual(["d"]);
    const dAgain = queue.getById(live.get("d")!)!;
    // d's new packet comes from the fresh f and carries its note, not the note of the f that ran before a again.
    expect(dAgain.chainOfRecord).toEqual([freshF]);
    expect(dAgain.body).toContain("Prior step note: f result 1");
    expect(dAgain.body).not.toContain("f result 3");

    const finished = await project(run.id, live.get("d")!, "done");
    expect(finished.instance.status).toBe("completed");
    expect(packetsOf(run.id, "b")).toHaveLength(1);
    expect(packetsOf(run.id, "c")).toHaveLength(2);
    expect(packetsOf(run.id, "d")).toHaveLength(2);
  });

  it("starts no second f when c's handoff is replayed", async () => {
    const run = await start(graph("d-also-needs-f-replay", D_ALSO_NEEDS_F, 20));
    const { live } = await drive(run, D_ALSO_NEEDS_F_ROUND);
    const cPacket = live.get("c")!;
    // An ordinary queue handoff closes c's packet first; the workflow then records the exit once.
    await queue.handoff({ qitemId: cPacket, fromSession: "owner@rig", toSession: "reviewer@rig" });
    const recorded = await project(run.id, cPacket, "handoff");
    expect(recorded.nextStepIds).toEqual(["f"]);
    const rows = () => db.prepare("SELECT COUNT(*) AS count FROM queue_items").get();
    const before = rows();

    const replayed = await project(run.id, cPacket, "handoff");
    expect(replayed).toMatchObject({ absorbedReplay: true, nextQitemIds: recorded.nextQitemIds, emittedEventTypes: [] });
    expect(rows()).toEqual(before);
    expect(packetsOf(run.id, "f")).toHaveLength(2);
    expect(runtime.instanceStore.listFrontierBindings(run.id).map((binding) => binding.stepId)).toEqual(["f"]);
  });

  it("starts no second f for a sibling's handoff while the fresh f is live", async () => {
    const run = await start(graph("d-needs-e-and-f", [{ id: "a", dependsOn: [], on: { done: "c" } },
      { id: "b", dependsOn: ["a"] }, { id: "e", dependsOn: ["a"] }, { id: "f", dependsOn: ["a"] },
      { id: "c", dependsOn: ["b"] }, { id: "d", dependsOn: ["c", "e", "f"], on: { failed: "a" } }], 20));
    const { results, live } = await drive(run, ["a.handoff", "b.handoff", "e.handoff", "f.handoff", "c.handoff",
      "d.failed", "a.done", "c.handoff", "e.handoff"]);
    const [cAgain, eAgain] = results.slice(-2);
    expect(cAgain!.nextStepIds).toEqual(["e", "f"]);
    // f is live, so e's handoff neither starts f again nor queues d.
    expect(eAgain!.nextStepIds).toEqual([]);
    expect(eAgain!.instance.status).toBe("active");
    expect([...live.keys()]).toEqual(["f"]);

    const { result: fAgain } = await drive(run, ["f.handoff"], live);
    expect(fAgain.nextStepIds).toEqual(["d"]);
    expect((await project(run.id, live.get("d")!, "done")).instance.status).toBe("completed");
    expect(packetsOf(run.id, "f")).toHaveLength(2);
    expect(packetsOf(run.id, "d")).toHaveLength(2);
  });

  it.each([
    { exit: "done", xFirst: false }, { exit: "done", xFirst: true },
    { exit: "handoff", xFirst: false }, { exit: "handoff", xFirst: true },
  ] as Array<{ exit: "done" | "handoff"; xFirst: boolean }>)(
    "keeps one live f when x's $exit also routes to f (x first: $xFirst)", async ({ exit, xFirst }) => {
    const run = await start(graph(`d-also-needs-f-and-x-${exit}-${xFirst}`, dAlsoNeedsFAndX(exit), 20));
    const { live } = await drive(run, D_ALSO_NEEDS_F_ROUND);
    const tail = xFirst ? [`x.${exit}`, "c.handoff"] : ["c.handoff", `x.${exit}`];
    const { results } = await drive(run, tail.slice(0, 1), live);
    // The first of the two closures starts f; the second starts no other packet of f.
    const freshF = live.get("f")!;
    expect(results[0]!.nextStepIds).toEqual(["f"]);
    const { results: [second] } = await drive(run, tail.slice(1), live);
    expect(second!.nextStepIds).toEqual([]);
    expect(second!.instance.status).toBe("active");
    expect([...live.keys()]).toEqual(["f"]);
    expect(live.get("f")).toBe(freshF);

    const { result: fAgain } = await drive(run, ["f.handoff"], live);
    expect(fAgain.nextStepIds).toEqual(["d"]);
    const dAgain = queue.getById(live.get("d")!)!;
    expect(dAgain.chainOfRecord).toEqual([freshF]);
    expect(dAgain.body).toContain("Prior step note: f result 1");
    expect(dAgain.body).not.toContain("f result 3");
    expect((await project(run.id, live.get("d")!, "done")).instance.status).toBe("completed");
    expect(packetsOf(run.id, "f")).toHaveLength(2);
    expect(packetsOf(run.id, "d")).toHaveLength(2);
  });

  it("delivers the fresh f result to d when c's handoff releases the join after f finished", async () => {
    const run = await start(graph("d-also-needs-f-and-x-f-first", dAlsoNeedsFAndX("done"), 20));
    const { live } = await drive(run, D_ALSO_NEEDS_F_ROUND);
    const cPacket = live.get("c")!;
    const { results, live: after } = await drive(run, ["x.done"], live);
    expect(results[0]!.nextStepIds).toEqual(["f"]);
    const freshF = after.get("f")!;
    // f finishes while c's re-run is live, so d waits; c's handoff then releases d.
    const { results: [fDone, cDone] } = await drive(run, ["f.handoff", "c.handoff"], after);
    expect(fDone!.nextStepIds).toEqual([]);
    expect(fDone!.instance.status).toBe("active");
    expect(cDone!.nextStepIds).toEqual(["d"]);
    const dAgain = queue.getById(after.get("d")!)!;
    expect(dAgain.body).toContain(`f: packet ${freshF}, note: f result 1`);
    expect(dAgain.body).toContain(`c: packet ${cPacket}, note: c result 2`);
    expect(dAgain.body).not.toContain("f result 3");
    expect((await project(run.id, after.get("d")!, "done")).instance.status).toBe("completed");
    expect(packetsOf(run.id, "d")).toHaveLength(2);
  });

  it("sends no old c or f result to d when x's done routes straight to d", async () => {
    const run = await start(graph("x-done-to-d", [...D_ALSO_NEEDS_F.slice(0, 3), { id: "x", dependsOn: ["a"], on: { done: "d" } },
      ...D_ALSO_NEEDS_F.slice(3)], 20));
    const { results, live } = await drive(run, [...D_ALSO_NEEDS_F_ROUND, "x.done"]);
    // c is live and f is stale; the explicit route starts d anyway, with x's own packet and note.
    const xRoute = results.at(-1)!;
    expect(xRoute.nextStepIds).toEqual(["d"]);
    const d = queue.getById(live.get("d")!)!;
    expect(d.chainOfRecord).toEqual([xRoute.closurePriorPacketId]);
    expect(d.body).toContain("Prior step note: x result 7");
    expect(d.body).not.toContain("Prerequisite results");
    expect(d.body).not.toContain("c result 4");
    expect(d.body).not.toContain("f result 3");
  });

  it("keeps a caller's result_note evidence apart from the result a join receives", async () => {
    const run = await start(graph("caller-result-note", dAlsoNeedsFAndX("done"), 20));
    const { live } = await drive(run, [...D_ALSO_NEEDS_F_ROUND, "x.done"]);
    const freshF = live.get("f")!;
    // f closes with no result note of its own, but with caller evidence under the key result_note.
    await runtime.project({ instanceId: run.id, currentPacketId: freshF, actorSession: "owner@rig", exit: "handoff",
      closureEvidence: { result_note: "caller audit text" } });
    live.delete("f");
    const { result: cDone } = await drive(run, ["c.handoff"], live);
    expect(cDone.nextStepIds).toEqual(["d"]);
    const d = queue.getById(live.get("d")!)!;
    expect(d.body).toContain(`f: packet ${freshF}`);
    expect(d.body).not.toContain("caller audit text");
    expect(runtime.trailLog.listForInstanceInAppendOrder(run.id).find((entry) => entry.priorQitemId === freshF)
      ?.closureEvidence).toMatchObject({ result_note: "caller audit text" });
  });

  it("re-runs b, then c, then d when c's own completion no longer counts, and completes only at d's done", async () => {
    const run = await start(graph("closing-step-stale", [{ id: "s", dependsOn: [], on: { done: "a" } },
      { id: "a", dependsOn: ["s"], on: { done: "c" } }, { id: "b", dependsOn: ["s"] }, { id: "c", dependsOn: ["b"] },
      { id: "d", dependsOn: ["c"], on: { failed: "s" } }], 30));
    const { result, live } = await drive(run, ["s.handoff", "a.handoff", "b.handoff", "c.handoff", "d.failed", "s.done",
      "a.done", "c.handoff"]);
    // s ran again after b, so b is stale and c's new completion doesn't count: b runs again, not completion.
    expect(result.instance.status).toBe("active");
    expect(result.nextStepIds).toEqual(["b"]);
    const { results } = await drive(run, ["b.handoff", "c.handoff"], live);
    expect(results.map((step) => step.nextStepIds)).toEqual([["c"], ["d"]]);
    expect(results.map((step) => step.instance.status)).toEqual(["active", "active"]);
    expect((await project(run.id, live.get("d")!, "done")).instance.status).toBe("completed");
    expect(packetsOf(run.id, "b")).toHaveLength(2);
    expect(packetsOf(run.id, "c")).toHaveLength(3);
    expect(packetsOf(run.id, "d")).toHaveLength(2);
  });

  describe("owners for the re-run of a stale prerequisite", () => {
    beforeEach(() => {
      for (const [name, harness] of [["owner", "claude-code"], ["f-owner", "codex"], ["reviewer", "claude-code"]]) {
        db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES(?, 'rig', ?, ?)").run(name, name, harness);
        db.prepare("INSERT INTO sessions(id,node_id,session_name,status) VALUES(?, ?, ?, 'running')")
          .run(`session-${name}`, name, `${name}@rig`);
      }
    });
    // The first round with each of c's other successors closed, so they are ready again at c's second handoff.
    const roundWith = (cSuccessors: string[]) => [...D_ALSO_NEEDS_F_ROUND.slice(0, 4),
      ...cSuccessors.map((id) => `${id}.handoff`), ...D_ALSO_NEEDS_F_ROUND.slice(4)];
    const cHandoffWithOwner = async (cSuccessors: string[]) => {
      const run = await start(fWithItsOwner(cSuccessors));
      const { live } = await drive(run, roundWith(cSuccessors));
      const result = await runtime.project({ instanceId: run.id, currentPacketId: live.get("c")!,
        actorSession: "owner@rig", exit: "handoff", nextOwnerSession: "reviewer@rig" });
      const ownerOf = (stepId: string) => queue.getById(packetFor(result, stepId))?.destinationSession;
      return { run, result, ownerOf };
    };

    it("gives --next-owner to c's ready successor and the re-run of f to f's own owner", async () => {
      const { result, ownerOf } = await cHandoffWithOwner(["e"]);
      expect(result.nextStepIds).toEqual(["f", "e"]);
      expect(ownerOf("e")).toBe("reviewer@rig");
      expect(ownerOf("f")).toBe("f-owner@rig");
    });

    it("gives the re-run of f to f's own owner when f is the only packet c's handoff starts", async () => {
      const { result, ownerOf } = await cHandoffWithOwner([]);
      expect(result.nextStepIds).toEqual(["f"]);
      expect(ownerOf("f")).toBe("f-owner@rig");
    });

    it("still refuses --next-owner between two ready successors of c, naming only them", async () => {
      const run = await start(fWithItsOwner(["e1", "e2"]));
      const { live } = await drive(run, roundWith(["e1", "e2"]));
      const countBefore = db.prepare("SELECT COUNT(*) AS count FROM queue_items").get();
      await expect(runtime.project({ instanceId: run.id, currentPacketId: live.get("c")!, actorSession: "owner@rig",
        exit: "handoff", nextOwnerSession: "reviewer@rig" }))
        .rejects.toMatchObject({ code: "next_owner_ambiguous", details: { stepIds: ["e1", "e2"] } });
      expect(db.prepare("SELECT COUNT(*) AS count FROM queue_items").get()).toEqual(countBefore);
    });
  });

  it("still starts a step again when its own done exit routes back to it", async () => {
    const run = await start(graph("routes-to-itself", [{ id: "a", dependsOn: [] },
      { id: "s", dependsOn: ["a"], on: { done: "s" } }], 3));
    const { results, live } = await drive(run, ["a.handoff", "s.done"]);
    expect(results[1]!.nextStepIds).toEqual(["s"]);
    expect(live.get("s")).not.toBe(results[0]!.nextQitemIds[0]);
    expect(packetsOf(run.id, "s")).toHaveLength(2);
  });

  it("starts no second c when a second done route reaches c while it is live", async () => {
    const run = await start(graph("two-routes-into-c", [{ id: "a", dependsOn: [] },
      { id: "p", dependsOn: ["a"], on: { done: "c" } }, { id: "q", dependsOn: ["a"], on: { done: "c" } },
      { id: "c", dependsOn: ["p", "q"] }, { id: "d", dependsOn: ["c"] }]));
    const { results, live } = await drive(run, ["a.handoff", "p.done", "q.done", "c.handoff"]);
    expect(results.map((result) => result.nextStepIds)).toEqual([["p", "q"], ["c"], [], ["d"]]);
    expect((await project(run.id, live.get("d")!, "done")).instance.status).toBe("completed");
    expect(packetsOf(run.id, "c")).toHaveLength(1);
  });

  it("doesn't count the old run of the route's target while its new run is live", async () => {
    const run = await start(graph("routed-target-live", [{ id: "s", dependsOn: [] },
      { id: "a", dependsOn: ["s"], on: { done: "c" } }, { id: "b", dependsOn: ["a"] }, { id: "c", dependsOn: ["b"] },
      { id: "x", dependsOn: ["s"] }, { id: "d", dependsOn: ["c", "x"], on: { failed: "s" } }], 20));
    const { results } = await drive(run, ["s.handoff", "a.handoff", "b.handoff", "c.handoff", "x.handoff", "d.failed",
      "s.handoff", "a.done", "x.handoff", "c.handoff"]);
    const [xAgain, cAgain] = results.slice(-2);
    expect(xAgain!.nextStepIds).toEqual([]);
    expect(cAgain!.nextStepIds).toEqual(["d"]);
  });

  it("counts the re-run of a stale f against max_hops, and fails at the guard instead of completing", async () => {
    // c's second packet is hop 5, so the re-run of f would be hop 6.
    const run = await start(graph("d-also-needs-f-max-hops", D_ALSO_NEEDS_F, 5)
      .replace("  steps:", "  exception_routing: {orchestrator_role: owner}\n  steps:"));
    const { result } = await drive(run, [...D_ALSO_NEEDS_F_ROUND, "c.handoff"]);
    expect(result.closureReason).toBe("failed");
    expect(result.nextStepIds).toEqual([]);
    expect(result.instance.status).toBe("failed");
    expect(runtime.inspect(run.id).failures).toMatchObject([{ stepId: "c", status: "unresolved" }]);
    expect(packetsOf(run.id, "f")).toHaveLength(1);
  });

  // r starts a and s. u needs a; b needs a and u; c needs b; e needs a. a.done goes to b, a.handoff to e, c.done to a,
  // e.done to c and s.done to u. There is no d.
  const R_STARTS_A_AND_S: GraphStep[] = [{ id: "r", dependsOn: [] }, { id: "a", dependsOn: ["r"], on: { done: "b", handoff: "e" } },
    { id: "s", dependsOn: ["r"], on: { done: "u" } }, { id: "u", dependsOn: ["a"] }, { id: "b", dependsOn: ["a", "u"] },
    { id: "c", dependsOn: ["b"], on: { done: "a" } }, { id: "e", dependsOn: ["a"], on: { done: "c" } }];
  const R_STARTS_A_AND_S_ROUND = ["r.handoff", "a.done", "b.handoff", "c.done", "a.handoff", "e.done", "c.handoff"];

  it("runs u for the first time, then b and c again, when s takes its unmapped handoff and only a stale b needs u", async () => {
    const run = await start(graph("stale-b-needs-u", R_STARTS_A_AND_S, 30));
    const { live } = await drive(run, R_STARTS_A_AND_S_ROUND);
    // Only s is live, and u has not run: the run stays open while s can still take its mapped exit to u.
    expect([...live.keys()]).toEqual(["s"]);
    expect(packetsOf(run.id, "u")).toHaveLength(0);

    const { result: sHandoff } = await drive(run, ["s.handoff"], live);
    expect(sHandoff.nextStepIds).toEqual(["u"]);
    expect(sHandoff.instance.status).toBe("active");
    expect(sHandoff.emittedEventTypes).not.toContain("workflow.completed");
    const { results } = await drive(run, ["u.handoff", "b.handoff", "c.handoff"], live);
    expect(results.slice(0, 2).map((result) => result.nextStepIds)).toEqual([["b"], ["c"]]);
    expect(results.slice(0, 2).map((result) => result.instance.status)).toEqual(["active", "active"]);
    expect(results[2]!.nextStepIds).toEqual([]);
    expect(results[2]!.instance.status).toBe("completed");
    expect(live.size).toBe(0);
    expect(packetsOf(run.id, "u")).toHaveLength(1);
    expect(packetsOf(run.id, "b")).toHaveLength(2);
    expect(packetsOf(run.id, "c")).toHaveLength(3);
  });

  it("completes at x's handoff with no b, y or d when nothing is stale", async () => {
    // a.done goes straight to x, past b. b, y and d never ran, and no step that ran has a result that stopped counting.
    const run = await start(graph("no-stale-step", [{ id: "a", dependsOn: [], on: { done: "x" } }, { id: "b", dependsOn: ["a"] },
      { id: "y", dependsOn: ["b"] }, { id: "x", dependsOn: ["a"] }, { id: "d", dependsOn: ["x", "y"] }], 20));
    const { results, live } = await drive(run, ["a.done", "x.handoff"]);
    expect(results.map((result) => result.nextStepIds)).toEqual([["x"], []]);
    expect(results[1]!.instance.status).toBe("completed");
    expect(live.size).toBe(0);
    for (const step of ["b", "y", "d"]) expect(packetsOf(run.id, step), step).toHaveLength(0);
  });

  it("runs u, then b, c and d in order, after d fails back to a and only a stale b needs u", async () => {
    const run = await start(graph("stale-b-needs-u-then-d", [{ id: "a", dependsOn: [], on: { done: "b", handoff: "e" } },
      { id: "u", dependsOn: ["a"] }, { id: "b", dependsOn: ["a", "u"] }, { id: "e", dependsOn: ["a"], on: { done: "c" } },
      { id: "c", dependsOn: ["b"] }, { id: "d", dependsOn: ["c"], on: { failed: "a" } }], 30));
    const { results, live } = await drive(run, ["a.done", "b.handoff", "c.handoff", "d.failed", "a.handoff", "e.done", "c.handoff"]);
    // The last c.handoff leaves no live packet and no ready successor: u runs for the first time.
    expect(results.at(-1)!.nextStepIds).toEqual(["u"]);
    expect(results.at(-1)!.instance.status).toBe("active");

    const { results: tail } = await drive(run, ["u.handoff", "b.handoff", "c.handoff"], live);
    expect(tail.map((result) => result.nextStepIds)).toEqual([["b"], ["c"], ["d"]]);
    expect(tail.map((result) => result.instance.status)).toEqual(["active", "active", "active"]);
    const finished = await project(run.id, live.get("d")!, "done");
    expect(finished.instance.status).toBe("completed");
    expect(packetsOf(run.id, "u")).toHaveLength(1);
    expect(packetsOf(run.id, "b")).toHaveLength(2);
    expect(packetsOf(run.id, "c")).toHaveLength(3);
    // d ran twice: once before it failed back to a, and once after.
    expect(packetsOf(run.id, "d")).toHaveLength(2);
  });

  // r starts p and q. j needs p and q, and x needs q. j.done goes to r and q.done goes to x. With y, y needs x and j.
  // Every close has its own note ("<step> result <n>"), so each packet ID has exactly one note to pair with.
  it.each([
    { path: "completion scan", withY: false }, { path: "successor walk", withY: true },
  ])("gives the second j the current p and q packets and notes, reached by the $path", async ({ withY }) => {
    const steps: GraphStep[] = [{ id: "r", dependsOn: [] }, { id: "p", dependsOn: ["r"] },
      { id: "q", dependsOn: ["r"], on: { done: "x" } }, { id: "j", dependsOn: ["p", "q"], on: { done: "r" } },
      { id: "x", dependsOn: ["q"] }, ...(withY ? [{ id: "y", dependsOn: ["x", "j"] }] : [])];
    const run = await start(graph(`rerun-join-${withY ? "walk" : "scan"}`, steps, 30));
    const { results } = await drive(run, ["r.handoff", "p.handoff", "q.handoff", "x.handoff", "j.done",
      "r.handoff", "p.handoff", "q.done", "x.handoff"]);
    // The notes are r 1, p 2, q 3, x 4, j 5, r 6, p 7, q 8, x 9.
    expect(results.map((result) => result.nextStepIds)).toEqual([["p", "q"], [], ["j", "x"], [], ["r"], ["p", "q"], [],
      ["x"], ["j"]]);
    expect(results[8]!.instance.status).toBe("active");
    const [p1, q1] = [packetFor(results[0]!, "p"), packetFor(results[0]!, "q")];
    const [p2, q2, x2] = [packetFor(results[5]!, "p"), packetFor(results[5]!, "q"), packetFor(results[7]!, "x")];
    const firstJ = packetFor(results[2]!, "j");
    const secondJ = packetFor(results[8]!, "j");
    expect(packetsOf(run.id, "j")).toEqual([firstJ, secondJ]);
    expect(packetsOf(run.id, "y")).toHaveLength(0);

    // Positive control: the first j, released by q's handoff, lists p and q with their first packets and notes.
    const first = queue.getById(firstJ)!.body;
    expect(first).toContain(`p: packet ${p1}, note: p result 2`);
    expect(first).toContain(`q: packet ${q1}, note: q result 3`);

    // The second j follows x's handoff: its chain is x's packet and its prior note is x's note.
    const second = queue.getById(secondJ)!;
    expect(second.chainOfRecord).toEqual([x2]);
    expect(second.body).toContain("Prior step note: x result 9");
    // It lists each current prerequisite packet with its own note, and nothing from the first pass.
    expect(second.body, "the second j lists its prerequisite results").toContain("Prerequisite results");
    expect(second.body).toContain(`p: packet ${p2}, note: p result 7`);
    expect(second.body).toContain(`q: packet ${q2}, note: q result 8`);
    for (const old of [p1, q1, "p result 2", "q result 3"]) expect(second.body).not.toContain(old);
  });
});
