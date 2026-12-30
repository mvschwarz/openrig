import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { rigArchiveSchema } from "../src/db/migrations/042_rig_archive.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { workflowSpecsSchema } from "../src/db/migrations/033_workflow_specs.js";
import { workflowInstancesSchema } from "../src/db/migrations/034_workflow_instances.js";
import { workflowStepTrailsSchema } from "../src/db/migrations/035_workflow_step_trails.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { queueItemEvidenceRefRootsSchema } from "../src/db/migrations/196_queue_item_evidence_ref_roots.js";
import { queueItemEvidenceRefSchema } from "../src/db/migrations/048_queue_item_evidence_ref.js";
import { workflowInstanceVersionSchema } from "../src/db/migrations/049_workflow_instance_version.js";
import { workflowSpecJsonSchema } from "../src/db/migrations/050_workflow_spec_json.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WorkflowRuntime } from "../src/domain/workflow-runtime.js";
import { WorkflowProjectorError } from "../src/domain/workflow-projector.js";
import { workflowRoutes } from "../src/routes/workflow.js";

/**
 * OPR.0.4.6.WF3 FR-4 — `route` contract pins. THE ZOMBIE REVOCATION
 * TEST IS FIRST (the adjudication's load-bearing fact: if it fails,
 * nothing else matters).
 */

const SPEC = `workflow:
  id: route-fixture
  version: 1
  entry:
    role: producer
  roles:
    producer:
      preferred_targets:
        - producer@rig
    reviewer:
      preferred_targets:
        - reviewer@rig
  steps:
    - id: produce
      actor_role: producer
      allowed_exits:
        - handoff
        - waiting
        - failed
      next_hop:
        suggested_roles:
          - reviewer
    - id: review
      actor_role: reviewer
      allowed_exits:
        - done
        - failed
  invariants:
    allowed_exits:
      - handoff
      - waiting
      - done
      - failed
`;

// OPR.0.5.1 slice-51-06 D2 bounded correction — a handler-role-gated step (metadata rides the
// packet) whose exit=waiting parks it on a NON-HUMAN blocker ("external-gate"). Routing that packet
// must NOT trip D2's non-park metadata reject (route re-supplies redundant summary/evidence).
const SPEC_GATED = `workflow:
  id: route-repark-fixture
  version: 1
  entry:
    role: producer
  roles:
    producer:
      preferred_targets:
        - producer@rig
    handler:
      preferred_targets:
        - handler@rig
  steps:
    - id: produce
      actor_role: producer
      allowed_exits:
        - handoff
        - failed
      next_hop:
        suggested_roles:
          - handler
    - id: review
      actor_role: handler
      gate:
        target: handler
        summary: needs handler sign-off
        evidence_ref: proof/review.md
      allowed_exits:
        - waiting
        - done
        - failed
  invariants:
    allowed_exits:
      - handoff
      - waiting
      - done
      - failed
`;

function buildApp(opts: { eventBus: EventBus; runtime: WorkflowRuntime }): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("eventBus" as never, opts.eventBus);
    c.set("workflowRuntime" as never, opts.runtime);
    await next();
  });
  app.route("/api/workflow", workflowRoutes());
  return app;
}

describe("workflow route (WF3 FR-4 — close+recreate+rebind)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let runtime: WorkflowRuntime;
  let queueRepo: QueueRepository;
  let app: Hono;
  let tmp: string;
  let specPath: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      outboxEntriesSchema,
      coreSchema, bindingsSessionsSchema, rigArchiveSchema, eventsSchema,
      queueItemsSchema, queueTransitionsSchema,
      queueItemSummarySchema, queueItemEvidenceRefSchema, queueItemEvidenceRefRootsSchema,
      workflowSpecsSchema, workflowInstancesSchema, workflowStepTrailsSchema,
      workflowInstanceVersionSchema, workflowSpecJsonSchema,
    ]);
    bus = new EventBus(db);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
    // P34: the W1 seam is fail-closed (MF2) — a nudge-intended terminal
    // close needs a SAME-DB intent store to make its wake durable.
    queueRepo.attachOutbox(new OutboxHandler(db));
    runtime = new WorkflowRuntime({ exceptionDial: { hostDefault: () => null, humanFallbackSeat: "human@host" }, db, eventBus: bus, queueRepo });
    app = buildApp({ eventBus: bus, runtime });
    tmp = mkdtempSync(join(tmpdir(), "wf-route-"));
    specPath = join(tmp, "spec.yaml");
    writeFileSync(specPath, SPEC);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    db.close();
  });

  async function instantiate() {
    const r = await runtime.instantiate({
      specPath,
      rootObjective: "route pins",
      createdBySession: "orch@rig",
    });
    return { instanceId: r.instance.instanceId, entryPacket: r.entryQitemId };
  }

  it("THE ZOMBIE REVOCATION PROOF: old owner's stale project → structured packet_not_on_frontier 409; new owner succeeds", async () => {
    const { instanceId, entryPacket } = await instantiate();
    const routed = await runtime.route({
      instanceId,
      toSession: "producer2@rig",
      actorSession: "orch@rig",
      reason: "owner seat dead",
    });

    // The zombie (old owner, waking post-compaction) tries to advance
    // its stale packet — the shipped replay guard rejects STRUCTURALLY.
    const zombie = await app.request(`/api/workflow/project`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        instanceId,
        currentPacketId: entryPacket,
        exit: "handoff",
        actorSession: "producer@rig",
      }),
    });
    expect(zombie.status).toBe(409);
    const zbody = await zombie.json() as { error: string };
    expect(zbody.error).toBe("packet_not_on_frontier");

    // The NEW owner advances the SAME step successfully.
    const advanced = await runtime.project({
      instanceId,
      currentPacketId: routed.newPacketId,
      exit: "handoff",
      actorSession: "producer2@rig",
    });
    expect(advanced.nextStepId).toBe("review");
  });

  it("the observable contract: owner changed, step UNCHANGED, honest handoff closure (no forged completion), provenance durable, version bumped, hop count NOT bumped", async () => {
    const { instanceId, entryPacket } = await instantiate();
    const before = runtime.instanceStore.getByIdOrThrow(instanceId);
    const routed = await runtime.route({
      instanceId,
      toSession: "producer2@rig",
      actorSession: "orch@rig",
      reason: "rebalance",
    });
    const after = runtime.instanceStore.getByIdOrThrow(instanceId);

    // (1) owner is the target (queue row read directly — queueRepo is
    // runtime-private by design)
    const qrow = (id: string) =>
      db.prepare(`SELECT destination_session, state, closure_reason, closure_target, blocked_on, chain_of_record FROM queue_items WHERE qitem_id = ?`).get(id) as Record<string, string | null> | undefined;
    const newPacket = qrow(routed.newPacketId);
    expect(newPacket?.destination_session).toBe("producer2@rig");
    // (2) step identity unchanged
    expect(after.currentStepId).toBe(before.currentStepId);
    expect(after.currentStepId).toBe("produce");
    // (4) the old packet closed as handed_off_to — NEVER done/no-follow-on
    const oldPacket = qrow(entryPacket);
    expect(oldPacket?.state).toBe("handed-off");
    expect(oldPacket?.closure_reason).toBe("handed_off_to");
    expect(oldPacket?.closure_target).toBe("producer2@rig");
    // (3) provenance queryable: actor + reason + old→new in the transition
    const transition = db
      .prepare(`SELECT transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1`)
      .get(entryPacket) as { transition_note?: string } | undefined;
    expect(transition?.transition_note).toContain("orch@rig");
    expect(transition?.transition_note).toContain("producer@rig");
    expect(transition?.transition_note).toContain("producer2@rig");
    expect(transition?.transition_note).toContain("rebalance");
    // (5) frontier non-dangling
    expect(after.currentFrontier).toEqual([routed.newPacketId]);
    // (7) version guard exercised (bump); route is NOT an advance (no hop bump)
    expect(after.version).toBe(before.version + 1);
    expect(after.hopCount).toBe(before.hopCount);
    // chainOfRecord threads the lineage
    expect(String(newPacket?.chain_of_record ?? "")).toContain(entryPacket);
  });

  it.each([[[]], [["proof"]]])("route preserves the copied evidence authority %j", async (roots) => {
    const { instanceId, entryPacket } = await instantiate();
    db.prepare("UPDATE queue_items SET evidence_ref = ?, evidence_ref_roots = ? WHERE qitem_id = ?")
      .run("/fixture/chart.png", JSON.stringify(roots), entryPacket);
    const routed = await runtime.route({ instanceId, toSession: "producer2@rig", actorSession: "orch@rig" });
    expect(db.prepare("SELECT evidence_ref, evidence_ref_roots FROM queue_items WHERE qitem_id = ?").get(routed.newPacketId))
      .toEqual({ evidence_ref: "/fixture/chart.png", evidence_ref_roots: JSON.stringify(roots) });
  });

  it("(6) routing_table_changed emits with the ADDITIVE re-route detail", async () => {
    const { instanceId, entryPacket } = await instantiate();
    const seen: Array<Record<string, unknown>> = [];
    bus.subscribe((e) => {
      if ((e as { type?: string }).type === "workflow.routing_table_changed") seen.push(e as never);
    });
    await runtime.route({ instanceId, toSession: "producer2@rig", actorSession: "orch@rig" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      cause: "workflow_route",
      instanceId,
      stepId: "produce",
      from: "producer@rig",
      to: "producer2@rig",
    });
    void entryPacket;
  });

  it("rejection matrix: completed instance → instance_not_active; empty-frontier handled; HTTP mapping 409/400", async () => {
    const { instanceId, entryPacket } = await instantiate();
    await runtime.project({ instanceId, currentPacketId: entryPacket, exit: "failed", actorSession: "producer@rig" });
    await expect(
      runtime.route({ instanceId, toSession: "x@rig", actorSession: "orch@rig" }),
    ).rejects.toMatchObject({ code: "instance_not_active" });

    // HTTP surface: 409 for the terminal instance; 400 for missing fields.
    const res409 = await app.request(`/api/workflow/${instanceId}/route`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ toSession: "x@rig", actorSession: "orch@rig" }),
    });
    expect(res409.status).toBe(409);
    const res400 = await app.request(`/api/workflow/${instanceId}/route`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res400.status).toBe(400);
  });

  it("a waiting instance routes with its park PRESERVED (owner changes, recorded state does not)", async () => {
    const { instanceId, entryPacket } = await instantiate();
    await runtime.project({
      instanceId,
      currentPacketId: entryPacket,
      exit: "waiting",
      actorSession: "producer@rig",
      blockedOn: "founder-gate",
    });
    const routed = await runtime.route({ instanceId, toSession: "producer2@rig", actorSession: "orch@rig" });
    const successor = db.prepare(`SELECT state, blocked_on FROM queue_items WHERE qitem_id = ?`).get(routed.newPacketId) as Record<string, string | null> | undefined;
    expect(successor?.state).toBe("blocked");
    expect(successor?.blocked_on).toBe("founder-gate");
    const inst = runtime.instanceStore.getByIdOrThrow(instanceId);
    expect(inst.status).toBe("waiting");
    expect(inst.currentStepId).toBe("produce");
  });

  it("an alert-worthy step routed to a person stays alert-worthy; routed to an agent it doesn't carry the tag", async () => {
    const tagsOf = (id: string) => JSON.parse((db.prepare("SELECT tags FROM queue_items WHERE qitem_id = ?").get(id) as { tags: string }).tags) as string[];
    // A failed step's approval, as the projector makes it: alert-worthy, with the summary and evidence a person reads.
    const markAlertWorthy = (id: string) => db.prepare("UPDATE queue_items SET tags = ?, summary = ?, evidence_ref = ? WHERE qitem_id = ?")
      .run(JSON.stringify([...tagsOf(id), "human-alert"]), "Approve the failed step's retry", "/proof/failed-step.md", id);
    const { instanceId, entryPacket } = await instantiate();
    markAlertWorthy(entryPacket);
    const toPerson = await runtime.route({ instanceId, toSession: "human-founder@kernel", actorSession: "orch@rig" });
    expect(tagsOf(toPerson.newPacketId)).toContain("human-alert");
    const toAgent = await runtime.route({ instanceId, toSession: "producer2@rig", actorSession: "orch@rig" });
    expect(tagsOf(toAgent.newPacketId)).not.toContain("human-alert");
  });

  it("concurrency: the version guard serializes — a stale-versioned frontier write after route conflicts", async () => {
    const { instanceId } = await instantiate();
    const stale = runtime.instanceStore.getByIdOrThrow(instanceId);
    await runtime.route({ instanceId, toSession: "producer2@rig", actorSession: "orch@rig" });
    // A writer holding the PRE-route version loses (the WF-1 guard —
    // same mechanism the projector rides; true same-instant commits are
    // impossible under better-sqlite3's synchronous single-writer, so
    // the stale-read simulation is the faithful race, arch-blessed).
    expect(() =>
      runtime.instanceStore.updateFrontier(instanceId, ["qitem-fake"], "active", {
        expectedVersion: stale.version,
      }),
    ).toThrowError(/instance_version_conflict|version/);
  });

  it("HUMAN-GATED park routes with summary/evidence_ref PRESERVED — never human_route_fields_required (rev1-r2 BLOCKING fold)", async () => {
    // The waiting-on-human class is the one route most exists for: a
    // human-parked packet whose ROLE OWNER seat died. The successor
    // must keep the park AND its human-route fields, or the shipped
    // validateHumanPark rejects the repark and the instance is
    // un-routable exactly when it matters.
    const gatedSpecPath = join(tmp, "gated.yaml");
    writeFileSync(gatedSpecPath, `workflow:
  id: route-gated-human
  version: 1
  entry:
    role: producer
  roles:
    producer:
      preferred_targets:
        - producer@rig
  steps:
    - id: produce
      actor_role: producer
      allowed_exits:
        - done
        - failed
      gate:
        target: human@kernel
        summary: "Sign off the walk"
        evidence_ref: proof/PROOF.md
  invariants:
    allowed_exits:
      - done
      - failed
`);
    const r = await runtime.instantiate({
      specPath: gatedSpecPath,
      rootObjective: "human-park route",
      createdBySession: "orch@rig",
    });
    const iid = r.instance.instanceId;
    // Entry parked on the human seat WITH the required fields.
    const qrow = (id: string) =>
      db.prepare(`SELECT destination_session, state, blocked_on, summary, evidence_ref FROM queue_items WHERE qitem_id = ?`).get(id) as Record<string, string | null>;
    const parked = qrow(r.entryQitemId);
    expect(parked.state).toBe("blocked");
    expect(parked.blocked_on).toBe("human@kernel");
    expect(parked.summary).toBe("Sign off the walk");

    // Route the parked step to a new role-owner seat: must SUCCEED.
    const routed = await runtime.route({
      instanceId: iid,
      toSession: "producer2@rig",
      actorSession: "orch@rig",
      reason: "role owner seat dead",
    });
    const successor = qrow(routed.newPacketId);
    expect(successor.destination_session).toBe("producer2@rig");
    expect(successor.state).toBe("blocked");
    expect(successor.blocked_on).toBe("human@kernel");
    // THE FIX: the human-route fields survive the re-route.
    expect(successor.summary).toBe("Sign off the walk");
    expect(successor.evidence_ref).toBe("proof/PROOF.md");
    // Step identity + instance state preserved.
    const inst = runtime.instanceStore.getByIdOrThrow(iid);
    expect(inst.currentStepId).toBe("produce");
    expect(inst.currentFrontier).toEqual([routed.newPacketId]);
    // OPR.0.4.6.WF5 (rev1-r2 B1): the class-(c) exception identity
    // CARRIES to the routed successor — the live frontier item stays
    // queryable, and the occurrence stays the ORIGINAL gate packet id
    // (route changes the owner, never the episode).
    const successorTags = String(
      (db.prepare(`SELECT tags FROM queue_items WHERE qitem_id = ?`).get(routed.newPacketId) as { tags: string }).tags,
    );
    expect(successorTags).toContain("workflow-exception");
    expect(successorTags).toContain("exception:human_gate_trip");
    expect(successorTags).toContain("step:produce");
    expect(successorTags).toContain(`occurrence:${r.entryQitemId}`);
    expect(successorTags).toContain("re-route");
  });

  it("PIN-VIOLATING TARGET rejected 409 harness_pin_unsatisfied; a matching-harness target routes fine (guard prepass finding 3)", async () => {
    // Seed managed nodes so nodeRuntimeOf resolves runtimes (the WF-2
    // seedSeat pattern).
    const seedSeat = (sessionName: string, runtimeName: string, nodeId: string): void => {
      db.prepare(`INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, 'r-1', ?, ?)`)
        .run(nodeId, sessionName.split("@")[0], runtimeName);
      db.prepare(`INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')`)
        .run(`s-${nodeId}`, nodeId, sessionName);
    };
    seedSeat("codex-seat@rig", "codex", "n-codex");
    seedSeat("codex-seat2@rig", "codex", "n-codex2");
    seedSeat("claude-seat@rig", "claude-code", "n-claude");
    const pinnedSpecPath = join(tmp, "pinned.yaml");
    writeFileSync(pinnedSpecPath, `workflow:
  id: route-pinned
  version: 1
  entry:
    role: builder
  roles:
    builder:
      preferred_targets:
        - codex-seat@rig
  steps:
    - id: build
      actor_role: builder
      allowed_exits:
        - done
        - failed
      harness: codex
  invariants:
    allowed_exits:
      - done
      - failed
`);
    const r = await runtime.instantiate({
      specPath: pinnedSpecPath,
      rootObjective: "pin pins",
      createdBySession: "orch@rig",
    });
    const iid = r.instance.instanceId;

    // Wrong harness at the HTTP surface: structured 409, nothing mutated.
    const res = await app.request(`/api/workflow/${iid}/route`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ toSession: "claude-seat@rig", actorSession: "orch@rig" }),
    });
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string };
    expect(body.error).toBe("harness_pin_unsatisfied");
    const untouched = runtime.instanceStore.getByIdOrThrow(iid);
    expect(untouched.currentFrontier).toEqual([r.entryQitemId]);

    // Matching harness routes fine.
    const routed = await runtime.route({ instanceId: iid, toSession: "codex-seat2@rig", actorSession: "orch@rig" });
    expect(routed.toSession).toBe("codex-seat2@rig");
  });

  it("route on an unknown instance throws instance_not_found (404 at the route layer)", async () => {
    await expect(
      runtime.route({ instanceId: "nope", toSession: "x@rig", actorSession: "orch@rig" }),
    ).rejects.toSatisfy((e: unknown) => {
      // instanceStore.getByIdOrThrow throws its own store error class;
      // the HTTP mapper turns it into 404 — pinned at the HTTP level:
      return e instanceof Error;
    });
    const res = await app.request(`/api/workflow/nope/route`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ toSession: "x@rig", actorSession: "orch@rig" }),
    });
    expect(res.status).toBe(404);
    void WorkflowProjectorError;
  });

  // OPR.0.5.1 slice-51-06 D2 bounded correction (terminal NOT-CLEAR regression). RED before the
  // fix: routing a handler-gated metadata packet that is projected WAITING on a non-human blocker
  // tripped D2 (the repark redundantly re-supplied summary/evidence) -> the route txn rolled back
  // and POST /:id/route surfaced HTTP 500 summary_evidence_not_persistable. GREEN after: route
  // commits, the successor retains the metadata (from create-side carry) on the exact non-human
  // blocker, and the frontier rebinds with no orphan.
  it("D2×route: a handler-gated metadata packet WAITING on a non-human blocker routes cleanly (no 500, metadata retained, frontier rebound)", async () => {
    const gatedPath = join(tmp, "gated.yaml");
    writeFileSync(gatedPath, SPEC_GATED);
    const inst = await runtime.instantiate({ specPath: gatedPath, rootObjective: "repark", createdBySession: "orch@rig" });
    const instanceId = inst.instance.instanceId;
    const frontier = (): string[] => runtime.instanceStore.getByIdOrThrow(instanceId).currentFrontier;

    // produce -> review (handler-gated: summary/evidence ride the review packet, dest handler@rig)
    await runtime.project({ instanceId, currentPacketId: inst.entryQitemId, exit: "handoff", actorSession: "producer@rig" });
    const reviewPacket = frontier()[0]!;
    // review projected WAITING -> blocked on the NON-HUMAN "external-gate", metadata retained
    await runtime.project({ instanceId, currentPacketId: reviewPacket, exit: "waiting", actorSession: "handler@rig" });
    const waited = queueRepo.getByIdOrThrow(reviewPacket);
    expect(waited.state).toBe("blocked");
    expect(waited.blockedOn).toBe("external-gate");
    expect(waited.summary).toBe("needs handler sign-off");
    expect(waited.evidenceRef).toBe("proof/review.md");
    const before = runtime.instanceStore.getByIdOrThrow(instanceId);
    expect(before.currentStepId).toBe("review");
    expect(before.status).toBe("waiting");

    // REAL POST /api/workflow/:instance_id/route (pre-fix: 500 summary_evidence_not_persistable)
    const res = await app.request(`/api/workflow/${instanceId}/route`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ toSession: "handler2@rig", actorSession: "orch@rig", reason: "rebalance" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { newPacketId: string };

    // successor is the SOLE frontier; the workflow stays waiting on the SAME step (route ≠ advance)
    const after = runtime.instanceStore.getByIdOrThrow(instanceId);
    expect(after.currentFrontier).toEqual([body.newPacketId]);
    expect(after.currentStepId).toBe("review");
    expect(after.currentStepId).toBe(before.currentStepId);
    expect(after.status).toBe("waiting");
    // successor: owner=handler2@rig, still blocked on the EXACT non-human blocker, metadata RETAINED
    const successor = queueRepo.getByIdOrThrow(body.newPacketId);
    expect(successor.destinationSession).toBe("handler2@rig");
    expect(successor.state).toBe("blocked");
    expect(successor.blockedOn).toBe("external-gate");
    expect(successor.summary).toBe("needs handler sign-off");
    expect(successor.evidenceRef).toBe("proof/review.md");
    // the OLD blocked packet is closed HONESTLY: handed-off with the EXACT closure target (no orphan)
    const old = queueRepo.getByIdOrThrow(reviewPacket);
    expect(old.state).toBe("handed-off");
    expect(old.closureReason).toBe("handed_off_to");
    expect(old.closureTarget).toBe("handler2@rig");
    expect(old.handedOffTo).toBe("handler2@rig");
    expect(after.currentFrontier).not.toContain(reviewPacket);
  });

  // A review packet on the frontier was handed off with an ordinary queue handoff, which doesn't move the workflow, and
  // its successor then finished. Routing the step to that same handoff target adopts the successor: no queue row is
  // closed again or created, and the verdict on the successor stays as recorded.
  describe("a frontier packet an ordinary queue handoff already closed", () => {
    async function handedOffReview(finished = true) {
      const { instanceId, entryPacket } = await instantiate();
      const projected = await runtime.project({ instanceId, currentPacketId: entryPacket, exit: "handoff", actorSession: "producer@rig" });
      const reviewPacket = projected.nextQitemId!;
      const { created } = await queueRepo.handoff({ qitemId: reviewPacket, fromSession: "reviewer@rig", toSession: "reviewer2@rig" });
      if (finished) queueRepo.update({ qitemId: created.qitemId, actorSession: "reviewer2@rig", state: "done", closureReason: "no-follow-on",
        transitionNote: "CHANGES REQUESTED" });
      return { instanceId, reviewPacket, successor: created.qitemId };
    }
    const queueSnapshot = () => ({
      rows: db.prepare("SELECT qitem_id, state, closure_reason, closure_target, handed_off_to FROM queue_items ORDER BY qitem_id").all(),
      transitions: (db.prepare("SELECT COUNT(*) AS n FROM queue_transitions").get() as { n: number }).n,
    });

    it("adopts the queue's successor onto the frontier without writing a queue row, and again with no writes", async () => {
      const { instanceId, reviewPacket, successor } = await handedOffReview();
      const before = runtime.instanceStore.getByIdOrThrow(instanceId);
      const queueBefore = queueSnapshot();

      const routed = await runtime.route({ instanceId, packetId: reviewPacket, toSession: "reviewer2@rig", actorSession: "orch@rig" });

      expect(routed).toMatchObject({ stepId: "review", closedPacketId: reviewPacket, newPacketId: successor,
        fromSession: "reviewer@rig", toSession: "reviewer2@rig", adoptedHandoff: { successorState: "done" } });
      const after = runtime.instanceStore.getByIdOrThrow(instanceId);
      expect(after.currentFrontier).toEqual([successor]);
      expect(after.currentStepId).toBe("review");
      expect(after.version).toBe(before.version + 1);
      expect(queueSnapshot()).toEqual(queueBefore);
      expect(queueRepo.getByIdOrThrow(successor).state).toBe("done");

      // The same route again reports the adoption and writes nothing.
      const events = (db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
      expect(await runtime.route({ instanceId, packetId: reviewPacket, toSession: "reviewer2@rig", actorSession: "orch@rig" }))
        .toEqual(routed);
      expect(runtime.instanceStore.getByIdOrThrow(instanceId).version).toBe(after.version);
      expect((db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(events);
      expect(queueSnapshot()).toEqual(queueBefore);
    });

    // Without --packet the first route selects the closed packet and adopts its successor; the same command again selects
    // that successor, and is the same adoption: reported with no writes, whether the successor is finished or still live.
    it.each([true, false])("absorbs the same adoption retried without --packet (successor finished: %s)", async (finished) => {
      const { instanceId, reviewPacket, successor } = await handedOffReview(finished);
      const routed = await runtime.route({ instanceId, toSession: "reviewer2@rig", actorSession: "orch@rig", reason: "adopt the handoff" });
      expect(routed).toMatchObject({ closedPacketId: reviewPacket, newPacketId: successor, adoptedHandoff: { successorState: finished ? "done" : "pending" } });
      const version = runtime.instanceStore.getByIdOrThrow(instanceId).version;
      const queueBefore = queueSnapshot();
      const events = (db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;

      expect(await runtime.route({ instanceId, toSession: "reviewer2@rig", actorSession: "orch@rig", reason: "adopt the handoff" })).toEqual(routed);

      expect(runtime.instanceStore.getByIdOrThrow(instanceId)).toMatchObject({ version, currentFrontier: [successor] });
      expect((db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(events);
      expect(queueSnapshot()).toEqual(queueBefore);
    });

    // The adopted successor is itself handed off again to the same target: the next route without --packet selects it,
    // and its own successor is the one to adopt, not the earlier adoption replayed.
    it("adopts a second queue handoff to the same target after the first, without --packet, and absorbs that retry", async () => {
      const { instanceId, reviewPacket, successor } = await handedOffReview(false);
      await runtime.route({ instanceId, toSession: "reviewer2@rig", actorSession: "orch@rig" });
      const { created: next } = await queueRepo.handoff({ qitemId: successor, fromSession: "reviewer2@rig", toSession: "reviewer2@rig" });
      expect(next.qitemId).not.toBe(reviewPacket);

      const routed = await runtime.route({ instanceId, toSession: "reviewer2@rig", actorSession: "orch@rig" });

      expect(routed).toMatchObject({ closedPacketId: successor, newPacketId: next.qitemId, adoptedHandoff: { successorState: "pending" } });
      expect(runtime.instanceStore.getByIdOrThrow(instanceId).currentFrontier).toEqual([next.qitemId]);
      const version = runtime.instanceStore.getByIdOrThrow(instanceId).version;
      const queueBefore = queueSnapshot();
      expect(await runtime.route({ instanceId, toSession: "reviewer2@rig", actorSession: "orch@rig" })).toEqual(routed);
      expect(runtime.instanceStore.getByIdOrThrow(instanceId)).toMatchObject({ version, currentFrontier: [next.qitemId] });
      expect(queueSnapshot()).toEqual(queueBefore);
    });

    // No queue transition records an adoption, so its event says who adopted, why, and which packet it replaced.
    it("records the actor, reason and replaced packet in the adoption event", async () => {
      const { instanceId, reviewPacket, successor } = await handedOffReview();
      await runtime.route({ instanceId, packetId: reviewPacket, toSession: "reviewer2@rig", actorSession: "orch@rig", reason: "adopt the handoff" });
      const row = db.prepare("SELECT payload FROM events WHERE type = 'workflow.routing_table_changed' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
      expect(JSON.parse(row.payload)).toMatchObject({ cause: "workflow_route_adopted_handoff", instanceId, actorSession: "orch@rig",
        reason: "adopt the handoff", oldPacketId: reviewPacket, newPacketId: successor });
    });

    it("refuses another target by name, with nothing written but the owner's notice of the refusal", async () => {
      const { instanceId, reviewPacket } = await handedOffReview();
      const before = runtime.instanceStore.getByIdOrThrow(instanceId);
      const isNotice = (row: unknown) => String((row as { qitem_id: string }).qitem_id).startsWith("qitem-workflow-refusal-");
      const queueBefore = queueSnapshot();
      const res = await app.request(`/api/workflow/${instanceId}/route`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ packetId: reviewPacket, toSession: "reviewer3@rig", actorSession: "orch@rig" }),
      });
      expect(res.status).toBe(409);
      const body = await res.json() as { ownerNotice?: { state: string; qitemId?: string } };
      expect(body).toMatchObject({ error: "packet_already_closed", state: "handed-off", closureTarget: "reviewer2@rig" });
      expect(runtime.instanceStore.getByIdOrThrow(instanceId)).toEqual(before);
      // The instance looks live with a frontier packet the queue already closed, so its owner is told (see
      // workflow-refusal-notice.test.ts); the instance's own packets, and their history, are untouched.
      const after = queueSnapshot();
      expect(after.rows.filter((row) => !isNotice(row))).toEqual(queueBefore.rows);
      expect(after.rows.filter(isNotice).map((row) => (row as { qitem_id: string }).qitem_id))
        .toEqual(body.ownerNotice?.state === "created" ? [body.ownerNotice.qitemId] : []);
    });

    // `rig workflow abort` cancels the frontier packets; one an ordinary queue handoff already closed has nothing left to
    // cancel, and canceling it would reopen a terminal row (terminal_reopen_requires_ack), leaving the instance waiting.
    it("abort ends the instance without writing the handed-off packet's queue row again", async () => {
      const { instanceId, reviewPacket, successor } = await handedOffReview();
      const queueBefore = queueSnapshot();

      const aborted = await runtime.abort({ instanceId, reason: "work moved elsewhere", actorSession: "orch@rig" });

      expect(aborted).toMatchObject({ status: "aborted", closedPacketIds: [], alreadyClosedPacketIds: [reviewPacket] });
      const after = runtime.instanceStore.getByIdOrThrow(instanceId);
      expect(after.status).toBe("aborted");
      expect(after.currentFrontier).toEqual([]);
      expect(queueSnapshot()).toEqual(queueBefore);
      expect(queueRepo.getByIdOrThrow(reviewPacket).state).toBe("handed-off");
      expect(queueRepo.getByIdOrThrow(successor).state).toBe("done");
      // A successor the queue already closed is named, with no command that would hit the same terminal refusal.
      expect(aborted.advisories).toHaveLength(1);
      expect(aborted.advisories![0]).toContain(successor);
      expect(aborted.advisories![0]).not.toContain("rig queue update");
    });

    it("abort leaves a live handoff successor as the queue left it and names it with the way to stop it", async () => {
      const { instanceId, reviewPacket, successor } = await handedOffReview(false);

      const res = await app.request(`/api/workflow/${instanceId}/abort`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "work moved elsewhere", actorSession: "orch@rig" }),
      });

      expect(res.status).toBe(200);
      const body = await res.json() as { status: string; alreadyClosedPacketIds: string[]; advisories: string[] };
      expect(body).toMatchObject({ status: "aborted", alreadyClosedPacketIds: [reviewPacket] });
      expect(body.advisories).toHaveLength(1);
      expect(body.advisories[0]).toContain(successor);
      expect(body.advisories[0]).toContain(`rig queue update ${successor} --state canceled`);
      expect(runtime.instanceStore.getByIdOrThrow(instanceId).status).toBe("aborted");
      expect(queueRepo.getByIdOrThrow(successor).state).toBe("pending");
    });

    // `rig queue handoff-and-complete` closes the frontier packet `done` with a live successor, outside the frontier guard.
    // Route refuses that packet, so before this the abort was the only verb left, and it refused too.
    it("abort ends the instance when handoff-and-complete closed the frontier packet done, naming the live successor", async () => {
      const { instanceId, entryPacket } = await instantiate();
      const projected = await runtime.project({ instanceId, currentPacketId: entryPacket, exit: "handoff", actorSession: "producer@rig" });
      const reviewPacket = projected.nextQitemId!;
      const { created } = await queueRepo.handoffAndComplete({ qitemId: reviewPacket, fromSession: "reviewer@rig", toSession: "reviewer2@rig" });
      expect(queueRepo.getByIdOrThrow(reviewPacket).state).toBe("done");
      await expect(runtime.route({ instanceId, packetId: reviewPacket, toSession: "reviewer2@rig", actorSession: "orch@rig" }))
        .rejects.toMatchObject({ code: "packet_already_closed" });

      const aborted = await runtime.abort({ instanceId, reason: "work moved elsewhere", actorSession: "orch@rig" });

      expect(aborted).toMatchObject({ status: "aborted", closedPacketIds: [], alreadyClosedPacketIds: [reviewPacket] });
      expect(aborted.advisories).toHaveLength(1);
      expect(aborted.advisories![0]).toContain(`rig queue update ${created.qitemId} --state canceled`);
      expect(aborted.advisories![0]).toContain("reviewer2@rig");
      expect(runtime.instanceStore.getByIdOrThrow(instanceId).status).toBe("aborted");
      expect(queueRepo.getByIdOrThrow(reviewPacket).state).toBe("done");
      expect(queueRepo.getByIdOrThrow(created.qitemId).state).toBe("pending");
    });
  });
});
