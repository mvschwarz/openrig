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
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { workflowSpecsSchema } from "../src/db/migrations/033_workflow_specs.js";
import { workflowInstancesSchema } from "../src/db/migrations/034_workflow_instances.js";
import { workflowStepTrailsSchema } from "../src/db/migrations/035_workflow_step_trails.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WorkflowRuntime } from "../src/domain/workflow-runtime.js";
import { workflowRoutes } from "../src/routes/workflow.js";
// OPR.0.4.6.FAC1 (guard code-review blocker at 6e991a9d): route-level
// regressions for the new bound-rig HTTP status mapping.
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { queueItemEvidenceRefSchema } from "../src/db/migrations/048_queue_item_evidence_ref.js";
import { workflowInstanceVersionSchema } from "../src/db/migrations/049_workflow_instance_version.js";
import { workflowSpecJsonSchema } from "../src/db/migrations/050_workflow_spec_json.js";
import { workflowResumeSchema } from "../src/db/migrations/051_workflow_resume.js";
import { workflowInstanceBoundRigSchema } from "../src/db/migrations/052_workflow_instance_bound_rig.js";
import { workflowInstanceScopeSchema } from "../src/db/migrations/110_workflow_instance_scope.js";
import { workflowRunTitleSchema } from "../src/db/migrations/194_workflow_run_title.js";
import { workflowLifecycleParallelSchema } from "../src/db/migrations/079_workflow_lifecycle_parallel.js";

const SPEC = `workflow:
  id: routes-fixture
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
    - id: review
      actor_role: reviewer
      allowed_exits:
        - done
  invariants:
    allowed_exits:
      - handoff
      - done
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

describe("workflow routes (PL-004 Phase D)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let runtime: WorkflowRuntime;
  let app: Hono;
  let tmp: string;
  let specPath: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      outboxEntriesSchema,
      coreSchema, eventsSchema,
      queueItemsSchema, queueTransitionsSchema,
      workflowSpecsSchema, workflowInstancesSchema, workflowStepTrailsSchema,
      workflowInstanceBoundRigSchema, workflowInstanceScopeSchema,
    ]);
    bus = new EventBus(db);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    const queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
    // P34: the W1 seam is fail-closed (MF2) — a nudge-intended terminal
    // close needs a SAME-DB intent store to make its wake durable.
    queueRepo.attachOutbox(new OutboxHandler(db));
    runtime = new WorkflowRuntime({ db, eventBus: bus, queueRepo });
    app = buildApp({ eventBus: bus, runtime });
    tmp = mkdtempSync(join(tmpdir(), "wf-routes-"));
    specPath = join(tmp, "spec.yaml");
    writeFileSync(specPath, SPEC);
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("normalizes titles without preventing starts and reports what was stored", async () => {
    migrate(db, [queueItemSummarySchema, workflowRunTitleSchema]);
    const queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
    queueRepo.attachOutbox(new OutboxHandler(db));
    runtime = new WorkflowRuntime({ db, eventBus: bus, queueRepo });
    app = buildApp({ eventBus: bus, runtime });
    const request = (runTitle: unknown) => app.request("/api/workflow/instantiate", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ specPath, rootObjective: "full objective", createdBySession: "ops@rig", runTitle }),
    });
    for (const [input, expected] of [["", null], ["  ", null], ["two\nlines\u009fhere", "two lines here"], ["x".repeat(121), "x".repeat(120)], [123, null], ["  Release  ", "Release"]] as const) {
      const response = await request(input);
      expect(response.status).toBe(201);
      const result = await response.json();
      expect(result.instance.runTitle).toBe(expected);
      expect(queueRepo.getById(result.entryQitemId)?.summary).toBe(expected ? `${expected} — produce` : null);
      expect(result.advisories).toEqual(expect.arrayContaining([expect.stringContaining(expected ? JSON.stringify(expected) : "untitled")]));
      expect(result.scopeIgnored).toBeUndefined();
    }
    const unchanged = await request("Release");
    expect((await unchanged.json()).advisories ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining("title normalized")]));
  });

  it("POST /validate returns ok=true for a valid spec", async () => {
    const res = await app.request("/api/workflow/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ specPath }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; summary: { entryRole: string | null } };
    expect(body.ok).toBe(true);
    expect(body.summary.entryRole).toBe("producer");
  });

  it("POST /validate returns 404 for missing file", async () => {
    const res = await app.request("/api/workflow/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ specPath: join(tmp, "missing.yaml") }),
    });
    expect(res.status).toBe(404);
  });

  it("POST /instantiate returns 201 with instance + entry qitem", async () => {
    const res = await app.request("/api/workflow/instantiate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ specPath, rootObjective: "test", createdBySession: "ops@rig" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { instance: { instanceId: string }; entryQitemId: string };
    expect(body.instance.instanceId).toMatch(/^[0-9A-Z]{26}$/);
    expect(body.entryQitemId).toBeDefined();
  });

  // OPR.0.3.3.04.1 (AC-3) discriminator-flip: a discovered spec must be
  // instantiable BY NAME (no hidden file path). Pre-fix, instantiate fed the
  // bare name to readThrough -> spec_file_missing (404); post-fix it resolves
  // the name against the seeded cache to the stored sourcePath -> 201.
  it("POST /instantiate resolves a seeded spec BY NAME (AC-3 reachability), not just a literal path", async () => {
    // Seed the spec into the cache the way the starter-spec-loader does at seed
    // time: a readThrough caches `routes-fixture` by name with its sourcePath.
    // (POST /validate no longer seeds: it is read-only since #2726.)
    runtime.specCache.readThrough(specPath);
    // Instantiate by the discovered NAME (no path).
    const res = await app.request("/api/workflow/instantiate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ specPath: "routes-fixture", rootObjective: "by-name", createdBySession: "ops@rig" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { instance: { instanceId: string }; entryQitemId: string };
    expect(body.instance.instanceId).toMatch(/^[0-9A-Z]{26}$/);
    expect(body.entryQitemId).toBeDefined();
  });

  // OPR.0.3.3.04.1: literal-sourcePath fallback preserved. An identifier that is
  // neither a cached name nor an existing file resolves as a literal path and
  // 404s honestly (spec_file_missing) - name-resolution does not mask real
  // missing-path errors.
  it("POST /instantiate falls back to literal sourcePath for an unmatched name (honest 404)", async () => {
    const res = await app.request("/api/workflow/instantiate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ specPath: "no-such-name", rootObjective: "x", createdBySession: "ops@rig" }),
    });
    expect(res.status).toBe(404);
  });

  it("POST /instantiate surfaces queue destination validation as 400", async () => {
    const rejectingQueueRepo = new QueueRepository(db, bus, { validateRig: () => false });
    // P34: the W1 seam is fail-closed (MF2) — a nudge-intended terminal
    // close needs a SAME-DB intent store to make its wake durable.
    rejectingQueueRepo.attachOutbox(new OutboxHandler(db));
    const rejectingRuntime = new WorkflowRuntime({
      db,
      eventBus: bus,
      queueRepo: rejectingQueueRepo,
    });
    const rejectingApp = buildApp({ eventBus: bus, runtime: rejectingRuntime });

    const res = await rejectingApp.request("/api/workflow/instantiate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ specPath, rootObjective: "test", createdBySession: "ops@rig" }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("unknown_destination_rig");
    expect(body.error).not.toBe("internal_error");
    expect(body.message).toContain("producer@rig");
  });

  it("POST /project closes packet + creates next packet", async () => {
    const create = await app.request("/api/workflow/instantiate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ specPath, rootObjective: "x", createdBySession: "ops@rig" }),
    });
    const created = (await create.json()) as { instance: { instanceId: string }; entryQitemId: string };
    const res = await app.request("/api/workflow/project", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        instanceId: created.instance.instanceId,
        currentPacketId: created.entryQitemId,
        exit: "handoff",
        actorSession: "producer@rig",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { nextStepId: string; nextOwnerSession: string };
    expect(body.nextStepId).toBe("review");
    expect(body.nextOwnerSession).toBe("reviewer@rig");
  });

  // R3 fix (guard blocker): exit_not_allowed must surface as HTTP 400
  // (not 500 internal-server-error) with structured details preserved.
  // Asserts no side effects on the public path: queue still pending,
  // instance state unchanged.
  it("POST /project surfaces exit_not_allowed as 400 with structured details + no side effects", async () => {
    const create = await app.request("/api/workflow/instantiate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ specPath, rootObjective: "x", createdBySession: "ops@rig" }),
    });
    const created = (await create.json()) as { instance: { instanceId: string }; entryQitemId: string };

    // Capture pre-rejection state via the public surface.
    const beforeShow = await app.request(`/api/workflow/${created.instance.instanceId}`);
    const beforeInstance = (await beforeShow.json()) as {
      currentFrontier: string[];
      currentStepId: string | null;
      status: string;
    };

    // Attempt exit=done on the produce step (which only allows handoff).
    const res = await app.request("/api/workflow/project", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        instanceId: created.instance.instanceId,
        currentPacketId: created.entryQitemId,
        exit: "done",
        actorSession: "producer@rig",
      }),
    });

    // R3 critical: 400 (NOT 500), structured error code + details preserved.
    expect(res.status).toBe(400);
    expect(res.status).not.toBe(500);
    const body = (await res.json()) as {
      error: string;
      message: string;
      stepId?: string;
      attemptedExit?: string;
      allowedExits?: string[];
    };
    expect(body.error).toBe("exit_not_allowed");
    expect(body.error).not.toBe("internal_error");
    expect(body.message).toContain("produce");
    expect(body.stepId).toBe("produce");
    expect(body.attemptedExit).toBe("done");
    expect(body.allowedExits).toEqual(["handoff"]);

    // No side effects through the public path: instance unchanged.
    const afterShow = await app.request(`/api/workflow/${created.instance.instanceId}`);
    const afterInstance = (await afterShow.json()) as {
      currentFrontier: string[];
      currentStepId: string | null;
      status: string;
    };
    expect(afterInstance.currentFrontier).toEqual(beforeInstance.currentFrontier);
    expect(afterInstance.currentStepId).toBe(beforeInstance.currentStepId);
    expect(afterInstance.status).toBe(beforeInstance.status);
    // Trail still empty (no projected step closure recorded).
    const traceRes = await app.request(`/api/workflow/${created.instance.instanceId}/trace`);
    const trace = (await traceRes.json()) as { trail: Array<unknown> };
    expect(trace.trail).toEqual([]);
  });

  it("GET /list returns all instances", async () => {
    await app.request("/api/workflow/instantiate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ specPath, rootObjective: "x", createdBySession: "ops@rig" }),
    });
    const res = await app.request("/api/workflow/list");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<unknown>;
    expect(body).toHaveLength(1);
  });

  it("GET /list?status=active filters by status", async () => {
    await app.request("/api/workflow/instantiate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ specPath, rootObjective: "x", createdBySession: "ops@rig" }),
    });
    const res = await app.request("/api/workflow/list?status=completed");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<unknown>;
    expect(body).toHaveLength(0);
  });

  it("filters instance scope before the limit and combines exact selectors", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const response = await app.request("/api/workflow/instantiate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ specPath, rootObjective: `item ${i}`, createdBySession: "ops@rig" }) });
      expect(response.status).toBe(201);
      ids.push(((await response.json()) as { instance: { instanceId: string } }).instance.instanceId);
    }
    const update = db.prepare("UPDATE workflow_instances SET scope_json = ?, bound_rig = ?, created_at = ? WHERE instance_id = ?");
    update.run(JSON.stringify({ project: "p", mission: "other", slice: "s", tags: ["review"] }), "rig", "2026-01-01", ids[0]);
    update.run(JSON.stringify({ project: "p", mission: "m", slice: "s", tags: ["review", "ready"] }), "rig", "2026-01-02", ids[1]);
    update.run(JSON.stringify({ project: "p", mission: "m", slice: "s", tags: ["review"] }), "rig", "2026-01-03", ids[2]);
    const result = await app.request("/api/workflow/list?status=active&project=p&mission=m&slice=s&rig=rig&name=routes-fixture&tag=review&tag=ready&limit=1");
    expect(result.status).toBe(200);
    expect(((await result.json()) as Array<{ instanceId: string }>).map((row) => row.instanceId)).toEqual([ids[1]]);
    const allTags = await app.request("/api/workflow/list?status=active&project=p&mission=m&slice=s&rig=rig&name=routes-fixture&tag=review&tag=ready");
    expect(allTags.status).toBe(200);
    expect(((await allTags.json()) as Array<{ instanceId: string }>).map((row) => row.instanceId)).toEqual([ids[1]]);
    expect((await app.request("/api/workflow/list?limit=0")).status).toBe(400);
    expect((await app.request("/api/workflow/list?tag=")).status).toBe(400);
  });

  it("GET /:instance_id returns 404 for unknown id", async () => {
    const res = await app.request("/api/workflow/unknown-id");
    expect(res.status).toBe(404);
  });

  it("GET /:instance_id returns instance for known id", async () => {
    const create = await app.request("/api/workflow/instantiate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ specPath, rootObjective: "x", createdBySession: "ops@rig" }),
    });
    const created = (await create.json()) as { instance: { instanceId: string } };
    const res = await app.request(`/api/workflow/${created.instance.instanceId}`);
    expect(res.status).toBe(200);
  });

  it("GET /:instance_id/trace returns instance + trail", async () => {
    const create = await app.request("/api/workflow/instantiate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ specPath, rootObjective: "x", createdBySession: "ops@rig" }),
    });
    const created = (await create.json()) as { instance: { instanceId: string } };
    const res = await app.request(`/api/workflow/${created.instance.instanceId}/trace`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { instance: { instanceId: string }; trail: Array<unknown> };
    expect(body.trail).toEqual([]);
  });

  it("GET trace full=true returns every native trail entry while the default remains recent", async () => {
    const created = await runtime.instantiate({ specPath, rootObjective: "full route history", createdBySession: "ops@rig" });
    const instanceId = created.instance.instanceId;
    for (let index = 0; index < 111; index++) {
      runtime.trailLog.record({
        instanceId, stepId: `proof-${index}`, stepRole: "producer", closedAt: "2026-10-13T00:00:00Z",
        closureReason: "done", actorSession: "producer@rig", priorQitemId: created.entryQitemId,
        closureEvidence: { index },
      });
    }
    const completeResponse = await app.request(`/api/workflow/${instanceId}/trace?full=true`);
    expect(completeResponse.status).toBe(200);
    const complete = await completeResponse.json() as { trail: Array<{ closureEvidence: { index: number } }>; trailCompleteness: string };
    expect(complete.trail).toHaveLength(111);
    expect(complete.trailCompleteness).toBe("complete");
    expect(complete.trail.map((entry) => entry.closureEvidence.index)).toEqual(Array.from({ length: 111 }, (_, index) => 110 - index));
    for (const suffix of ["", "?full=false"]) {
      const response = await app.request(`/api/workflow/${instanceId}/trace${suffix}`);
      const recent = await response.json() as { trail: unknown[]; trailCompleteness: string };
      expect(recent.trail).toHaveLength(50);
      expect(recent.trailCompleteness).toBe("recent");
      expect(recent.trail).toEqual(complete.trail.slice(0, 50));
    }
  });

  // Phase A R1 SSE route-order discipline tests.
  it("R1 SSE pattern: GET /api/workflow/sse returns 200 + content-type text/event-stream", async () => {
    const res = await app.request("/api/workflow/sse");
    try {
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
    } finally {
      await res.body?.cancel();
    }
  });

  it("R1 SSE pattern: GET /api/workflow/watch returns 200 + content-type text/event-stream", async () => {
    const res = await app.request("/api/workflow/watch");
    try {
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
    } finally {
      await res.body?.cancel();
    }
  });

  it("R1 SSE pattern: GET /api/workflow/sse does NOT return instance_not_found (route-order regression guard)", async () => {
    const res = await app.request("/api/workflow/sse");
    try {
      expect(res.status).not.toBe(404);
      expect(res.headers.get("content-type") ?? "").not.toContain("application/json");
    } finally {
      await res.body?.cancel();
    }
  });
});

// ── OPR.0.4.6.WF1 guard blocker 1 regression ─────────────────────────

import { vi } from "vitest";
import { workflowInstanceVersionSchema } from "../src/db/migrations/049_workflow_instance_version.js";
import { workflowSpecJsonSchema } from "../src/db/migrations/050_workflow_spec_json.js";

describe("FR-5 route contract: instance_version_conflict is HTTP 409 with expected/actual in the body (guard blocker 1)", () => {
  it("POST /project as the stale concurrent loser returns 409, never 500", async () => {
    const db2 = createDb();
    migrate(db2, [
      outboxEntriesSchema,
      coreSchema,
      eventsSchema,
      queueItemsSchema,
      queueTransitionsSchema,
      workflowSpecsSchema,
      workflowInstancesSchema,
      workflowStepTrailsSchema,
      workflowInstanceVersionSchema,
      workflowSpecJsonSchema,
    ]);
    const bus2 = new EventBus(db2);
    db2.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    const queueRepo2 = new QueueRepository(db2, bus2, { validateRig: () => true });
    // P34: the W1 seam is fail-closed (MF2) — a nudge-intended terminal
    // close needs a SAME-DB intent store to make its wake durable.
    queueRepo2.attachOutbox(new OutboxHandler(db2));
    const runtime2 = new WorkflowRuntime({ db: db2, eventBus: bus2, queueRepo: queueRepo2 });
    const app2 = buildApp({ eventBus: bus2, runtime: runtime2 });
    const tmp2 = mkdtempSync(join(tmpdir(), "wf-route-409-"));
    const specPath2 = join(tmp2, "spec.yaml");
    writeFileSync(specPath2, SPEC);
    try {
      const inst = await runtime2.instantiate({
        specPath: specPath2,
        rootObjective: "route 409 pin",
        createdBySession: "ops@rig",
      });
      // Simulate the race exactly as the unit pin does: the route's
      // project() reads the instance, then a concurrent writer bumps
      // the version before the transaction body runs.
      const realGet = runtime2.instanceStore.getByIdOrThrow.bind(runtime2.instanceStore);
      vi.spyOn(runtime2.instanceStore, "getByIdOrThrow").mockImplementationOnce(
        (id: string) => {
          const stale = realGet(id);
          db2.prepare(
            `UPDATE workflow_instances SET version = version + 1 WHERE instance_id = ?`,
          ).run(id);
          return stale;
        },
      );
      const res = await app2.request("/api/workflow/project", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          instanceId: inst.instance.instanceId,
          currentPacketId: inst.entryQitemId,
          exit: "handoff",
          actorSession: "producer@rig",
        }),
      });
      expect(res.status).toBe(409);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.error).toBe("instance_version_conflict");
      expect(typeof body.expectedVersion).toBe("number");
      expect(typeof body.actualVersion).toBe("number");
      expect(body.actualVersion).toBe((body.expectedVersion as number) + 1);
      vi.restoreAllMocks();
      // Whole-txn rollback: the packet is untouched; a clean retry works.
      const retry = await app2.request("/api/workflow/project", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          instanceId: inst.instance.instanceId,
          currentPacketId: inst.entryQitemId,
          exit: "handoff",
          actorSession: "producer@rig",
        }),
      });
      expect(retry.status).toBe(200);
    } finally {
      db2.close();
      rmSync(tmp2, { recursive: true, force: true });
    }
  });
});

// ── OPR.0.4.6.WF1 guard round-2 blocker regression ───────────────────

describe("FR-7 route contract: strict-validation rejections are structured 400s, never 500s (guard round-2 blocker)", () => {
  let db3: Database.Database;
  let app3: Hono;
  let tmp3: string;

  beforeEach(() => {
    db3 = createDb();
    migrate(db3, [
      outboxEntriesSchema,
      coreSchema,
      eventsSchema,
      queueItemsSchema,
      queueTransitionsSchema,
      workflowSpecsSchema,
      workflowInstancesSchema,
      workflowStepTrailsSchema,
      workflowInstanceVersionSchema,
      workflowSpecJsonSchema,
    ]);
    const bus3 = new EventBus(db3);
    db3.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    const queueRepo3 = new QueueRepository(db3, bus3, { validateRig: () => true });
    // P34: the W1 seam is fail-closed (MF2) — a nudge-intended terminal
    // close needs a SAME-DB intent store to make its wake durable.
    queueRepo3.attachOutbox(new OutboxHandler(db3));
    const runtime3 = new WorkflowRuntime({ db: db3, eventBus: bus3, queueRepo: queueRepo3 });
    app3 = buildApp({ eventBus: bus3, runtime: runtime3 });
    tmp3 = mkdtempSync(join(tmpdir(), "wf-route-400-"));
  });

  afterEach(() => {
    db3.close();
    rmSync(tmp3, { recursive: true, force: true });
  });

  it("POST /validate on a spec with a root sibling of workflow: returns 400 + spec_unknown_key + details", async () => {
    const p = join(tmp3, "root-sibling.yaml");
    writeFileSync(p, SPEC + "extra_root_key: true\n");
    const res = await app3.request("/api/workflow/validate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ specPath: p }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe("spec_unknown_key");
    expect(body.key).toBe("extra_root_key");
    expect(body.path).toBe("(document root)");
  });

  it("POST /validate on an invalid loop_guards.max_hops returns 400 + spec_field_invalid + field details", async () => {
    const p = join(tmp3, "bad-maxhops.yaml");
    writeFileSync(p, SPEC + "  loop_guards:\n    max_hops: nope\n");
    const res = await app3.request("/api/workflow/validate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ specPath: p }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe("spec_field_invalid");
    expect(body.field).toBe("workflow.loop_guards.max_hops");
  });

  it("POST /instantiate hits the same mapper: a strict-validation rejection is 400, never 500", async () => {
    const p = join(tmp3, "bad-instantiate.yaml");
    writeFileSync(p, SPEC + "  loop_guards:\n    max_hops: nope\n");
    const res = await app3.request("/api/workflow/instantiate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        specPath: p,
        rootObjective: "must not 500",
        createdBySession: "ops@rig",
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe("spec_field_invalid");
  });
});

// ── OPR.0.4.6.WF2 (guard blocker 2): the new language/routing failures are
// STRUCTURED 400/409s on the public route surface, never 500s. ──────────────

describe("workflow routes — WF-2 structured error boundaries", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: QueueRepository;
  let runtime: WorkflowRuntime;
  let app: Hono;
  let tmp: string;
  let prevHome: string | undefined;

  beforeEach(async () => {
    db = createDb();
    const { bindingsSessionsSchema } = await import("../src/db/migrations/002_bindings_sessions.js");
    migrate(db, [
      outboxEntriesSchema,
      coreSchema,
      bindingsSessionsSchema, rigArchiveSchema,
      eventsSchema,
      queueItemsSchema,
      queueTransitionsSchema,
      workflowSpecsSchema,
      workflowInstancesSchema,
      workflowStepTrailsSchema,
    ]);
    bus = new EventBus(db);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
    // P34: the W1 seam is fail-closed (MF2) — a nudge-intended terminal
    // close needs a SAME-DB intent store to make its wake durable.
    queueRepo.attachOutbox(new OutboxHandler(db));
    runtime = new WorkflowRuntime({ db, eventBus: bus, queueRepo });
    app = buildApp({ eventBus: bus, runtime });
    tmp = mkdtempSync(join(tmpdir(), "wf2-routes-"));
    prevHome = process.env.OPENRIG_HOME;
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
    if (prevHome === undefined) delete process.env.OPENRIG_HOME;
    else process.env.OPENRIG_HOME = prevHome;
  });

  async function validate(specPath: string): Promise<Response> {
    return app.request("/api/workflow/validate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ specPath }),
    });
  }

  async function instantiate(specPath: string): Promise<Response> {
    return app.request("/api/workflow/instantiate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ specPath, rootObjective: "boundary test", createdBySession: "ops@rig" }),
    });
  }

  it("a registered REMOTE host pin instantiates to 400 host_pin_remote_unsupported naming MH-3 (never 500)", async () => {
    writeFileSync(
      join(tmp, "hosts.yaml"),
      "hosts:\n  - id: vps-1\n    transport: ssh\n    target: vps-1.invalid\n",
    );
    process.env.OPENRIG_HOME = tmp;
    const specPath = join(tmp, "remote.yaml");
    writeFileSync(specPath, `workflow:
  id: rb-remote
  version: 1
  roles:
    a: { preferred_targets: [a@rig] }
  steps:
    - id: s1
      actor_role: a
      host: vps-1
`);
    const res = await instantiate(specPath);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("host_pin_remote_unsupported");
    expect(body.message).toContain("MH-3");
  });

  it("an unsatisfiable harness pin instantiates to 409 harness_pin_unsatisfied (never 500)", async () => {
    const specPath = join(tmp, "harness.yaml");
    writeFileSync(specPath, `workflow:
  id: rb-harness
  version: 1
  roles:
    a: { preferred_targets: [a@rig] }
  steps:
    - id: s1
      actor_role: a
      harness: codex
`);
    // No seeded seat runs codex → structured routing conflict.
    const res = await instantiate(specPath);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("harness_pin_unsatisfied");
  });

  it("gate field/target failures surface as 400 spec_invalid with the named validator issues (never 500)", async () => {
    const specPath = join(tmp, "gate.yaml");
    writeFileSync(specPath, `workflow:
  id: rb-gate
  version: 1
  roles:
    a: { preferred_targets: [a@rig] }
  steps:
    - id: s1
      actor_role: a
      gate:
        target: nobody-anywhere
`);
    const res = await instantiate(specPath);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; issues?: Array<{ code: string }> };
    expect(body.error).toBe("spec_invalid");
    expect(body.issues?.some((i) => i.code === "gate_target_unresolved")).toBe(true);
  });

  it.each([
    {
      name: "legacy steps[].gates list",
      code: "spec_gates_removed",
      expectedPath: "workflow.steps[0].gates",
      yaml: `workflow:
  id: wf2-gates-removed
  version: 1
  roles:
    a: { preferred_targets: [a@rig] }
  steps:
    - id: s1
      actor_role: a
      gates: [human-approval]
`,
    },
    {
      name: "removed next_hop.mode: prefer",
      code: "spec_prefer_mode_removed",
      expectedPath: "workflow.steps[0].next_hop.mode",
      yaml: `workflow:
  id: wf2-prefer-removed
  version: 1
  roles:
    a: { preferred_targets: [a@rig] }
  steps:
    - id: s1
      actor_role: a
      next_hop:
        mode: prefer
`,
    },
    {
      name: "invalid next_hop.on branch key",
      code: "spec_branch_key_invalid",
      expectedPath: "workflow.steps[0].next_hop.on.approved",
      yaml: `workflow:
  id: wf2-branch-key
  version: 1
  roles:
    a: { preferred_targets: [a@rig] }
  steps:
    - id: s1
      actor_role: a
      next_hop:
        on:
          approved: s1
`,
    },
    {
      name: "invalid step harness value",
      code: "spec_harness_invalid",
      expectedPath: "workflow.steps[0].harness",
      yaml: `workflow:
  id: wf2-harness-invalid
  version: 1
  roles:
    a: { preferred_targets: [a@rig] }
  steps:
    - id: s1
      actor_role: a
      harness: terminal
`,
    },
  ])("WF-2 parse rejection ($name) maps to 400 $code on both /validate and /instantiate (never 500)", async ({ code, expectedPath, yaml }) => {
    const specPath = join(tmp, `${code}.yaml`);
    writeFileSync(specPath, yaml);
    for (const run of [validate, instantiate]) {
      const res = await run(specPath);
      expect(res.status).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.error).toBe(code);
      expect(body.path).toBe(expectedPath);
    }
  });
});

// OPR.0.4.6.FAC1 — guard code-review blocker at 6e991a9d: the new bound-rig
// errors are thrown correctly in-domain but were MISSING from the route
// errorResponse mapper, so the public HTTP/CLI surface fell through to 500.
// These route-level regressions drive the REAL public surface (the domain
// tests in workflow-bound-rig / workflow-role-resolution do not) and pin the
// honest status: instantiate authoring-boundary → 400, project live-state
// conflict → 409. (The WF-1/WF-2 "new structured error needs a route-mapper
// entry the moment it exists" class, a third time.)
describe("workflow routes — FAC-1 bound-rig HTTP status mapping (guard blocker 6e991a9d)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let runtime: WorkflowRuntime;
  let app: Hono;
  let rigRepo: RigRepository;
  let podRepo: PodRepository;
  let tmp: string;
  let sessionSeq = 0;

  // Role-only spec (ZERO preferred_targets) so the capability resolver + the
  // structural role-coverage check engage on the bound rig.
  const ROLE_ONLY = `workflow:
  id: fac1-route-roleonly
  version: 1
  entry:
    role: lead
  roles:
    lead: {}
    worker: {}
  steps:
    - id: plan
      actor_role: lead
      allowed_exits:
        - handoff
    - id: build
      actor_role: worker
      allowed_exits:
        - done
`;

  beforeEach(() => {
    db = createFullTestDb();
    migrate(db, [
      outboxEntriesSchema,
      queueItemSummarySchema, queueItemEvidenceRefSchema,
      workflowSpecsSchema, workflowInstancesSchema, workflowStepTrailsSchema,
      workflowInstanceVersionSchema, workflowSpecJsonSchema, workflowResumeSchema,
      workflowInstanceBoundRigSchema,
    ]);
    bus = new EventBus(db);
    const queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
    // P34: the W1 seam is fail-closed (MF2) — a nudge-intended terminal
    // close needs a SAME-DB intent store to make its wake durable.
    queueRepo.attachOutbox(new OutboxHandler(db));
    runtime = new WorkflowRuntime({ db, eventBus: bus, queueRepo });
    app = buildApp({ eventBus: bus, runtime });
    rigRepo = new RigRepository(db);
    podRepo = new PodRepository(db);
    tmp = mkdtempSync(join(tmpdir(), "wf-routes-boundrig-"));
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  function seedSeat(rigId: string, rigName: string, pod: string, member: string, role: string): string {
    const podRec = podRepo.getPodByNamespace(rigId, pod) ?? podRepo.createPod(rigId, pod, pod);
    const node = rigRepo.addNode(rigId, `${pod}.${member}`, {
      role, runtime: "claude-code", cwd: "/tmp", podId: podRec.id, agentRef: "local:agents/x", profile: "default",
    });
    sessionSeq += 1;
    db.prepare(`INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, ?)`).run(
      `s-${String(sessionSeq).padStart(4, "0")}`, node.id, `${pod}-${member}@${rigName}`, "running",
    );
    return `${pod}-${member}@${rigName}`;
  }
  function writeSpec(name: string, content: string): string {
    const p = join(tmp, name);
    writeFileSync(p, content);
    return p;
  }
  function post(path: string, body: unknown): Promise<Response> {
    return app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  }

  it("POST /project reports an ambiguous next owner as input error without changing the packet or workflow", async () => {
    // The shared core fixture omits frontier tables; the runtime snapshots their presence at construction.
    migrate(db, [workflowLifecycleParallelSchema]);
    const queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
    queueRepo.attachOutbox(new OutboxHandler(db));
    runtime = new WorkflowRuntime({ db, eventBus: bus, queueRepo });
    app = buildApp({ eventBus: bus, runtime });
    const specPath = writeSpec("branching.yaml", `workflow:
  id: branching-route
  version: 1
  entry: {role: producer}
  roles:
    producer: {preferred_targets: [producer@rig]}
    reviewer: {preferred_targets: [reviewer@rig]}
  steps:
    - id: produce
      actor_role: producer
      depends_on: []
      allowed_exits: [handoff]
    - id: review_a
      actor_role: reviewer
      depends_on: [produce]
      allowed_exits: [done]
    - id: review_b
      actor_role: reviewer
      depends_on: [produce]
      allowed_exits: [done]
`);
    const create = await post("/api/workflow/instantiate", { specPath, rootObjective: "x", createdBySession: "ops@rig" });
    const created = await create.json();
    expect(create.status, JSON.stringify(created)).toBe(201);
    const input = { instanceId: created.instance.instanceId, currentPacketId: created.entryQitemId,
      exit: "handoff", actorSession: "producer@rig" };
    const beforePacket = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(created.entryQitemId);
    const beforeInstance = db.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(input.instanceId);
    const beforeCount = db.prepare("SELECT COUNT(*) AS count FROM queue_items").get();
    const res = await post("/api/workflow/project", { ...input, nextOwnerSession: "other@rig" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "next_owner_ambiguous", stepIds: ["review_a", "review_b"], nextOwnerSession: "other@rig" });
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(created.entryQitemId)).toEqual(beforePacket);
    expect(db.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(input.instanceId)).toEqual(beforeInstance);
    expect(db.prepare("SELECT COUNT(*) AS count FROM queue_items").get()).toEqual(beforeCount);
    expect(runtime.trailLog.listForInstance(input.instanceId)).toEqual([]);
    // Omitting the ambiguous override still advances both configured successors.
    const advance = await post("/api/workflow/project", input);
    expect(advance.status).toBe(200);
    expect(await advance.json()).toMatchObject({ nextStepIds: ["review_a", "review_b"] });
  });

  it("POST /instantiate: explicit --rig unknown → 400 bound_rig_unknown + structured details, no instance row (arch-ruling public contract)", async () => {
    const before = db.prepare(`SELECT COUNT(*) c FROM workflow_instances`).get() as { c: number };
    const specPath = writeSpec("ro-unknown.yaml", ROLE_ONLY);
    const res = await post("/api/workflow/instantiate", {
      specPath, rootObjective: "t", createdBySession: "ops@rig", targetRig: "no-such-rig",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; registeredRigs?: string[] };
    expect(body.error).toBe("bound_rig_unknown");
    expect(body.registeredRigs).toBeDefined();
    const after = db.prepare(`SELECT COUNT(*) c FROM workflow_instances`).get() as { c: number };
    expect(after.c).toBe(before.c);
  });

  it("POST /instantiate: known bound rig structurally lacks a required role → 400 bound_rig_role_uncovered", async () => {
    const rig = rigRepo.createRig("factory-min");
    seedSeat(rig.id, "factory-min", "dev", "lead", "lead"); // covers entry 'lead', NOT 'worker'
    const specPath = writeSpec("ro-uncovered.yaml", ROLE_ONLY);
    const res = await post("/api/workflow/instantiate", {
      specPath, rootObjective: "t", createdBySession: "ops@factory-min", targetRig: "factory-min",
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("bound_rig_role_uncovered");
  });

  it("POST /project: persisted bound rig vanished mid-run → 409 bound_rig_not_found", async () => {
    const rig = rigRepo.createRig("factory-gone");
    seedSeat(rig.id, "factory-gone", "dev", "lead", "lead");
    seedSeat(rig.id, "factory-gone", "dev", "worker", "worker"); // both roles covered → instantiate succeeds bound
    const specPath = writeSpec("ro-vanish.yaml", ROLE_ONLY);
    const inst = await post("/api/workflow/instantiate", {
      specPath, rootObjective: "t", createdBySession: "ops@factory-gone", targetRig: "factory-gone",
    });
    expect(inst.status).toBe(201);
    const ib = (await inst.json()) as { instance: { instanceId: string }; entryQitemId: string; entryOwnerSession: string };
    // The bound rig is torn down mid-run.
    db.prepare(`DELETE FROM rigs WHERE name = 'factory-gone'`).run();
    // Projecting the entry resolves the role-only 'build' step on the vanished bound rig.
    const proj = await post("/api/workflow/project", {
      instanceId: ib.instance.instanceId, currentPacketId: ib.entryQitemId, exit: "handoff", actorSession: ib.entryOwnerSession,
    });
    expect(proj.status).toBe(409);
    expect(((await proj.json()) as { error: string }).error).toBe("bound_rig_not_found");
  });
});
