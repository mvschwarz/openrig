import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import { typingGuardModesSchema } from "../src/db/migrations/100_typing_guard_modes.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { queueItemEvidenceRefSchema } from "../src/db/migrations/048_queue_item_evidence_ref.js";
import { EventBus } from "../src/domain/event-bus.js";
import { HELD_QUOTA_COUNT, OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository, type QueueNudgeTransport } from "../src/domain/queue-repository.js";
import { QueueWakeRepository, USAGE_LIMIT_BLOCKER_TAG } from "../src/domain/queue-wake-repository.js";
import { NO_TIMED_BACKSTOP, readWaitingView } from "../src/domain/queue-waiting.js";
import { isDue, WatchdogScheduler } from "../src/domain/watchdog-scheduler.js";
import type { PersistedEvent } from "../src/domain/types.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { withWatchdogReceipts } from "../src/domain/watchdog-delivery-receipts.js";
import { diagnoseSeatParked } from "../src/domain/parked-query.js";

// S03 R25 RED-FIRST fixture: this is the contract shape migration 073 will ship.
// Keeping the table local in the RED commit lets every behavior fail on its own
// assertion at the old base instead of one missing-module error masking the set.
function createWakeContractTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE queue_transition_wakes (
      transition_id INTEGER PRIMARY KEY,
      qitem_id TEXT NOT NULL,
      phase TEXT NOT NULL,
      wake_kind TEXT NOT NULL,
      wake_ref TEXT NOT NULL,
      delivery_status TEXT
    );
    CREATE INDEX idx_queue_transition_wakes_qitem
      ON queue_transition_wakes(qitem_id, transition_id);
    CREATE INDEX idx_queue_transition_wakes_ref
      ON queue_transition_wakes(wake_ref, phase);
  `);
}

describe("S03 R25 — a park records its wake on the append-only transition", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;
  let jobs: WatchdogJobsRepository;
  let sent: Array<{ session: string; text: string }>;
  let transportResult: Awaited<ReturnType<QueueNudgeTransport["send"]>>;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema,
      eventsSchema,
      queueItemsSchema,
      queueTransitionsSchema,
      outboxEntriesSchema,
      seatDeliveryGuardSchema,
      typingGuardModesSchema,
      watchdogJobsSchema,
      watchdogHistorySchema,
      queueItemSummarySchema,
      queueItemEvidenceRefSchema,
    ]);
    createWakeContractTable(db);
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus);
    repo.attachOutbox(new OutboxHandler(db));
    sent = [];
    transportResult = { ok: true, verified: true };
    repo.attachTransport({
      async send(session, text) {
        sent.push({ session, text });
        return transportResult;
      },
    });
    jobs = new WatchdogJobsRepository(db);
  });

  afterEach(() => db.close());

  async function item(destinationSession = "worker@rig") {
    return repo.create({ sourceSession: "orch@rig", destinationSession, body: "work", nudge: false });
  }

  it.each(["waiting view", "swap timers"])("unavailable park history preserves the prior %s selection", async (reader) => {
    const row = await item();
    const read = () => reader === "waiting view" ? readWaitingView(db, row.qitemId)?.nextBackstop.mechanism
      : new QueueWakeRepository(db).currentParkTimerIds();
    const prepare = db.prepare.bind(db);
    let failReads = false, failures = 0;
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (!sql.includes("FROM queue_transitions t") || !sql.includes("t.transition_id > w.transition_id")) return statement;
      // The waiting view caches statements: fail their execution, not just preparation.
      return new Proxy(statement, { get(target, key) {
        const value = Reflect.get(target, key);
        if (key === "get" || key === "all") return (...args: unknown[]) => {
          if (failReads) { failures++; throw new Error("park history unavailable"); }
          return value.apply(target, args);
        };
        return typeof value === "function" ? value.bind(target) : value;
      } });
    });
    try {
      repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
        blockedOn: "external:window", wakeAfterSeconds: 90, transitionNote: "wait" });
      const before = read();
      failReads = true;
      expect(read()).toEqual(before);
      expect(failures).toBeGreaterThan(0);
    } finally { spy.mockRestore(); }
  });

  it("unavailable park history does not hide an original wake selection failure", () => {
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("FROM queue_transition_wakes w")) throw new Error("wake selection unavailable");
      return prepare(sql);
    });
    try { expect(() => new QueueWakeRepository(db).currentParkTimerIds()).toThrow("wake selection unavailable"); }
    finally { spy.mockRestore(); }
  });

  it.each(["status", "receipt targets", "live attachments", "generated timers", "owed one-shot", "swap timers", "waiting view"])(
    "current-park boundary: %s drops a wake after leaving blocked and reparking without an arm", async (reader) => {
      const row = await item();
      repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
        blockedOn: "external:first", wakeAfterSeconds: 90, transitionNote: "first park" });
      const first = wakes(row.qitemId)[0]!;
      const jobId = first.wake_ref as string;
      // A real attachment keeps the generated job active after its original park ends.
      const keeper = await item();
      repo.update({ qitemId: keeper.qitemId, actorSession: "worker@rig", state: "blocked",
        blockedOn: "external:keeper", wakeWatchdogId: jobId, transitionNote: "shared timer" });
      const wakeRepo = new QueueWakeRepository(db);
      const readsOldArm = () => {
        switch (reader) {
          case "status": return wakeRepo.getStatus(row.qitemId)?.ref === jobId;
          case "receipt targets": return wakeRepo.findBlockedQitemsByWatchdog(jobId, true).some(r => r.qitemId === row.qitemId);
          case "live attachments": return wakeRepo.findLiveQitemsByAttachedWatchdog(jobId).some(r => r.qitemId === keeper.qitemId);
          case "generated timers": return wakeRepo.findCurrentQitemsByGeneratedTimer(jobId).some(r => r.qitemId === row.qitemId);
          case "owed one-shot": return wakeRepo.hasOwedOneShotParkWake(jobId);
          case "swap timers": return wakeRepo.currentParkTimerIds().includes(jobId);
          default: return readWaitingView(db, row.qitemId)?.nextBackstop.mechanism === `watchdog:${jobId}`;
        }
      };
      expect(readsOldArm()).toBe(true);
      // Leave both parks before reparking without a new arm. Keep the operator-owned
      // attachment's job active to model the retained historical job, not a dead timer.
      for (const parked of [row, keeper]) {
        repo.update({ qitemId: parked.qitemId, actorSession: "worker@rig", state: "in-progress" });
        repo.update({ qitemId: parked.qitemId, actorSession: "worker@rig", state: "blocked",
          blockedOn: "fold:release", transitionNote: "new park, no timer" });
      }
      db.prepare("UPDATE watchdog_jobs SET state = 'active' WHERE job_id = ?").run(jobId);
      expect(readsOldArm()).toBe(false);
      // These are intentionally historical reads, including the raw retirement lookup.
      expect(wakeRepo.getForTransition(first.transition_id as number)?.ref).toBe(jobId);
      expect(wakeRepo.findQitemsByGeneratedTimer(jobId).some(r => r.qitemId === row.qitemId)).toBe(true);
      expect(wakeRepo.findBlockedQitemsByWatchdog(jobId).some(r => r.qitemId === row.qitemId)).toBe(true);
    },
  );

  it("current-park boundary: the waiting view never falls back past a newer inactive arm", async () => {
    const row = await item();
    const register = () => jobs.register({ policy: "periodic-reminder", specYaml: "policy: periodic-reminder\nmessage: resume\n",
      targetSession: "worker@rig", intervalSeconds: 60, registeredBySession: "orch@rig" });
    const old = register(), current = register();
    for (const job of [old, current]) repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:window", wakeWatchdogId: job.jobId, transitionNote: "replace wake" });
    db.prepare("UPDATE watchdog_jobs SET state = 'active' WHERE job_id = ?").run(old.jobId);
    db.prepare("UPDATE watchdog_jobs SET state = 'canceled' WHERE job_id = ?").run(current.jobId);
    expect(readWaitingView(db, row.qitemId)?.nextBackstop.mechanism).toBe(NO_TIMED_BACKSTOP);
  });

  function wakes(qitemId: string): Array<Record<string, unknown>> {
    return db.prepare(
      "SELECT transition_id, qitem_id, phase, wake_kind, wake_ref, delivery_status FROM queue_transition_wakes WHERE qitem_id = ? ORDER BY transition_id",
    ).all(qitemId) as Array<Record<string, unknown>>;
  }

  it("records an existing active watchdog id on the park transition", async () => {
    const row = await item();
    const job = jobs.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: worker@rig\nmessage: resume\n",
      targetSession: "worker@rig",
      intervalSeconds: 60,
      registeredBySession: "orch@rig",
    });

    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@rig",
      state: "blocked",
      blockedOn: "external:vendor-window",
      transitionNote: "continuation: resume when the vendor window opens",
      wakeWatchdogId: job.jobId,
    } as never);

    expect(wakes(row.qitemId)).toEqual([
      expect.objectContaining({ phase: "armed", wake_kind: "watchdog", wake_ref: job.jobId }),
    ]);
  });

  it("arms a timer atomically and records its generated watchdog id", async () => {
    const row = await item();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@rig",
      state: "blocked",
      blockedOn: "external:cooldown",
      transitionNote: "continuation: retry after cooldown",
      wakeAfterSeconds: 90,
    } as never);

    const wake = wakes(row.qitemId)[0] as { wake_kind: string; wake_ref: string } | undefined;
    expect(wake?.wake_kind).toBe("timer");
    const job = wake ? jobs.getById(wake.wake_ref) : null;
    expect(job).toMatchObject({ state: "active", targetSession: "worker@rig", intervalSeconds: 90 });
    // AMENDED by OPR.0.5.8.1 S1. This test's subject — a park arms a timer
    // ATOMICALLY and records its generated watchdog id — is unchanged and still
    // asserted above. Only these two incidental lines described behaviour that
    // was a defect: an unseeded `last_evaluation_at` made `isDue` true at
    // registration, so a 90s timer (like the measured 20m and 2h ones) fired on
    // the scheduler's first pass. The interval now starts at registration for
    // every explicit `--wake-after`, as it already did for provider-limit parks.
    expect(job?.lastEvaluationAt).toBe(job?.registeredAt);
    const armedAt = Date.parse(job!.registeredAt);
    expect(isDue(job!, armedAt)).toBe(false);              // not due the instant it is armed
    expect(isDue(job!, armedAt + 89_999)).toBe(false);     // nor one tick early
    expect(isDue(job!, armedAt + 90_000)).toBe(true);      // due at the requested 90s
    // Unchanged and deliberately still asserted: this repair does not add an
    // expiry field to ordinary timer parks (no new per-wake bookkeeping).
    expect(repo.getParkWakeStatus(row.qitemId)).not.toHaveProperty("expiresAt");
  });

  it("creates a blocked qitem with its one-shot timer in the same transaction", async () => {
    const row = await repo.create({
      qitemId: "qitem-create-park-timer",
      sourceSession: "orch@rig",
      destinationSession: "worker@rig",
      body: "Wait for the remote task",
      blockedOn: "external:remote-task",
      wakeAfterSeconds: 90,
      nudge: false,
    } as never);

    expect(row).toMatchObject({ state: "blocked", blockedOn: "external:remote-task" });
    const wake = wakes(row.qitemId)[0] as { wake_kind: string; wake_ref: string } | undefined;
    expect(wake?.wake_kind).toBe("timer");
    expect(jobs.getById(wake!.wake_ref)).toMatchObject({
      state: "active",
      targetSession: "worker@rig",
      intervalSeconds: 90,
    });
  });

  it("rolls back the qitem and timer when create cannot bind the wake", async () => {
    db.exec("CREATE TRIGGER fail_create_wake_binding BEFORE INSERT ON queue_transition_wakes BEGIN SELECT RAISE(ABORT, 'injected create wake binding failure'); END");

    await expect(repo.create({
      qitemId: "qitem-create-park-rollback",
      sourceSession: "orch@rig",
      destinationSession: "worker@rig",
      body: "Wait for the remote task",
      blockedOn: "external:remote-task",
      wakeAfterSeconds: 90,
      nudge: false,
    } as never)).rejects.toThrow("injected create wake binding failure");

    expect(repo.getById("qitem-create-park-rollback")).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS count FROM watchdog_jobs").get()).toMatchObject({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM queue_transition_wakes").get()).toMatchObject({ count: 0 });
  });

  it("OPR.0.5.8.1 S1 — two materially different --wake-after durations do NOT converge on one latency", async () => {
    // The SPEC's own contract line. Measured on the base build through the real
    // public seam: a requested 20m fired 0.69s after arming and a requested 2h
    // fired 0.77s — a 6x difference in request collapsing to a shared sub-second
    // latency, because `isDue` treats a job with no `last_evaluation_at` as due.
    // Each duration must now be measured against its own arming instant.
    const short = await item("worker@rig");
    const long = await item("worker@rig");
    await repo.update({
      qitemId: short.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: short", wakeAfterSeconds: 120,
    } as never);
    await repo.update({
      qitemId: long.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: long", wakeAfterSeconds: 7200,
    } as never);

    const shortJob = jobs.getById((wakes(short.qitemId)[0] as { wake_ref: string }).wake_ref)!;
    const longJob = jobs.getById((wakes(long.qitemId)[0] as { wake_ref: string }).wake_ref)!;
    expect(shortJob.intervalSeconds).toBe(120);
    expect(longJob.intervalSeconds).toBe(7200);

    const shortArmed = Date.parse(shortJob.registeredAt);
    const longArmed = Date.parse(longJob.registeredAt);

    // Neither fires on the scheduler's first pass.
    expect(isDue(shortJob, shortArmed + 1_000)).toBe(false);
    expect(isDue(longJob, longArmed + 1_000)).toBe(false);

    // At two minutes the short one is due and the long one is emphatically not:
    // the durations separate instead of converging.
    expect(isDue(shortJob, shortArmed + 120_000)).toBe(true);
    expect(isDue(longJob, longArmed + 120_000)).toBe(false);

    // And the long one comes due only at its own requested time.
    expect(isDue(longJob, longArmed + 7_199_999)).toBe(false);
    expect(isDue(longJob, longArmed + 7_200_000)).toBe(true);
  });

  it("OPR.0.5.8.1 S1b — a park timer is ONE-SHOT: firing ends it, no second wake", async () => {
    // `periodic-reminder` repeats every intervalSeconds forever. An unstopped
    // park timer therefore wakes its owner again at +2 intervals, +3, forever.
    const row = await item("worker@rig");
    repo.update({
      qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: one-shot", wakeAfterSeconds: 90,
    } as never);
    const ref = (wakes(row.qitemId)[0] as { wake_ref: string }).wake_ref;
    expect(jobs.getById(ref)!.state).toBe("active");

    repo.recordWatchdogWakeAttempt(ref, "verified");

    // Ended by the fire itself, so the scheduler can never pick it up again.
    expect(jobs.getById(ref)!.state).not.toBe("active");
  });

  it("OPR.0.5.8.1 S1b — leaving the park ends the timer: a terminal row cannot be woken", async () => {
    // Specimen: job 01M1E6F3QG41N76Y1CDX48P766 fired at 10:18:07Z for a row that
    // went handed-off at 10:02:03Z — sixteen minutes terminal, and the wake still
    // instructed the seat to resume it. Done must never read as owed.
    const row = await item("worker@rig");
    repo.update({
      qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: lifetime", wakeAfterSeconds: 7200,
    } as never);
    const ref = (wakes(row.qitemId)[0] as { wake_ref: string }).wake_ref;
    expect(jobs.getById(ref)!.state).toBe("active");

    repo.update({
      qitemId: row.qitemId, actorSession: "worker@rig", state: "done",
      closureReason: "no-follow-on", transitionNote: "row closed while parked",
    } as never);

    // The timer is gone at the moment the park ended — long before its 2h due
    // time — so no clock advance can produce a wake for a closed row.
    expect(jobs.getById(ref)!.state).not.toBe("active");
    expect(repo.recordWatchdogWakeAttempt(ref, "verified")).toBeUndefined();
    expect(wakes(row.qitemId).some((w) => (w as { phase: string }).phase === "fired")).toBe(false);
  });

  it("OPR.0.5.8.1 S1c — a legacy park timer bound to a terminal row is refused before transport", async () => {
    const row = await item("worker@rig");
    repo.update({
      qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: legacy timer", wakeAfterSeconds: 90,
    } as never);
    const timerId = (wakes(row.qitemId)[0] as { wake_ref: string }).wake_ref;

    // Exact legacy residue: an older daemon closed the row without retiring its
    // generated timer. The current delivery seam must defend this persisted
    // preimage even though there is no new row transition left to intercept.
    db.prepare("UPDATE queue_items SET state = 'done', blocked_on = NULL WHERE qitem_id = ?").run(row.qitemId);
    expect(jobs.getById(timerId)?.state).toBe("active");

    const guardCalls: string[] = [];
    const deliveries: Array<{ targetSession: string; message: string }> = [];
    const engine = new WatchdogPolicyEngine({
      jobsRepo: jobs,
      historyLog: new WatchdogHistoryLog(db),
      eventBus: bus,
      deliver: async (request) => {
        deliveries.push(request);
        return { status: "ok" };
      },
      resolvePreDeliveryTerminalReason: ({ jobId }: { jobId: string }) => {
        guardCalls.push(jobId);
        return repo.resolveWatchdogPreDeliveryTerminalReason(jobId);
      },
      onWakeAttempt: ({ jobId, deliveryStatus }) => repo.recordWatchdogWakeAttempt(jobId, deliveryStatus),
    });

    const result = await engine.evaluate(jobs.getByIdOrThrow(timerId));

    expect(guardCalls).toEqual([timerId]);
    expect(deliveries).toEqual([]);
    expect(result.outcome).toEqual({ action: "terminal", reason: "park_timer_target_terminal" });
    expect(jobs.getById(timerId)).toMatchObject({
      state: "terminal",
      terminalReason: "park_timer_target_terminal",
    });
    expect(wakes(row.qitemId).some((w) => (w as { phase: string }).phase === "fired")).toBe(false);
  });

  it("OPR.0.5.8.1 S1c — the delivery guard preserves actionable timers and attached watchdogs", async () => {
    const deliveries: Array<{ targetSession: string; message: string }> = [];
    const engine = new WatchdogPolicyEngine({
      jobsRepo: jobs,
      historyLog: new WatchdogHistoryLog(db),
      eventBus: bus,
      deliver: async (request) => {
        deliveries.push(request);
        return { status: "ok" };
      },
      resolvePreDeliveryTerminalReason: ({ jobId }) =>
        repo.resolveWatchdogPreDeliveryTerminalReason(jobId),
      onWakeAttempt: ({ jobId, deliveryStatus }) => repo.recordWatchdogWakeAttempt(jobId, deliveryStatus),
    });

    const timerRow = await item("timer-owner@rig");
    repo.update({
      qitemId: timerRow.qitemId, actorSession: "timer-owner@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: actionable", wakeAfterSeconds: 90,
    } as never);
    const timerId = (wakes(timerRow.qitemId)[0] as { wake_ref: string }).wake_ref;
    const timerResult = await engine.evaluate(jobs.getByIdOrThrow(timerId));

    expect(timerResult.outcome.action).toBe("send");
    expect(deliveries).toEqual([
      expect.objectContaining({ targetSession: "timer-owner@rig" }),
    ]);
    expect(wakes(timerRow.qitemId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: "fired", wake_kind: "timer", wake_ref: timerId }),
    ]));

    const operatorJob = jobs.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: attached-owner@rig\nmessage: operator-owned\n",
      targetSession: "attached-owner@rig",
      intervalSeconds: 90,
      registeredBySession: "operator@rig",
    });
    const attachedRow = await item("attached-owner@rig");
    repo.update({
      qitemId: attachedRow.qitemId, actorSession: "attached-owner@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: attached watchdog",
      wakeWatchdogId: operatorJob.jobId,
    } as never);
    const attachedResult = await engine.evaluate(jobs.getByIdOrThrow(operatorJob.jobId));

    expect(attachedResult.outcome.action).toBe("send");
    expect(deliveries).toEqual([
      expect.objectContaining({ targetSession: "timer-owner@rig" }),
      expect.objectContaining({ targetSession: "attached-owner@rig" }),
    ]);
    expect(jobs.getById(operatorJob.jobId)?.state).toBe("active");
  });

  it("OPR.0.5.8.1 S1c — ONE SHARED JOB: a terminal timer row must not terminal an attached watchdog", async () => {
    // R2 blocking finding at ea0e80d2. The control above uses two DIFFERENT job
    // ids, so it cannot see the composition that actually ships: --wake-watchdog
    // accepts any active job whose target matches the parked owner, including
    // the job another row's --wake-after just created. Both bindings then hang
    // off ONE wake_ref. The timer lookup selects wake_kind='timer' only, so a
    // legacy-terminal timer row made the resolver claim the whole job — and the
    // engine terminals it before transport, so the still-blocked operator
    // attachment can never wake.
    const deliveries: Array<{ targetSession: string; message: string }> = [];
    const engine = new WatchdogPolicyEngine({
      jobsRepo: jobs,
      historyLog: new WatchdogHistoryLog(db),
      eventBus: bus,
      deliver: async (request) => {
        deliveries.push(request);
        return { status: "ok" };
      },
      resolvePreDeliveryTerminalReason: ({ jobId }) =>
        repo.resolveWatchdogPreDeliveryTerminalReason(jobId),
      onWakeAttempt: ({ jobId, deliveryStatus }) => repo.recordWatchdogWakeAttempt(jobId, deliveryStatus),
    });

    // Row A parks with --wake-after, producing job J and a timer binding.
    const timerRow = await item("shared-owner@rig");
    repo.update({
      qitemId: timerRow.qitemId, actorSession: "shared-owner@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: timer", wakeAfterSeconds: 90,
    } as never);
    const sharedJobId = (db.prepare(
      "SELECT wake_ref FROM queue_transition_wakes WHERE qitem_id = ? AND wake_kind = 'timer'",
    ).get(timerRow.qitemId) as { wake_ref: string }).wake_ref;

    // Row B parks against THE SAME job with the supported --wake-watchdog path.
    const attachedRow = await item("shared-owner@rig");
    repo.update({
      qitemId: attachedRow.qitemId, actorSession: "shared-owner@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: attached watchdog",
      wakeWatchdogId: sharedJobId,
    } as never);

    // The exact legacy residue S1c exists to guard, written the way R2's probe
    // writes it: DIRECT SQL, deliberately bypassing repo.update. Closing the row
    // through the normal path would fire S1b's transition-time retirement and
    // there would be no residue left to guard against — the fixture has to
    // model an OLDER daemon that closed the row without that hook.
    db.prepare("UPDATE queue_items SET state = 'done', blocked_on = NULL WHERE qitem_id = ?")
      .run(timerRow.qitemId);
    expect(repo.getById(attachedRow.qitemId)?.state).toBe("blocked");

    const result = await engine.evaluate(jobs.getByIdOrThrow(sharedJobId));

    // The attachment is actionable work; the job must survive and deliver. That delivery consumed the last
    // attachment of a one-shot job whose original park has ended, so it is then retired at once.
    expect(result.outcome).not.toMatchObject({ reason: "park_timer_target_terminal" });
    expect(result.outcome.action).toBe("send");
    expect(jobs.getById(sharedJobId)?.state).toBe("terminal");
    expect(deliveries).toEqual([
      expect.objectContaining({ targetSession: "shared-owner@rig" }),
    ]);
  });

  // A one-shot --wake-after timer whose wake is held back (a `retained` delivery, the typing guard) wasn't delivered,
  // so it isn't consumed: it stays eligible at its interval, with no retry limit, until the first non-retained
  // attempt (ok or failed) consumes it. Before this, the task's own timer kept delivering every interval while it
  // stayed set aside, and a shared timer's attached task lost its wake.
  function scriptedEngine(statuses: Array<"ok" | "retained" | "failed">) {
    const deliveries: Array<{ targetSession: string; status: string }> = [];
    const engine = new WatchdogPolicyEngine({
      jobsRepo: jobs,
      historyLog: new WatchdogHistoryLog(db),
      eventBus: bus,
      deliver: async (request) => {
        const status = statuses[deliveries.length] ?? "ok";
        deliveries.push({ targetSession: request.targetSession, status });
        return { status };
      },
      resolvePreDeliveryTerminalReason: ({ jobId }) => repo.resolveWatchdogPreDeliveryTerminalReason(jobId),
      onWakeAttempt: ({ jobId, deliveryStatus }) => repo.recordWatchdogWakeAttempt(jobId, deliveryStatus),
    });
    // The real scheduler, on a test clock: each step moves past the 90 s interval and runs one tick, so only
    // active, due jobs are evaluated. Steps stop once the job is no longer active (bounded here).
    let clock = Date.now();
    const scheduler = new WatchdogScheduler({ jobsRepo: jobs, policyEngine: engine, now: () => new Date(clock) });
    const outcomesOf = (jobId: string) => (db.prepare(
      "SELECT outcome FROM watchdog_history WHERE job_id = ? ORDER BY evaluated_at, history_id",
    ).all(jobId) as Array<{ outcome: string }>).map((r) => r.outcome);
    const runUntilRetired = async (jobId: string, max = 6) => {
      for (let i = 0; i < max && jobs.getById(jobId)?.state === "active"; i++) {
        clock += 91_000;
        await scheduler.runTickNow();
      }
      return outcomesOf(jobId);
    };
    const tick = async () => { clock += 91_000; await scheduler.runTickNow(); };
    return { deliveries, runUntilRetired, tick };
  }

  async function parkWithTimer(owner: string) {
    const row = await item(owner);
    repo.update({
      qitemId: row.qitemId, actorSession: owner, state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: timer", wakeAfterSeconds: 90,
    } as never);
    const jobId = (db.prepare(
      "SELECT wake_ref FROM queue_transition_wakes WHERE qitem_id = ? AND wake_kind = 'timer'",
    ).get(row.qitemId) as { wake_ref: string }).wake_ref;
    return { row, jobId };
  }

  it("a one-shot timer's own task: a retained wake doesn't consume it; the next attempt delivers and retires it", async () => {
    const { deliveries, runUntilRetired } = scriptedEngine(["retained", "ok"]);
    const { row, jobId } = await parkWithTimer("own-owner@rig");

    const outcomes = await runUntilRetired(jobId);

    // History keeps the held-back attempt (`skipped`: typing_guard_retained), then the delivery that consumed it.
    expect(deliveries.map((d) => d.status)).toEqual(["retained", "ok"]);
    expect(outcomes).toEqual(["skipped", "sent"]);
    expect(jobs.getById(jobId)?.state).toBe("terminal");
    expect(wakes(row.qitemId).filter((w) => w.phase === "fired").map((w) => w.delivery_status)).toEqual(["retained", "ok"]);
  });

  it("a one-shot timer: repeated retained attempts stay eligible at the interval with no retry limit; then ok, or failed, consumes it", async () => {
    for (const last of ["ok", "failed"] as const) {
      const { deliveries, runUntilRetired, tick } = scriptedEngine(["retained", "retained", "retained", last]);
      const { row, jobId } = await parkWithTimer(`own-repeat-${last}@rig`);
      const outcomes = await runUntilRetired(jobId);
      expect(deliveries.map((d) => d.status), last).toEqual(["retained", "retained", "retained", last]);
      expect(outcomes, last).toEqual(["skipped", "skipped", "skipped", last === "ok" ? "sent" : "failed"]);
      expect(jobs.getById(jobId)?.state, last).toBe("terminal");
      // No further one-shot attempt after consumption: later ticks deliver nothing.
      await tick();
      await tick();
      expect(deliveries, last).toHaveLength(4);
      expect(wakes(row.qitemId).filter((w) => w.phase === "fired").map((w) => w.delivery_status), last)
        .toEqual(["retained", "retained", "retained", last]);
    }
  });

  it("a one-shot timer: status after a retained attempt says not delivered, with a live backstop and the attempt in its history", async () => {
    const { runUntilRetired } = scriptedEngine(["retained"]);
    const { row, jobId } = await parkWithTimer("own-status@rig");
    await runUntilRetired(jobId, 1);
    expect(repo.getParkWakeStatus(row.qitemId)).toMatchObject({
      kind: "timer", ref: jobId, phase: "fired", deliveryStatus: "retained", live: true, unconsumed: false,
    });
  });

  it("a one-shot timer superseded by a new park after a retained attempt: the old timer retires and never delivers again", async () => {
    const { deliveries, tick } = scriptedEngine(["retained", "ok", "ok"]);
    const { row, jobId: oldJob } = await parkWithTimer("own-super@rig");
    await tick();
    expect(deliveries).toHaveLength(1);
    repo.update({
      qitemId: row.qitemId, actorSession: "own-super@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: new park", wakeAfterSeconds: 300,
    } as never);
    expect(jobs.getById(oldJob)?.state).toBe("terminal");
    await tick();
    expect(deliveries).toHaveLength(1); // the new 300 s timer isn't due yet; the old one is gone
  });

  it("a one-shot timer's own task: after a retained wake the timer is still its live backstop, and leaving the park retires it", async () => {
    const { runUntilRetired } = scriptedEngine(["retained"]);
    const { row, jobId } = await parkWithTimer("own-owner@rig");
    await runUntilRetired(jobId, 1);

    expect(repo.getParkWakeStatus(row.qitemId)).toMatchObject({ kind: "timer", ref: jobId, live: true });
    repo.update({ qitemId: row.qitemId, actorSession: "own-owner@rig", state: "in-progress", transitionNote: "resumed" } as never);
    expect(jobs.getById(jobId)?.state).toBe("terminal");
  });

  it("a one-shot timer's own task: a delivered or a failed wake still retires the timer after one fire", async () => {
    for (const status of ["ok", "failed"] as const) {
      const { deliveries, runUntilRetired } = scriptedEngine([status]);
      const { jobId } = await parkWithTimer(`own-${status}@rig`);
      await runUntilRetired(jobId);
      expect(deliveries.map((d) => d.status), status).toEqual([status]);
      expect(jobs.getById(jobId)?.state, status).toBe("terminal");
    }
  });

  async function sharedTimerWithOriginalStopped(owner: string) {
    const { row: original, jobId } = await parkWithTimer(owner);
    const attached = await item(owner);
    repo.update({
      qitemId: attached.qitemId, actorSession: owner, state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: attached", wakeWatchdogId: jobId,
    } as never);
    // The original task is stopped the normal way; the attachment keeps the shared job alive.
    repo.update({ qitemId: original.qitemId, actorSession: owner, state: "canceled", transitionNote: "stop" } as never);
    expect(jobs.getById(jobId)?.state).toBe("active");
    return { attached, jobId };
  }

  it("a shared one-shot timer: when its one wake to the attached task is retained, it fires again for that task, then retires", async () => {
    const { deliveries, runUntilRetired } = scriptedEngine(["retained", "ok"]);
    const { attached, jobId } = await sharedTimerWithOriginalStopped("shared-owner@rig");

    const outcomes = await runUntilRetired(jobId);

    // Retired at the consuming attempt itself, not at a later check.
    expect(deliveries.map((d) => d.status)).toEqual(["retained", "ok"]);
    expect(outcomes).toEqual(["skipped", "sent"]);
    expect(jobs.getById(jobId)?.state).toBe("terminal");
    expect(wakes(attached.qitemId).filter((w) => w.phase === "fired").map((w) => w.delivery_status)).toEqual(["retained", "ok"]);
  });

  it("a shared one-shot timer: a delivered wake to the attached task still retires it after one fire", async () => {
    const { deliveries, runUntilRetired } = scriptedEngine(["ok"]);
    const { jobId } = await sharedTimerWithOriginalStopped("shared-owner@rig");

    const outcomes = await runUntilRetired(jobId);

    expect(deliveries.map((d) => d.status)).toEqual(["ok"]);
    expect(outcomes).toEqual(["sent"]);
    expect(jobs.getById(jobId)?.state).toBe("terminal");
  });

  it("a shared one-shot timer: once its attempt consumes the last attachment, no new task can attach to it", async () => {
    const { tick } = scriptedEngine(["ok"]);
    const { jobId } = await sharedTimerWithOriginalStopped("shared-window@rig");
    await tick();
    expect(jobs.getById(jobId)?.state).toBe("terminal");
    const late = await item("shared-window@rig");
    expect(() => repo.update({
      qitemId: late.qitemId, actorSession: "shared-window@rig", state: "blocked",
      blockedOn: "external:late", transitionNote: "late attach", wakeWatchdogId: jobId,
    } as never)).toThrow(expect.objectContaining({ code: "wake_watchdog_not_live" }));
  });

  it("a shared one-shot timer: repeated retained attempts to the attached task, then a failed one consumes it", async () => {
    const { deliveries, runUntilRetired } = scriptedEngine(["retained", "retained", "failed"]);
    const { attached, jobId } = await sharedTimerWithOriginalStopped("shared-repeat@rig");
    const outcomes = await runUntilRetired(jobId);
    expect(deliveries.map((d) => d.status)).toEqual(["retained", "retained", "failed"]);
    expect(outcomes).toEqual(["skipped", "skipped", "failed"]);
    expect(jobs.getById(jobId)?.state).toBe("terminal");
    expect(wakes(attached.qitemId).filter((w) => w.phase === "fired").map((w) => w.delivery_status)).toEqual(["retained", "retained", "failed"]);
  });

  it("control: a standalone operator periodic watchdog keeps repeating after a retained delivery, as before", async () => {
    const { deliveries, tick } = scriptedEngine(["retained", "ok", "ok"]);
    const job = jobs.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: standalone@rig\nmessage: operator reminder\n",
      targetSession: "standalone@rig",
      intervalSeconds: 90,
      registeredBySession: "operator@rig",
    });
    await tick();
    await tick();
    await tick();
    expect(deliveries.map((d) => d.status)).toEqual(["retained", "ok", "ok"]);
    expect(jobs.getById(job.jobId)?.state).toBe("active");
  });

  it("OPR.0.5.8.1 S1c — a solely-park-generated timer with a terminal row is still refused", async () => {
    // The other side of the ownership boundary: adding the watchdog check must
    // not disarm the guard S1c exists for. With no attachment sharing the job,
    // a terminal timer row still retires the legacy residue.
    const engine = new WatchdogPolicyEngine({
      jobsRepo: jobs,
      historyLog: new WatchdogHistoryLog(db),
      eventBus: bus,
      deliver: async () => ({ status: "ok" }),
      resolvePreDeliveryTerminalReason: ({ jobId }) =>
        repo.resolveWatchdogPreDeliveryTerminalReason(jobId),
      onWakeAttempt: ({ jobId, deliveryStatus }) => repo.recordWatchdogWakeAttempt(jobId, deliveryStatus),
    });

    const row = await item("lone-owner@rig");
    repo.update({
      qitemId: row.qitemId, actorSession: "lone-owner@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: timer", wakeAfterSeconds: 90,
    } as never);
    const jobId = (db.prepare(
      "SELECT wake_ref FROM queue_transition_wakes WHERE qitem_id = ? AND wake_kind = 'timer'",
    ).get(row.qitemId) as { wake_ref: string }).wake_ref;
    // Same legacy-residue shape as above, and for the same reason.
    db.prepare("UPDATE queue_items SET state = 'done', blocked_on = NULL WHERE qitem_id = ?")
      .run(row.qitemId);

    const result = await engine.evaluate(jobs.getByIdOrThrow(jobId));

    expect(result.outcome).toMatchObject({ action: "terminal", reason: "park_timer_target_terminal" });
  });

  it("OPR.0.5.8.1 S1b — an unpark (blocked -> in-progress) also ends the timer", async () => {
    const row = await item("worker@rig");
    repo.update({
      qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: unpark", wakeAfterSeconds: 7200,
    } as never);
    const ref = (wakes(row.qitemId)[0] as { wake_ref: string }).wake_ref;

    repo.update({
      qitemId: row.qitemId, actorSession: "worker@rig", state: "in-progress",
      transitionNote: "owner resumed the row itself",
    } as never);

    expect(jobs.getById(ref)!.state).not.toBe("active");
  });

  // --- OPR.0.5.8.1 S1b repair (review50-r2 NOT-CLEAR at 8dfe8a3a) ---
  //
  // `queue_items.state` is written by SIX methods, not one. The first repair
  // hooked only the generic `update()` path, so every other writer kept the timer
  // alive — including `handoff()`, the exact route the founding specimen took.
  // Each exit below is pinned through its REAL method, not another spelling of
  // `update()`, which is what made the gap invisible the first time.

  async function parkedWithTimer(session = "worker@rig", seconds = 7200) {
    const row = await item(session);
    repo.update({
      qitemId: row.qitemId, actorSession: session, state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: parked", wakeAfterSeconds: seconds,
    } as never);
    const ref = (wakes(row.qitemId).at(-1) as { wake_ref: string }).wake_ref;
    expect(jobs.getById(ref)!.state).toBe("active");
    return { row, ref };
  }
  const terminalReason = (ref: string) =>
    (db.prepare("SELECT terminal_reason FROM watchdog_jobs WHERE job_id = ?")
      .get(ref) as { terminal_reason: string | null }).terminal_reason;

  it("OPR.0.5.8.1 S1b — handoff() retires the timer (the founding specimen's own route)", async () => {
    // Row b7a70333 went handed-off at 10:02:03Z and its timer fired at 10:18:07Z.
    // handoff() is its own transaction and never routes through update().
    const { row, ref } = await parkedWithTimer();

    await repo.handoff({
      qitemId: row.qitemId, fromSession: "worker@rig", toSession: "next@rig", nudge: false,
    } as never);

    expect(repo.getById(row.qitemId)!.state).toBe("handed-off");
    expect(jobs.getById(ref)!.state).not.toBe("active");
    expect(terminalReason(ref)).toBe("park_ended:handed-off");
  });

  it("OPR.0.5.8.1 S1b — handoffAndComplete() retires the timer", async () => {
    const { row, ref } = await parkedWithTimer();

    await repo.handoffAndComplete({
      qitemId: row.qitemId, fromSession: "worker@rig", toSession: "next@rig", nudge: false,
    } as never);

    expect(jobs.getById(ref)!.state).not.toBe("active");
    expect(terminalReason(ref)).toBe("park_ended:done");
  });

  it("OPR.0.5.8.1 S1b — closeCrossHostHandoffSource() retires the timer", async () => {
    // Third member of the handoff family. Same own-transaction bypass; found by
    // enumerating state writers rather than by being told about it.
    const { row, ref } = await parkedWithTimer();

    repo.closeCrossHostHandoffSource({
      qitemId: row.qitemId,
      fromSession: "worker@rig",
      toSession: "next@rig",
      closureTarget: "qitem-remote-1@otherhost",
      terminalState: "handed-off",
    });

    expect(jobs.getById(ref)!.state).not.toBe("active");
    expect(terminalReason(ref)).toBe("park_ended:handed-off");
  });

  it("OPR.0.5.8.1 S1b — claim() retires the timer (claim-resume, named by the contract)", async () => {
    // A blocked row IS claimable, so claiming is a real park exit that writes
    // state directly. My earlier pin spelled this through update(), not claim().
    const { row, ref } = await parkedWithTimer();

    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@rig" } as never);

    expect(repo.getById(row.qitemId)!.state).toBe("in-progress");
    expect(jobs.getById(ref)!.state).not.toBe("active");
    expect(terminalReason(ref)).toBe("park_ended:claimed");
  });

  it("OPR.0.5.8.1 S1b — auto-unpark on blocker completion retires the timer", async () => {
    // `--on X --wake-after 20m` carries BOTH a blocker and a timer. When X
    // completes, the blocker does its job and the timer must not fire afterwards.
    const blocker = await item("gate@rig");
    const row = await item("worker@rig");
    repo.update({
      qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: blocker.qitemId, transitionNote: "parked on a blocker AND a timer",
      wakeAfterSeconds: 7200,
    } as never);
    const ref = (wakes(row.qitemId).at(-1) as { wake_ref: string }).wake_ref;
    expect(jobs.getById(ref)!.state).toBe("active");

    repo.update({
      qitemId: blocker.qitemId, actorSession: "gate@rig", state: "done",
      closureReason: "no-follow-on", transitionNote: "blocker cleared",
    } as never);

    expect(repo.getById(row.qitemId)!.state).toBe("pending");   // auto-unparked
    expect(jobs.getById(ref)!.state).not.toBe("active");
    expect(terminalReason(ref)).toBe("park_ended:auto-unparked");
  });

  it.each((["claim", "handoff", "handoff-and-complete", "cross-host", "complete", "auto-unpark", "re-park", "still-parked"] as const)
    .flatMap(exit => [false, true].map(repeating => ({ exit, repeating }))))(
    "keeps a shared watchdog deliverable after $exit (repeating=$repeating)",
    async ({ exit, repeating }) => {
      repo.attachWatchdogJobsRepository(jobs);
      const owner = "shared-owner@rig";
      const blocker = await item("gate@rig");
      const row = await item(owner);
      repo.update({ qitemId: row.qitemId, actorSession: owner, state: "blocked",
        blockedOn: blocker.qitemId, transitionNote: "wait for the gate with a timer",
        wakeAfterSeconds: 30, ...(repeating ? { wakeMaxSeconds: 120 } : {}) });
      const ref = repo.getParkWakeStatus(row.qitemId)!.ref;
      const attached = await item(owner);
      repo.update({
        qitemId: attached.qitemId, actorSession: owner, state: "blocked",
        blockedOn: "external:vendor-window", transitionNote: "wait on the shared watchdog",
        wakeWatchdogId: ref,
      });
      const sharedJob = jobs.getByIdOrThrow(ref);

      if (exit === "claim") {
        repo.claim({ qitemId: row.qitemId, destinationSession: owner });
      } else if (exit === "handoff") {
        await repo.handoff({ qitemId: row.qitemId, fromSession: owner, toSession: "next@rig", nudge: false });
      } else if (exit === "handoff-and-complete") {
        await repo.handoffAndComplete({ qitemId: row.qitemId, fromSession: owner, toSession: "next@rig", nudge: false });
      } else if (exit === "cross-host") {
        repo.closeCrossHostHandoffSource({ qitemId: row.qitemId, fromSession: owner, toSession: "next@rig",
          closureTarget: "qitem-remote-1@otherhost", terminalState: "handed-off" });
      } else if (exit === "complete") {
        repo.update({ qitemId: row.qitemId, actorSession: owner, state: "done",
          closureReason: "no-follow-on", transitionNote: "timer work completed" });
      } else if (exit === "auto-unpark") {
        repo.update({ qitemId: blocker.qitemId, actorSession: "gate@rig", state: "done",
          closureReason: "no-follow-on", transitionNote: "gate completed" });
      } else if (exit === "re-park") {
        repo.update({ qitemId: row.qitemId, actorSession: owner, state: "blocked",
          blockedOn: "external:new-window", transitionNote: "a different park owns a new timer",
          wakeAfterSeconds: 60, ...(repeating ? { wakeMaxSeconds: 240 } : {}) });
      }

      if (exit === "re-park") expect(repo.getParkWakeStatus(row.qitemId)?.ref).not.toBe(ref);
      else if (exit === "still-parked") expect(repo.getParkWakeStatus(row.qitemId)?.ref).toBe(ref);
      else expect(repo.getById(row.qitemId)?.state).not.toBe("blocked");
      expect(jobs.getById(ref)?.state).toBe("active");
      expect(jobs.getById(ref)).toMatchObject({
        specYaml: sharedJob.specYaml, intervalSeconds: sharedJob.intervalSeconds,
        lastEvaluationAt: sharedJob.lastEvaluationAt,
      });
      expect(repo.getParkWakeStatus(attached.qitemId)).toMatchObject({ kind: "watchdog", live: true });

      const deliveries: Array<{ targetSession: string; message: string }> = [];
      const engine = new WatchdogPolicyEngine({
        jobsRepo: jobs, historyLog: new WatchdogHistoryLog(db), eventBus: bus,
        resolveQueueWait: input => repo.evaluateWaitReminder(input),
        resolvePreDeliveryTerminalReason: ({ jobId }) => repo.resolveWatchdogPreDeliveryTerminalReason(jobId),
        onWakeAttempt: ({ jobId, deliveryStatus }) => repo.recordWatchdogWakeAttempt(jobId, deliveryStatus),
        deliver: async request => { deliveries.push(request); return { status: "ok" }; },
      });
      expect((await engine.evaluate(jobs.getByIdOrThrow(ref))).outcome.action).toBe("send");
      expect(deliveries).toEqual([expect.objectContaining({ targetSession: owner })]);
      expect(repo.getById(attached.qitemId)?.state).toBe("blocked");
      expect(repo.getParkWakeStatus(attached.qitemId)).toMatchObject({ phase: "fired", deliveryStatus: "ok" });
      if (exit === "still-parked") {
        if (repeating) {
          expect(jobs.getById(ref)).toMatchObject({ state: "active", intervalSeconds: 60 });
          expect((await engine.evaluate(jobs.getByIdOrThrow(ref))).outcome).toMatchObject({ action: "skip", reason: "queue_wait_already_presented" });
          expect(deliveries).toHaveLength(1);
        } else {
          expect(jobs.getById(ref)?.state).toBe("terminal");
        }
      } else if (repeating) {
        expect(jobs.getById(ref)).toMatchObject({ state: "active", intervalSeconds: sharedJob.intervalSeconds,
          specYaml: sharedJob.specYaml });
        expect((await engine.evaluate(jobs.getByIdOrThrow(ref))).outcome.action).toBe("terminal");
        expect(jobs.getById(ref)?.state).toBe("terminal");
        expect(deliveries).toHaveLength(1);
      } else {
        // One-shot: the original park has ended and this attempt consumed the last attachment, so the job is
        // retired at once; while it stayed active, --wake-watchdog could have attached another task to it.
        expect(jobs.getById(ref)?.state).toBe("terminal");
        expect(terminalReason(ref)).toBe("park_timer_target_terminal");
        expect(deliveries).toHaveLength(1);
      }
    },
  );

  it.each(["failed", "retained"] as const)("retries a %s shared repeating wake before consuming its attachment", async status => {
    repo.attachWatchdogJobsRepository(jobs);
    const owner = "shared-owner@rig";
    const row = await item(owner);
    repo.update({ qitemId: row.qitemId, actorSession: owner, state: "blocked",
      blockedOn: "external:first", transitionNote: "repeating timer park", wakeAfterSeconds: 30, wakeMaxSeconds: 120 });
    const ref = repo.getParkWakeStatus(row.qitemId)!.ref;
    const attached = await item(owner);
    repo.update({ qitemId: attached.qitemId, actorSession: owner, state: "blocked",
      blockedOn: "external:second", transitionNote: "shared park", wakeWatchdogId: ref });
    repo.update({ qitemId: row.qitemId, actorSession: owner, state: "blocked",
      blockedOn: "external:third", transitionNote: "new timer owner", wakeAfterSeconds: 60, wakeMaxSeconds: 240 });
    const sharedJob = jobs.getByIdOrThrow(ref);
    const deliver = vi.fn()
      .mockResolvedValueOnce({ status, ...(status === "failed" ? { error: "owner temporarily unreachable" } : { outboxIds: ["held-wake"] }) })
      .mockResolvedValueOnce({ status: "ok" });
    const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: new WatchdogHistoryLog(db), eventBus: bus,
      resolveQueueWait: input => repo.evaluateWaitReminder(input),
      resolvePreDeliveryTerminalReason: ({ jobId }) => repo.resolveWatchdogPreDeliveryTerminalReason(jobId),
      onWakeAttempt: ({ jobId, deliveryStatus }) => repo.recordWatchdogWakeAttempt(jobId, deliveryStatus), deliver });
    expect((await engine.evaluate(jobs.getByIdOrThrow(ref))).delivery?.status).toBe(status);
    expect(repo.getParkWakeStatus(attached.qitemId)).toMatchObject({ phase: "fired", deliveryStatus: status });
    expect(jobs.getById(ref)).toMatchObject({ state: "active", intervalSeconds: sharedJob.intervalSeconds,
      specYaml: sharedJob.specYaml });
    expect((await engine.evaluate(jobs.getByIdOrThrow(ref))).delivery?.status).toBe("ok");
    expect(repo.getParkWakeStatus(attached.qitemId)).toMatchObject({ phase: "fired", deliveryStatus: "ok" });
    expect(deliver).toHaveBeenCalledTimes(2);
    expect((await engine.evaluate(jobs.getByIdOrThrow(ref))).outcome.action).toBe("terminal");
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(jobs.getById(ref)?.state).toBe("terminal");
  });

  it.each([false, true])("retires a shared timer after its attachment leaves park (repeating=%s)", async repeating => {
    repo.attachWatchdogJobsRepository(jobs);
    const owner = "shared-owner@rig";
    const row = await item(owner);
    repo.update({ qitemId: row.qitemId, actorSession: owner, state: "blocked",
      blockedOn: "external:first", transitionNote: "timer park", wakeAfterSeconds: 30,
      ...(repeating ? { wakeMaxSeconds: 120 } : {}) });
    const ref = repo.getParkWakeStatus(row.qitemId)!.ref;
    const attached = await item(owner);
    repo.update({ qitemId: attached.qitemId, actorSession: owner, state: "blocked",
      blockedOn: "external:second", transitionNote: "shared park", wakeWatchdogId: ref });
    repo.claim({ qitemId: row.qitemId, destinationSession: owner });
    repo.claim({ qitemId: attached.qitemId, destinationSession: owner });
    const deliver = vi.fn(async () => ({ status: "ok" as const }));
    const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: new WatchdogHistoryLog(db), eventBus: bus,
      resolveQueueWait: input => repo.evaluateWaitReminder(input),
      resolvePreDeliveryTerminalReason: ({ jobId }) => repo.resolveWatchdogPreDeliveryTerminalReason(jobId),
      onWakeAttempt: ({ jobId, deliveryStatus }) => repo.recordWatchdogWakeAttempt(jobId, deliveryStatus), deliver });
    expect((await engine.evaluate(jobs.getByIdOrThrow(ref))).outcome.action).toBe("terminal");
    expect(jobs.getById(ref)?.state).toBe("terminal");
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each((["left", "superseded", "fired"] as const)
    .flatMap(attachment => [false, true].map(repeating => ({ attachment, repeating }))))(
    "ignores a $attachment attachment when retiring its timer (repeating=$repeating)", async ({ attachment, repeating }) => {
      repo.attachWatchdogJobsRepository(jobs);
      const owner = "shared-owner@rig";
      const row = await item(owner);
      repo.update({ qitemId: row.qitemId, actorSession: owner, state: "blocked",
        blockedOn: "external:first", transitionNote: "timer park", wakeAfterSeconds: 30,
        ...(repeating ? { wakeMaxSeconds: 120 } : {}) });
      const ref = repo.getParkWakeStatus(row.qitemId)!.ref;
      const attached = await item(owner);
      repo.update({ qitemId: attached.qitemId, actorSession: owner, state: "blocked",
        blockedOn: "external:second", transitionNote: "shared park", wakeWatchdogId: ref });
      if (attachment === "left") repo.claim({ qitemId: attached.qitemId, destinationSession: owner });
      else if (attachment === "superseded") repo.update({ qitemId: attached.qitemId, actorSession: owner,
        state: "blocked", blockedOn: "external:third", transitionNote: "new wake", wakeAfterSeconds: 60 });
      else repo.recordWatchdogWakeAttempt(ref, "ok");
      repo.claim({ qitemId: row.qitemId, destinationSession: owner });
      expect(jobs.getById(ref)?.state).toBe("terminal");
    },
  );

  it("OPR.0.5.8.1 S1b — the handoff exit leaves an operator's ATTACHED watchdog alone", async () => {
    // The shared ownership predicate is used by every exit caller; this test
    // executes one real handoff route rather than claiming a six-route matrix.
    const job = jobs.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: \"worker@rig\"\nmessage: \"operator's own\"\n",
      targetSession: "worker@rig", intervalSeconds: 600, registeredBySession: "operator@rig",
    });
    const row = await item("worker@rig");
    repo.update({
      qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "park on operator watchdog",
      wakeWatchdogId: job.jobId,
    } as never);

    await repo.handoff({
      qitemId: row.qitemId, fromSession: "worker@rig", toSession: "next@rig", nudge: false,
    } as never);

    expect(jobs.getById(job.jobId)!.state).toBe("active");
  });

  it("OPR.0.5.8.1 S1b — re-parking SUPERSEDES the old timer: exactly one live job", async () => {
    // The third repeat route. Re-parking used to arm a second job while the first
    // stayed active, so one row carried two live timers, each firing on its own
    // cadence. A new park episode now supersedes the old.
    const row = await item("worker@rig");
    repo.update({
      qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: first park", wakeAfterSeconds: 90,
    } as never);
    const first = (wakes(row.qitemId)[0] as { wake_ref: string }).wake_ref;
    expect(jobs.getById(first)!.state).toBe("active");

    repo.update({
      qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: re-park, longer", wakeAfterSeconds: 3600,
    } as never);
    const second = repo.getParkWakeStatus(row.qitemId)!.ref;
    expect(second).not.toBe(first);

    // exactly one live timer on this row
    expect(jobs.getById(first)!.state).not.toBe("active");
    expect((db.prepare("SELECT terminal_reason FROM watchdog_jobs WHERE job_id = ?")
      .get(first) as { terminal_reason: string | null }).terminal_reason).toBe("park_superseded");
    expect(jobs.getById(second)!.state).toBe("active");

    // and the survivor is measured from ITS OWN arming, at ITS OWN duration
    const secondJob = jobs.getById(second)!;
    expect(secondJob.intervalSeconds).toBe(3600);
    const armed = Date.parse(secondJob.registeredAt);
    expect(isDue(secondJob, armed + 90_000)).toBe(false);      // not the old 90s
    expect(isDue(secondJob, armed + 3_599_999)).toBe(false);
    expect(isDue(secondJob, armed + 3_600_000)).toBe(true);
  });

  it("OPR.0.5.8.1 S1b — re-parking does NOT touch an operator's attached watchdog", async () => {
    const job = jobs.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: \"worker@rig\"\nmessage: \"operator's own\"\n",
      targetSession: "worker@rig",
      intervalSeconds: 600,
      registeredBySession: "operator@rig",
    });
    const row = await item("worker@rig");
    repo.update({
      qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "park on operator watchdog",
      wakeWatchdogId: job.jobId,
    } as never);
    repo.update({
      qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "re-park with a timer", wakeAfterSeconds: 90,
    } as never);

    expect(jobs.getById(job.jobId)!.state).toBe("active");   // still the operator's
  });

  it("a superseded operator watchdog cannot write a fired receipt for the new park", async () => {
    const job = jobs.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: worker@rig\nmessage: old operator reminder\n",
      targetSession: "worker@rig", intervalSeconds: 600, registeredBySession: "operator@rig",
    });
    const row = await item("worker@rig");
    repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:first", transitionNote: "park on old watchdog", wakeWatchdogId: job.jobId } as never);
    repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:second", transitionNote: "new timer owns continuation", wakeAfterSeconds: 90 } as never);
    const current = repo.getParkWakeStatus(row.qitemId)!;
    const before = wakes(row.qitemId);
    repo.recordWatchdogWakeAttempt(job.jobId, "sent");
    expect(wakes(row.qitemId)).toEqual(before);
    expect(repo.getParkWakeStatus(row.qitemId)?.ref).toBe(current.ref);
    expect(jobs.getById(job.jobId)?.state).toBe("active");
    repo.recordWatchdogWakeAttempt(current.ref, "sent");
    expect(repo.getParkWakeStatus(row.qitemId)).toMatchObject({ ref: current.ref, phase: "fired" });
  });

  it.each([false, true])("preserves timer lifecycle after the original row reattaches its shared job (repeating=%s)", async (repeating) => {
    repo.attachWatchdogJobsRepository(jobs);
    const owner = "shared-owner@rig";
    const original = await item(owner);
    repo.update({ qitemId: original.qitemId, actorSession: owner, state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "original wait",
      wakeAfterSeconds: 30, ...(repeating ? { wakeMaxSeconds: 120 } : {}) } as never);
    const jobId = repo.getParkWakeStatus(original.qitemId)!.ref;
    const attached = await item(owner);
    repo.update({ qitemId: attached.qitemId, actorSession: owner, state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "attach shared watchdog",
      wakeWatchdogId: jobId } as never);
    repo.update({ qitemId: original.qitemId, actorSession: owner, state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "original row reattaches the same watchdog",
      wakeWatchdogId: jobId } as never);
    const deliveries: Array<{ targetSession: string; message: string }> = [];
    const engine = new WatchdogPolicyEngine({
      jobsRepo: jobs, historyLog: new WatchdogHistoryLog(db), eventBus: bus,
      resolveQueueWait: input => repo.evaluateWaitReminder(input),
      resolvePreDeliveryTerminalReason: ({ jobId }) => repo.resolveWatchdogPreDeliveryTerminalReason(jobId),
      onWakeAttempt: ({ jobId, deliveryStatus }) => repo.recordWatchdogWakeAttempt(jobId, deliveryStatus),
      deliver: async request => { deliveries.push(request); return { status: "ok" }; },
    });
    expect(jobs.getByIdOrThrow(jobId).intervalSeconds).toBe(30);
    expect((await engine.evaluate(jobs.getByIdOrThrow(jobId))).outcome.action).toBe("send");
    if (repeating) {
      expect(jobs.getByIdOrThrow(jobId)).toMatchObject({ state: "active", intervalSeconds: 60 });
      expect((await engine.evaluate(jobs.getByIdOrThrow(jobId))).outcome)
        .toMatchObject({ action: "skip", reason: "queue_wait_already_presented" });
      expect(jobs.getByIdOrThrow(jobId)).toMatchObject({ state: "active", intervalSeconds: 120 });
    } else {
      expect(jobs.getByIdOrThrow(jobId)).toMatchObject({ state: "terminal", terminalReason: "park_timer_fired_once" });
    }
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.targetSession).toBe(owner);
    for (const row of [original, attached]) {
      const receipts = wakes(row.qitemId).filter(w => w.phase === "fired" && w.wake_ref === jobId);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]!.wake_kind).toBe("watchdog");
      expect(repo.getById(row.qitemId)?.state).toBe("blocked");
    }
  });

  it("OPR.0.5.8.1 S1b — the S16 provider-limit path is UNCHANGED, and stays distinguishable", async () => {
    // Contract item 3 asked me to state whether this repair touches S16 and pin
    // it either way. It does not: provider-limit timers already ended after
    // firing, and they end for their OWN reason with their own blocker
    // resolution, which a plain park timer must never perform. Asserting the
    // reason rather than merely "terminal" is what keeps the two paths apart if
    // someone later merges them.
    const blocker = await repo.create({
      sourceSession: "wake-ladder@system",
      destinationSession: "wake-ladder@rig",
      body: "provider limit for one account pool",
      tags: [USAGE_LIMIT_BLOCKER_TAG, "usage-limit-pool:claude%3Alocal"],
      nudge: false,
    });
    repo.update({
      qitemId: blocker.qitemId, actorSession: "wake-ladder@system", state: "blocked",
      blockedOn: "external:provider-limit:claude:local",
      transitionNote: "usage-limit park until stated reset", wakeAfterSeconds: 60,
    } as never);
    const ref = repo.getParkWakeStatus(blocker.qitemId)!.ref;

    repo.recordWatchdogWakeAttempt(ref, "verified");

    const reason = (db.prepare("SELECT terminal_reason FROM watchdog_jobs WHERE job_id = ?")
      .get(ref) as { terminal_reason: string | null }).terminal_reason;
    expect(reason).toBe("usage_limit_expiry_fired");     // not park_timer_fired_once
    expect(repo.getById(blocker.qitemId)!.state).toBe("done");  // its blocker resolution still runs
  });

  it("OPR.0.5.8.1 S1b — an operator's ATTACHED watchdog survives the park ending", async () => {
    // Only park-GENERATED timers are owned by the park. A job the operator
    // attached with --wake-watchdog is theirs, may target other rows, and must
    // not be destroyed by this row's lifecycle.
    const job = jobs.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: \"worker@rig\"\nmessage: \"operator's own\"\n",
      targetSession: "worker@rig",
      intervalSeconds: 600,
      registeredBySession: "operator@rig",
    });
    const row = await item("worker@rig");
    repo.update({
      qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "continuation: attached",
      wakeWatchdogId: job.jobId,
    } as never);
    expect(repo.getParkWakeStatus(row.qitemId)).toMatchObject({ kind: "watchdog", ref: job.jobId });

    repo.update({
      qitemId: row.qitemId, actorSession: "worker@rig", state: "done",
      closureReason: "no-follow-on", transitionNote: "row closed while parked",
    } as never);

    expect(jobs.getById(job.jobId)!.state).toBe("active");   // still the operator's
  });

  it("rolls the generated timer back when the park transaction aborts", async () => {
    const row = await item();
    db.exec(`
      CREATE TRIGGER reject_test_park BEFORE UPDATE OF state ON queue_items
      WHEN NEW.qitem_id = '${row.qitemId}'
      BEGIN SELECT RAISE(ABORT, 'forced park failure'); END;
    `);
    const before = (db.prepare("SELECT COUNT(*) AS n FROM watchdog_jobs").get() as { n: number }).n;
    expect(() => repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@rig",
      state: "blocked",
      blockedOn: "external:cooldown",
      transitionNote: "continuation: retry after cooldown",
      wakeAfterSeconds: 90,
    } as never)).toThrow(/forced park failure/);
    expect((db.prepare("SELECT COUNT(*) AS n FROM watchdog_jobs").get() as { n: number }).n).toBe(before);
    expect(repo.getById(row.qitemId)?.state).toBe("pending");
    expect(wakes(row.qitemId)).toEqual([]);
  });

  it("a full held-message quota preserves ordinary blocker completion and exposes its missing wake", async () => {
    const blocker = await item("gate@rig"), row = await item();
    repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: blocker.qitemId, wakeAfterSeconds: 60, transitionNote: "wait for the result" });
    const outbox = new OutboxHandler(db);
    repo.attachOutbox(outbox);
    const target = { nodeId: "held-node", session: "worker@rig", occupant: "gen-1", pane: null };
    for (let i = 0; i < HELD_QUOTA_COUNT; i++) outbox.retain({
      outboxId: "full-" + i, senderSession: "sender-" + i + "@rig",
      destinationSession: "worker@rig", body: "Earlier message " + i,
    }, target);
    const write = vi.fn(async () => ({ ok: true, verified: true }));
    repo.attachTransport({ retentionTarget: () => target, send: write });
    const received: PersistedEvent[] = [];
    bus.subscribe(event => received.push(event));
    repo.update({ qitemId: blocker.qitemId, actorSession: "gate@rig", state: "done",
      closureReason: "no-follow-on", resolution: "Result stands" });
    expect(repo.getById(blocker.qitemId)).toMatchObject({ state: "done", resolution: "Result stands" });
    expect(repo.getById(row.qitemId)).toMatchObject({ state: "pending", blockedOn: null,
      lastNudgeResult: expect.stringMatching(/^failed:wake not retained:/) });
    expect(repo.findUndelivered({ qitemId: row.qitemId })).toHaveLength(1);
    expect(repo.getParkWakeStatus(row.qitemId)?.live).toBe(false);
    expect(new Set(received.filter(e => e.type === "queue.updated").map(e => e.qitemId)))
      .toEqual(new Set([row.qitemId, blocker.qitemId]));
    expect(db.prepare("SELECT outbox_id FROM outbox_entries WHERE audit_pointer = ?").all(row.qitemId)).toEqual([]);
    expect(write).not.toHaveBeenCalled();
    expect(outbox.heldCount(target.nodeId)).toBe(HELD_QUOTA_COUNT);
    // The usual staging/retry path still obeys retention, even after capacity becomes available.
    outbox.retire("full-0", "worker@rig", "Read this held message");
    repo.stageHandoffWake(row.qitemId, "gate@rig", "worker@rig", null, true, "openrig");
    await repo.deliverWakeForSuccessor(row.qitemId, "worker@rig", true, "gate@rig");
    expect(write).not.toHaveBeenCalled();
    expect(db.prepare("SELECT delivery_state, delivered_at FROM outbox_entries WHERE audit_pointer = ?")
      .get(row.qitemId)).toMatchObject({ delivery_state: "retained", delivered_at: null });
  });

  it("a non-quota staging failure still rolls back ordinary blocker completion and its partial intent", async () => {
    const blocker = await item("gate@rig"), row = await item();
    repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: blocker.qitemId, transitionNote: "wait for the result" });
    const outbox = new OutboxHandler(db);
    repo.attachOutbox(outbox);
    repo.attachTransport({ retentionTarget: () => ({ nodeId: "held-node", session: "worker@rig", occupant: "gen-1", pane: null }),
      send: async () => ({ ok: true, verified: true }) });
    vi.spyOn(outbox, "retain").mockImplementation(input => {
      outbox.record(input);
      throw Object.assign(new Error("storage unavailable"), { code: "storage_failure" });
    });
    expect(() => repo.update({ qitemId: blocker.qitemId, actorSession: "gate@rig", state: "done",
      closureReason: "no-follow-on" })).toThrow("storage unavailable");
    expect(repo.getById(blocker.qitemId)?.state).toBe("pending");
    expect(repo.getById(row.qitemId)).toMatchObject({ state: "blocked", blockedOn: blocker.qitemId });
    expect(db.prepare("SELECT outbox_id FROM outbox_entries WHERE audit_pointer = ?").all(row.qitemId)).toEqual([]);
  });

  it("auto-unpark publishes the dependent event and records the real post-commit delivery outcome", async () => {
    const blocker = await item("gate@rig");
    const row = await item();
    const sibling = await item("worker-2@rig");
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@rig",
      state: "blocked",
      blockedOn: blocker.qitemId,
      transitionNote: "continuation: resume after gate closes",
    });
    repo.update({
      qitemId: sibling.qitemId,
      actorSession: "worker-2@rig",
      state: "blocked",
      blockedOn: blocker.qitemId,
      transitionNote: "continuation: sibling resumes after gate closes",
    });

    expect(wakes(row.qitemId)).toEqual([
      expect.objectContaining({ phase: "armed", wake_kind: "blocker", wake_ref: blocker.qitemId }),
    ]);

    const received: PersistedEvent[] = [];
    bus.subscribe((event) => received.push(event));
    transportResult = { ok: false, error: "owner unreachable" };
    repo.update({
      qitemId: blocker.qitemId,
      actorSession: "gate@rig",
      state: "done",
      closureReason: "no-follow-on",
      transitionNote: "gate cleared",
    });

    expect(repo.getById(row.qitemId)?.state).toBe("pending");
    expect(repo.getById(sibling.qitemId)?.state).toBe("pending");
    const updatedIds = received
      .filter((event) => event.type === "queue.updated")
      .map((event) => event.qitemId);
    expect(updatedIds).toHaveLength(3);
    expect(new Set(updatedIds)).toEqual(new Set([row.qitemId, sibling.qitemId, blocker.qitemId]));
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(new Set(sent.map((call) => call.session))).toEqual(new Set(["worker@rig", "worker-2@rig"]));
    expect(sent.some((call) => call.text.includes(row.qitemId))).toBe(true);
    expect(sent.some((call) => call.text.includes(sibling.qitemId))).toBe(true);
    expect(repo.getById(row.qitemId)?.lastNudgeResult).toBe("failed:owner unreachable");
    expect(repo.getById(sibling.qitemId)?.lastNudgeResult).toBe("failed:owner unreachable");
    expect(wakes(row.qitemId).at(-1)).toMatchObject({
      phase: "fired",
      wake_kind: "blocker",
      wake_ref: blocker.qitemId,
      delivery_status: "failed:owner unreachable",
    });
    expect(wakes(sibling.qitemId).at(-1)).toMatchObject({
      phase: "fired",
      wake_kind: "blocker",
      wake_ref: blocker.qitemId,
      delivery_status: "failed:owner unreachable",
    });
    const intent = db.prepare(
      "SELECT COUNT(*) AS n FROM outbox_entries WHERE audit_pointer IN (?, ?) AND delivery_state = 'failed'",
    ).get(row.qitemId, sibling.qitemId) as { n: number };
    expect(intent.n).toBe(2);
  });

  it("outer transactions publish every auto-unpark event through the exact notify envelope", async () => {
    const blocker = await item("gate@rig");
    const row = await item();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@rig",
      state: "blocked",
      blockedOn: blocker.qitemId,
      transitionNote: "continuation: resume after gate closes",
    });
    const received: PersistedEvent[] = [];
    bus.subscribe((event) => received.push(event));

    bus.withNotifyEnvelope((register) => {
      const result = repo.updateWithinTransaction({
        qitemId: blocker.qitemId,
        actorSession: "gate@rig",
        state: "done",
        closureReason: "no-follow-on",
        transitionNote: "gate cleared transactionally",
      });
      register(result.persistedEvent);
    });

    expect(received.filter((event) => event.type === "queue.updated").map((event) => event.qitemId)).toEqual([
      row.qitemId,
      blocker.qitemId,
    ]);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
  });

  it("a rolled-back blocker completion leaves no intent and performs no wake effect", async () => {
    const blocker = await item("gate@rig");
    const row = await item();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@rig",
      state: "blocked",
      blockedOn: blocker.qitemId,
      transitionNote: "continuation: resume after gate closes",
    });

    expect(() => bus.withNotifyEnvelope((register) => {
      const result = repo.updateWithinTransaction({
        qitemId: blocker.qitemId,
        actorSession: "gate@rig",
        state: "done",
        closureReason: "no-follow-on",
        transitionNote: "this whole transaction will abort",
      });
      register(result.persistedEvent);
      throw new Error("forced outer rollback");
    })).toThrow(/forced outer rollback/);

    await new Promise<void>((resolveDone) => setImmediate(resolveDone));
    expect(sent).toEqual([]);
    expect(repo.getById(blocker.qitemId)?.state).toBe("pending");
    expect(repo.getById(row.qitemId)?.state).toBe("blocked");
    expect((db.prepare("SELECT COUNT(*) AS n FROM outbox_entries").get() as { n: number }).n).toBe(0);
  });

  it("a committed auto-unpark intent survives a missing transport and the recovery drain records its delivery", async () => {
    const blocker = await item("gate@rig");
    const row = await item();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@rig",
      state: "blocked",
      blockedOn: blocker.qitemId,
      transitionNote: "continuation: resume after gate closes",
    });

    const recovering = new QueueRepository(db, bus);
    recovering.attachOutbox(new OutboxHandler(db));
    recovering.update({
      qitemId: blocker.qitemId,
      actorSession: "gate@rig",
      state: "done",
      closureReason: "no-follow-on",
      transitionNote: "gate cleared while transport is absent",
    });
    await new Promise<void>((resolveDone) => setImmediate(resolveDone));
    expect(sent).toEqual([]);
    expect(db.prepare(
      "SELECT delivery_state FROM outbox_entries WHERE audit_pointer = ?",
    ).get(row.qitemId)).toMatchObject({ delivery_state: "pending" });
    expect(wakes(row.qitemId).at(-1)).toMatchObject({ phase: "armed", delivery_status: null });

    recovering.attachTransport({
      async send(session, text) {
        sent.push({ session, text });
        return { ok: true, verified: true };
      },
    });
    await expect(recovering.drainPendingWakeIntents()).resolves.toEqual({
      delivered: 1,
      indeterminate: 0,
      failed: 0,
      retained: 0,
    });
    expect(sent).toHaveLength(1);
    expect(wakes(row.qitemId).at(-1)).toMatchObject({
      phase: "fired",
      wake_kind: "blocker",
      wake_ref: blocker.qitemId,
      delivery_status: "verified",
    });
  });

  it("S16 resolves one provider-limit timer into exactly one durable wake per dependent", async () => {
    const blocker = await repo.create({
      sourceSession: "wake-ladder@system",
      destinationSession: "wake-ladder@rig",
      body: "provider limit for one account pool",
      tags: [USAGE_LIMIT_BLOCKER_TAG, "usage-limit-pool:claude%3Alocal"],
      nudge: false,
    });
    repo.update({
      qitemId: blocker.qitemId,
      actorSession: "wake-ladder@system",
      state: "blocked",
      blockedOn: "external:provider-limit:claude:local",
      transitionNote: "usage-limit park until stated reset",
      wakeAfterSeconds: 60,
    } as never);
    const timer = repo.getParkWakeStatus(blocker.qitemId)!;

    const dependents = await Promise.all([
      item("worker-1@rig"),
      item("worker-2@rig"),
      item("worker-3@rig"),
    ]);
    for (const dependent of dependents) {
      repo.update({
        qitemId: dependent.qitemId,
        actorSession: "wake-ladder@system",
        state: "blocked",
        blockedOn: blocker.qitemId,
        transitionNote: "usage-limit park on the shared provider/account timer",
      });
      expect(repo.getParkWakeStatus(dependent.qitemId)).toMatchObject({
        kind: "blocker",
        ref: blocker.qitemId,
        live: true,
        expiresAt: timer.expiresAt,
      });
    }

    repo.recordWatchdogWakeAttempt(timer.ref, "failed:synthetic timer target");
    await repo.drainPendingWakeIntents();

    expect(jobs.getById(timer.ref)?.state).toBe("terminal");
    expect(repo.getById(blocker.qitemId)?.state).toBe("done");
    expect(dependents.map((row) => repo.getById(row.qitemId)?.state)).toEqual([
      "pending",
      "pending",
      "pending",
    ]);
    expect(sent.map((call) => call.session).sort()).toEqual([
      "worker-1@rig",
      "worker-2@rig",
      "worker-3@rig",
    ]);

    repo.recordWatchdogWakeAttempt(timer.ref, "failed:duplicate watchdog callback");
    await repo.drainPendingWakeIntents();
    expect(sent).toHaveLength(3);
  });

  it("#3704 — a due provider-limit timer resolves its blocker on the first evaluation, with no input attempt", async () => {
    repo.attachWatchdogJobsRepository(jobs);
    const blocker = await repo.create({
      sourceSession: "wake-ladder@system",
      destinationSession: "wake-ladder@rig",
      body: "provider limit for one account pool",
      tags: [USAGE_LIMIT_BLOCKER_TAG, "usage-limit-pool:claude%3Alocal"],
      nudge: false,
    });
    repo.update({
      qitemId: blocker.qitemId, actorSession: "wake-ladder@system", state: "blocked",
      blockedOn: "external:provider-limit:claude:local",
      transitionNote: "usage-limit park until stated reset", wakeAfterSeconds: 60,
    } as never);
    const timer = repo.getParkWakeStatus(blocker.qitemId)!;
    const dependent = await item("worker-1@rig");
    repo.update({
      qitemId: dependent.qitemId, actorSession: "wake-ladder@system", state: "blocked",
      blockedOn: blocker.qitemId, transitionNote: "usage-limit park on the shared provider/account timer",
    });

    // `wake-ladder@rig` is no seat: the delivery guard refuses it before any input is written.
    const send = vi.fn(async () => ({ status: "failed" as const, inputPhase: "not_reached" as const,
      error: "Cannot establish managed input target wake-ladder@rig; no input written." }));
    const engine = new WatchdogPolicyEngine({
      jobsRepo: jobs, historyLog: new WatchdogHistoryLog(db), eventBus: bus,
      deliver: withWatchdogReceipts(send, { outbox: new OutboxHandler(db), retryIntervalSeconds: 300, retryCap: 3 }),
      resolvePreDeliveryTerminalReason: ({ jobId }) => repo.resolveWatchdogPreDeliveryTerminalReason(jobId),
      fireWithoutDelivery: ({ jobId }) => repo.fireUsageLimitTimerWithoutDelivery(jobId),
      onWakeAttempt: ({ jobId, deliveryStatus, retryAt }) => repo.recordWatchdogWakeAttempt(jobId, deliveryStatus, retryAt),
    });

    const result = await engine.evaluate(jobs.getByIdOrThrow(timer.ref));
    await repo.drainPendingWakeIntents();

    expect(send).not.toHaveBeenCalled();
    expect(result.outcome).toEqual({ action: "terminal", reason: "usage_limit_expiry_fired" });
    expect(jobs.getById(timer.ref)).toMatchObject({ state: "terminal", terminalReason: "usage_limit_expiry_fired" });
    expect(repo.getById(blocker.qitemId)?.state).toBe("done");
    expect(repo.getById(dependent.qitemId)?.state).toBe("pending");
  });

  it("#3704 — a provider-limit timer that also wakes a row that isn't a blocker keeps its send path", async () => {
    const blocker = await repo.create({
      sourceSession: "wake-ladder@system", destinationSession: "wake-ladder@rig", body: "provider limit",
      tags: [USAGE_LIMIT_BLOCKER_TAG, "usage-limit-pool:claude%3Alocal"], nudge: false,
    });
    repo.update({ qitemId: blocker.qitemId, actorSession: "wake-ladder@system", state: "blocked",
      blockedOn: "external:provider-limit:claude:local", transitionNote: "usage-limit park", wakeAfterSeconds: 60 } as never);
    const ref = repo.getParkWakeStatus(blocker.qitemId)!.ref;
    const attached = await item("wake-ladder@rig");
    repo.update({ qitemId: attached.qitemId, actorSession: "wake-ladder@rig", state: "blocked",
      blockedOn: "external:cooldown", transitionNote: "shared park", wakeWatchdogId: ref } as never);

    expect(repo.fireUsageLimitTimerWithoutDelivery(ref)).toBeNull();
    expect(jobs.getById(ref)?.state).toBe("active");
    expect(repo.getById(blocker.qitemId)?.state).toBe("blocked");
  });

  it("S16 initializes its timer baseline so it becomes due at the projected expiry, never immediately", async () => {
    const blocker = await repo.create({
      sourceSession: "wake-ladder@system",
      destinationSession: "wake-ladder@rig",
      body: "provider limit for one account pool",
      tags: [USAGE_LIMIT_BLOCKER_TAG, "usage-limit-pool:claude%3Alocal"],
      nudge: false,
    });
    repo.update({
      qitemId: blocker.qitemId,
      actorSession: "wake-ladder@system",
      state: "blocked",
      blockedOn: "external:provider-limit:claude:local",
      transitionNote: "usage-limit park until stated reset",
      wakeAfterSeconds: 60,
    } as never);

    const timer = repo.getParkWakeStatus(blocker.qitemId)!;
    const job = jobs.getById(timer.ref)!;
    const registeredAt = Date.parse(job.registeredAt);
    expect(job.lastEvaluationAt).toBe(job.registeredAt);
    expect(timer.expiresAt).toBe(new Date(registeredAt + 60_000).toISOString());
    expect(repo.listTransitions(blocker.qitemId).find((transition) => transition.wake)?.wake)
      .toMatchObject({ expiresAt: timer.expiresAt });
    expect(isDue(job, registeredAt + 59_999)).toBe(false);
    expect(isDue(job, registeredAt + 60_000)).toBe(true);
  });

  it("an ordinary blocker wake remains expiry-less", async () => {
    const blocker = await item("gate@rig");
    const row = await item();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@rig",
      state: "blocked",
      blockedOn: blocker.qitemId,
      transitionNote: "ordinary blocker",
    });

    expect(repo.getParkWakeStatus(row.qitemId)).toEqual(expect.objectContaining({
      kind: "blocker",
      ref: blocker.qitemId,
    }));
    expect(repo.getParkWakeStatus(row.qitemId)).not.toHaveProperty("expiresAt");
  });

  it("recognizes custom-ID blockers on new and existing parks without hiding missing blockers", async () => {
    const blocker = await repo.create({ qitemId: "named-work", sourceSession: "orch@rig", destinationSession: "peer@rig", body: "work", nudge: false });
    const row = await item();
    repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: blocker.qitemId, transitionNote: "wait" });
    expect(wakes(row.qitemId)).toEqual([expect.objectContaining({ wake_kind: "blocker", wake_ref: "named-work" })]);
    // Simulate the pre-fix park: blocked_on was persisted without an arm.
    db.prepare("DELETE FROM queue_transition_wakes WHERE qitem_id = ?").run(row.qitemId);
    const diagnose = () => diagnoseSeatParked({
      getSeatState: () => ({ activity: "idle-at-prompt", needsInput: { count: 0, reason: null }, decidedBy: "test", changedAt: null }) as never,
      listOpenObligations: () => ({ rows: [{ qitemId: row.qitemId, state: "blocked" }], limit: 500 }),
      getParkWake: (id) => repo.getParkWakeStatus(id),
    }, { seatNodeId: "seat", sessionName: "worker@rig" });
    expect(diagnose().parked).toBe(false);
    expect(diagnose().obligations.held[0]?.wake).toMatchObject({ kind: "blocker", ref: "named-work", live: true });
    db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(blocker.qitemId);
    expect(repo.getParkWakeStatus(row.qitemId)).toBeNull();
    expect(diagnose().parked).toBe(true);
    db.prepare("UPDATE queue_items SET state = 'pending' WHERE qitem_id = ?").run(blocker.qitemId);
    repo.update({ qitemId: blocker.qitemId, actorSession: "peer@rig", state: "done", closureReason: "no-follow-on", transitionNote: "complete" });
    expect(repo.getById(row.qitemId)?.state).toBe("pending");
  });

  it("does not report an old blocker after a blocked row moves to a typed gate", async () => {
    const blocker = await repo.create({ qitemId: "named-work", sourceSession: "orch@rig", destinationSession: "peer@rig", body: "work", nudge: false });
    const row = await item();
    repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: blocker.qitemId, transitionNote: "wait" });
    expect(repo.getParkWakeStatus(row.qitemId)).toMatchObject({ kind: "blocker", ref: blocker.qitemId, live: true });
    repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: "fold:release", transitionNote: "wait for fold" });
    expect(repo.getParkWakeStatus(row.qitemId)).toBeNull();
    repo.update({ qitemId: blocker.qitemId, actorSession: "peer@rig", state: "done", closureReason: "no-follow-on", transitionNote: "complete" });
    expect(repo.getById(row.qitemId)).toMatchObject({ state: "blocked", blockedOn: "fold:release" });
  });

  it("does not report an earlier park's wake after the row left blocked and was blocked again without a wake", async () => {
    // An attached operator watchdog outlives the park that armed it, so its old arm
    // would read as a live wake for the new, wakeless park.
    const job = jobs.register({ policy: "periodic-reminder", specYaml: "policy: periodic-reminder\nmessage: resume\n",
      targetSession: "worker@rig", intervalSeconds: 600, registeredBySession: "operator@rig" });
    const row = await item();
    const held = () => diagnoseSeatParked({
      getSeatState: () => ({ activity: "idle-at-prompt", needsInput: { count: 0, reason: null }, decidedBy: "test", changedAt: null }) as never,
      listOpenObligations: () => ({ rows: [{ qitemId: row.qitemId, state: "blocked" }], limit: 500 }),
      getParkWake: (id) => repo.getParkWakeStatus(id),
    }, { seatNodeId: "seat", sessionName: "worker@rig" }).obligations.held[0];
    repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:cooldown", wakeWatchdogId: job.jobId, transitionNote: "first park" });
    expect(repo.getParkWakeStatus(row.qitemId)).toMatchObject({ kind: "watchdog", ref: job.jobId, phase: "armed", live: true });
    expect(held()?.healthy).toBe(true);
    repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "in-progress", transitionNote: "resumed" });
    repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked",
      blockedOn: "external:vendor", transitionNote: "parked again with no wake" });
    expect(wakes(row.qitemId)).toEqual([expect.objectContaining({ phase: "armed", wake_kind: "watchdog", wake_ref: job.jobId })]);
    expect(jobs.getById(job.jobId)!.state).toBe("active");
    expect(repo.getParkWakeStatus(row.qitemId)).toBeNull();
    // What a person sees: the new, wakeless park is not reported as healthy.
    expect(held()).toMatchObject({ wake: null, healthy: false });
  });

  it("uses the current live blocker when a repark has no wake receipt", async () => {
    const first = await repo.create({ qitemId: "first-work", sourceSession: "orch@rig", destinationSession: "peer@rig", body: "work", nudge: false });
    const next = await repo.create({ qitemId: "next-work", sourceSession: "orch@rig", destinationSession: "peer@rig", body: "work", nudge: false });
    const row = await item();
    repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: first.qitemId, transitionNote: "first" });
    repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: next.qitemId, transitionNote: "next" });
    db.prepare("DELETE FROM queue_transition_wakes WHERE qitem_id = ? AND wake_ref = ?").run(row.qitemId, next.qitemId);
    expect(repo.getParkWakeStatus(row.qitemId)).toMatchObject({ kind: "blocker", ref: next.qitemId, live: true });
  });

  it.each(["human@kernel", "fold:release", "auth:permit", "external:vendor"])("does not treat %s as a colliding queue blocker", async (ref) => {
    const collision = await repo.create({ qitemId: ref, sourceSession: "orch@rig", destinationSession: "peer@rig", body: "work", nudge: false });
    const row = await item();
    repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: ref,
      ...(ref === "human@kernel" ? { summary: "Decision", evidenceRef: "/evidence" } : {}), transitionNote: "wait" });
    expect(wakes(row.qitemId)).toEqual([]);
    expect(repo.getParkWakeStatus(row.qitemId)).toBeNull();
    const transitionId = (db.prepare("SELECT MAX(transition_id) AS id FROM queue_transitions WHERE qitem_id = ?").get(row.qitemId) as { id: number }).id;
    db.prepare("INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref) VALUES (?, ?, 'armed', 'blocker', ?)")
      .run(transitionId, row.qitemId, ref);
    expect(repo.getParkWakeStatus(row.qitemId)).toBeNull();
    repo.update({ qitemId: collision.qitemId, actorSession: "peer@rig", state: "done", closureReason: "no-follow-on", transitionNote: "complete" });
    expect(repo.getById(row.qitemId)).toMatchObject({ state: "blocked", blockedOn: ref });
  });

  it("uses the registered-person classifier for custom-address collisions", async () => {
    repo = new QueueRepository(db, bus, { loadHumanRegistry: () => ({ ok: true, entities: [{
      entityId: "founder", class: "human", displayName: "Founder", address: "founder@external", connectorBindings: [], prefs: { deliveryClass: "A" },
    }] }) } as never);
    const collision = await repo.create({ qitemId: "founder@external", sourceSession: "orch@rig", destinationSession: "peer@rig", body: "work", nudge: false });
    const row = await item();
    repo.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: collision.qitemId, transitionNote: "wait" });
    expect(repo.getParkWakeStatus(row.qitemId)).toBeNull();
    repo.update({ qitemId: collision.qitemId, actorSession: "peer@rig", state: "done", closureReason: "no-follow-on", transitionNote: "complete" });
    expect(repo.getById(row.qitemId)?.state).toBe("blocked");
  });

  it("negative control: a wakeless park still succeeds and records no invented wake", async () => {
    const row = await item();
    const parked = repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@rig",
      state: "blocked",
      blockedOn: "external:unknown",
      transitionNote: "legacy wakeless park",
    });
    expect(parked.state).toBe("blocked");
    expect(wakes(row.qitemId)).toEqual([]);
    expect(repo.getParkWakeStatus(row.qitemId)).toBeNull();

    const teaching = "`parked` means the row is blocked; use `rig parked` to diagnose its wake.";
    expect(teaching).toContain("`parked` means the row is blocked");
    expect(teaching).toContain("`rig parked`");
    expect(teaching).not.toContain("it carries its wake and legitimately waits");
  });

  it("a fired timer appends a resume attempt; remaining blocked makes it observably unconsumed", async () => {
    const row = await item();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@rig",
      state: "blocked",
      blockedOn: "external:cooldown",
      transitionNote: "continuation: resume after cooldown",
      wakeAfterSeconds: 30,
    } as never);
    const timerId = String(wakes(row.qitemId)[0]?.wake_ref);

    (repo as unknown as { recordWatchdogWakeAttempt: (jobId: string, status: string) => void })
      .recordWatchdogWakeAttempt(timerId, "ok");

    expect(repo.getById(row.qitemId)?.state).toBe("blocked");
    expect(wakes(row.qitemId).at(-1)).toMatchObject({
      phase: "fired",
      wake_kind: "timer",
      wake_ref: timerId,
      delivery_status: "ok",
    });
    expect((repo as unknown as { getParkWakeStatus: (id: string) => { unconsumed: boolean } | null })
      .getParkWakeStatus(row.qitemId)?.unconsumed).toBe(true);
  });

  it("FR-6 negative control: valid human-seat park still requires and persists summary + evidence", async () => {
    const row = await item();
    const parked = repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@rig",
      state: "blocked",
      blockedOn: "human-review@kernel",
      summary: "choose the release boundary",
      evidenceRef: "/proof/release.md",
      transitionNote: "continuation: apply the human ruling",
    });
    expect(parked).toMatchObject({
      state: "blocked",
      summary: "choose the release boundary",
      evidenceRef: "/proof/release.md",
    });
  });
});

describe("wake lookup reads afresh on every call", () => {
  it("a warmed miss, then a recorded wake, then an update are each seen by the next lookup", async () => {
    const { ALL_MIGRATIONS } = await import("../src/db/all-migrations.js");
    const { QueueWakeRepository } = await import("../src/domain/queue-wake-repository.js");
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      db.exec("INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body) VALUES ('q1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'a@r', 'b@r', 'blocked', 'routine', 'x')");
      const transitionId = Number(db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session) VALUES ('q1', '2026-01-01T00:00:00Z', 'blocked', 'b@r')").run().lastInsertRowid);
      const wakes = new QueueWakeRepository(db);
      // Warm the lookup with a miss, and an unknown id.
      expect(wakes.getForTransition(transitionId)).toBeNull();
      expect(wakes.getForTransition(transitionId + 999)).toBeNull();
      wakes.record({ transitionId, qitemId: "q1", phase: "armed", kind: "timer", ref: "30s", deliveryStatus: null });
      expect(wakes.getForTransition(transitionId)).toMatchObject({ transitionId, qitemId: "q1", phase: "armed", kind: "timer", ref: "30s", deliveryStatus: null });
      db.prepare("UPDATE queue_transition_wakes SET delivery_status = 'delivered' WHERE transition_id = ?").run(transitionId);
      expect(wakes.getForTransition(transitionId)?.deliveryStatus).toBe("delivered");
      db.prepare("DELETE FROM queue_transition_wakes WHERE transition_id = ?").run(transitionId);
      expect(wakes.getForTransition(transitionId)).toBeNull();
    } finally { db.close(); }
  });
});
