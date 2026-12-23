// A refused operation on a known workflow instance (abort, route, project, resume, revise) reaches the instance's owner:
// after the refused transaction rolls back, the owner gets one queue item with the committed state and a supported next
// action, through the failed-step notice's route. The caller's answer stays the refusal. A repeat at the same instance
// status and version reuses the notice; an open failed-step notice is named instead of a second one; a terminal
// instance, an owner nobody can name, and input that never named a known instance create none.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import YAML from "yaml";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler, WAKE_INTENT_PREFIX } from "../src/domain/outbox-handler.js";
import { QueueRepository, QueueRepositoryError } from "../src/domain/queue-repository.js";
import { WorkflowRuntime } from "../src/domain/workflow-runtime.js";
import { WorkflowInstanceError, WorkflowInstanceStore } from "../src/domain/workflow-instance-store.js";
import { WorkflowHumanDestinationError, type WorkflowHumanDestination } from "../src/domain/workflow-human-destination.js";
import { workflowRoutes } from "../src/routes/workflow.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const BRANCHES = `workflow:
  id: refusal-branches
  version: 1
  entry: { role: root }
  roles:
    root: { preferred_targets: [root@lab] }
    left: { preferred_targets: [left@lab] }
    right: { preferred_targets: [right@lab] }
    lead: { preferred_targets: [lead@lab] }
  exception_routing: { orchestrator_role: lead }
  steps:
    - id: root
      actor_role: root
      allowed_exits: [done, failed]
    - id: left
      actor_role: left
      depends_on: [root]
      allowed_exits: [done, failed]
    - id: right
      actor_role: right
      depends_on: [root]
      allowed_exits: [done, failed]
`;

const SERIAL = `workflow:
  id: refusal-serial
  version: 1
  entry: { role: producer }
  roles:
    producer: { preferred_targets: [producer@lab] }
    reviewer: { preferred_targets: [reviewer@lab] }
    lead: { preferred_targets: [lead@lab] }
  exception_routing: { orchestrator_role: lead }
  steps:
    - id: produce
      actor_role: producer
      allowed_exits: [handoff, done, failed]
    - id: review
      actor_role: reviewer
      allowed_exits: [done, failed]
`;

type Refusal = Error & { code: string; details?: Record<string, unknown>; meta?: Record<string, unknown> };

describe("a refused workflow operation reaches the instance's owner", () => {
  let db: Database.Database;
  let queueRepo: QueueRepository;
  let runtime: WorkflowRuntime;
  let dir: string;
  let sent: string[];

  const build = (humanFallbackSeat: WorkflowHumanDestination = "pat@host") => {
    db = createAllMigrationsTestDb();
    const bus = new EventBus(db);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'lab')`).run();
    sent = [];
    queueRepo = new QueueRepository(db, bus, {
      validateRig: () => true,
      transport: { send: async (session) => { sent.push(session); return { ok: true, verified: true }; } },
    });
    queueRepo.attachOutbox(new OutboxHandler(db));
    runtime = new WorkflowRuntime({ db, eventBus: bus, queueRepo, exceptionDial: { hostDefault: () => null, humanFallbackSeat } });
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "workflow-refusal-"));
    build();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const spec = (text: string, name: string) => {
    const file = join(dir, name);
    writeFileSync(file, text);
    return file;
  };
  const refusalRows = () => db.prepare(
    `SELECT qitem_id, source_session, destination_session, tier, state, priority, summary, body, evidence_ref, tags FROM queue_items
      WHERE tags LIKE '%"exception:operation_refused"%' ORDER BY ts_created, qitem_id`,
  ).all() as Array<Record<string, string>>;
  const exceptionRows = () => db.prepare(`SELECT qitem_id, tags, state FROM queue_items WHERE tags LIKE '%"workflow-exception"%'`)
    .all() as Array<{ qitem_id: string; tags: string; state: string }>;
  const wakeIntents = (qitemId: string) =>
    (db.prepare("SELECT COUNT(*) AS n FROM outbox_entries WHERE outbox_id = ?").get(`${WAKE_INTENT_PREFIX}${qitemId}`) as { n: number }).n;
  const createdEvents = () => (db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'queue.created'").get() as { n: number }).n;
  const abortTrails = (instanceId: string) =>
    (db.prepare("SELECT COUNT(*) AS n FROM workflow_step_trails WHERE instance_id = ? AND closure_evidence_json LIKE '%\"abort\"%'")
      .get(instanceId) as { n: number }).n;
  const answerOf = (error: Refusal) => (error.details ?? error.meta ?? {}) as {
    ownerNotice?: { state: string; qitemId?: string; ownerSession?: string; noticeState?: string; message: string; details?: Record<string, unknown> };
    committedState?: { status: string; version: number; livePackets: Array<Record<string, unknown>>; unresolvedFailures: Array<Record<string, unknown>>; unknowns?: string[] };
    nextAction?: { action: string; command: string };
  };

  async function refusedAbort(instanceId: string, actorSession = "pat@lab", reason = "customer withdrew"): Promise<Refusal> {
    try {
      await runtime.abort({ instanceId, reason, actorSession });
    } catch (error) {
      return error as Refusal;
    }
    throw new Error("the abort was not refused");
  }

  /** Two live branches, then the queue loses the second branch's row: abort cancels the first, then is refused. */
  async function branchesWithAMissingRow() {
    const created = await runtime.instantiate({ specPath: spec(BRANCHES, "branches.yaml"), rootObjective: "refusal", createdBySession: "ops@lab" });
    const instanceId = created.instance.instanceId;
    await runtime.project({ instanceId, currentPacketId: created.entryQitemId, exit: "done", actorSession: "root@lab" });
    const frontier = runtime.instanceStore.getByIdOrThrow(instanceId).currentFrontier;
    expect(frontier).toHaveLength(2);
    const [first, second] = frontier as [string, string];
    db.pragma("foreign_keys = OFF");
    db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ?").run(second);
    db.prepare("DELETE FROM queue_items WHERE qitem_id = ?").run(second);
    return { instanceId, first, second };
  }

  it("rolls the refused abort back whole, then sends the owner one notice with the committed state and a next action", async () => {
    const { instanceId, first, second } = await branchesWithAMissingRow();
    const before = runtime.instanceStore.getByIdOrThrow(instanceId);

    const error = await refusedAbort(instanceId);

    // The caller's answer is still the refusal.
    expect(error.code).toBe("packet_not_found");
    expect(error.message).toContain(second);
    // Rolled back: the first packet's cancel, its trail line and its binding removal are gone; nothing moved.
    const after = runtime.instanceStore.getByIdOrThrow(instanceId);
    expect(after).toMatchObject({ status: "active", version: before.version, currentFrontier: before.currentFrontier });
    expect(queueRepo.getById(first)?.state).toBe("pending");
    expect(runtime.instanceStore.getFrontierBinding(instanceId, first)).not.toBeNull();
    expect(abortTrails(instanceId)).toBe(0);

    const answer = answerOf(error);
    const rows = refusalRows();
    expect(rows).toHaveLength(1);
    const notice = rows[0]!;
    expect(answer.ownerNotice).toMatchObject({ state: "created", qitemId: notice.qitem_id, ownerSession: "lead@lab", noticeState: "pending" });
    expect(answer.committedState).toMatchObject({
      status: "active",
      version: before.version,
      livePackets: [
        { packetId: first, stepId: "left", ownerSession: "left@lab", queueState: "pending" },
        { packetId: second, stepId: "right", ownerSession: null, queueState: null },
      ],
      unresolvedFailures: [],
    });
    expect(answer.committedState?.unknowns).toEqual([`frontier packet ${second} has no queue row`]);
    // Two live packets, one of them unreadable: the supported action is to inspect.
    expect(answer.nextAction).toEqual({ action: "inspect", command: `rig workflow show ${instanceId}` });

    // The failed-step notice's route and shape: the declared lead, the ordinary tier, urgent, the trace as evidence.
    expect(notice).toMatchObject({ destination_session: "lead@lab", source_session: "pat@lab", tier: "mode2", state: "pending", priority: "urgent" });
    expect(notice.evidence_ref).toBe(`rig workflow trace ${instanceId}`);
    expect(JSON.parse(notice.tags)).toEqual(expect.arrayContaining([
      "workflow-exception", "workflow:refusal-branches", `instance:${instanceId}`, "exception:operation_refused", `occurrence:${notice.qitem_id}`,
    ]));
    expect(notice.summary).toBe(`workflow abort refused for instance ${instanceId} (packet_not_found); the instance is still active`);
    expect(notice.body).toContain("attempted: rig workflow abort by pat@lab, reason: customer withdrew");
    expect(notice.body).toContain(`refused: packet_not_found: frontier packet ${second} not found`);
    expect(notice.body).toContain(`committed state: active at version ${before.version}; the refused request wrote nothing`);
    expect(notice.body).toContain(`${first} step left held by left@lab (pending)`);
    expect(notice.body).toContain(`${second} step right held by ? (no queue row)`);
    expect(notice.body).toContain(`unknown: frontier packet ${second} has no queue row`);
    expect(notice.body).toContain(`next: rig workflow show ${instanceId}`);
    // One durable wake for the owner.
    expect(wakeIntents(notice.qitem_id)).toBe(1);
    // `rig workflow show` lists it with the instance's other exception obligations.
    expect(runtime.exceptionObligations(instanceId).map((item) => item.qitemId)).toEqual([notice.qitem_id]);
  });

  it("an unchanged repeat reuses the notice with no second row or wake, a closed notice stands, and a changed state is a new notice", async () => {
    const { instanceId, first } = await branchesWithAMissingRow();
    const noticeId = answerOf(await refusedAbort(instanceId)).ownerNotice!.qitemId!;
    const created = createdEvents();
    await vi.waitFor(() => expect(sent.filter((session) => session === "lead@lab")).toHaveLength(1));

    for (const actor of ["pat@lab", "sam@lab"]) {
      const again = answerOf(await refusedAbort(instanceId, actor));
      expect(again.ownerNotice).toMatchObject({ state: "reused", kind: "operation_refused", qitemId: noticeId, ownerSession: "lead@lab", noticeState: "pending" });
    }
    expect(refusalRows()).toHaveLength(1);
    expect(createdEvents()).toBe(created);
    expect(wakeIntents(noticeId)).toBe(1);

    // The owner closes it; the same refusal of the same committed state doesn't reopen or resend it.
    queueRepo.update({ qitemId: noticeId, actorSession: "lead@lab", state: "done", closureReason: "no-follow-on", transitionNote: "seen" });
    const closed = answerOf(await refusedAbort(instanceId));
    expect(closed.ownerNotice).toMatchObject({ state: "reused", qitemId: noticeId, noticeState: "done" });
    expect(refusalRows()).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent.filter((session) => session === "lead@lab")).toHaveLength(1);

    // The instance moves on (a step closes); the same refusal now describes a different committed state.
    await runtime.project({ instanceId, currentPacketId: first, exit: "done", actorSession: "left@lab" });
    const changed = answerOf(await refusedAbort(instanceId));
    expect(changed.ownerNotice?.state).toBe("created");
    expect(changed.ownerNotice?.qitemId).not.toBe(noticeId);
    expect(refusalRows()).toHaveLength(2);
  });

  it("a single live packet the queue refused to cancel: the next action is that packet's project command", async () => {
    const created = await runtime.instantiate({ specPath: spec(SERIAL, "serial.yaml"), rootObjective: "refusal", createdBySession: "ops@lab" });
    const instanceId = created.instance.instanceId;
    vi.spyOn(queueRepo, "updateWithinTransaction").mockImplementationOnce(() => {
      throw new QueueRepositoryError("qitem_fenced", "fenced: awaiting reconciliation");
    });

    const error = await refusedAbort(instanceId);
    expect(error).toBeInstanceOf(QueueRepositoryError);
    expect(error.code).toBe("qitem_fenced");
    expect(runtime.instanceStore.getByIdOrThrow(instanceId).status).toBe("active");
    expect(queueRepo.getById(created.entryQitemId)?.state).toBe("pending");
    const answer = answerOf(error);
    expect(answer.nextAction).toEqual({
      action: "project",
      command: `rig workflow project --instance ${instanceId} --current-packet ${created.entryQitemId} --exit <handoff|waiting|done|failed>`,
    });
    expect(answer.ownerNotice).toMatchObject({ state: "created", ownerSession: "lead@lab" });
    expect(refusalRows()[0]!.body).toContain(`next: ${answer.nextAction!.command}`);
  });

  it("the failed-step path keeps exactly one notice; a refused abort of the failed instance names it instead of sending a second", async () => {
    const created = await runtime.instantiate({ specPath: spec(SERIAL, "serial.yaml"), rootObjective: "refusal", createdBySession: "ops@lab" });
    const instanceId = created.instance.instanceId;
    await runtime.project({ instanceId, currentPacketId: created.entryQitemId, exit: "failed", resultNote: "fixture broke", actorSession: "producer@lab" });
    const failedStep = exceptionRows();
    expect(failedStep).toHaveLength(1);
    expect(failedStep[0]!.tags).toContain("exception:unmapped_failed");
    expect(refusalRows()).toHaveLength(0);

    // A concurrent writer wins the instance: the abort is refused with a version conflict.
    vi.spyOn(runtime.instanceStore, "updateFrontier").mockImplementationOnce(() => {
      throw new WorkflowInstanceError("instance_version_conflict", "workflow instance advanced concurrently", { instanceId });
    });
    const error = await refusedAbort(instanceId);
    expect(error.code).toBe("instance_version_conflict");
    expect(runtime.instanceStore.getByIdOrThrow(instanceId).status).toBe("failed");
    const answer = answerOf(error);
    expect(answer.committedState).toMatchObject({ status: "failed", livePackets: [] });
    expect(answer.nextAction).toEqual({ action: "resume", command: `rig workflow resume ${instanceId}` });
    expect(answer.ownerNotice).toMatchObject({ state: "reused", kind: "failed_step", qitemId: failedStep[0]!.qitem_id, ownerSession: "lead@lab", noticeState: "pending" });

    // The failed step's own notice is untouched, still the only notice, and nothing new was sent.
    expect(exceptionRows()).toEqual(failedStep);
    expect(refusalRows()).toHaveLength(0);

    // Once the owner has closed the failed-step notice, the same refusal gets its own notice.
    queueRepo.update({ qitemId: failedStep[0]!.qitem_id, actorSession: "lead@lab", state: "done", closureReason: "no-follow-on", transitionNote: "looked" });
    vi.spyOn(runtime.instanceStore, "updateFrontier").mockImplementationOnce(() => {
      throw new WorkflowInstanceError("instance_version_conflict", "workflow instance advanced concurrently", { instanceId });
    });
    expect(answerOf(await refusedAbort(instanceId)).ownerNotice).toMatchObject({ state: "created", kind: "operation_refused", ownerSession: "lead@lab" });
    expect(refusalRows()).toHaveLength(1);
  });

  it("an unresolved branch failure on a live instance advertises resume for that occurrence", async () => {
    const { instanceId, first } = await branchesWithAMissingRow();
    await runtime.project({ instanceId, currentPacketId: first, exit: "failed", actorSession: "left@lab" });
    const answer = answerOf(await refusedAbort(instanceId));
    expect(answer.committedState?.unresolvedFailures).toEqual([{ occurrenceId: first, stepId: "left" }]);
    expect(answer.nextAction).toEqual({ action: "resume", command: `rig workflow resume ${instanceId} --occurrence ${first}` });
    // The branch failure's own notice already holds the owner's obligation.
    expect(answer.ownerNotice).toMatchObject({ state: "reused", kind: "failed_step", ownerSession: "lead@lab" });
    expect(refusalRows()).toHaveLength(0);
  });

  it("a claim between two refusals: the old notice is reused, its scope is named, and committedState is the fresh read", async () => {
    const created = await runtime.instantiate({ specPath: spec(SERIAL, "serial.yaml"), rootObjective: "refusal", createdBySession: "ops@lab" });
    const instanceId = created.instance.instanceId;
    const fence = () => vi.spyOn(queueRepo, "updateWithinTransaction").mockImplementationOnce(() => {
      throw new QueueRepositoryError("qitem_fenced", "fenced: awaiting reconciliation");
    });
    fence();
    const first = answerOf(await refusedAbort(instanceId));
    const version = runtime.instanceStore.getByIdOrThrow(instanceId).version;
    await queueRepo.claim({ qitemId: created.entryQitemId, destinationSession: "producer@lab" });
    expect(runtime.instanceStore.getByIdOrThrow(instanceId).version).toBe(version);
    fence();
    const second = answerOf(await refusedAbort(instanceId));
    expect(second.committedState?.livePackets[0]).toMatchObject({ packetId: created.entryQitemId, queueState: "in-progress" });
    expect(second.ownerNotice).toMatchObject({ state: "reused", qitemId: first.ownerNotice!.qitemId, noticeState: "pending" });
    expect(second.ownerNotice?.message).toContain(`This abort refusal (qitem_fenced) of the instance at active, version ${version}, already has notice`);
    expect(second.ownerNotice?.message).toContain("committedState here is the current read");
    expect(second.ownerNotice?.message).not.toContain("same committed state");
    expect(refusalRows()).toHaveLength(1);
  });

  it("a live route the queue refused reaches the declared owner, not the caller, through the HTTP route", async () => {
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("workflowRuntime" as never, runtime); await next(); });
    app.route("/api/workflow", workflowRoutes());
    const created = await runtime.instantiate({ specPath: spec(SERIAL, "serial.yaml"), rootObjective: "refusal", createdBySession: "ops@lab" });
    const instanceId = created.instance.instanceId;
    const before = runtime.instanceStore.getByIdOrThrow(instanceId);
    vi.spyOn(queueRepo, "updateWithinTransaction").mockImplementation(() => {
      throw new QueueRepositoryError("qitem_fenced", "fenced: awaiting reconciliation");
    });
    const res = await app.request(`/api/workflow/${instanceId}/route`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-openrig-session": "pat@lab" },
      body: JSON.stringify({ toSession: "reviewer@lab", reason: "move the work" }),
    });
    vi.restoreAllMocks();
    expect(res.status).toBe(500);
    const body = await res.json() as Record<string, any>;
    expect(body).toMatchObject({
      error: "qitem_fenced",
      committedState: { status: "active", version: before.version, livePackets: [{ packetId: created.entryQitemId, queueState: "pending" }] },
      nextAction: { action: "project" },
      ownerNotice: { state: "created", kind: "operation_refused", ownerSession: "lead@lab" },
    });
    expect(queueRepo.getById(created.entryQitemId)).toMatchObject({ state: "pending", destinationSession: "producer@lab" });
    expect(runtime.instanceStore.getByIdOrThrow(instanceId)).toMatchObject({ version: before.version, currentFrontier: [created.entryQitemId] });
    const rows = refusalRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ destination_session: "lead@lab", source_session: "pat@lab" });
    expect(rows[0]!.body).toContain(`attempted: rig workflow route ${instanceId} --to reviewer@lab by pat@lab, reason: move the work`);
    expect(rows[0]!.summary).toBe(`workflow route refused for instance ${instanceId} (qitem_fenced); the instance is still active`);
  });

  it("a failed step whose close was refused reaches the owner, since no failed-step notice could be recorded", async () => {
    const created = await runtime.instantiate({ specPath: spec(SERIAL, "serial.yaml"), rootObjective: "refusal", createdBySession: "ops@lab" });
    const instanceId = created.instance.instanceId;
    vi.spyOn(queueRepo, "updateWithinTransaction").mockImplementationOnce(() => {
      throw new QueueRepositoryError("qitem_fenced", "fenced: awaiting reconciliation");
    });
    let error: Refusal | undefined;
    try {
      await runtime.project({ instanceId, currentPacketId: created.entryQitemId, exit: "failed", resultNote: "fixture broke", actorSession: "producer@lab" });
    } catch (caught) { error = caught as Refusal; }
    expect(error?.code).toBe("qitem_fenced");
    expect(runtime.instanceStore.getByIdOrThrow(instanceId).status).toBe("active");
    expect(exceptionRows().filter((row) => row.tags.includes("exception:unmapped_failed"))).toHaveLength(0);
    const answer = answerOf(error!);
    // The refused project isn't the advice; with no failure recorded, inspecting is.
    expect(answer.nextAction).toEqual({ action: "inspect", command: `rig workflow show ${instanceId}` });
    expect(answer.ownerNotice).toMatchObject({ state: "created", ownerSession: "lead@lab" });
    expect(refusalRows()[0]!.body).toContain(`attempted: rig workflow project of packet ${created.entryQitemId} with exit failed by producer@lab`);
  });

  it("a refused resume names the open failed-step notice, never advertises resume again, and notifies once it is closed", async () => {
    const created = await runtime.instantiate({ specPath: spec(SERIAL, "serial.yaml"), rootObjective: "refusal", createdBySession: "ops@lab" });
    const instanceId = created.instance.instanceId;
    await runtime.project({ instanceId, currentPacketId: created.entryQitemId, exit: "failed", actorSession: "producer@lab" });
    const failedStep = exceptionRows();
    const conflict = () => vi.spyOn(runtime.instanceStore, "updateFrontier").mockImplementationOnce(() => {
      throw new WorkflowInstanceError("instance_version_conflict", "workflow instance advanced concurrently", { instanceId });
    });
    const resume = async () => {
      try { await runtime.resume({ instanceId, actorSession: "pat@lab" }); } catch (caught) { return caught as Refusal; }
      throw new Error("the resume was not refused");
    };
    conflict();
    const first = await resume();
    expect(first.code).toBe("instance_version_conflict");
    expect(runtime.instanceStore.getByIdOrThrow(instanceId).status).toBe("failed");
    expect(answerOf(first)).toMatchObject({
      nextAction: { action: "inspect", command: `rig workflow show ${instanceId}` },
      ownerNotice: { state: "reused", kind: "failed_step", qitemId: failedStep[0]!.qitem_id },
    });
    expect(exceptionRows()).toEqual(failedStep);
    expect(refusalRows()).toHaveLength(0);

    queueRepo.update({ qitemId: failedStep[0]!.qitem_id, actorSession: "lead@lab", state: "done", closureReason: "no-follow-on", transitionNote: "looked" });
    conflict();
    expect(answerOf(await resume()).ownerNotice).toMatchObject({ state: "created", kind: "operation_refused", ownerSession: "lead@lab" });
    expect(refusalRows()).toHaveLength(1);
  });

  it("a revision refused at its write reaches the owner; a malformed or stale one, which only its caller can correct, does not", async () => {
    const root = join(dir, "lifecycle");
    const mission = join(root, "missions", "trial");
    mkdirSync(join(mission, "slices", "01-child"), { recursive: true });
    const project = { kind: "project", metadata: { id: "trial" }, lifecycle: { profile: "release", profiles: { release: { required_steps: ["plan", "finish"], workflow: {
      entry: { role: "owner" }, roles: { owner: { preferred_targets: ["owner@lab"] }, lead: { preferred_targets: ["lead@lab"] } },
      exception_routing: { orchestrator_role: "lead" },
      steps: [
        { id: "plan", actor_role: "owner", depends_on: [], allowed_exits: ["handoff"], objective: "Choose" },
        { id: "build", actor_role: "owner", depends_on: ["plan"], allowed_exits: ["handoff", "waiting"], objective: "Build" },
        { id: "finish", actor_role: "owner", depends_on: ["build"], allowed_exits: ["done"], objective: "Judge" },
      ],
    } } } } };
    const plan = { kind: "mission", metadata: { name: "trial" }, composition: { slices: [{ ref: "slices/01-child/slice.yaml", order: 10 }] },
      sdlc: { catalog: { address: "first.md" } }, lifecycle: { profile: "release", mode: "extend", workflow: { steps: [] } } };
    const save = () => {
      writeFileSync(join(root, "project.yaml"), YAML.stringify(project));
      writeFileSync(join(mission, "mission.yaml"), YAML.stringify(plan));
    };
    writeFileSync(join(mission, "slices", "01-child", "slice.yaml"),
      YAML.stringify({ kind: "slice", metadata: { id: "child" }, composition: { mission: "../../mission.yaml" } }));
    save();
    const run = await runtime.instantiateLifecycle({ missionPath: mission, operationKey: "entry", rootObjective: "adapt", createdBySession: "owner@lab" });
    const instanceId = run.instance.instanceId;
    await runtime.project({ instanceId, currentPacketId: run.entryQitemId, actorSession: "owner@lab", exit: "handoff", closureEvidence: { evidence_ref: "plan.md" } });
    plan.sdlc.catalog.address = "installed.md"; save();
    const view = runtime.inspectGraph(instanceId);
    const apply = { instanceId, expectedVersion: view.expectedVersion, expectedDigest: view.proposedDigest!, operationKey: view.operationKey!,
      actorSession: "pat@lab", reason: "catalog moved" };
    const revise = async (input: typeof apply) => {
      try { await runtime.reviseGraph(input); } catch (caught) { return caught as Refusal; }
      throw new Error("the revision was not refused");
    };

    const missing = await revise({ ...apply, reason: "" });
    expect(missing.code).toBe("lifecycle_revision_conflict");
    expect(answerOf(missing).ownerNotice).toBeUndefined();
    const stale = await revise({ ...apply, expectedVersion: apply.expectedVersion - 1 });
    expect(stale.code).toBe("lifecycle_revision_conflict");
    expect(stale.message).toContain("progressed since inspection");
    expect(answerOf(stale)).toEqual({ expectedVersion: apply.expectedVersion - 1, actualVersion: apply.expectedVersion });
    expect(refusalRows()).toHaveLength(0);

    // Another writer moves the instance while this revision writes: the revision rolls back and the owner hears of it.
    vi.spyOn(WorkflowInstanceStore.prototype, "reviseLifecycle").mockImplementationOnce(() => {
      throw new WorkflowInstanceError("instance_version_conflict", "Instance progressed during revision; inspect it again.", { instanceId });
    });
    const raced = await revise(apply);
    expect(raced.code).toBe("instance_version_conflict");
    expect(answerOf(raced)).toMatchObject({ committedState: { status: "active", version: apply.expectedVersion },
      ownerNotice: { state: "created", kind: "operation_refused", ownerSession: "lead@lab" } });
    expect(refusalRows()).toHaveLength(1);
    expect(refusalRows()[0]!.body).toContain(`attempted: rig workflow revise ${instanceId} --apply (operation key ${apply.operationKey}) by pat@lab, reason: catalog moved`);
    // Nothing was adopted, so the same apply still works.
    expect((await runtime.reviseGraph(apply)).replayed).toBe(false);
  });

  it("a refusal that only asks the caller to correct its request keeps its answer and notifies no one", async () => {
    const created = await runtime.instantiate({ specPath: spec(BRANCHES, "branches.yaml"), rootObjective: "refusal", createdBySession: "ops@lab" });
    const instanceId = created.instance.instanceId;
    const refused = async (call: () => Promise<unknown>) => {
      try { await call(); } catch (caught) { return caught as Refusal; }
      throw new Error("not refused");
    };
    const wrongExit = await refused(() => runtime.project({ instanceId, currentPacketId: created.entryQitemId, exit: "handoff", actorSession: "root@lab" }));
    expect(wrongExit.code).toBe("exit_not_allowed");
    await runtime.project({ instanceId, currentPacketId: created.entryQitemId, exit: "done", actorSession: "root@lab" });
    const stalePacket = await refused(() => runtime.project({ instanceId, currentPacketId: created.entryQitemId, exit: "done", actorSession: "root@lab" }));
    expect(stalePacket.code).toBe("packet_not_on_frontier");
    const unnamedPacket = await refused(() => runtime.route({ instanceId, toSession: "right@lab", actorSession: "pat@lab" }));
    expect(unnamedPacket.code).toBe("frontier_packet_required");
    const notFailed = await refused(() => runtime.resume({ instanceId, actorSession: "pat@lab" }));
    expect(notFailed.code).toBe("instance_not_failed");
    for (const error of [wrongExit, stalePacket, unnamedPacket, notFailed]) {
      expect(answerOf(error)).not.toHaveProperty("ownerNotice");
      expect(answerOf(error)).not.toHaveProperty("committedState");
    }
    expect(refusalRows()).toHaveLength(0);
  });

  it("a terminal instance gets no notice and never a resume, even with an unresolved failure on record", async () => {
    const serial = await runtime.instantiate({ specPath: spec(SERIAL, "serial.yaml"), rootObjective: "done", createdBySession: "ops@lab" });
    const handoff = await runtime.project({ instanceId: serial.instance.instanceId, currentPacketId: serial.entryQitemId, exit: "handoff", actorSession: "producer@lab" });
    await runtime.project({ instanceId: serial.instance.instanceId, currentPacketId: handoff.nextQitemId!, exit: "done", actorSession: "reviewer@lab" });
    const completed = await refusedAbort(serial.instance.instanceId);
    expect(completed.code).toBe("instance_not_abortable");
    expect(answerOf(completed)).toMatchObject({
      committedState: { status: "completed" },
      nextAction: { action: "inspect", command: `rig workflow show ${serial.instance.instanceId}` },
      ownerNotice: { state: "not_needed" },
    });

    const branches = await runtime.instantiate({ specPath: spec(BRANCHES, "branches.yaml"), rootObjective: "abort", createdBySession: "ops@lab" });
    const id = branches.instance.instanceId;
    await runtime.project({ instanceId: id, currentPacketId: branches.entryQitemId, exit: "done", actorSession: "root@lab" });
    const left = runtime.inspect(id).frontier.find((packet) => packet.stepId === "left")!.packetId;
    await runtime.project({ instanceId: id, currentPacketId: left, exit: "failed", actorSession: "left@lab" });
    await runtime.abort({ instanceId: id, reason: "stopped", actorSession: "ops@lab" });
    const aborted = answerOf(await refusedAbort(id));
    expect(aborted.committedState).toMatchObject({ status: "aborted", unresolvedFailures: [{ occurrenceId: left, stepId: "left" }] });
    expect(aborted.nextAction).toEqual({ action: "inspect", command: `rig workflow show ${id}` });
    expect(aborted.ownerNotice?.state).toBe("not_needed");
    expect(refusalRows()).toHaveLength(0);
  });

  it("an owner nobody can name is explicit in the answer, and no recipient is invented", async () => {
    db.close();
    build(() => {
      throw new WorkflowHumanDestinationError({ state: "missing", addresses: [] },
        "Workflow human fallback needs one registered human, or a default when several exist. No human destination was invented.");
    });
    const unrouted = BRANCHES.replace("  exception_routing: { orchestrator_role: lead }\n", "").replace("refusal-branches", "refusal-unrouted");
    const created = await runtime.instantiate({ specPath: spec(unrouted, "unrouted.yaml"), rootObjective: "refusal", createdBySession: "ops@lab" });
    vi.spyOn(queueRepo, "updateWithinTransaction").mockImplementationOnce(() => {
      throw new QueueRepositoryError("qitem_fenced", "fenced: awaiting reconciliation");
    });
    const error = await refusedAbort(created.instance.instanceId);
    expect(error.code).toBe("qitem_fenced");
    const answer = answerOf(error);
    expect(answer.ownerNotice).toMatchObject({ state: "owner_unresolved", details: { state: "missing" } });
    expect(answer.ownerNotice?.message).toContain("no recipient was invented. Why: Workflow human fallback needs one registered human");
    expect(answer.committedState?.status).toBe("active");
    expect(refusalRows()).toHaveLength(0);
  });

  it("input that never named a known instance notifies no one", async () => {
    const created = await runtime.instantiate({ specPath: spec(SERIAL, "serial.yaml"), rootObjective: "refusal", createdBySession: "ops@lab" });
    const blank = await refusedAbort(created.instance.instanceId, "pat@lab", "   ");
    expect(blank.code).toBe("abort_reason_required");
    expect(answerOf(blank).ownerNotice).toBeUndefined();
    const unknown = await refusedAbort("wf-does-not-exist");
    expect(unknown.code).toBe("instance_not_found");
    expect(answerOf(unknown).ownerNotice).toBeUndefined();
    expect(refusalRows()).toHaveLength(0);
    expect(runtime.instanceStore.getByIdOrThrow(created.instance.instanceId).status).toBe("active");
  });

  it("the HTTP route returns the refusal with the owner notice beside it; malformed and unknown requests carry none", async () => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("workflowRuntime" as never, runtime);
      await next();
    });
    app.route("/api/workflow", workflowRoutes());
    const abort = (id: string, body: Record<string, unknown>) => app.request(`/api/workflow/${id}/abort`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });

    const { instanceId } = await branchesWithAMissingRow();
    const refused = await abort(instanceId, { reason: "customer withdrew", actorSession: "pat@lab" });
    expect(refused.status).toBe(404);
    const body = await refused.json() as Record<string, any>;
    expect(body).toMatchObject({
      error: "packet_not_found",
      instanceId,
      committedState: { status: "active" },
      nextAction: { action: "inspect" },
      ownerNotice: { state: "created", ownerSession: "lead@lab" },
    });
    const repeat = await (await abort(instanceId, { reason: "customer withdrew", actorSession: "pat@lab" })).json() as Record<string, any>;
    expect(repeat.ownerNotice).toMatchObject({ state: "reused", qitemId: body.ownerNotice.qitemId });

    const missingReason = await abort(instanceId, { actorSession: "pat@lab" });
    expect(missingReason.status).toBe(400);
    expect(await missingReason.json()).not.toHaveProperty("ownerNotice");
    const unknown = await abort("wf-does-not-exist", { reason: "stop", actorSession: "pat@lab" });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: "instance_not_found" });
    expect(refusalRows()).toHaveLength(1);
  });
});
