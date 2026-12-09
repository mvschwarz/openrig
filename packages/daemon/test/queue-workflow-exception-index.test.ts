// A workflow instance's exception obligations (read on every `rig workflow show`) and the earlier item of an overdue
// packet's occurrence (read each time a packet is found still overdue) parsed the tags of every queue row to find the few
// a workflow exception left behind. Migration 216's partial index lists only those rows, so each read covers them
// alone. These cells pin the plans and the answers.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WorkflowRuntime } from "../src/domain/workflow-runtime.js";
import { runWorkflowBootSweep } from "../src/domain/workflow-boot-sweep.js";
import { makeEnsureStuckExceptionItem, type EnsureStuckExceptionResult } from "../src/domain/workflow-exception-escalation.js";
import { WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS } from "../src/domain/workflow-deadline.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SPEC = `workflow:
  id: wf-exception-index
  version: 1
  objective: exception index fixture
  entry:
    role: producer
  roles:
    producer:
      preferred_targets:
        - producer@rig
    orch:
      preferred_targets:
        - orch-lead@rig
  steps:
    - id: produce
      actor_role: producer
      allowed_exits:
        - done
        - waiting
  exception_routing:
    orchestrator_role: orch
`;

describe("the workflow exception reads cover only rows tagged workflow-exception", () => {
  let db: Database.Database;
  let tmp: string;
  let queueRepo: QueueRepository;
  let runtime: WorkflowRuntime;
  let instanceId: string;
  let workflowName: string;
  let packetId: string;
  let ensured: EnsureStuckExceptionResult[];
  let sweep: () => ReturnType<typeof runWorkflowBootSweep>;

  beforeEach(async () => {
    db = createAllMigrationsTestDb();
    const bus = new EventBus(db);
    queueRepo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    queueRepo.attachOutbox(new OutboxHandler(db));
    runtime = new WorkflowRuntime({ db, eventBus: bus, queueRepo });
    const ensurer = makeEnsureStuckExceptionItem({ db, queueRepo,
      resolveRoute: (n, v, c) => runtime.resolveExceptionRouteFor(n, v, c), humanFallbackSeat: "human@host" });
    tmp = mkdtempSync(join(tmpdir(), "wf-exception-index-"));
    const specPath = join(tmp, "spec.yaml");
    writeFileSync(specPath, SPEC);
    const inst = await runtime.instantiate({ specPath, rootObjective: "stuck walk", createdBySession: "ops@rig" });
    instanceId = inst.instance.instanceId;
    workflowName = inst.instance.workflowName;
    packetId = inst.instance.currentFrontier[0]!;
    // The never-claimed packet is past the stuck threshold, so a sweep finds it overdue.
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?")
      .run(new Date(Date.now() - (WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS + 3600) * 1000).toISOString(), packetId);
    const watchdogJobsRepo = new WatchdogJobsRepository(db);
    ensured = [];
    sweep = () => runWorkflowBootSweep({ instanceStore: runtime.instanceStore, queueRepo, watchdogJobsRepo,
      ensureStuckExceptionItem: async (input) => { const result = await ensurer(input); ensured.push(result); return result; },
      reconcileStuckExceptions: () => runtime.reconcileStuckExceptions() });
  });

  /** A row created with `tags`, its JSON text then rewritten to spell `workflow-exception` with a JSON escape when
   *  `escaped`, as any valid JSON writer may; the decoded tags are the same either way. */
  async function tagged(tags: string[], escaped: boolean): Promise<string> {
    const row = await queueRepo.create({ sourceSession: "ops@rig", destinationSession: "orch-lead@rig", body: "row", tags, nudge: false });
    if (escaped) {
      const text = JSON.stringify(tags).replace('"workflow-exception"', '"workflow\\u002dexception"');
      expect(text).toContain("\\u002d");
      db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(text, row.qitemId);
      expect(queueRepo.getById(row.qitemId)!.tags).toEqual(tags);
    }
    return row.qitemId;
  }
  afterEach(() => { db.close(); rmSync(tmp, { recursive: true, force: true }); });

  /** The statements `run` prepares, as they run. */
  async function preparedWhile(run: () => unknown): Promise<string[]> {
    const sql: string[] = [];
    const original = db.prepare;
    (db as unknown as { prepare: (s: string) => unknown }).prepare = (s: string) => { sql.push(s); return original.call(db, s); };
    try { await run(); } finally { (db as unknown as { prepare: typeof original }).prepare = original; }
    return sql;
  }
  function plan(sql: string, params: unknown[]): string[] {
    return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((row) => row.detail);
  }

  it("a workflow's exception obligations plan through the partial index, with no scan of every queue row", async () => {
    const statement = (await preparedWhile(() => runtime.exceptionObligations(instanceId))).find((s) => s.includes("ORDER BY ts_created, qitem_id"));
    expect(statement).toBeDefined();
    const details = plan(statement!, [`instance:${instanceId}`]);
    expect(details.join(" | ")).toContain("idx_queue_items_workflow_exception");
    expect(details).not.toContain("SCAN queue_items");
  });

  it("an overdue packet's earlier occurrence item plans through the partial index, with no scan of every queue row", async () => {
    const statement = (await preparedWhile(sweep)).find((s) => s.includes("exception:stuck_overdue") && s.includes("NOT EXISTS"));
    expect(statement).toBeDefined();
    const details = plan(statement!, ["occurrence:o", "instance:i", "workflow:w", "recovery-for:q"]);
    expect(details.join(" | ")).toContain("idx_queue_items_workflow_exception");
    expect(details).not.toContain("SCAN queue_items");
  });

  it("returns the instance's obligations, open and closed, in creation order, and no other row", async () => {
    expect((await sweep()).exceptionItemsCreated).toBe(1);
    const filed = runtime.exceptionObligations(instanceId);
    expect(filed).toHaveLength(1);
    expect(filed[0]).toMatchObject({ state: "pending" });
    const make = (tags: string[], at: string) => queueRepo.create({ sourceSession: "ops@rig", destinationSession: "orch-lead@rig", body: "row", tags, nudge: false })
      .then((row) => { db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(at, row.qitemId); return row.qitemId; });
    const earlier = await make(["workflow-exception", `instance:${instanceId}`], "2026-01-01T00:00:00.000Z");
    queueRepo.update({ qitemId: earlier, actorSession: "orch-lead@rig", state: "done", closureReason: "no-follow-on" } as never);
    await make(["workflow-exception", "instance:another-instance"], "2026-01-02T00:00:00.000Z");
    await make([`instance:${instanceId}`, "not-a-workflow-exception"], "2026-01-03T00:00:00.000Z");
    await make([], "2026-01-04T00:00:00.000Z");
    expect(runtime.exceptionObligations(instanceId).map((o) => [o.qitemId, o.state])).toEqual([[earlier, "done"], [filed[0]!.qitemId, "pending"]]);
    expect(runtime.exceptionObligations("another-instance")).toHaveLength(1);
    expect(runtime.exceptionObligations("no-such-instance")).toEqual([]);
  });

  it("a packet found overdue again reuses its occurrence's item", async () => {
    expect((await sweep()).exceptionItemsCreated).toBe(1);
    expect((await sweep()).exceptionItemsCreated).toBe(0);
    expect(runtime.exceptionObligations(instanceId)).toHaveLength(1);
  });

  it("an obligation whose tags spell workflow-exception with a JSON escape is still the instance's", async () => {
    const escaped = await tagged(["workflow-exception", `instance:${instanceId}`], true);
    const plain = await tagged(["workflow-exception", `instance:${instanceId}`], false);
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run("2026-01-01T00:00:00.000Z", escaped);
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run("2026-01-02T00:00:00.000Z", plain);
    expect(runtime.exceptionObligations(instanceId).map((o) => o.qitemId)).toEqual([escaped, plain]);
  });

  // A historical occurrence item carries no recovery-for: tag, so findQueueRecovery passes it by and only the
  // occurrence read can find it.
  for (const escaped of [false, true]) {
    for (const closed of [false, true]) {
      it(`an overdue packet reuses a historical ${closed ? "closed" : "open"} occurrence item${escaped ? " whose tags escape workflow-exception" : ""}`, async () => {
        const historical = await tagged(["workflow-exception", `workflow:${workflowName}`, `instance:${instanceId}`,
          "exception:stuck_overdue", `occurrence:${packetId}`], escaped);
        if (closed) queueRepo.update({ qitemId: historical, actorSession: "orch-lead@rig", state: "done", closureReason: "no-follow-on" } as never);
        expect((await sweep()).exceptionItemsCreated).toBe(0);
        expect(ensured).toEqual([{ outcome: "deduped", qitemId: historical }]);
        expect(runtime.exceptionObligations(instanceId).map((o) => o.qitemId)).toEqual([historical]);
      });
    }
  }
});
