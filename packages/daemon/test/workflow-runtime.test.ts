// OPR.0.4.6.WF1 FR-1: the KEEP-fence regression pins + the facade test.
//
// These are CHARACTERIZATION pins on the shipped transactional-scribe
// contract (WF-1 PRD §4 FR-1). They must FAIL if any kept guarantee
// silently regresses:
//   (a) atomicity  — a failure injected mid-transaction leaves ZERO
//       partial state (no closed packet without its next qitem, ever);
//   (b) determinism — identical (spec, instance) inputs yield the
//       identical routing decision (step, owner, closure shape) on
//       every replay;
//   (c) terminal-exit replay — a re-projected handed-off/done/failed
//       packet is rejected with the structured frontier error;
//   (d) the WorkflowRuntime facade itself is exercised end-to-end
//       (validate / instantiate / project / continue) — untested
//       before this slice.
//
// The TRUE process-kill leg (SIGKILL mid-projection + restart) is the
// VM proof `fr1-midtxn-process-kill` (ACK Rev-2); the throw-injection
// tests here are the unit-level pins, not a replacement for it.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WorkflowRuntime } from "../src/domain/workflow-runtime.js";
import { WorkflowProjectorError } from "../src/domain/workflow-projector.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { Hono } from "hono";
import { workflowRoutes } from "../src/routes/workflow.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SPEC = `workflow:
  id: fr1-three-step
  version: 1
  objective: FR-1 KEEP-fence pin fixture
  entry:
    role: producer
  roles:
    producer:
      preferred_targets:
        - producer@rig
    reviewer:
      preferred_targets:
        - reviewer@rig
    finalizer:
      preferred_targets:
        - finalizer@rig
  steps:
    - id: produce
      actor_role: producer
      allowed_exits:
        - handoff
        - waiting
        - done
        - failed
    - id: review
      actor_role: reviewer
      allowed_exits:
        - handoff
    - id: finalize
      actor_role: finalizer
      allowed_exits:
        - done
  invariants:
    allowed_exits:
      - handoff
      - waiting
      - done
      - failed
`;


function buildRuntime(db: Database.Database) {
  migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(db);
  db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
  const queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
  // P34: the W1 seam is fail-closed (MF2) — a nudge-intended terminal
  // close needs a SAME-DB intent store to make its wake durable.
  queueRepo.attachOutbox(new OutboxHandler(db));
  const runtime = new WorkflowRuntime({ exceptionDial: { hostDefault: () => null, humanFallbackSeat: "human@host" }, db, eventBus: bus, queueRepo });
  return { bus, queueRepo, runtime };
}

describe("WorkflowRuntime facade + FR-1 KEEP-fence pins (OPR.0.4.6.WF1)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: QueueRepository;
  let runtime: WorkflowRuntime;
  let tmp: string;
  let specPath: string;
  // A test's own file-backed database: closed in teardown, before its directory goes.
  let fileDb: Database.Database | undefined;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    ({ bus, queueRepo, runtime } = buildRuntime(db));
    tmp = mkdtempSync(join(tmpdir(), "wf-runtime-"));
    specPath = join(tmp, "spec.yaml");
    writeFileSync(specPath, SPEC);
  });

  afterEach(() => {
    fileDb?.close();
    fileDb = undefined;
    db.close();
    rmSync(tmp, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // ── (d) facade coverage ────────────────────────────────────────────

  it("recovers one committed ordinary start after concurrent retry, restart and source removal", async () => {
    const input = { specPath, rootObjective: "release", createdBySession: "ops@rig", operationKey: `  ${"key".repeat(100)}  ` };
    const wake = vi.spyOn(queueRepo, "maybeNudge");
    const [first, retry] = await Promise.all([runtime.instantiate(input), runtime.instantiate(input)]);
    expect([first.replayed, retry.replayed].sort()).toEqual([false, true]);
    expect(first.entryQitemId).toBe(retry.entryQitemId);
    expect(first.instance.instanceId).toBe(retry.instance.instanceId);
    expect((db.prepare("SELECT count(*) AS n FROM workflow_instances").get() as { n: number }).n).toBe(1);
    expect((db.prepare("SELECT count(*) AS n FROM queue_items").get() as { n: number }).n).toBe(1);
    expect(wake).toHaveBeenCalledTimes(1);
    for (const changed of [{ rootObjective: "different" }, { specPath: `${specPath}.other` }, { entryOwnerSession: "other@rig" }, { targetRig: "other" }, { scope: { tags: ["different"] } }]) {
      await expect(runtime.instantiate({ ...input, ...changed })).rejects.toMatchObject({ code: "workflow_start_conflict" });
    }
    await expect(runtime.instantiateLifecycle({ missionPath: "/missing", operationKey: input.operationKey, rootObjective: "other", createdBySession: "ops@rig" })).rejects.toMatchObject({ code: "lifecycle_operation_conflict", message: expect.stringContaining("different operation already used this key") });
    const path = join(tmp, "restart.sqlite");
    await db.backup(path);
    db.close();
    db = createDb(path);
    bus = new EventBus(db);
    queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
    queueRepo.attachOutbox(new OutboxHandler(db));
    runtime = new WorkflowRuntime({ db, eventBus: bus, queueRepo });
    rmSync(specPath);
    expect(runtime.recoverOperation(input.operationKey)).toMatchObject({ kind: "ordinary-instantiate", receipt: { instanceId: first.instance.instanceId, entryQitemId: first.entryQitemId } });
    expect(await runtime.instantiate(input)).toMatchObject({ replayed: true, entryQitemId: first.entryQitemId });
  });

  it("keeps unkeyed starts independent", async () => {
    const input = { specPath, rootObjective: "same", createdBySession: "ops@rig" };
    const first = await runtime.instantiate(input);
    const second = await runtime.instantiate(input);
    expect(first.instance.instanceId).not.toBe(second.instance.instanceId);
    expect(first.entryQitemId).not.toBe(second.entryQitemId);
  });

  it("recovers a lost HTTP start response and refuses a changed keyed request", async () => {
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("workflowRuntime" as never, runtime); c.set("eventBus" as never, bus); await next(); });
    app.route("/api/workflow", workflowRoutes());
    const body = { specPath, rootObjective: "release", createdBySession: "ops@rig", operationKey: "lost-response" };
    const start = (value: typeof body) => app.request("/api/workflow/instantiate-keyed", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
    const lost = await start(body);
    expect(lost.status).toBe(201); // Deliberately discard the response body, as a disconnected client would.
    const replay = await start(body);
    expect(replay.status).toBe(200);
    const result = await replay.json();
    expect(result.replayed).toBe(true);
    const recovery = await app.request("/api/workflow/operations/lost-response");
    expect(await recovery.json()).toMatchObject({ kind: "ordinary-instantiate", receipt: { instanceId: result.instance.instanceId, entryQitemId: result.entryQitemId } });
    expect((await start({ ...body, rootObjective: "other" })).status).toBe(409);
    expect((db.prepare("SELECT count(*) AS n FROM workflow_instances").get() as { n: number }).n).toBe(1);
    expect((db.prepare("SELECT count(*) AS n FROM queue_items").get() as { n: number }).n).toBe(1);
    const legacy = await app.request("/api/workflow/instantiate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect(legacy.status).toBe(201);
    expect((await legacy.json()).instance.instanceId).not.toBe(result.instance.instanceId);
  });

  it("keeps a titled keyed replay at HTTP 200 when title normalization adds an advisory", async () => {
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("workflowRuntime" as never, runtime); c.set("eventBus" as never, bus); await next(); });
    app.route("/api/workflow", workflowRoutes());
    const body = { specPath, rootObjective: "release", createdBySession: "ops@rig", operationKey: "titled-retry", runTitle: "Release\nreadiness" };
    const start = () => app.request("/api/workflow/instantiate-keyed", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const first = await start();
    expect(first.status).toBe(201);
    const created = await first.json();
    expect(created.instance.runTitle).toBe("Release readiness");
    const replay = await start();
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ replayed: true, instance: { instanceId: created.instance.instanceId, runTitle: "Release readiness" }, entryQitemId: created.entryQitemId,
      advisories: expect.arrayContaining([expect.stringContaining("title normalized")]) });
    expect(queueRepo.getById(created.entryQitemId)?.summary).toBe("Release readiness — produce");
    expect((db.prepare("SELECT count(*) AS n FROM workflow_instances").get() as { n: number }).n).toBe(1);
    expect((db.prepare("SELECT count(*) AS n FROM queue_items").get() as { n: number }).n).toBe(1);
  });

  it("persists each run title for ordinary packets across runtime reconstruction", async () => {
    writeFileSync(specPath, SPEC.replace("    - id: review\n      actor_role: reviewer", "    - id: review\n      label: Review results\n      actor_role: reviewer"));
    const first = await runtime.instantiate({ specPath, rootObjective: "first objective", runTitle: "Release readiness", createdBySession: "ops@rig" });
    const second = await runtime.instantiate({ specPath, rootObjective: "second objective", runTitle: "Docs feedback", createdBySession: "ops@rig" });
    const untitled = await runtime.instantiate({ specPath, rootObjective: "legacy", createdBySession: "ops@rig" });
    expect(queueRepo.getById(first.entryQitemId)?.summary).toBe("Release readiness — produce");
    expect(queueRepo.getById(second.entryQitemId)?.summary).toBe("Docs feedback — produce");
    expect(queueRepo.getById(untitled.entryQitemId)?.summary).toBeNull();
    const compact = queueRepo.list({ compact: true, limit: 100 });
    expect(compact.find(row => row.qitemId === first.entryQitemId)?.summary).toBe("Release readiness — produce");
    queueRepo.update({ qitemId: first.entryQitemId, actorSession: "producer@rig", summary: "A corrected summary" });
    expect(queueRepo.getById(first.entryQitemId)?.summary).toBe("A corrected summary");

    const persistedPath = join(tmp, "restart.sqlite");
    await db.backup(persistedPath);
    db.close();
    db = createDb(persistedPath);
    bus = new EventBus(db);
    queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
    queueRepo.attachOutbox(new OutboxHandler(db));
    const restarted = new WorkflowRuntime({ exceptionDial: { hostDefault: () => null, humanFallbackSeat: "human@host" }, db, eventBus: bus, queueRepo });
    for (const [created, title] of [[first, "Release readiness"], [second, "Docs feedback"]] as const) {
      expect(restarted.instanceStore.getByIdOrThrow(created.instance.instanceId).runTitle).toBe(title);
      const handoff = await restarted.project({ instanceId: created.instance.instanceId, currentPacketId: created.entryQitemId, exit: "handoff", actorSession: "producer@rig" });
      expect(queueRepo.getById(handoff.nextQitemId!)?.summary).toBe(`${title} — Review results`);
    }
    const legacy = await restarted.project({ instanceId: untitled.instance.instanceId, currentPacketId: untitled.entryQitemId, exit: "handoff", actorSession: "producer@rig" });
    expect(queueRepo.getById(legacy.nextQitemId!)?.summary).toBeNull();
  });

  it("keeps a gate's explicit summary when a titled run reaches it", async () => {
    writeFileSync(specPath, SPEC.replace("    - id: review\n      actor_role: reviewer", "    - id: review\n      actor_role: reviewer\n      gate:\n        target: reviewer\n        summary: Approve this review"));
    const started = await runtime.instantiate({ specPath, rootObjective: "gated", runTitle: "Release", createdBySession: "ops@rig" });
    const handoff = await runtime.project({ instanceId: started.instance.instanceId, currentPacketId: started.entryQitemId, exit: "handoff", actorSession: "producer@rig" });
    expect(queueRepo.getById(handoff.nextQitemId!)?.summary).toBe("Approve this review");
  });

  it("facade: validate returns ok for a well-formed spec and reports issues for a broken one", () => {
    const good = runtime.validate(specPath);
    expect(good.ok).toBe(true);

    const brokenPath = join(tmp, "broken.yaml");
    writeFileSync(
      brokenPath,
      SPEC.replace("actor_role: reviewer", "actor_role: not-a-declared-role"),
    );
    const bad = runtime.validate(brokenPath);
    expect(bad.ok).toBe(false);
    expect(bad.issues.some((i) => i.severity === "error")).toBe(true);
  });

  it("facade: instantiate → project → continue drives one instance end-to-end through the facade", async () => {
    const inst = await runtime.instantiate({
      specPath,
      rootObjective: "facade walk",
      createdBySession: "ops@rig",
    });
    expect(inst.instance.status).toBe("active");
    expect(inst.instance.currentStepId).toBe("produce");

    const projected = await runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "producer@rig",
    });
    expect(projected.nextStepId).toBe("review");

    const inspected = runtime.continue(inst.instance.instanceId);
    expect(inspected.instance.instanceId).toBe(inst.instance.instanceId);
    expect(inspected.instance.currentStepId).toBe("review");
    expect(inspected.trail).toHaveLength(1);
    expect(inspected.trail[0]!.stepId).toBe("produce");
    expect(inspected.trail[0]!.nextQitemId).toBe(projected.nextQitemId);
  });

  it("continue optionally returns complete newest-first history beyond the recent fifty entries", async () => {
    const created = await runtime.instantiate({ specPath, rootObjective: "full history", createdBySession: "ops@rig" });
    const instanceId = created.instance.instanceId;
    for (let index = 0; index < 111; index++) {
      runtime.trailLog.record({
        instanceId, stepId: `proof-${index}`, stepRole: "producer", closedAt: "2026-10-13T00:00:00Z",
        closureReason: "done", actorSession: "producer@rig", priorQitemId: created.entryQitemId,
        closureEvidence: { index },
      });
    }
    const before = runtime.instanceStore.getByIdOrThrow(instanceId);
    const complete = runtime.continue(instanceId, { fullHistory: true });
    expect(complete.trail).toHaveLength(111);
    expect(complete.trailCompleteness).toBe("complete");
    expect(complete.trail.map((entry) => entry.closureEvidence?.index)).toEqual(Array.from({ length: 111 }, (_, index) => 110 - index));
    const recent = runtime.continue(instanceId);
    expect(recent.trail).toHaveLength(50);
    expect(recent.trailCompleteness).toBe("recent");
    expect(recent.trail).toEqual(complete.trail.slice(0, 50));
    expect(runtime.instanceStore.getByIdOrThrow(instanceId)).toEqual(before);
  });

  it("the full history keeps the default's order when a later entry records an earlier close", async () => {
    const created = await runtime.instantiate({ specPath, rootObjective: "late entry", createdBySession: "ops@rig" });
    const instanceId = created.instance.instanceId;
    const record = (index: number, closedAt: string) => runtime.trailLog.record({
      instanceId, stepId: `proof-${index}`, stepRole: "producer", closedAt,
      closureReason: "done", actorSession: "producer@rig", priorQitemId: created.entryQitemId,
      closureEvidence: { index },
    });
    for (let index = 0; index < 60; index++) record(index, "2026-10-13T00:00:01Z");
    record(60, "2026-10-13T00:00:00Z");
    const complete = runtime.continue(instanceId, { fullHistory: true });
    expect(complete.trail.map((entry) => entry.closureEvidence?.index)).toEqual([...Array.from({ length: 60 }, (_, index) => 59 - index), 60]);
    expect(runtime.continue(instanceId).trail).toEqual(complete.trail.slice(0, 50));
  });

  it("the default says complete when it holds the whole trail, and recent only once an entry is cut", async () => {
    const created = await runtime.instantiate({ specPath, rootObjective: "short history", createdBySession: "ops@rig" });
    const instanceId = created.instance.instanceId;
    const record = (index: number) => runtime.trailLog.record({
      instanceId, stepId: `proof-${index}`, stepRole: "producer", closedAt: "2026-10-13T00:00:00Z",
      closureReason: "done", actorSession: "producer@rig", priorQitemId: created.entryQitemId,
    });
    const read = () => { const { trail, trailCompleteness } = runtime.continue(instanceId); return [trail.length, trailCompleteness]; };
    for (let index = 0; index < 3; index++) record(index);
    expect(read()).toEqual([3, "complete"]);
    for (let index = 3; index < 50; index++) record(index);
    expect(read()).toEqual([50, "complete"]);
    record(50);
    expect(read()).toEqual([50, "recent"]);
  });

  // ── (a) atomicity pin: mid-transaction failure → ZERO partial state ─

  it("FR-1a atomicity pin: a failure injected AFTER the queue close (trail append) rolls back EVERYTHING — no closed packet without its next qitem, ever", async () => {
    const inst = await runtime.instantiate({
      specPath,
      rootObjective: "atomicity pin",
      createdBySession: "ops@rig",
    });
    const before = runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId);
    const qitemCountBefore = (
      db.prepare(`SELECT COUNT(*) AS n FROM queue_items`).get() as { n: number }
    ).n;

    // Inject the failure at trail append — AFTER the queue close and the
    // next-qitem create have already run inside the transaction. If the
    // scribe were not atomic, the packet would be left closed with a
    // next qitem minted but no trail/frontier — the exact lost-handoff
    // corruption FR-1 pins against.
    vi.spyOn(runtime.trailLog, "record").mockImplementation(() => {
      throw new Error("injected-mid-txn-failure");
    });

    await expect(
      runtime.project({
        instanceId: inst.instance.instanceId,
        currentPacketId: inst.entryQitemId,
        exit: "handoff",
        actorSession: "producer@rig",
      }),
    ).rejects.toThrow("injected-mid-txn-failure");

    // ZERO partial state:
    // 1. the current packet is NOT closed;
    const packet = queueRepo.getById(inst.entryQitemId);
    expect(packet?.state).toBe("pending");
    expect(packet?.closureReason).toBeNull();
    // 2. NO next qitem was minted;
    const qitemCountAfter = (
      db.prepare(`SELECT COUNT(*) AS n FROM queue_items`).get() as { n: number }
    ).n;
    expect(qitemCountAfter).toBe(qitemCountBefore);
    // 3. NO trail row landed;
    expect(runtime.trailLog.countForInstance(inst.instance.instanceId)).toBe(0);
    // 4. frontier / step / status / hop count unchanged.
    const after = runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId);
    expect(after.currentFrontier).toEqual(before.currentFrontier);
    expect(after.currentStepId).toBe(before.currentStepId);
    expect(after.status).toBe(before.status);
    expect(after.hopCount).toBe(before.hopCount);
  });

  it("FR-1a atomicity pin (crash-shaped, file-backed): rollback state is what an INDEPENDENT connection sees after the failure", async () => {
    // File-backed variant: after the injected mid-txn failure, a second
    // better-sqlite3 connection (a fresh process's view of the same
    // file) must see the pre-transaction state. This is the unit-level
    // stand-in for the fr1-midtxn-process-kill VM walk.
    fileDb = createDb(join(tmp, "crash-shaped.db"));
    const built = buildRuntime(fileDb);
    const inst = await built.runtime.instantiate({
      specPath,
      rootObjective: "crash-shaped pin",
      createdBySession: "ops@rig",
    });

    vi.spyOn(built.runtime.trailLog, "record").mockImplementation(() => {
      throw new Error("injected-mid-txn-failure");
    });
    await expect(
      built.runtime.project({
        instanceId: inst.instance.instanceId,
        currentPacketId: inst.entryQitemId,
        exit: "handoff",
        actorSession: "producer@rig",
      }),
    ).rejects.toThrow("injected-mid-txn-failure");

    // Independent connection — the restart's-eye view.
    const secondConn = new Database(join(tmp, "crash-shaped.db"));
    try {
      const packetRow = secondConn
        .prepare(`SELECT state, closure_reason FROM queue_items WHERE qitem_id = ?`)
        .get(inst.entryQitemId) as { state: string; closure_reason: string | null };
      expect(packetRow.state).toBe("pending");
      expect(packetRow.closure_reason).toBeNull();

      const trailCount = (
        secondConn
          .prepare(`SELECT COUNT(*) AS n FROM workflow_step_trails WHERE instance_id = ?`)
          .get(inst.instance.instanceId) as { n: number }
      ).n;
      expect(trailCount).toBe(0);

      const instRow = secondConn
        .prepare(
          `SELECT status, current_step_id, hop_count, current_frontier_json
             FROM workflow_instances WHERE instance_id = ?`,
        )
        .get(inst.instance.instanceId) as {
        status: string;
        current_step_id: string;
        hop_count: number;
        current_frontier_json: string;
      };
      expect(instRow.status).toBe("active");
      expect(instRow.current_step_id).toBe("produce");
      expect(instRow.hop_count).toBe(0);
      expect(JSON.parse(instRow.current_frontier_json)).toEqual([inst.entryQitemId]);
    } finally {
      secondConn.close();
    }
  });

  // ── (b) determinism pin ────────────────────────────────────────────

  it("FR-1b determinism pin: N identical (spec, instance) inputs produce the IDENTICAL routing decision — step, owner, closure shape", async () => {
    const N = 5;
    const decisions: Array<{
      nextStepId: string | null;
      nextOwnerSession: string | null;
      closureReason: string;
      packetState: string | undefined;
      packetClosureReason: string | null | undefined;
      packetClosureTarget: string | null | undefined;
    }> = [];

    for (let i = 0; i < N; i++) {
      const inst = await runtime.instantiate({
        specPath,
        rootObjective: "determinism pin",
        createdBySession: "ops@rig",
      });
      const projected = await runtime.project({
        instanceId: inst.instance.instanceId,
        currentPacketId: inst.entryQitemId,
        exit: "handoff",
        actorSession: "producer@rig",
      });
      const closed = queueRepo.getById(inst.entryQitemId);
      decisions.push({
        nextStepId: projected.nextStepId,
        nextOwnerSession: projected.nextOwnerSession,
        closureReason: projected.closureReason,
        packetState: closed?.state,
        packetClosureReason: closed?.closureReason,
        packetClosureTarget: closed?.closureTarget,
      });
    }

    const first = decisions[0]!;
    expect(first.nextStepId).toBe("review");
    expect(first.nextOwnerSession).toBe("reviewer@rig");
    for (const d of decisions) {
      expect(d).toEqual(first);
    }
  });

  // ── (c) terminal-exit replay pin ───────────────────────────────────

  it("FR-1c terminal-replay pin: a re-projected handed-off packet is rejected with the structured packet_not_on_frontier error and mutates nothing", async () => {
    const inst = await runtime.instantiate({
      specPath,
      rootObjective: "terminal replay pin",
      createdBySession: "ops@rig",
    });
    await runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "producer@rig",
    });
    const trailCountAfterFirst = runtime.trailLog.countForInstance(
      inst.instance.instanceId,
    );

    let thrown: unknown;
    try {
      await runtime.project({
        instanceId: inst.instance.instanceId,
        currentPacketId: inst.entryQitemId,
        exit: "handoff",
        actorSession: "producer@rig",
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(WorkflowProjectorError);
    expect((thrown as WorkflowProjectorError).code).toBe("packet_not_on_frontier");
    // Replay mutated nothing.
    expect(runtime.trailLog.countForInstance(inst.instance.instanceId)).toBe(
      trailCountAfterFirst,
    );
  });

  it("FR-1c terminal-replay pin: done and failed exits also remove the packet from the frontier so replays reject", async () => {
    for (const exit of ["done", "failed"] as const) {
      const inst = await runtime.instantiate({
        specPath,
        rootObjective: `terminal ${exit} replay pin`,
        createdBySession: "ops@rig",
      });
      await runtime.project({
        instanceId: inst.instance.instanceId,
        currentPacketId: inst.entryQitemId,
        exit,
        actorSession: "producer@rig",
      });
      await expect(
        runtime.project({
          instanceId: inst.instance.instanceId,
          currentPacketId: inst.entryQitemId,
          exit,
          actorSession: "producer@rig",
        }),
      ).rejects.toMatchObject({
        // Terminal instance is rejected before the frontier check even
        // runs — instance_not_active for done/failed instance status.
        name: "WorkflowProjectorError",
      });
    }
  });
});

// ── P19 A4 (finding graduated): the runtime OWNS a default seat-liveness check ──
// The advisory role_no_live_preferred_target existed but nothing ever
// constructed a SeatLivenessCheckFn — dead in prod (instantiate passed
// undefined EXPLICITLY). The runtime now defaults it from its own DB, the
// hostRegistryLookup sibling precedent. RED-first.
const LIVENESS_SPEC = `workflow:
  id: p19-liveness
  version: 1
  objective: liveness probe
  entry:
    role: worker
  roles:
    worker:
      preferred_targets:
        - dev-worker@lrig
  steps:
    - id: act
      actor_role: worker
      allowed_exits:
        - done
  invariants:
    allowed_exits:
      - done
`;

describe("P19 A4 — default seat-liveness check (validator advisory is live in prod)", () => {
  it("no running session -> role_no_live_preferred_target warns; running silences; stopped re-warns", () => {
    const db = createDb();
    const { runtime } = buildRuntime(db);
    const tmp = mkdtempSync(join(tmpdir(), "wf-p19-"));
    const specPath = join(tmp, "liveness.yaml");
    writeFileSync(specPath, LIVENESS_SPEC);
    try {
      const dead = runtime.validate(specPath);
      expect(dead.issues.some((i) => i.code === "role_no_live_preferred_target")).toBe(true);

      db.prepare(`INSERT INTO rigs (id, name) VALUES ('lr', 'lrig')`).run();
      db.prepare(`INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('ln', 'lr', 'dev.worker', 'claude-code')`).run();
      db.prepare(`INSERT INTO sessions (id, node_id, session_name, status) VALUES ('ls', 'ln', 'dev-worker@lrig', 'running')`).run();
      const alive = runtime.validate(specPath);
      expect(alive.issues.some((i) => i.code === "role_no_live_preferred_target")).toBe(false);

      db.prepare(`UPDATE sessions SET status = 'stopped' WHERE id = 'ls'`).run();
      const stopped = runtime.validate(specPath);
      expect(stopped.issues.some((i) => i.code === "role_no_live_preferred_target")).toBe(true);
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

const POD_ORDER_SPEC = `workflow:
  id: pod-rig-order
  version: 1
  objective: pod resolution across rig generations
  entry:
    role: worker
  roles:
    worker:
      preferred_targets:
        - "{pod}-worker@{rig}"
  steps:
    - id: act
      actor_role: worker
      allowed_exits:
        - done
  invariants:
    allowed_exits:
      - done
`;

describe("instantiate --pod rig resolution across rig generations", () => {
  let db: Database.Database;
  let runtime: WorkflowRuntime;
  let tmp: string;
  let specPath: string;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    const bus = new EventBus(db);
    const queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
    queueRepo.attachOutbox(new OutboxHandler(db));
    runtime = new WorkflowRuntime({ db, eventBus: bus, queueRepo });
    tmp = mkdtempSync(join(tmpdir(), "wf-pod-order-"));
    specPath = join(tmp, "pod-order.yaml");
    writeFileSync(specPath, POD_ORDER_SPEC);
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("resolves --pod against the newest archived generation when no active rig shares the name", async () => {
    db.prepare(`INSERT INTO rigs (id, name, created_at, archived_at) VALUES ('r-old', 'acme', '2026-01-01 00:00:00', '2026-01-01 01:00:00')`).run();
    db.prepare(`INSERT INTO rigs (id, name, created_at, archived_at) VALUES ('r-new', 'acme', '2026-01-02 00:00:00', '2026-01-02 01:00:00')`).run();
    db.prepare(`INSERT INTO pods (id, rig_id, label, namespace) VALUES ('p-old', 'r-old', 'Legacy', 'legacy'), ('p-new', 'r-new', 'Modern', 'modern')`).run();

    const ok = await runtime.instantiate({
      specPath,
      rootObjective: "use newest archived rig",
      createdBySession: "orch@acme",
      targetRig: "acme",
      targetPod: "modern",
    });
    expect(ok.instance.boundPod).toBe("modern");
    const entry = db.prepare(`SELECT destination_session FROM queue_items WHERE qitem_id = ?`).get(ok.entryQitemId) as { destination_session: string };
    expect(entry.destination_session).toBe("modern-worker@acme");

    await expect(
      runtime.instantiate({
        specPath,
        rootObjective: "older archived pod must not win",
        createdBySession: "orch@acme",
        targetRig: "acme",
        targetPod: "legacy",
      }),
    ).rejects.toMatchObject({ code: "bound_pod_unknown" });
  });

  it("breaks equal created_at ties between archived generations by rowid DESC", async () => {
    db.prepare(`INSERT INTO rigs (id, name, created_at, archived_at) VALUES ('r-first', 'acme', '2026-01-01 00:00:00', '2026-01-01 00:00:01')`).run();
    db.prepare(`INSERT INTO rigs (id, name, created_at, archived_at) VALUES ('r-second', 'acme', '2026-01-01 00:00:00', '2026-01-01 00:00:02')`).run();
    db.prepare(`INSERT INTO pods (id, rig_id, label, namespace) VALUES ('p-first', 'r-first', 'Legacy', 'legacy'), ('p-second', 'r-second', 'Modern', 'modern')`).run();

    const ok = await runtime.instantiate({
      specPath,
      rootObjective: "rowid tie-break picks newer generation",
      createdBySession: "orch@acme",
      targetRig: "acme",
      targetPod: "modern",
    });
    expect(ok.instance.boundPod).toBe("modern");

    await expect(
      runtime.instantiate({
        specPath,
        rootObjective: "older tied generation must not win",
        createdBySession: "orch@acme",
        targetRig: "acme",
        targetPod: "legacy",
      }),
    ).rejects.toMatchObject({ code: "bound_pod_unknown" });
  });

  it("prefers an active rig over an archived same-name rig even if the archived rig has a later created_at", async () => {
    db.prepare(`INSERT INTO rigs (id, name, created_at, archived_at) VALUES ('r-live', 'acme', '2026-01-01 00:00:00', NULL)`).run();
    db.prepare(`INSERT INTO rigs (id, name, created_at, archived_at) VALUES ('r-arch', 'acme', '2026-01-05 00:00:00', '2026-01-05 01:00:00')`).run();
    db.prepare(`INSERT INTO pods (id, rig_id, label, namespace) VALUES ('p-live', 'r-live', 'Live', 'live'), ('p-arch', 'r-arch', 'Archived', 'archived-only')`).run();

    const ok = await runtime.instantiate({
      specPath,
      rootObjective: "active rig beats newer archived rig",
      createdBySession: "orch@acme",
      targetRig: "acme",
      targetPod: "live",
    });
    expect(ok.instance.boundPod).toBe("live");

    await expect(
      runtime.instantiate({
        specPath,
        rootObjective: "archived-only pod must not shadow active rig",
        createdBySession: "orch@acme",
        targetRig: "acme",
        targetPod: "archived-only",
      }),
    ).rejects.toMatchObject({ code: "bound_pod_unknown" });
  });

  it("keeps oldest-first order when two unarchived rigs share a name", async () => {
    db.prepare(`INSERT INTO rigs (id, name, created_at, archived_at) VALUES ('r-old-live', 'acme', '2026-01-01 00:00:00', NULL)`).run();
    db.prepare(`INSERT INTO rigs (id, name, created_at, archived_at) VALUES ('r-new-live', 'acme', '2026-01-02 00:00:00', NULL)`).run();
    db.prepare(`INSERT INTO pods (id, rig_id, label, namespace) VALUES ('p-old', 'r-old-live', 'Legacy', 'legacy'), ('p-new', 'r-new-live', 'Modern', 'modern')`).run();

    const ok = await runtime.instantiate({
      specPath,
      rootObjective: "older active rig stays preferred over newer unarchived namesake",
      createdBySession: "orch@acme",
      targetRig: "acme",
      targetPod: "legacy",
    });
    expect(ok.instance.boundPod).toBe("legacy");

    await expect(
      runtime.instantiate({
        specPath,
        rootObjective: "newer unarchived namesake must not shadow older active rig",
        createdBySession: "orch@acme",
        targetRig: "acme",
        targetPod: "modern",
      }),
    ).rejects.toMatchObject({ code: "bound_pod_unknown" });
  });
});
