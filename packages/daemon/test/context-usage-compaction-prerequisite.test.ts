import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { migrate } from "../src/db/migrate.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { contextUsageWatchdogSchema } from "../src/db/migrations/074_context_usage_watchdog.js";
import { contextUsageWatchdogGenerationSchema } from "../src/db/migrations/075_context_usage_watchdog_generation.js";
import { idleGateFiredConditionSchema } from "../src/db/migrations/078_idle_gate_fired_condition.js";
import { contextUsageWatchdogUnitsSchema } from "../src/db/migrations/124_context_usage_watchdog_units.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { createContinuityCutoverBaton } from "../src/domain/continuity-policy-materializer.js";
import { resetCompactionReadCache } from "../src/domain/compaction-observations.js";

const T0 = Date.parse("2026-04-24T12:00:00.000Z");
const at = (min: number) => new Date(T0 + min * 60000).toISOString();

describe("a dependent watch after an adoption (a prerequisite receipt names the launch, not the newest generation)", () => {
  let db: Database.Database, store: AgentActivityStore, repo: WatchdogJobsRepository, nodeId: string;
  let sent: Array<{ targetSession: string; message: string }>, clock: Date, queue: QueueRepository, deliveryStatus: "ok" | "failed" | "retained";
  let actionCompletes = true;

  beforeEach(() => {
    resetCompactionReadCache();
    db = createFullTestDb();
    // The core fixture leaves the watchdog extensions out; the suites that need them migrate them, as this one does.
    migrate(db, [watchdogHistorySchema, contextUsageWatchdogSchema, contextUsageWatchdogGenerationSchema, idleGateFiredConditionSchema, contextUsageWatchdogUnitsSchema]);
    db.exec("CREATE INDEX IF NOT EXISTS idx_events_node_type_seq ON events(node_id, type, seq)");
    const rigRepo = new RigRepository(db), registry = new SessionRegistry(db);
    nodeId = rigRepo.addNode(rigRepo.createRig("test-rig").id, "dev.impl", { runtime: "claude-code" }).id;
    registry.updateStatus(registry.registerSession(nodeId, "dev-impl@test-rig").id, "running");
    db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'own' WHERE node_id = ?").run(nodeId);
    const other = rigRepo.addNode(rigRepo.createRig("other-rig").id, "dev.other", { runtime: "claude-code" });
    db.prepare("INSERT INTO sessions (node_id, session_name, status, resume_type, resume_token) VALUES (?, 'o@r', 'running', 'claude_id', 'theirs')").run(other.id);
    tenures([["g1", "initial"]]);
    store = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => new Date("2026-04-24T12:00:30.000Z") });
    repo = new WatchdogJobsRepository(db);
    sent = [];
    deliveryStatus = "ok";
    actionCompletes = true;
    queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    clock = new Date("2026-04-24T13:00:00.000Z");
  });
  afterEach(() => { db.close(); });

  const tenures = (rows: Array<[string, string]>) => {
    db.prepare("DELETE FROM occupant_tenures WHERE node_id = ?").run(nodeId);
    rows.forEach(([uuid, kind], i) => db.prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind, boot_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(`t${i}`, nodeId, i + 1, uuid, kind, "2026-04-24 11:00:00"));
  };
  const report = (min: number, sid: string | null, gen = "g1") =>
    store.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@test-rig", hookEvent: "SessionStart", subtype: "compact", occurredAt: at(min), generation: gen, sessionId: sid ?? undefined });
  const generationNow = () => (db.prepare("SELECT generation_uuid AS g FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal DESC LIMIT 1").get(nodeId) as { g: string }).g;
  const engine = () => new WatchdogPolicyEngine({
    jobsRepo: repo, historyLog: new WatchdogHistoryLog(db), eventBus: new EventBus(db),
    deliver: async (request) => {
      sent.push(request);
      // What the real delivery does: the action first, then the notification, whose outcome the test chooses.
      if (request.continuityAction && actionCompletes) await createContinuityCutoverBaton(request.continuityAction, queue);
      return { status: deliveryStatus, continuityActionCompleted: request.continuityAction !== undefined && actionCompletes, ...(deliveryStatus === "ok" ? {} : { error: "seat unreachable" }) };
    },
    resolveTargetGeneration: generationNow,
    resolveCompactionReading: (s) => repo.findCompactionConditionForSession(s),
    now: () => clock,
  });
  const batons = () => (db.prepare("SELECT qitem_id AS id FROM queue_items ORDER BY qitem_id").all() as Array<{ id: string }>).map((r) => r.id);
  const spec = "policy: context-usage-threshold\ntarget:\n  session: dev-impl@test-rig\n";
  const count = (n: number, requiresJobId: string | null = null) => repo.register({ policy: "context-usage-threshold", specYaml: spec,
    targetSession: "dev-impl@test-rig", intervalSeconds: 60, registeredBySession: "ops@kernel", thresholdCompactions: n, requiresJobId });
  const floor = (n: number) => repo.register({ policy: "context-usage-threshold", specYaml: spec,
    targetSession: "dev-impl@test-rig", intervalSeconds: 60, registeredBySession: "ops@kernel", thresholdFloorTokens: n });
  const tick = async (id: string) => { clock = new Date(clock.getTime() + 60000); return engine().evaluate(repo.getByIdOrThrow(id)); };

  it("A fires in the launch's generation, the seat is adopted with no launch, and B reaching its threshold afterwards still acts", async () => {
    report(1, "own", "g1");
    const a = count(1);
    expect((await tick(a.jobId)).outcome).toMatchObject({ action: "send", conditionReceipt: "compactions:g1" });
    tenures([["g1", "initial"], ["g2", "adopt"]]);
    report(2, "own", "g2");
    const b = count(1, a.jobId);
    expect((await tick(b.jobId)).outcome).toMatchObject({ action: "send", conditionReceipt: "compactions:g1" });
    expect(sent).toHaveLength(2);
  });

  it("A fires after the adoption (receipt generation g2), a second adoption follows, and B still acts", async () => {
    tenures([["g1", "initial"], ["g2", "adopt"]]);
    report(1, "own", "g2");
    const a = count(1);
    await tick(a.jobId);
    tenures([["g1", "initial"], ["g2", "adopt"], ["g3", "adopt"]]);
    const b = count(1, a.jobId);
    expect((await tick(b.jobId)).outcome).toMatchObject({ action: "send" });
  });

  it("a floor watch's receipt carries over an adoption the same way", async () => {
    const a = floor(1000);
    db.prepare("UPDATE watchdog_jobs SET last_fired_generation_uuid = 'g1', last_fire_at = ?, last_fired_condition = 'floor:g1' WHERE job_id = ?").run(at(0), a.jobId);
    tenures([["g1", "initial"], ["g2", "adopt"]]);
    report(2, "own", "g2");
    const b = count(1, a.jobId);
    expect((await tick(b.jobId)).outcome).toMatchObject({ action: "send" });
  });

  it("after a real handover the receipt is stale: B waits for A to fire for the new launch", async () => {
    report(1, "own", "g1");
    const a = count(1);
    await tick(a.jobId);
    tenures([["g1", "initial"], ["g2", "adopt"], ["g3", "handover"]]);
    report(3, "own", "g3");
    const b = count(1, a.jobId);
    expect((await tick(b.jobId)).outcome).toMatchObject({ action: "skip", reason: "required_watchdog_receipt_missing" });
    expect((await tick(a.jobId)).outcome).toMatchObject({ action: "send", conditionReceipt: "compactions:g3" });
    expect((await tick(b.jobId)).outcome).toMatchObject({ action: "send" });
  });

  it("a prerequisite that never fired is still missing, adoption or not", async () => {
    tenures([["g1", "initial"], ["g2", "adopt"]]);
    report(1, "own", "g2");
    const a = count(1);
    const b = count(1, a.jobId);
    expect((await tick(b.jobId)).outcome).toMatchObject({ action: "skip", reason: "required_watchdog_receipt_missing" });
  });

  it("A fired but its notice failed, then an adoption: B waits, and converges once A's retry is delivered", async () => {
    deliveryStatus = "failed";
    report(1, "own", "g1");
    const a = count(1);
    expect((await tick(a.jobId)).outcome).toMatchObject({ action: "send" });
    tenures([["g1", "initial"], ["g2", "adopt"]]);
    const b = count(1, a.jobId);
    expect((await tick(b.jobId)).outcome).toMatchObject({ action: "skip", reason: "required_watchdog_receipt_missing" });
    deliveryStatus = "ok";
    expect((await tick(a.jobId)).outcome).toMatchObject({ action: "send", conditionReceipt: "compactions:g1" });
    expect((await tick(b.jobId)).outcome).toMatchObject({ action: "send" });
  });

  // r5: B acts on A's SUCCESSFUL receipt for the current launch (notice delivered, any declared action completed), not on
  // the generation and time A recorded before it tried to deliver.
  const ACTION = "policy: context-usage-threshold\ntarget:\n  session: dev-impl@test-rig\ncontext:\n  continuity_action:\n    type: create-cutover-baton\n    destination: mechanic@test-rig\n    body: Owned cutover baton.\n";
  const countWithAction = (n: number) => repo.register({ policy: "context-usage-threshold", specYaml: ACTION,
    targetSession: "dev-impl@test-rig", intervalSeconds: 60, registeredBySession: "ops@kernel", thresholdCompactions: n });

  it.each(["failed", "retained"] as const)("A's notice was %s: B does not act on A's attempt, even in the same launch and generation", async (status) => {
    deliveryStatus = status;
    report(1, "own", "g1");
    const a = count(1);
    expect((await tick(a.jobId)).outcome).toMatchObject({ action: "send" });
    expect(repo.getByIdOrThrow(a.jobId)).toMatchObject({ lastFiredCondition: null, lastFiredGeneration: null, lastFireAt: null });   // nothing succeeded: no receipt, no fire time
    // The attempt still moves the evaluation time, so the retry waits its interval instead of running every tick.
    expect(repo.getByIdOrThrow(a.jobId).lastEvaluationAt).toBe(clock.toISOString());
    const b = count(1, a.jobId);
    expect((await tick(b.jobId)).outcome).toMatchObject({ action: "skip", reason: "required_watchdog_receipt_missing" });
    deliveryStatus = "ok";
    await tick(a.jobId);
    expect((await tick(b.jobId)).outcome).toMatchObject({ action: "send" });
  });

  it("A's action completed but its notice failed: B waits for the notice, then acts", async () => {
    deliveryStatus = "failed";
    report(1, "own", "g1");
    const a = countWithAction(1);
    await tick(a.jobId);
    // Nothing succeeded, so no fire is recorded: not the generation, not the time (the notice did not go).
    expect(repo.getByIdOrThrow(a.jobId)).toMatchObject({ lastFiredGeneration: null, lastFireAt: null, lastFiredCondition: null });
    const b = count(1, a.jobId);
    expect((await tick(b.jobId)).outcome).toMatchObject({ action: "skip", reason: "required_watchdog_receipt_missing" });
    deliveryStatus = "ok";
    await tick(a.jobId);
    expect((await tick(b.jobId)).outcome).toMatchObject({ action: "send" });
  });

  it("B does not act in the scan pass in which A succeeded; the next pass does (the scan-order boundary)", async () => {
    report(1, "own", "g1");
    const a = count(1);
    const b = count(1, a.jobId);
    const pass = clock.toISOString();
    expect((await engine().evaluate(repo.getByIdOrThrow(a.jobId), pass)).outcome).toMatchObject({ action: "send" });
    expect((await engine().evaluate(repo.getByIdOrThrow(b.jobId), pass)).outcome).toMatchObject({ action: "skip", reason: "required_watchdog_receipt_not_yet_eligible" });
    clock = new Date(clock.getTime() + 60000);
    expect((await engine().evaluate(repo.getByIdOrThrow(b.jobId), clock.toISOString())).outcome).toMatchObject({ action: "send" });
  });

  it("a delivered A followed by an adoption: B acts, on the success's own time", async () => {
    report(1, "own", "g1");
    const a = count(1);
    await tick(a.jobId);
    const done = repo.getByIdOrThrow(a.jobId);
    expect(done.lastFiredCondition).toBe("compactions:g1");
    expect(Date.parse(done.lastFireAt!)).toBeLessThanOrEqual(clock.getTime());
    tenures([["g1", "initial"], ["g2", "adopt"]]);
    const b = count(1, a.jobId);
    expect((await tick(b.jobId)).outcome).toMatchObject({ action: "send" });
  });

  it("A's action did NOT complete while its notice would be delivered: no receipt and no fire time, B waits; once the action completes B acts", async () => {
    actionCompletes = false;
    deliveryStatus = "ok";
    report(1, "own", "g1");
    const a = countWithAction(1);
    await tick(a.jobId);
    expect(sent.at(-1)).toMatchObject({ continuityAction: expect.anything() });
    expect(repo.getByIdOrThrow(a.jobId)).toMatchObject({ lastFiredCondition: null, lastFiredGeneration: null, lastFireAt: null });
    expect(batons()).toEqual([]);
    const b = count(1, a.jobId);
    expect((await tick(b.jobId)).outcome).toMatchObject({ action: "skip", reason: "required_watchdog_receipt_missing" });
    actionCompletes = true;
    expect((await tick(a.jobId)).outcome).toMatchObject({ action: "send", conditionReceipt: "compactions:g1" });
    expect(repo.getByIdOrThrow(a.jobId)).toMatchObject({ lastFiredCondition: "compactions:g1", lastFiredGeneration: "g1" });
    expect(batons()).toHaveLength(1);
    expect((await tick(b.jobId)).outcome).toMatchObject({ action: "send" });
  });
});
