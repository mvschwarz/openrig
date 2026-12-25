import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { workflowSpecsSchema } from "../src/db/migrations/033_workflow_specs.js";
import { workflowInstancesSchema } from "../src/db/migrations/034_workflow_instances.js";
import { workflowStepTrailsSchema } from "../src/db/migrations/035_workflow_step_trails.js";
import { workflowInstanceVersionSchema } from "../src/db/migrations/049_workflow_instance_version.js";
import { workflowSpecJsonSchema } from "../src/db/migrations/050_workflow_spec_json.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WorkflowRuntime } from "../src/domain/workflow-runtime.js";
import { WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS } from "../src/domain/workflow-deadline.js";
import { workflowRoutes } from "../src/routes/workflow.js";

/**
 * OPR.0.4.6.WF1 FR-2 COMPLETION FIXBACK
 * (qitem-20260706211220-279039f5) — the ratified queryability clause:
 * "the instance surfaces as stuck (queryable via list/show/trace …)
 * with the evidence (step, owner, deadline, age)".
 *
 * These tests pin the read surfaces: every list row, show body, and
 * trace/continue instance carries the FULL derived classification
 * tuple; overdue classification appears without any state write and
 * self-clears semantics stay derived (a fresh read with a fresh clock
 * is all it takes). Serves BOTH WF-3's rollup and WF-5's ▲ source —
 * one shape, one evaluator home.
 */

const SPEC = `workflow:
  id: deadline-read-fixture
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
        - failed
    - id: review
      actor_role: reviewer
      allowed_exits:
        - done
  invariants:
    allowed_exits:
      - handoff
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

describe("WF-1 FR-2 completion fixback — deadline on the read surfaces", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: QueueRepository;
  let writerRuntime: WorkflowRuntime;
  let tmp: string;
  let specPath: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      outboxEntriesSchema,
      coreSchema, eventsSchema,
      queueItemsSchema, queueTransitionsSchema,
      workflowSpecsSchema, workflowInstancesSchema, workflowStepTrailsSchema,
      workflowInstanceVersionSchema, workflowSpecJsonSchema,
    ]);
    bus = new EventBus(db);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
    // P34: the W1 seam is fail-closed (MF2) — a nudge-intended terminal
    // close needs a SAME-DB intent store to make its wake durable.
    queueRepo.attachOutbox(new OutboxHandler(db));
    writerRuntime = new WorkflowRuntime({ exceptionDial: { hostDefault: () => null, humanFallbackSeat: "human@host" }, db, eventBus: bus, queueRepo });
    tmp = mkdtempSync(join(tmpdir(), "wf-deadline-read-"));
    specPath = join(tmp, "spec.yaml");
    writeFileSync(specPath, SPEC);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    db.close();
  });

  async function instantiate(): Promise<string> {
    const result = await writerRuntime.instantiate({
      specPath,
      rootObjective: "deadline read pins",
      createdBySession: "orch@rig",
    });
    return result.instance.instanceId;
  }

  /** A reader app whose runtime clock sits `offsetSeconds` in the future. */
  function readerAppAt(offsetSeconds: number): Hono {
    const reader = new WorkflowRuntime({
      db,
      eventBus: bus,
      queueRepo,
      now: () => new Date(Date.now() + offsetSeconds * 1000),
    });
    return buildApp({ eventBus: bus, runtime: reader });
  }

  it("a fresh instance reads healthy on list, show, and trace — deadline present, evidence null", async () => {
    const instanceId = await instantiate();
    const app = readerAppAt(0);

    const list = await (await app.request("/api/workflow/list")).json() as Array<Record<string, unknown>>;
    const row = list.find((r) => r.instanceId === instanceId);
    expect(row?.deadline).toEqual({ state: "healthy", evidence: null });

    const show = await (await app.request(`/api/workflow/${instanceId}`)).json() as Record<string, unknown>;
    expect(show.deadline).toEqual({ state: "healthy", evidence: null });

    const trace = await (await app.request(`/api/workflow/${instanceId}/trace`)).json() as { instance: Record<string, unknown> };
    expect(trace.instance.deadline).toEqual({ state: "healthy", evidence: null });
  });

  it("past the threshold the SAME rows read overdue-unclaimed with the FULL tuple — no write happened", async () => {
    const instanceId = await instantiate();
    const app = readerAppAt(WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS + 60);

    const show = await (await app.request(`/api/workflow/${instanceId}`)).json() as {
      deadline: { state: string; evidence: Record<string, unknown> | null };
    };
    expect(show.deadline.state).toBe("overdue-unclaimed");
    const ev = show.deadline.evidence;
    expect(ev).not.toBeNull();
    // The ratified tuple: step, owner, deadline anchor, age.
    expect(ev?.stepId).toBe("produce");
    expect(ev?.ownerSession).toBe("producer@rig");
    expect(ev?.anchor).toBe("created_at");
    expect(typeof ev?.anchorAt).toBe("string");
    expect(ev?.overdueBySeconds).toBeGreaterThanOrEqual(0);
    expect(ev?.ageSeconds).toBeGreaterThanOrEqual(WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS);

    // list carries the identical classification (same evaluator, same read).
    const list = await (await app.request("/api/workflow/list?status=active")).json() as Array<{
      instanceId: string; deadline: { state: string };
    }>;
    expect(list.find((r) => r.instanceId === instanceId)?.deadline.state).toBe("overdue-unclaimed");

    // DERIVED, NEVER STORED: a reader at the present clock still says healthy.
    const freshApp = readerAppAt(0);
    const fresh = await (await freshApp.request(`/api/workflow/${instanceId}`)).json() as {
      deadline: { state: string };
    };
    expect(fresh.deadline.state).toBe("healthy");
  });

  it("continue's instance carries the verdict too (trace/continue share the enriched shape)", async () => {
    const instanceId = await instantiate();
    const app = readerAppAt(WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS + 60);
    const res = await app.request(`/api/workflow/${instanceId}/continue`, { method: "POST" });
    const body = await res.json() as { instance: { deadline: { state: string } } };
    expect(body.instance.deadline.state).toBe("overdue-unclaimed");
  });

  it("a terminal instance (empty frontier) reads healthy — nothing to be overdue on", async () => {
    const instanceId = await instantiate();
    // Close the entry step terminally via the projector path.
    const trace = await (await readerAppAt(0).request(`/api/workflow/${instanceId}/trace`)).json() as {
      instance: { currentFrontier: string[] };
    };
    const packetId = trace.instance.currentFrontier[0];
    await writerRuntime.project({
      instanceId,
      currentPacketId: packetId,
      exit: "failed",
      actorSession: "producer@rig",
      resultNote: "fixture terminal close",
    });
    const app = readerAppAt(WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS + 60);
    const show = await (await app.request(`/api/workflow/${instanceId}`)).json() as {
      status: string; deadline: { state: string; evidence: unknown };
    };
    expect(show.status).toBe("failed");
    expect(show.deadline).toEqual({ state: "healthy", evidence: null });
  });

  it("list?finished=counts counts every instance and inspects only unfinished ones; the plain list is unchanged (#5295)", async () => {
    const ids: string[] = [];
    for (const status of ["active", "waiting", "failed", "completed", "completed", "aborted"]) {
      const id = await instantiate();
      db.prepare("UPDATE workflow_instances SET status = ?, workflow_name = ?, created_at = ? WHERE instance_id = ?")
        .run(status, ids.length % 2 ? "odd" : "even", `2026-01-0${ids.length + 1}`, id);
      ids.push(id);
    }
    const reader = new WorkflowRuntime({ db, eventBus: bus, queueRepo, now: () => new Date("2026-07-01T00:00:00.000Z") });
    const app = buildApp({ eventBus: bus, runtime: reader });
    const inspect = vi.spyOn(reader, "inspect");
    type Row = { instanceId: string; status: string };
    const read = async (query: string) => (await app.request(`/api/workflow/list${query}`)).json() as Promise<{ counts: unknown; instances: Row[] }>;

    const full = await (await app.request("/api/workflow/list")).json() as Row[];
    expect(full.map((row) => row.instanceId)).toEqual(ids);
    inspect.mockClear();

    const brief = await read("?finished=counts");
    expect(inspect.mock.calls.map(([id]) => id)).toEqual(ids.slice(0, 3));
    expect(brief.counts).toEqual({ total: 6, active: 1, waiting: 1, failed: 1, completed: 2, aborted: 1 });
    // The rows it returns are the plain list's own, verdict and all, in the same order.
    expect(brief.instances).toEqual(full.filter((row) => row.status !== "completed" && row.status !== "aborted"));

    // Filters choose what is counted; the limit bounds only the rows.
    expect(await read("?finished=counts&name=even&limit=1")).toMatchObject({
      counts: { total: 3, active: 1, waiting: 0, failed: 1, completed: 1, aborted: 0 }, instances: [{ instanceId: ids[0] }],
    });
    expect(await read("?finished=counts&status=completed")).toEqual({
      counts: { total: 2, active: 0, waiting: 0, failed: 0, completed: 2, aborted: 0 }, instances: [],
    });
  });
});
