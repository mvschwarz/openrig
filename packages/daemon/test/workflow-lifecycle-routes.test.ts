import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WorkflowRuntime } from "../src/domain/workflow-runtime.js";
import { buildExecutionView } from "../src/domain/execution-view.js";
import { workflowRoutes } from "../src/routes/workflow.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const PARALLEL_SPEC = `workflow:
  id: route-parallel
  version: 1
  entry: { role: root }
  exception_routing: { default: orchestrator, orchestrator_role: root }
  roles:
    root: { preferred_targets: [root@rig] }
    left: { preferred_targets: [left@rig] }
    right: { preferred_targets: [right@rig] }
  steps:
    - { id: root, actor_role: root, allowed_exits: [done, failed] }
    - { id: left, actor_role: left, depends_on: [root], allowed_exits: [done, failed] }
    - { id: right, actor_role: right, depends_on: [root], allowed_exits: [done, failed] }
`;

describe("S06 lifecycle HTTP surface", () => {
  let db: Database.Database;
  let app: Hono;
  let runtime: WorkflowRuntime;
  let root: string;
  let missionDir: string;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    const bus = new EventBus(db);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    const queue = new QueueRepository(db, bus, { validateRig: () => true });
    queue.attachOutbox(new OutboxHandler(db));
    runtime = new WorkflowRuntime({ db, eventBus: bus, queueRepo: queue });
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("eventBus" as never, bus);
      c.set("workflowRuntime" as never, runtime);
      await next();
    });
    app.route("/api/workflow", workflowRoutes());

    root = mkdtempSync(join(tmpdir(), "workflow-lifecycle-routes-"));
    missionDir = join(root, "missions", "release-1.0.0");
    mkdirSync(join(missionDir, "slices", "01-build"), { recursive: true });
    writeFileSync(join(root, "project.yaml"), `kind: project\nmetadata: { id: demo }\nlifecycle: { profile: release }\n`);
    writeFileSync(join(missionDir, "mission.yaml"), `kind: mission\nmetadata: { name: release-1.0.0 }\ncomposition:\n  slices:\n    - { ref: slices/01-build/slice.yaml, order: 10 }\n`);
    writeFileSync(join(missionDir, "slices", "01-build", "slice.yaml"), `kind: slice\nmetadata: { id: build }\ncomposition: { mission: ../../mission.yaml }\nexecution:\n  actor_role: builder\n  preferred_targets: [builder@rig]\n  allowed_exits: [done, failed]\n`);
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  function counts(): Record<string, number> {
    return Object.fromEntries(["workflow_specs", "workflow_instances", "queue_items", "queue_transitions", "events"].map((table) => [
      table,
      (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n,
    ]));
  }

  async function failedBranches(count = 1) {
    const specPath = join(root, "occurrence-selection.yaml");
    writeFileSync(specPath, PARALLEL_SPEC);
    const created = await runtime.instantiate({ specPath, rootObjective: "owned branch recovery", createdBySession: "orch@rig" });
    await runtime.project({ instanceId: created.instance.instanceId, currentPacketId: created.entryQitemId,
      exit: "done", actorSession: "root@rig" });
    const branches = runtime.inspect(created.instance.instanceId).frontier;
    for (const branch of branches.slice(0, count)) await runtime.project({
      instanceId: created.instance.instanceId, currentPacketId: branch.packetId,
      exit: "failed", actorSession: branch.ownerSession! });
    return { instanceId: created.instance.instanceId, occurrences: branches.slice(0, count).map(branch => branch.packetId) };
  }

  function recoveryRows() {
    return Object.fromEntries(["workflow_instances", "workflow_failure_occurrences", "workflow_frontier_bindings",
      "workflow_step_trails", "queue_items", "queue_transitions", "outbox_entries", "events", "watchdog_jobs"]
      .map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
  }

  it.each([1, 2])("refuses an unknown explicit occurrence with %s failed branches and preserves all recovery state", async count => {
    const failed = await failedBranches(count);
    const before = recoveryRows();
    const response = await app.request(`/api/workflow/${failed.instanceId}/resume`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ occurrenceId: "owned-occurrence-does-not-exist", actorSession: "orch@rig" }),
    });
    const result = await response.json();
    expect(response.status, JSON.stringify({ result, failures: runtime.inspect(failed.instanceId).failures })).toBe(409);
    expect(result).toMatchObject({ error: "failure_occurrence_not_unresolved",
      occurrenceId: "owned-occurrence-does-not-exist" });
    expect(recoveryRows()).toEqual(before);
  });

  it("does not resume a local branch when the requested occurrence belongs to another instance", async () => {
    const target = await failedBranches();
    const other = await failedBranches();
    const before = recoveryRows();
    const response = await app.request(`/api/workflow/${target.instanceId}/resume`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ occurrenceId: other.occurrences[0], actorSession: "orch@rig" }),
    });
    const result = await response.json();
    expect(response.status, JSON.stringify({ result, failures: runtime.inspect(target.instanceId).failures })).toBe(409);
    expect(result).toMatchObject({ error: "failure_occurrence_not_unresolved", occurrenceId: other.occurrences[0] });
    expect(recoveryRows()).toEqual(before);
  });

  it.each(["", "  "])("an empty named owner (%j) redrives to the resolved owner and says why", async ownerSession => {
    const failed = await failedBranches();
    const roleSeat = (db.prepare(`SELECT destination_session FROM queue_items WHERE qitem_id = ?`)
      .get(failed.occurrences[0]) as { destination_session: string }).destination_session;
    const response = await app.request(`/api/workflow/${failed.instanceId}/resume`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorSession: "orch@rig", ownerSession }),
    });
    expect(response.status).toBe(200);
    const resumed = await response.json() as { newPacketId: string };
    expect(resumed).toMatchObject({ ownerSession: roleSeat, ownerSource: "resolved", ownerNote: "--owner was empty; the owner was resolved" });
    expect(db.prepare(`SELECT destination_session FROM queue_items WHERE qitem_id = ?`).get(resumed.newPacketId))
      .toEqual({ destination_session: roleSeat });
  });

  it("still selects the sole omitted occurrence and absorbs its explicit replay", async () => {
    const failed = await failedBranches();
    const response = await app.request(`/api/workflow/${failed.instanceId}/resume`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorSession: "orch@rig", decision: "retry the sole failed branch" }),
    });
    expect(response.status).toBe(200);
    const resumed = await response.json() as { newPacketId: string };
    expect(runtime.inspect(failed.instanceId).failures).toMatchObject([
      { occurrenceId: failed.occurrences[0], status: "resolved", redrivePacketId: resumed.newPacketId },
    ]);
    const before = recoveryRows();
    const replay = await app.request(`/api/workflow/${failed.instanceId}/resume`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ occurrenceId: failed.occurrences[0], actorSession: "orch@rig", decision: "retry the sole failed branch" }),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ newPacketId: resumed.newPacketId, absorbedReplay: true });
    expect(recoveryRows()).toEqual(before);
  });

  it("compiles read-only, instantiates once, replays once, and rejects changed source bytes", async () => {
    const beforeCompile = counts();
    const compile = await app.request("/api/workflow/compile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ missionPath: missionDir, operationKey: "release-op" }),
    });
    expect(compile.status).toBe(200);
    expect(await compile.json()).toMatchObject({ eligible: true, identity: { project: "demo", mission: "release-1.0.0" } });
    expect(counts()).toEqual(beforeCompile);

    const request = {
      missionPath: missionDir,
      operationKey: "release-op",
      rootObjective: "ship",
      createdBySession: "orch@rig",
    };
    const first = await app.request("/api/workflow/instantiate-lifecycle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    expect(first.status).toBe(201);
    const firstBody = await first.json() as { instance: { instanceId: string; workflowName: string; workflowVersion: string }; entryQitemId: string };
    const execution = await buildExecutionView({
      db,
      slicesRoot: () => join(root, "missions"),
      rigsRoot: () => join(root, "rigs"),
      buildInfo: { semver: null, commit: null, dirty: null, builtAt: null },
    }, { mission: "release-1.0.0" }) as { lifecycle_instances: Array<Record<string, unknown>> };
    expect(execution.lifecycle_instances).toMatchObject([{
      instance_id: firstBody.instance.instanceId,
      status: "active",
      operation_key: "release-op",
      frontier_packets: [{ packet_id: firstBody.entryQitemId, step_id: "build", owner: "builder@rig", queue_state: "pending" }],
      failure_occurrences: [],
      unknowns: [],
    }]);
    const beforeReplay = counts();
    const replay = await app.request("/api/workflow/instantiate-lifecycle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ replayed: true, instance: { instanceId: firstBody.instance.instanceId }, entryQitemId: firstBody.entryQitemId });
    expect(counts()).toEqual(beforeReplay);

    writeFileSync(join(missionDir, "slices", "01-build", "slice.yaml"), `kind: slice\nmetadata: { id: build }\ncomposition: { mission: ../../mission.yaml }\nexecution:\n  actor_role: builder\n  preferred_targets: [builder@rig]\n  allowed_exits: [done, failed]\n  objective: changed bytes\n`);
    const conflict = await app.request("/api/workflow/instantiate-lifecycle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: "lifecycle_operation_conflict" });
    expect(counts()).toEqual(beforeReplay);

    const changed = await app.request("/api/workflow/instantiate-lifecycle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...request, operationKey: "release-op-2" }),
    });
    expect(changed.status).toBe(201);
    const changedBody = await changed.json() as { instance: { workflowVersion: string } };
    expect(changedBody.instance.workflowVersion).not.toBe(firstBody.instance.workflowVersion);
    expect(runtime.specCache.getByNameVersion(firstBody.instance.workflowName, firstBody.instance.workflowVersion)?.spec.steps[0]?.objective).toBeUndefined();
    expect(runtime.specCache.getByNameVersion(firstBody.instance.workflowName, changedBody.instance.workflowVersion)?.spec.steps[0]?.objective).toBe("changed bytes");
  });

  it("exposes packet-addressed route, occurrence-addressed resume, and global abort", async () => {
    const specPath = join(root, "parallel.yaml");
    writeFileSync(specPath, PARALLEL_SPEC);
    const create = await app.request("/api/workflow/instantiate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ specPath, rootObjective: "parallel", createdBySession: "orch@rig" }),
    });
    const created = await create.json() as { instance: { instanceId: string }; entryQitemId: string };
    expect(create.status, JSON.stringify(created)).toBe(201);
    const initialProjection = await app.request("/api/workflow/project", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ instanceId: created.instance.instanceId, currentPacketId: created.entryQitemId, exit: "done", actorSession: "root@rig" }),
    });
    expect(initialProjection.status, JSON.stringify(await initialProjection.json())).toBe(200);
    const show = await app.request(`/api/workflow/${created.instance.instanceId}`);
    expect(show.status).toBe(200);
    const shown = await show.json() as { frontierPackets: Array<{ packetId: string; stepId: string; ownerSession: string }> };
    expect(shown.frontierPackets).toHaveLength(2);
    const beforeAmbiguousRoute = counts();
    const ambiguousRoute = await app.request(`/api/workflow/${created.instance.instanceId}/route`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ toSession: "left2@rig", actorSession: "orch@rig" }),
    });
    expect(ambiguousRoute.status).toBe(409);
    expect(await ambiguousRoute.json()).toMatchObject({ error: "frontier_packet_required", candidates: expect.any(Array) });
    expect(counts()).toEqual(beforeAmbiguousRoute);

    const left = shown.frontierPackets.find((packet) => packet.stepId === "left")!;
    const right = shown.frontierPackets.find((packet) => packet.stepId === "right")!;
    const routed = await app.request(`/api/workflow/${created.instance.instanceId}/route`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ packetId: left.packetId, toSession: "left2@rig", actorSession: "orch@rig" }),
    });
    expect(routed.status).toBe(200);
    const routedBody = await routed.json() as { newPacketId: string };
    for (const packetId of [routedBody.newPacketId, right.packetId]) {
      const current = await app.request(`/api/workflow/${created.instance.instanceId}`);
      expect(current.status).toBe(200);
      const packet = (await current.json() as { frontierPackets: Array<{ packetId: string; ownerSession: string }> }).frontierPackets.find((item) => item.packetId === packetId)!;
      const projected = await app.request("/api/workflow/project", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ instanceId: created.instance.instanceId, currentPacketId: packetId, exit: "failed", actorSession: packet.ownerSession }),
      });
      const projection = await projected.json();
      expect(projected.status, JSON.stringify(projection)).toBe(200);
    }
    const failedResponse = await app.request(`/api/workflow/${created.instance.instanceId}`);
    expect(failedResponse.status).toBe(200);
    const failed = await failedResponse.json() as { failureOccurrences: Array<{ occurrenceId: string }> };
    expect(failed.failureOccurrences).toHaveLength(2);
    const ambiguousResume = await app.request(`/api/workflow/${created.instance.instanceId}/resume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorSession: "orch@rig" }),
    });
    expect(ambiguousResume.status).toBe(409);
    expect(await ambiguousResume.json()).toMatchObject({ error: "failure_occurrence_required", candidates: expect.any(Array) });

    const resumed = await app.request(`/api/workflow/${created.instance.instanceId}/resume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorSession: "orch@rig", occurrenceId: failed.failureOccurrences[0]!.occurrenceId, decision: "retry left" }),
    });
    expect(resumed.status).toBe(200);
    const replayConflict = await app.request(`/api/workflow/${created.instance.instanceId}/resume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorSession: "orch@rig", occurrenceId: failed.failureOccurrences[0]!.occurrenceId, decision: "different retry" }),
    });
    expect(replayConflict.status).toBe(409);
    expect(await replayConflict.json()).toMatchObject({ error: "failure_occurrence_replay_conflict" });
    const aborted = await app.request(`/api/workflow/${created.instance.instanceId}/abort`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorSession: "orch@rig", reason: "operator stopped" }),
    });
    expect(aborted.status).toBe(200);
    expect(await aborted.json()).toMatchObject({ status: "aborted", closedPacketIds: expect.any(Array) });
    expect(await (await app.request(`/api/workflow/${created.instance.instanceId}`)).json()).toMatchObject({ status: "aborted", frontierPackets: [] });
  });

  it("maps generated_spec_identity_collision on /instantiate-lifecycle to HTTP 409 (never 500)", async () => {
    const compiled = runtime.compileLifecycle(missionDir, "collision-op");
    expect(compiled.eligible).toBe(true);
    const spec = compiled.workflowSpec!;
    db.prepare(
      `INSERT INTO workflow_specs (
         spec_id, name, version, purpose, target_rig, roles_json, steps_json,
         coordination_terminal_turn_rule, source_path, source_hash, cached_at
       ) VALUES (?, ?, ?, NULL, NULL, '{}', '[]', 'hot_potato', ?, ?, ?)`,
    ).run("spec-collision-seed", spec.id, spec.version, "/conflicting/spec.yaml", "different-source-hash", new Date().toISOString());

    const before = counts();
    const seededRow = db.prepare(`SELECT * FROM workflow_specs WHERE spec_id = ?`).get("spec-collision-seed");
    const res = await app.request("/api/workflow/instantiate-lifecycle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        missionPath: missionDir,
        operationKey: "collision-op",
        rootObjective: "ship",
        createdBySession: "orch@rig",
      }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "generated_spec_identity_collision",
      sourceHash: compiled.compiledInputDigest,
      cachedSourceHash: "different-source-hash",
    });
    expect(counts()).toEqual(before);
    expect(db.prepare(`SELECT * FROM workflow_specs WHERE spec_id = ?`).get("spec-collision-seed")).toEqual(seededRow);
  });

  it("maps concurrent WorkflowInstanceError failure_occurrence_not_unresolved on /resume to HTTP 409 (never 500)", async () => {
    const failed = await failedBranches(1);
    const occurrenceId = failed.occurrences[0]!;
    const realList = runtime.instanceStore.listFailureOccurrences.bind(runtime.instanceStore);
    const resolveSpy = vi.spyOn(runtime.instanceStore, "resolveFailureOccurrence");
    let afterWinner: ReturnType<typeof recoveryRows> | undefined;
    let reads = 0;
    vi.spyOn(runtime.instanceStore, "listFailureOccurrences").mockImplementation((id, status) => {
      reads += 1;
      const rows = realList(id, status);
      if (reads === 2) {
        // Commit the winning resolution after resumeFailureOccurrence's pre-check read
        // and before the losing transaction executes resolveFailureOccurrence().
        db.prepare(
          `UPDATE workflow_failure_occurrences SET status = 'resolved' WHERE instance_id = ? AND occurrence_id = ?`,
        ).run(id, occurrenceId);
        afterWinner = recoveryRows();
      }
      return rows;
    });
    try {
      const res = await app.request(`/api/workflow/${failed.instanceId}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ occurrenceId, actorSession: "orch@rig", decision: "retry" }),
      });
      expect(resolveSpy).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: "failure_occurrence_not_unresolved",
        instanceId: failed.instanceId,
        occurrenceId,
      });
      expect(afterWinner).toBeDefined();
      expect(recoveryRows()).toEqual(afterWinner);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
