import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { occupantGenerationStampsSchema } from "../src/db/migrations/063_occupant_generation_stamps.js";
import { watchdogTargetGenerationSchema } from "../src/db/migrations/066_watchdog_target_generation.js";
import { EventBus } from "../src/domain/event-bus.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import {
  type DeliveryFn,
  type ReminderPass,
  formatWatchdogDeliveryMessage,
  parseWatchdogSpec,
  WatchdogPolicyEngine,
} from "../src/domain/watchdog-policy-engine.js";
import { makeWatchdogDeliver } from "../src/domain/watchdog-delivery.js";
import type { PersistedEvent } from "../src/domain/types.js";
import type { Policy, PolicyEvaluation } from "../src/domain/policies/types.js";

describe("WatchdogPolicyEngine (PL-004 Phase C R1)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let jobsRepo: WatchdogJobsRepository;
  let log: WatchdogHistoryLog;
  let captured: PersistedEvent[];
  let deliveryCalls: Array<{ targetSession: string; message: string }>;
  let deliver: DeliveryFn;

  function makeEngine(opts?: {
    deliver?: DeliveryFn;
    now?: () => Date;
    onWakeAttempt?: (input: { jobId: string; deliveryStatus: string }) => void;
    additionalPolicies?: Policy[];
    resolveQueueWait?: (input: { jobId: string }) => PolicyEvaluation | null;
    resolveDigestEntry?: (input: { jobId: string; message: string }) => { qitemId: string; summary: string | null; continuation?: string | null } | null;
    deliveryDeferred?: (jobId: string, session: string) => boolean;
  }): WatchdogPolicyEngine {
    return new WatchdogPolicyEngine({
      jobsRepo,
      historyLog: log,
      eventBus: bus,
      deliver: opts?.deliver ?? deliver,
      now: opts?.now,
      onWakeAttempt: opts?.onWakeAttempt,
      additionalPolicies: opts?.additionalPolicies,
      resolveQueueWait: opts?.resolveQueueWait,
      resolveDigestEntry: opts?.resolveDigestEntry,
      deliveryDeferred: opts?.deliveryDeferred,
    } as never);
  }

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema]);
    bus = new EventBus(db);
    jobsRepo = new WatchdogJobsRepository(db);
    log = new WatchdogHistoryLog(db);
    captured = [];
    bus.subscribe((e) => captured.push(e));
    deliveryCalls = [];
    deliver = async (req) => {
      deliveryCalls.push(req);
      return { status: "ok" };
    };
  });

  afterEach(() => db.close());

  it("rechecks a delivery drain after an asynchronous dispatch wait and before the transport write", async () => {
    let finish!: () => void;
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    const wait = new Promise<void>((resolve) => { finish = resolve; });
    let draining = false;
    let targetAtWrite: string | null | undefined;
    let writes = 0;
    const delayed: DeliveryFn = async (_request, source) => {
      entered();
      await wait;
      targetAtWrite = source.resolveTarget?.();
      if (targetAtWrite) { writes++; return { status: "ok" }; }
      return { status: "failed", sent: false, inputPhase: "not_reached", error: "delivery drain began" };
    };
    const engine = makeEngine({ deliver: delayed, deliveryDeferred: () => draining });
    const job = jobsRepo.register({ policy: "periodic-reminder", specYaml: "target: { session: alice@rig }\nmessage: ping\n",
      targetSession: "alice@rig", intervalSeconds: 60, registeredBySession: "ops@kernel" });
    const evaluation = engine.evaluate(job);
    await reached;
    draining = true;
    finish();
    const result = await evaluation;

    expect(targetAtWrite).toBeNull();
    expect(writes).toBe(0);
    expect(result.delivery).toMatchObject({ status: "failed", sent: false, inputPhase: "not_reached" });
  });

  it.each(["stopped", "terminal"] as const)("does not evaluate a job made %s after the scheduler selected it", async (state) => {
    const engine = makeEngine();
    const job = jobsRepo.register({
      policy: "periodic-reminder", specYaml: "target: { session: alice@rig }\nmessage: ping\n",
      targetSession: "alice@rig", intervalSeconds: 60, registeredBySession: "ops@kernel",
    });
    if (state === "stopped") jobsRepo.stop(job.jobId, "work finished");
    else jobsRepo.markTerminal(job.jobId, "park ended");
    const before = jobsRepo.getByIdOrThrow(job.jobId);

    const result = await engine.evaluate(job);

    expect(deliveryCalls).toEqual([]);
    expect(jobsRepo.getByIdOrThrow(job.jobId)).toEqual(before);
    expect(result.delivery).toBeNull();
    expect(result.meaningful).toBe(false);
    expect(log.countForJob(job.jobId)).toBe(0);
    expect(captured).toEqual([]);
  });

  it.each([
    ["stopped", "send"], ["stopped", "skip"], ["stopped", "terminal"],
    ["terminal", "send"], ["terminal", "skip"], ["terminal", "terminal"],
  ] as const)("preserves a %s job when its in-flight policy returns %s", async (state, action) => {
    const engine = makeEngine();
    const job = jobsRepo.register({
      policy: "periodic-reminder", specYaml: "target: { session: alice@rig }\nmessage: ping\n",
      targetSession: "alice@rig", intervalSeconds: 60, registeredBySession: "ops@kernel",
    });
    let finish!: (outcome: PolicyEvaluation) => void;
    const policy = engine.resolvePolicy(job.policy)!;
    const pending = vi.spyOn(policy, "evaluate").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    try {
      const evaluation = engine.evaluate(job);
      expect(pending).toHaveBeenCalledOnce();
      if (state === "stopped") jobsRepo.stop(job.jobId, "work finished");
      else jobsRepo.markTerminal(job.jobId, "park ended");
      const before = jobsRepo.getByIdOrThrow(job.jobId);
      finish(action === "send"
        ? { action, target: { session: "alice@rig" }, message: "ping" }
        : { action, reason: "policy result" });
      const result = await evaluation;

      expect(deliveryCalls).toEqual([]);
      expect(jobsRepo.getByIdOrThrow(job.jobId)).toEqual(before);
      expect(result.delivery).toBeNull();
      expect(result.meaningful).toBe(false);
      expect(log.countForJob(job.jobId)).toBe(0);
      expect(captured).toEqual([]);
    } finally {
      pending.mockRestore();
    }
  });

  it.each([
    ["stopped", "ok"], ["stopped", "failed"],
    ["terminal", "ok"], ["terminal", "failed"],
  ] as const)("records a completed %s job's %s delivery without advancing its schedule", async (state, status) => {
    const registered = jobsRepo.register({
      policy: "periodic-reminder", specYaml: "target: { session: alice@rig }\nmessage: ping\n",
      targetSession: "alice@rig", intervalSeconds: 60, registeredBySession: "ops@kernel",
    });
    const previousFire = "2026-05-03T06:00:00.000Z";
    const completedFire = "2026-05-03T07:00:00.000Z";
    jobsRepo.recordEvaluation(registered.jobId, previousFire, true);
    const job = jobsRepo.getByIdOrThrow(registered.jobId);
    let started!: () => void;
    const delivering = new Promise<void>(resolve => { started = resolve; });
    let finish!: (outcome: { status: "ok" | "failed" }) => void;
    const onWakeAttempt = vi.fn();
    const engine = makeEngine({
      now: () => new Date(completedFire), onWakeAttempt,
      deliver: () => {
        started();
        return new Promise(resolve => { finish = resolve; });
      },
    });

    const evaluation = engine.evaluate(job);
    await delivering;
    if (state === "stopped") jobsRepo.stop(job.jobId, "work finished");
    else jobsRepo.markTerminal(job.jobId, "park ended");
    const retired = jobsRepo.getByIdOrThrow(job.jobId);
    finish({ status });
    const result = await evaluation;

    expect(result.history).toMatchObject({ deliveryStatus: status, evaluatedAt: completedFire });
    expect(jobsRepo.getByIdOrThrow(job.jobId)).toMatchObject({
      state, terminalReason: retired.terminalReason,
      lastEvaluationAt: retired.lastEvaluationAt, lastFireAt: completedFire,
      specYaml: retired.specYaml, intervalSeconds: retired.intervalSeconds,
    });
    expect(onWakeAttempt).not.toHaveBeenCalled();
  });

  it("evaluate(periodic-reminder) routes through delivery + records sent + emits evaluation_fired + sets actionable=true", async () => {
    const engine = makeEngine();
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml:
        "policy: periodic-reminder\ntarget:\n  session: alice@rig\ninterval_seconds: 60\nmessage: ping\n",
      targetSession: "alice@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
    });
    await engine.evaluate(job);
    expect(deliveryCalls).toEqual([{ targetSession: "alice@rig", message: "ping" }]);
    expect(log.countForJob(job.jobId)).toBe(1);
    const list = log.listForJob(job.jobId);
    expect(list[0]?.outcome).toBe("sent");
    expect(captured.some((e) => e.type === "watchdog.evaluation_fired")).toBe(true);
    const after = jobsRepo.getByIdOrThrow(job.jobId);
    expect(after.lastEvaluationAt).not.toBeNull();
    expect(after.lastFireAt).not.toBeNull();
    expect(after.actionable).toBe(true);
    expect(after.lastActionableAt).not.toBeNull();
  });

  it("records what the send's own result says in the shared words: taken, and render-verified only when the screen showed it", async () => {
    const results = [{ ok: true, sessionName: "alice@rig", outcome: "rendered-unconfirmed" as const, verified: false },
      { ok: true, sessionName: "alice@rig", outcome: "delivered" as const, verified: true }];
    const engine = makeEngine({ deliver: makeWatchdogDeliver({ sessionTransport: { send: async () => results.shift()! } }) });
    const job = jobsRepo.register({
      policy: "periodic-reminder", specYaml: "policy: periodic-reminder\ntarget:\n  session: alice@rig\nmessage: ping\n",
      targetSession: "alice@rig", intervalSeconds: 60, registeredBySession: "ops@kernel",
    });
    await engine.evaluate(job);
    await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
    const [verified, unconfirmed] = log.listForJob(job.jobId);
    // Both stay `sent`, as before; the notes say which was only taken by the route.
    expect(unconfirmed).toMatchObject({ outcome: "sent", evaluationNotes: expect.objectContaining({ deliveryFact: "accepted" }) });
    expect(unconfirmed?.evaluationNotes).not.toHaveProperty("deliveryRenderVerified");
    expect(verified).toMatchObject({ outcome: "sent", evaluationNotes: expect.objectContaining({ deliveryFact: "accepted", deliveryRenderVerified: true }) });
  });

  it("evaluate(quiet skip — no_actionable_artifacts) does NOT record history nor emit event (POC parity)", async () => {
    const engine = makeEngine({
      deliver: async () => {
        throw new Error("delivery should NOT be called for skip");
      },
    });
    const tmp = join(tmpdir(), `wd-eng-empty-${Date.now()}-${Math.random()}`);
    mkdirSync(tmp, { recursive: true });
    try {
      const job = jobsRepo.register({
        policy: "artifact-pool-ready",
        specYaml:
          `policy: artifact-pool-ready\ntarget:\n  session: alice@rig\ninterval_seconds: 60\ncontext:\n  pools:\n    - path: ${tmp}\n      include_statuses: [ready]\n`,
        targetSession: "alice@rig",
        intervalSeconds: 60,
        registeredBySession: "ops@kernel",
      });
      const result = await engine.evaluate(job);
      expect(result.outcome.action).toBe("skip");
      if (result.outcome.action !== "skip") return;
      expect(result.outcome.reason).toBe("no_actionable_artifacts");
      expect(result.meaningful).toBe(false);
      expect(deliveryCalls).toEqual([]);
      expect(log.countForJob(job.jobId)).toBe(0);
      expect(captured.some((e) => e.type === "watchdog.evaluation_skipped")).toBe(false);
      const after = jobsRepo.getByIdOrThrow(job.jobId);
      expect(after.lastEvaluationAt).not.toBeNull();
      expect(after.lastFireAt).toBeNull();
      expect(after.actionable).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("a failed delivery is recorded as failed, not sent (still meaningful)", async () => {
    const failingDeliver: DeliveryFn = async () => ({ status: "failed", error: "transport denied" });
    const engine = makeEngine({ deliver: failingDeliver });
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml:
        "policy: periodic-reminder\ntarget:\n  session: alice@rig\ninterval_seconds: 60\nmessage: ping\n",
      targetSession: "alice@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
    });
    await engine.evaluate(job);
    const list = log.listForJob(job.jobId);
    expect(list[0]?.outcome).toBe("failed");
    expect(list[0]?.deliveryStatus).toBe("failed");
  });

  it("S03: a fired watchdog reports the resume attempt to its attached parked row", async () => {
    const attempts: Array<{ jobId: string; deliveryStatus: string }> = [];
    const engine = makeEngine({ onWakeAttempt: (attempt) => attempts.push(attempt) });
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: alice@rig\nmessage: resume\n",
      targetSession: "alice@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
    });
    await engine.evaluate(job);
    expect(attempts).toEqual([{ jobId: job.jobId, deliveryStatus: "ok" }]);
  });

  it("unknown policy at evaluate-time marks job terminal + records + emits evaluation_terminal", async () => {
    const engine = makeEngine();
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml:
        "policy: periodic-reminder\ntarget:\n  session: a@rig\nmessage: x\n",
      targetSession: "a@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
    });
    const synthetic = { ...job, policy: "totally-bogus" as never };
    const result = await engine.evaluate(synthetic);
    expect(result.outcome.action).toBe("terminal");
    const after = jobsRepo.getByIdOrThrow(job.jobId);
    expect(after.state).toBe("terminal");
    expect(captured.some((e) => e.type === "watchdog.evaluation_terminal")).toBe(true);
  });

  it("policy registry resolves the three v1 policies (workflow-keepalive absent)", () => {
    const engine = makeEngine();
    expect(engine.resolvePolicy("periodic-reminder")?.name).toBe("periodic-reminder");
    expect(engine.resolvePolicy("artifact-pool-ready")?.name).toBe("artifact-pool-ready");
    expect(engine.resolvePolicy("edge-artifact-required")?.name).toBe("edge-artifact-required");
    expect(engine.resolvePolicy("workflow-keepalive")).toBeUndefined();
  });

  it("default spec parser extracts top-level target + context + message", async () => {
    const engine = makeEngine();
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml:
        "policy: periodic-reminder\ntarget:\n  session: parsed-session@rig\nmessage: parsed-message\ninterval_seconds: 60\n",
      targetSession: "registered-fallback@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
    });
    await engine.evaluate(job);
    expect(deliveryCalls).toEqual([
      { targetSession: "parsed-session@rig", message: "parsed-message" },
    ]);
  });

  it("falls back to registered targetSession when spec lacks top-level target", async () => {
    const engine = makeEngine();
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      // No top-level target. Engine should synthesize {session: targetSession}.
      specYaml: "policy: periodic-reminder\nmessage: ping\ninterval_seconds: 60\n",
      targetSession: "fallback@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
    });
    await engine.evaluate(job);
    expect(deliveryCalls).toEqual([{ targetSession: "fallback@rig", message: "ping" }]);
  });

  it("re-reads a move-eligible recipient after policy evaluation and sends to the current target", async () => {
    const engine = makeEngine();
    const job = jobsRepo.register({ policy: "periodic-reminder", specYaml: "target: { session: old@rig }\nmessage: ping\n",
      targetSession: "old@rig", intervalSeconds: 60, registeredBySession: "ops@kernel" });
    const policy = engine.resolvePolicy("periodic-reminder")!;
    vi.spyOn(policy, "evaluate").mockImplementationOnce(async () => {
      db.prepare("UPDATE watchdog_jobs SET target_session = ?, spec_yaml = ? WHERE job_id = ?")
        .run("new@rig", "target: { session: new@rig }\nmessage: ping\n", job.jobId);
      return { action: "send", target: { session: "old@rig" }, message: "ping" };
    });

    const result = await engine.evaluate(job);
    expect(deliveryCalls).toEqual([{ targetSession: "new@rig", message: "ping" }]);
    expect(result.outcome).toMatchObject({ action: "send", target: { session: "new@rig" } });
    expect(log.listForJob(job.jobId)[0]?.deliveryTargetSession).toBe("new@rig");
  });

  it("refreshes held reminders after a move, but keeps queue-wait and computed recipients", async () => {
    const source = "old@rig", moved = "new@rig", frontier = "frontier@rig", owner = "live-owner@rig";
    const setCurrentTarget = (jobId: string, target: string, spec: string) => db.prepare("UPDATE watchdog_jobs SET target_session = ?, spec_yaml = ? WHERE job_id = ?")
      .run(target, spec, jobId);
    const reminder = jobsRepo.register({ policy: "periodic-reminder", specYaml: `target: { session: ${source} }\nmessage: held\n`,
      targetSession: source, intervalSeconds: 60, registeredBySession: "ops@kernel" });
    const pass: ReminderPass = { held: [] };
    const heldEngine = makeEngine({ resolveDigestEntry: () => ({ qitemId: "parked-row", summary: "parked" }) });
    await heldEngine.evaluate(reminder, undefined, pass);
    expect(pass.held).toHaveLength(1);
    setCurrentTarget(reminder.jobId, moved, `target: { session: ${moved} }\nmessage: held\n`);
    await heldEngine.deliverHeldReminders(pass);
    expect(deliveryCalls[0]?.targetSession).toBe(moved);

    deliveryCalls = [];
    const queueWaitSpec = JSON.stringify({ policy: "periodic-reminder", target: { session: source }, message: "wait",
      context: { queue_wait: { qitemId: "qitem-wait" } } });
    const queueWait = jobsRepo.register({ policy: "periodic-reminder", specYaml: queueWaitSpec, targetSession: source,
      intervalSeconds: 60, registeredBySession: "ops@kernel" });
    const queueEngine = makeEngine({ resolveQueueWait: ({ jobId }) => {
      setCurrentTarget(jobId, moved, JSON.stringify({ policy: "periodic-reminder", target: { session: moved }, message: "wait",
        context: { queue_wait: { qitemId: "qitem-wait" } } }));
      return { action: "send", target: { session: owner }, message: "live owner" };
    } });
    await queueEngine.evaluate(queueWait);
    expect(deliveryCalls[0]?.targetSession).toBe(owner);

    deliveryCalls = [];
    let workflowJobId = "";
    const workflowPolicy: Policy = { name: "workflow-keepalive", async evaluate() {
      setCurrentTarget(workflowJobId, moved, `target: { session: ${moved} }\nmessage: workflow\n`);
      return { action: "send", target: { session: frontier }, message: "frontier owner" };
    } };
    const workflowEngine = makeEngine({ additionalPolicies: [workflowPolicy] });
    const workflow = jobsRepo.register({ policy: "workflow-keepalive", specYaml: `target: { session: ${source} }\nmessage: workflow\n`,
      targetSession: source, intervalSeconds: 60, registeredBySession: "ops@kernel" });
    workflowJobId = workflow.jobId;
    await workflowEngine.evaluate(workflow);
    expect(deliveryCalls[0]?.targetSession).toBe(frontier);
  });

  it.each([
    {
      syntax: "folded block scalar",
      specYaml: "message: >-\n  Refresh the execution dashboard\n  and report only meaningful changes.\n",
      expected: "Refresh the execution dashboard and report only meaningful changes.",
    },
    {
      syntax: "literal block scalar",
      specYaml: "message: |\n  First line.\n  Second line.\n",
      expected: "First line.\nSecond line.\n",
    },
    {
      syntax: "quoted scalar",
      specYaml: 'message: "Wake: inspect the queue"\n',
      expected: "Wake: inspect the queue",
    },
    {
      syntax: "plain scalar",
      specYaml: "message: Inspect the queue\n",
      expected: "Inspect the queue",
    },
  ])("parses $syntax as its semantic reminder body", ({ specYaml, expected }) => {
    expect(parseWatchdogSpec(specYaml).message).toBe(expected);
  });

  it("hands watchdog provenance to the delivery adapter without changing the authored payload", async () => {
    let source: { jobId: string; policy: string; occurrenceId?: string } | undefined;
    const engine = makeEngine({
      deliver: async (request, deliverySource) => {
        deliveryCalls.push(request);
        source = deliverySource;
        return { status: "ok" };
      },
    });
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: alice@rig\nmessage: Inspect the queue\n",
      targetSession: "alice@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
    });

    await engine.evaluate(job);

    expect(source).toEqual({
      jobId: job.jobId,
      policy: "periodic-reminder",
      occurrenceId: createHash("sha256").update(JSON.stringify([job.jobId, null, job.lastFireAt])).digest("hex"),
    });
    expect(deliveryCalls).toEqual([{ targetSession: "alice@rig", message: "Inspect the queue" }]);
    expect(formatWatchdogDeliveryMessage(source!, deliveryCalls[0]!.message)).toBe(
      `[OpenRig watchdog scheduler · policy: periodic-reminder · job: ${job.jobId}]\nInspect the queue`,
    );
    expect(log.listForJob(job.jobId)[0]?.deliveryMessage).toBe("Inspect the queue");
  });

  // R1 fix (guard blocker 1): port the POC active-wake regression.
  // POC source: tests/watchdog-active-wake-interval.test.sh
  it("active-wake throttle: re-delivery suppressed during wake window; fires when window elapses", async () => {
    const tmp = join(tmpdir(), `wd-actwake-${Date.now()}-${Math.random()}`);
    mkdirSync(tmp, { recursive: true });
    try {
      const job = jobsRepo.register({
        policy: "artifact-pool-ready",
        specYaml:
          `policy: artifact-pool-ready\ntarget:\n  session: loop-head@example\ninterval_seconds: 30\nscan_interval_seconds: 30\nactive_wake_interval_seconds: 600\ncontext:\n  pools:\n    - path: ${tmp}\n      include_statuses: [ready]\n`,
        targetSession: "loop-head@example",
        intervalSeconds: 30,
        scanIntervalSeconds: 30,
        activeWakeIntervalSeconds: 600,
        registeredBySession: "ops@kernel",
      });

      // Tick 1: empty pool → quiet skip(no_actionable_artifacts), actionable=false.
      let nowMs = 0;
      let engine = makeEngine({ now: () => new Date(nowMs) });
      let r = await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
      expect(r.outcome).toEqual({ action: "skip", reason: "no_actionable_artifacts" });
      expect(deliveryCalls.length).toBe(0);

      // Make pool actionable.
      writeFileSync(join(tmp, "ready.md"), "---\nstatus: ready\n---\n");

      // Tick 2: newly actionable → fires (no throttle on transition).
      nowMs = 30_000;
      engine = makeEngine({ now: () => new Date(nowMs) });
      r = await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
      expect(r.outcome.action).toBe("send");
      expect(deliveryCalls.length).toBe(1);
      const afterFire = jobsRepo.getByIdOrThrow(job.jobId);
      expect(afterFire.actionable).toBe(true);
      expect(afterFire.lastFireAt).toBe("1970-01-01T00:00:30.000Z");

      // Tick 3 at +30s after fire (60s mark): pool still actionable but
      // wake window (600s) not elapsed → quiet skip(active_wake_not_due).
      nowMs = 60_000;
      engine = makeEngine({ now: () => new Date(nowMs) });
      r = await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
      expect(r.outcome).toEqual({ action: "skip", reason: "active_wake_not_due" });
      expect(deliveryCalls.length).toBe(1);
      // last_fire_at preserved.
      expect(jobsRepo.getByIdOrThrow(job.jobId).lastFireAt).toBe("1970-01-01T00:00:30.000Z");
      // actionable still true.
      expect(jobsRepo.getByIdOrThrow(job.jobId).actionable).toBe(true);

      // Tick 4 at 630_000ms (>= last_fire + 600_000ms): wake window
      // elapsed → fires again.
      nowMs = 630_000;
      engine = makeEngine({ now: () => new Date(nowMs) });
      r = await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
      expect(r.outcome.action).toBe("send");
      expect(deliveryCalls.length).toBe(2);
      const after2ndFire = jobsRepo.getByIdOrThrow(job.jobId);
      expect(after2ndFire.lastFireAt).toBe("1970-01-01T00:10:30.000Z");

      // Tick 5: pool empties → quiet skip resets actionable.
      rmSync(join(tmp, "ready.md"));
      nowMs = 660_000;
      engine = makeEngine({ now: () => new Date(nowMs) });
      r = await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
      expect(r.outcome).toEqual({ action: "skip", reason: "no_actionable_artifacts" });
      expect(jobsRepo.getByIdOrThrow(job.jobId).actionable).toBe(false);

      // Tick 6: pool actionable again → fires immediately (newly actionable).
      writeFileSync(join(tmp, "ready.md"), "---\nstatus: ready\n---\n");
      nowMs = 690_000;
      engine = makeEngine({ now: () => new Date(nowMs) });
      r = await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
      expect(r.outcome.action).toBe("send");
      expect(deliveryCalls.length).toBe(3);

      // History reflects only the 3 meaningful events.
      expect(log.countForJob(job.jobId)).toBe(3);
      const entries = log.listForJob(job.jobId);
      // All sent (no quiet skip rows).
      for (const e of entries) expect(e.outcome).toBe("sent");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("active-wake throttle does NOT apply when active_wake_interval_seconds is null (every fire goes through)", async () => {
    const tmp = join(tmpdir(), `wd-actwake-null-${Date.now()}-${Math.random()}`);
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(tmp, "ready.md"), "---\nstatus: ready\n---\n");
    try {
      const job = jobsRepo.register({
        policy: "artifact-pool-ready",
        specYaml:
          `policy: artifact-pool-ready\ntarget:\n  session: x@rig\ninterval_seconds: 30\ncontext:\n  pools:\n    - path: ${tmp}\n      include_statuses: [ready]\n`,
        targetSession: "x@rig",
        intervalSeconds: 30,
        registeredBySession: "ops@kernel",
      });
      let nowMs = 0;
      let engine = makeEngine({ now: () => new Date(nowMs) });
      await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
      expect(deliveryCalls.length).toBe(1);
      nowMs = 1000;
      engine = makeEngine({ now: () => new Date(nowMs) });
      await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
      // Without wake throttle, every send fires.
      expect(deliveryCalls.length).toBe(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ── GHOST-STAGE (i-c): fire-time TARGET-generation gate ──
// A generation-bound wake (opt-in target_generation_uuid) must NOT fire at a target that has since
// been handed over to a DIFFERENT live generation. Role-bound (NULL) jobs fire UNCHANGED; UNKNOWN live
// generation fails OPEN (delivers — "unknown never skips", note-2 inversion); a MISMATCH skips LOUD.
describe("WatchdogPolicyEngine — fire-time target-generation gate (i-c)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let jobsRepo: WatchdogJobsRepository;
  let log: WatchdogHistoryLog;
  let deliveryCalls: Array<{ targetSession: string; message: string }>;
  let liveGenBySession: Map<string, string | null>;

  function makeEngine(): WatchdogPolicyEngine {
    return new WatchdogPolicyEngine({
      jobsRepo,
      historyLog: log,
      eventBus: bus,
      deliver: async (req) => { deliveryCalls.push(req); return { status: "ok" }; },
      resolveTargetGeneration: (s) => liveGenBySession.get(s) ?? null,
    });
  }

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, watchdogJobsSchema, watchdogHistorySchema, occupantGenerationStampsSchema, watchdogTargetGenerationSchema]);
    bus = new EventBus(db);
    jobsRepo = new WatchdogJobsRepository(db);
    log = new WatchdogHistoryLog(db);
    deliveryCalls = [];
    liveGenBySession = new Map();
  });
  afterEach(() => db.close());

  const armReminder = (targetGenerationUuid?: string | null) => jobsRepo.register({
    policy: "periodic-reminder",
    specYaml: "policy: periodic-reminder\ntarget:\n  session: alice@rig\ninterval_seconds: 60\nmessage: ping\n",
    targetSession: "alice@rig",
    intervalSeconds: 60,
    registeredBySession: "ops@kernel",
    targetGenerationUuid,
  });

  it("ROLE-bound (NULL target gen) fires unchanged regardless of the live generation", async () => {
    liveGenBySession.set("alice@rig", "gen-anything");
    await makeEngine().evaluate(armReminder(null));
    expect(deliveryCalls).toEqual([{ targetSession: "alice@rig", message: "ping" }]);
  });

  it("generation-bound + live generation MATCHES → delivers (still the intended target)", async () => {
    liveGenBySession.set("alice@rig", "gen-A");
    await makeEngine().evaluate(armReminder("gen-A"));
    expect(deliveryCalls.length).toBe(1);
  });

  it("generation-bound + live generation MISMATCH → SKIP-LOUD, no delivery, audit names both gens", async () => {
    liveGenBySession.set("alice@rig", "gen-B"); // target handed over since arm (armed for gen-A)
    const job = armReminder("gen-A");
    const result = await makeEngine().evaluate(job);
    expect(deliveryCalls).toEqual([]); // NEVER fired at the successor
    expect(result.outcome.action).toBe("skip");
    if (result.outcome.action === "skip") expect(result.outcome.reason).toBe("target_generation_mismatch");
    const hist = log.listForJob(job.jobId);
    expect(hist[0]?.outcome).toBe("skipped");
    expect(hist[0]?.skipReason).toBe("target_generation_mismatch");
    // structured audit names BOTH generations (armed-for vs live).
    expect(hist[0]?.evaluationNotes).toMatchObject({ armedForGeneration: "gen-A", liveGeneration: "gen-B" });
  });

  it("generation-bound + live generation UNKNOWN (null tenure) → DELIVERS (fail-open, unknown never skips)", async () => {
    // no entry for alice@rig → resolveTargetGeneration returns null
    await makeEngine().evaluate(armReminder("gen-A"));
    expect(deliveryCalls.length).toBe(1);
  });

  it.each([null, "gen-A", "gen-B"])("retains recorded mismatch evidence for an unknown occupant when armed for %s", async armedFor => {
    const engine = new WatchdogPolicyEngine({ jobsRepo, historyLog: log, eventBus: bus,
      deliver: async req => { deliveryCalls.push(req); return { status: "ok" }; },
      resolveTargetGeneration: () => null, resolveLastRecordedTargetGeneration: () => "gen-B" });
    const result = await engine.evaluate(armReminder(armedFor));
    if (armedFor === "gen-A") {
      expect(deliveryCalls).toEqual([]);
      expect(result.history).toMatchObject({ skipReason: "target_generation_mismatch",
        evaluationNotes: { armedForGeneration: "gen-A", liveGeneration: null, lastRecordedGeneration: "gen-B" } });
    } else expect(deliveryCalls).toHaveLength(1);
  });

  it("retains recorded mismatch evidence at the dispatch refresh without calling it the live identity", async () => {
    liveGenBySession.set("alice@rig", "gen-A");
    let lastRecorded = "gen-A";
    let writes = 0;
    const engine = new WatchdogPolicyEngine({ jobsRepo, historyLog: log, eventBus: bus,
      resolveTargetGeneration: session => liveGenBySession.get(session) ?? null,
      resolveLastRecordedTargetGeneration: () => lastRecorded,
      deliver: async (_req, source) => {
        liveGenBySession.set("alice@rig", null); lastRecorded = "gen-B";
        if (source.resolveTarget?.()) { writes++; return { status: "ok" }; }
        return { status: "failed", sent: false, inputPhase: "not_reached" };
      } });
    await engine.evaluate(armReminder("gen-A"));
    expect(writes).toBe(0);
  });

  it("rechecks a generation-bound recipient after dispatch waits and refuses a newly stale occupant", async () => {
    liveGenBySession.set("alice@rig", "gen-A");
    const job = armReminder("gen-A");
    let finish!: () => void;
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    const wait = new Promise<void>((resolve) => { finish = resolve; });
    let targetAtWrite: string | null | undefined;
    let writes = 0;
    const delayed: DeliveryFn = async (_request, source) => {
      entered();
      await wait;
      targetAtWrite = source.resolveTarget?.();
      if (targetAtWrite) { writes++; return { status: "ok" }; }
      return { status: "failed", sent: false, inputPhase: "not_reached", error: "target generation changed" };
    };
    const engine = new WatchdogPolicyEngine({ jobsRepo, historyLog: log, eventBus: bus, deliver: delayed,
      resolveTargetGeneration: session => liveGenBySession.get(session) ?? null });
    const evaluation = engine.evaluate(job);
    await reached;
    db.prepare("UPDATE watchdog_jobs SET target_generation_uuid = 'gen-B' WHERE job_id = ?").run(job.jobId);
    liveGenBySession.set("alice@rig", "gen-C");
    finish();
    const result = await evaluation;

    expect(targetAtWrite).toBeNull();
    expect(writes).toBe(0);
    expect(result.delivery).toMatchObject({ status: "failed", sent: false, inputPhase: "not_reached" });
  });
});

// ─── OPR.0.5.6.24 F-14 — the two ruled shared-engine effects, pinned ──────────
describe("engine effects for the parked-owner consumer (OPR.0.5.6.24)", () => {
  function makeHarness(opts: { deliver?: DeliveryFn; policyResult: () => Promise<PolicyEvaluation> }) {
    const db = createDb();
    migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema]);
    const bus = new EventBus(db);
    const jobsRepo = new WatchdogJobsRepository(db);
    const log = new WatchdogHistoryLog(db);
    const captured: PersistedEvent[] = [];
    bus.subscribe((e) => captured.push(e));
    const engine = new WatchdogPolicyEngine({
      jobsRepo,
      historyLog: log,
      eventBus: bus,
      deliver: opts.deliver ?? (async () => ({ status: "ok" as const })),
      additionalPolicies: [
        { name: "parked-owner-consumer", evaluate: () => opts.policyResult() },
      ],
    } as never);
    const job = jobsRepo.register({
      policy: "parked-owner-consumer",
      specYaml:
        "policy: parked-owner-consumer\ntarget:\n  session: parked-owner-consumer@test-rig\ninterval_seconds: 120\n",
      targetSession: "parked-owner-consumer@test-rig",
      intervalSeconds: 120,
      activeWakeIntervalSeconds: null,
      registeredBySession: "daemon@kernel",
    });
    return { db, engine, job, log, captured };
  }

  it("quiet pin: a no-parked-owner skip writes ZERO history rows and emits no watchdog.* event", async () => {
    const h = makeHarness({
      policyResult: async () => ({ action: "skip", reason: "no-parked-owner", notes: { rig: "test-rig" } }),
    });
    await h.engine.evaluate(h.job);
    expect(h.log.countForJob(h.job.jobId)).toBe(0);
    expect(h.captured.filter((e) => String(e.type).startsWith("watchdog."))).toHaveLength(0);
    h.db.close();
  });

  it("delivery-reason pin: a prompt refusal reads refused, with its error string persisted EXACTLY into evaluationNotes.deliveryReason", async () => {
    const refusal = "Refused: 'dev-planner@test-rig' is at an interactive prompt (target_needs_input). No text was sent.";
    const h = makeHarness({
      deliver: async () => ({ status: "failed" as const, error: refusal }),
      policyResult: async () => ({
        action: "send",
        target: { session: "dev-planner@test-rig" },
        message: "wake",
        notes: { episodeSeat: "dev-planner@test-rig", idsHash: "abc", episodeKey: "k#1" },
      }),
    });
    await h.engine.evaluate(h.job);
    const entries = h.log.listForJob(h.job.jobId, 10);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.outcome).toBe("refused");
    expect(entries[0]?.deliveryStatus).toBe("failed");
    expect(entries[0]?.evaluationNotes?.["deliveryReason"]).toBe(refusal);
    // The policy's own notes survive the merge untouched.
    expect(entries[0]?.evaluationNotes?.["episodeKey"]).toBe("k#1");
    h.db.close();
  });
});

// ─── #3643 — the per-job quiet count ─────────────────────────────────────────
describe("per-job quiet count (#3643)", () => {
  function makeHarness(opts: {
    outcomes: PolicyEvaluation[];
    now?: () => Date;
    activeWakeIntervalSeconds?: number | null;
    deliveryDeferred?: () => boolean;
  }) {
    const db = createDb();
    migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema]);
    const bus = new EventBus(db);
    const jobsRepo = new WatchdogJobsRepository(db);
    const log = new WatchdogHistoryLog(db);
    const captured: PersistedEvent[] = [];
    bus.subscribe((e) => captured.push(e));
    const queued = [...opts.outcomes];
    const makeEngine = (now?: () => Date) => new WatchdogPolicyEngine({
      jobsRepo,
      historyLog: log,
      eventBus: bus,
      now,
      deliver: async () => ({ status: "ok" as const }),
      deliveryDeferred: opts.deliveryDeferred,
      additionalPolicies: [{ name: "parked-owner-consumer", evaluate: async () => queued.shift()! }],
    } as never);
    const job = jobsRepo.register({
      policy: "parked-owner-consumer",
      specYaml: "policy: parked-owner-consumer\ntarget:\n  session: alice@rig\ninterval_seconds: 60\n",
      targetSession: "alice@rig",
      intervalSeconds: 60,
      activeWakeIntervalSeconds: opts.activeWakeIntervalSeconds ?? null,
      registeredBySession: "ops@kernel",
    });
    return { db, jobsRepo, log, captured, job, makeEngine, engine: makeEngine(opts.now) };
  }

  const send: PolicyEvaluation = { action: "send", target: { session: "alice@rig" }, message: "wake" };

  it("counts each quiet decision, a policy's own not_due included, by reason and with the last one, and still writes no history row or event", async () => {
    const h = makeHarness({ outcomes: [
      { action: "skip", reason: "not_due" },
      { action: "skip", reason: "no-parked-owner" },
      { action: "skip", reason: "not_due" },
    ] });
    for (let i = 0; i < 3; i++) await h.engine.evaluate(h.jobsRepo.getByIdOrThrow(h.job.jobId));
    expect(h.engine.quietCount(h.job.jobId)).toMatchObject({
      total: 3,
      byReason: { not_due: 2, "no-parked-owner": 1 },
      lastReason: "not_due",
    });
    expect(h.log.countForJob(h.job.jobId)).toBe(0);
    expect(h.captured.filter((e) => String(e.type).startsWith("watchdog."))).toHaveLength(0);
    // The count is per job: another job evaluated by nobody still reads zero.
    const other = h.jobsRepo.register({
      policy: "parked-owner-consumer", specYaml: "policy: parked-owner-consumer\ntarget:\n  session: bob@rig\n",
      targetSession: "bob@rig", intervalSeconds: 60, registeredBySession: "ops@kernel",
    });
    expect(h.engine.quietCount(other.jobId)).toMatchObject({ total: 0, lastReason: null });
    expect(h.engine.quietCount(other.jobId).byReason).toEqual({});
    h.db.close();
  });

  it("counts the active_wake_not_due branch", async () => {
    let nowMs = 0;
    const h = makeHarness({ outcomes: [send, send], activeWakeIntervalSeconds: 600, now: () => new Date(nowMs) });
    await h.engine.evaluate(h.jobsRepo.getByIdOrThrow(h.job.jobId));
    expect(h.engine.quietCount(h.job.jobId).total).toBe(0);
    nowMs = 60_000;
    const r = await h.engine.evaluate(h.jobsRepo.getByIdOrThrow(h.job.jobId));
    expect(r.outcome).toEqual({ action: "skip", reason: "active_wake_not_due" });
    expect(h.engine.quietCount(h.job.jobId)).toMatchObject({
      total: 1, byReason: { active_wake_not_due: 1 }, lastReason: "active_wake_not_due",
    });
    h.db.close();
  });

  it("leaves the count alone for a loud skip, a send, a terminal and the other history: null returns", async () => {
    let deferred = false;
    const h = makeHarness({
      outcomes: [{ action: "skip", reason: "loud_reason_for_test" }, send, { action: "terminal", reason: "done" }],
      deliveryDeferred: () => deferred,
    });
    const evaluate = () => h.engine.evaluate(h.jobsRepo.getByIdOrThrow(h.job.jobId));
    await evaluate();
    await evaluate();
    deferred = true;
    expect((await evaluate()).outcome).toEqual({ action: "skip", reason: "rig_delivery_drain" });
    deferred = false;
    await evaluate();
    expect(h.jobsRepo.getByIdOrThrow(h.job.jobId).state).toBe("terminal");
    expect((await h.engine.evaluate(h.job)).outcome).toEqual({ action: "skip", reason: "job_not_active" });
    expect(h.engine.quietCount(h.job.jobId)).toMatchObject({ total: 0, lastReason: null });
    expect(h.engine.quietCount(h.job.jobId).byReason).toEqual({});
    h.db.close();
  });

  it("reads zero for a job with no quiet decision yet, since the engine started, and starts again from zero on a new engine", async () => {
    const h = makeHarness({ outcomes: [{ action: "skip", reason: "not_due" }], now: () => new Date("2026-11-21T00:00:00.000Z") });
    expect(h.engine.quietCount(h.job.jobId)).toEqual({
      since: "2026-11-21T00:00:00.000Z", total: 0, byReason: {}, lastReason: null,
    });
    await h.engine.evaluate(h.job);
    expect(h.engine.quietCount(h.job.jobId).total).toBe(1);
    const restarted = h.makeEngine(() => new Date("2026-11-21T01:00:00.000Z"));
    expect(restarted.quietCount(h.job.jobId)).toEqual({
      since: "2026-11-21T01:00:00.000Z", total: 0, byReason: {}, lastReason: null,
    });
    h.db.close();
  });
});

// The #4420 follow-up: a skip or terminal outcome is deferred by the spec's own target, as the check before the policy
// ran is, not by the job's stored target. The two differ when a spec names another seat than the stored target.
describe("deferral after the policy, for a skip or terminal outcome", () => {
  it.each([
    { name: "a skip", outcome: { action: "skip", reason: "loud_reason_for_test" } },
    { name: "a terminal", outcome: { action: "terminal", reason: "done" } },
  ] as Array<{ name: string; outcome: PolicyEvaluation }>)("$name whose spec target starts draining during the policy is deferred", async ({ outcome }) => {
    const db = createDb();
    migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema]);
    const jobsRepo = new WatchdogJobsRepository(db);
    const log = new WatchdogHistoryLog(db);
    const draining = new Set<string>();
    const engine = new WatchdogPolicyEngine({
      jobsRepo, historyLog: log, eventBus: new EventBus(db), deliver: async () => ({ status: "ok" as const }),
      deliveryDeferred: (_jobId: string, session: string) => draining.has(session),
      additionalPolicies: [{ name: "parked-owner-consumer", evaluate: async () => { draining.add("spec-seat@rig"); return outcome; } }],
    } as never);
    const job = jobsRepo.register({ policy: "parked-owner-consumer", specYaml: "policy: parked-owner-consumer\ntarget:\n  session: spec-seat@rig\n",
      targetSession: "stored-seat@rig", intervalSeconds: 120, activeWakeIntervalSeconds: null, registeredBySession: "daemon@kernel" });

    const result = await engine.evaluate(job);

    expect(result.outcome).toEqual({ action: "skip", reason: "rig_delivery_drain" });
    expect(jobsRepo.getByIdOrThrow(job.jobId)).toMatchObject({ state: "active", lastEvaluationAt: null });
    expect(log.countForJob(job.jobId)).toBe(0);
    db.close();
  });

  const reminderHarness = (evaluate: (jobsRepo: WatchdogJobsRepository, draining: Set<string>) => Promise<PolicyEvaluation>) => {
    const db = createDb();
    migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema, queueItemsSchema, occupantGenerationStampsSchema, watchdogTargetGenerationSchema]);
    const jobsRepo = new WatchdogJobsRepository(db);
    const log = new WatchdogHistoryLog(db);
    const draining = new Set<string>();
    const sends: string[] = [];
    const engine = new WatchdogPolicyEngine({
      jobsRepo, historyLog: log, eventBus: new EventBus(db),
      deliver: async (request: { targetSession: string }) => { sends.push(request.targetSession); return { status: "ok" as const }; },
      deliveryDeferred: (_jobId: string, session: string) => draining.has(session),
      additionalPolicies: [{ name: "periodic-reminder", evaluate: () => evaluate(jobsRepo, draining) }],
    } as never);
    const job = jobsRepo.register({ policy: "periodic-reminder", specYaml: "target:\n  session: old-seat@rig\nmessage: check\n",
      targetSession: "old-seat@rig", intervalSeconds: 600, registeredBySession: "lead@rig" });
    return { db, jobsRepo, log, engine, job, sends };
  };

  // A reminder's recipient is read again after the policy: a seat move during the policy makes the new recipient's
  // drain the one that defers the outcome.
  it("a skip for a reminder that a move retargets during the policy is deferred by its new recipient's drain", async () => {
    const h = reminderHarness(async (jobsRepo, draining) => {
      const current = jobsRepo.getByIdOrThrow(h.job.jobId);
      jobsRepo.retargetForMove({ jobId: current.jobId, expectedTargetSession: "old-seat@rig",
        expectedSpecHash: createHash("sha256").update(current.specYaml).digest("hex"), destinationSession: "new-seat@rig" });
      draining.add("new-seat@rig");
      return { action: "skip", reason: "loud_reason_for_test" };
    });

    expect((await h.engine.evaluate(h.job)).outcome).toEqual({ action: "skip", reason: "rig_delivery_drain" });
    expect(h.log.countForJob(h.job.jobId)).toBe(0);
    h.db.close();
  });

  // A send whose job can't be read again for its recipient (here its policy changed during the policy) is deferred by
  // the job's stored target, as since #4707, not by the target its spec names.
  it("a send whose job can't be read again is deferred by the stored target's drain", async () => {
    const h = reminderHarness(async (_jobsRepo, draining) => {
      h.db.prepare("UPDATE watchdog_jobs SET policy = 'artifact-pool-ready' WHERE job_id = ?").run(h.job.jobId);
      draining.add("old-seat@rig");
      return { action: "send", target: { session: "spec-seat@rig" }, message: "check" };
    });
    h.db.prepare("UPDATE watchdog_jobs SET spec_yaml = ? WHERE job_id = ?").run("target:\n  session: spec-seat@rig\nmessage: check\n", h.job.jobId);

    expect((await h.engine.evaluate(h.jobsRepo.getByIdOrThrow(h.job.jobId))).outcome).toEqual({ action: "skip", reason: "rig_delivery_drain" });
    expect(h.sends).toEqual([]);
    h.db.close();
  });
});

// The #4420 follow-up: a held digest whose members no longer share one recipient when it goes out is not sent. Its
// members stay due, and no delivery stays in flight for them: each schedule taken for a delivery is released.
describe("a held digest whose members stop sharing a recipient", () => {
  it("sends nothing, leaves its members due and holds no delivery in flight", async () => {
    const db = createDb();
    migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema, queueItemsSchema, occupantGenerationStampsSchema, watchdogTargetGenerationSchema]);
    const jobsRepo = new WatchdogJobsRepository(db);
    const log = new WatchdogHistoryLog(db);
    const register = (message: string) => jobsRepo.register({ policy: "periodic-reminder", specYaml: `target:\n  session: a@rig\nmessage: ${message}\n`,
      targetSession: "a@rig", intervalSeconds: 600, registeredBySession: "lead@rig" });
    const [first, second] = [register("first wake"), register("second wake")];
    let lookups = 0;
    const sends: string[] = [];
    const engine = new WatchdogPolicyEngine({
      jobsRepo, historyLog: log, eventBus: new EventBus(db),
      deliver: async (request: { targetSession: string }) => { sends.push(request.targetSession); return { status: "ok" as const }; },
      // The pass's grouping reads each member's row; while it reads the second, a seat move retargets the first.
      resolveDigestEntry: ({ jobId }: { jobId: string }) => {
        if (++lookups === 4) {
          const current = jobsRepo.getByIdOrThrow(first.jobId);
          jobsRepo.retargetForMove({ jobId: first.jobId, expectedTargetSession: "a@rig",
            expectedSpecHash: createHash("sha256").update(current.specYaml).digest("hex"), destinationSession: "b@rig" });
        }
        return { qitemId: `row-${jobId}`, summary: null };
      },
    } as never);
    const scheduled = vi.spyOn(jobsRepo, "deliverySchedule");
    const accounted = vi.spyOn(jobsRepo, "deliveryAccounted");
    const pass = { held: [] };

    for (const job of [first, second]) await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId), undefined, pass);
    expect(pass.held).toHaveLength(2);
    await engine.deliverHeldReminders(pass);

    expect(lookups).toBe(4);
    expect(jobsRepo.getByIdOrThrow(first.jobId).targetSession).toBe("b@rig");
    expect(sends).toEqual([]);
    const accountedIds = accounted.mock.calls.map(([jobId]) => jobId);
    expect(scheduled.mock.calls.map(([jobId]) => jobId).filter((jobId) => !accountedIds.includes(jobId))).toEqual([]);
    for (const job of [first, second]) {
      expect(jobsRepo.getByIdOrThrow(job.jobId).lastFireAt).toBeNull();
      expect(log.countForJob(job.jobId)).toBe(0);
    }
    db.close();
  });
});
