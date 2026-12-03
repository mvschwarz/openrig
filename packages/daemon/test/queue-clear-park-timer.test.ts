// #1933 follow-up (OPR.0.7.29.1): a person can deliberately clear a held row's own park-generated timer while the row
// stays held. The row keeps its state, owner, blocker, continuation and history; only this row's current timer
// association ends (an episode that already fired or stopped included); the arm and fire evidence stays; a live job only
// this row owns stops, and a shared one keeps running for the rows still attached. Every reader of "the row's current
// wake" then agrees, so an external: hold reads event-only. Nothing is claimed, resolved, resumed or sent.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { queueRoutes } from "../src/routes/queue.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository, QueueRepositoryError } from "../src/domain/queue-repository.js";
import { QueueWakeRepository } from "../src/domain/queue-wake-repository.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { readWaitingView } from "../src/domain/queue-waiting.js";
import { diagnoseSeatParked, type ParkedQueryDeps } from "../src/domain/parked-query.js";
import type { ArbitratedSeatState } from "../src/domain/activity-taxonomy.js";
import type { PersistedEvent } from "../src/domain/types.js";

const OWNER = "worker@rig";
const SEAT = { seatNodeId: "node-1", sessionName: OWNER };

function idle(): ArbitratedSeatState {
  return {
    seatNodeId: SEAT.seatNodeId, activity: "idle-at-prompt", needsInput: { count: 0, reason: null }, needsInputEvidence: null,
    decidedBy: "window-sampling", seq: 1, changedAt: "2026-12-03T06:00:00.000Z", rungs: [], lastSwap: null,
  };
}

describe("#1933: clear a held row's own park-generated timer while it stays held", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;
  let jobs: WatchdogJobsRepository;
  let wakeRepo: QueueWakeRepository;
  let sent: Array<{ session: string; text: string }>;
  let events: PersistedEvent[];

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS);
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus);
    repo.attachOutbox(new OutboxHandler(db));
    sent = [];
    repo.attachTransport({ async send(session, text) { sent.push({ session, text }); return { ok: true, verified: true }; } });
    jobs = new WatchdogJobsRepository(db);
    wakeRepo = new QueueWakeRepository(db);
    events = [];
    bus.subscribe((event) => { events.push(event); });
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  async function item(): Promise<string> {
    const { qitemId } = await repo.create({ sourceSession: "orch@rig", destinationSession: OWNER, body: "work", summary: "waiting", nudge: false } as never);
    return qitemId;
  }
  /** Park with a generated --wake-after timer and return its job id. */
  async function parkedWithTimer(blockedOn = "external:release-window"): Promise<{ qitemId: string; jobId: string }> {
    const qitemId = await item();
    repo.update({ qitemId, actorSession: OWNER, state: "blocked", blockedOn, wakeAfterSeconds: 600, transitionNote: "continuation: resume on the event" });
    return { qitemId, jobId: armedRef(qitemId) };
  }
  const wakes = (qitemId: string) => db.prepare("SELECT * FROM queue_transition_wakes WHERE qitem_id = ? ORDER BY transition_id").all(qitemId) as Array<Record<string, unknown>>;
  const armedRef = (qitemId: string) => wakes(qitemId).filter((w) => w.phase === "armed").at(-1)!.wake_ref as string;
  const transitions = (qitemId: string) => db.prepare("SELECT transition_id, state, actor_session, transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id").all(qitemId) as Array<Record<string, unknown>>;
  const job = (jobId: string) => db.prepare("SELECT state, terminal_reason FROM watchdog_jobs WHERE job_id = ?").get(jobId) as { state: string; terminal_reason: string | null };
  const outboxCount = () => (db.prepare("SELECT COUNT(*) AS n FROM outbox_entries").get() as { n: number }).n;
  const diagnosis = () => diagnoseSeatParked({
    getSeatState: () => idle(),
    listOpenObligations: (destination, limit) => ({ rows: repo.listOpenObligations(destination, limit), limit }),
    getParkWake: (qitemId) => repo.getParkWakeStatus(qitemId),
    servedByOwnReminder: (qitemId) => repo.parkWakeServedByOwnReminder(qitemId),
  } as ParkedQueryDeps, SEAT);
  const clear = (qitemId: string, expect: { expectWakeRef?: string | null; expectBlockedOn?: string | null; expectDestination?: string | null } = {}) =>
    repo.clearParkTimer({ qitemId, actorSession: OWNER, ...expect });

  it("an armed timer only this row owns: stopped with its association; the row stays held as it was, and reads event-only", async () => {
    const { qitemId, jobId } = await parkedWithTimer();
    const before = repo.getById(qitemId)!;
    const history = transitions(qitemId);
    expect(repo.getParkWakeStatus(qitemId)).toMatchObject({ kind: "timer", ref: jobId, live: true });
    expect(diagnosis().obligations.held[0]).not.toHaveProperty("eventOnly");
    const outbox = outboxCount();
    events.length = 0;

    const result = clear(qitemId, { expectWakeRef: jobId, expectBlockedOn: "external:release-window", expectDestination: OWNER });

    expect(result).toMatchObject({ cleared: true, wake: { kind: "timer", ref: jobId }, jobEffect: "stopped" });
    const after = repo.getById(qitemId)!;
    expect(after).toMatchObject({ state: "blocked", destinationSession: before.destinationSession, blockedOn: "external:release-window" });
    // History is kept and one attributed same-state transition is added.
    const now = transitions(qitemId);
    expect(now.slice(0, history.length)).toEqual(history);
    expect(now.slice(history.length)).toEqual([expect.objectContaining({ state: "blocked", actor_session: OWNER })]);
    expect(String(now.at(-1)!.transition_note)).toContain(jobId);
    // The arm evidence stays; the job stopped as a terminal of this clear.
    expect(wakes(qitemId).filter((w) => w.phase === "armed").map((w) => w.wake_ref)).toEqual([jobId]);
    expect(job(jobId)).toEqual({ state: "terminal", terminal_reason: "park_timer_cleared" });
    // Event-only, and nothing resumed or sent.
    expect(repo.getParkWakeStatus(qitemId)).toBeNull();
    expect(diagnosis().obligations.held).toEqual([expect.objectContaining({ qitemId, healthy: true, eventOnly: true, wake: null })]);
    expect(diagnosis().parked).toBe(false);
    expect(outboxCount()).toBe(outbox);
    expect(sent).toEqual([]);
    expect(events.map((e) => e.type)).toEqual(["queue.updated"]);
    expect(events[0]).toMatchObject({ fromState: "blocked", toState: "blocked" });
  });

  it("a timer that already fired: the fire's evidence stays, the association ends, and the hold reads event-only", async () => {
    const { qitemId, jobId } = await parkedWithTimer();
    // A delivered fire of a one-shot park timer ends its job itself (park_timer_fired_once); the row stays held with
    // a fired, unconsumed wake: the reported "fired retained timer" shape.
    repo.recordWatchdogWakeAttempt(jobId, "verified");
    expect(job(jobId)).toEqual({ state: "terminal", terminal_reason: "park_timer_fired_once" });
    expect(repo.getParkWakeStatus(qitemId)).toMatchObject({ phase: "fired", unconsumed: true });
    expect(diagnosis().obligations.held[0]).toMatchObject({ healthy: false });

    expect(clear(qitemId)).toMatchObject({ cleared: true, jobEffect: "already_ended" });
    expect(wakes(qitemId).map((w) => w.phase)).toEqual(["armed", "fired"]);
    expect(job(jobId)).toEqual({ state: "terminal", terminal_reason: "park_timer_fired_once" });
    expect(diagnosis().obligations.held[0]).toMatchObject({ qitemId, healthy: true, eventOnly: true });
  });

  it("a fire held back by the typing guard leaves the job active; the clear stops it", async () => {
    const { qitemId, jobId } = await parkedWithTimer();
    repo.recordWatchdogWakeAttempt(jobId, "retained");
    expect(job(jobId).state).toBe("active");
    expect(clear(qitemId)).toMatchObject({ cleared: true, jobEffect: "stopped" });
    expect(job(jobId)).toEqual({ state: "terminal", terminal_reason: "park_timer_cleared" });
    expect(wakes(qitemId).map((w) => [w.phase, w.delivery_status])).toEqual([["armed", null], ["fired", "retained"]]);
  });

  it("a stopped job alone isn't an event-only hold; the explicit clear is what makes it one", async () => {
    const { qitemId, jobId } = await parkedWithTimer();
    jobs.stop(jobId);
    expect(diagnosis().obligations.held[0]).toMatchObject({ healthy: false });
    expect(diagnosis().obligations.held[0]).not.toHaveProperty("eventOnly");

    expect(clear(qitemId)).toMatchObject({ cleared: true, jobEffect: "already_ended" });
    expect(job(jobId).state).toBe("stopped");
    expect(diagnosis().obligations.held[0]).toMatchObject({ healthy: true, eventOnly: true });
  });

  it("a timer shared by another row's attachment: only this row detaches; the job keeps running for the other row", async () => {
    const { qitemId, jobId } = await parkedWithTimer();
    const keeper = await item();
    repo.update({ qitemId: keeper, actorSession: OWNER, state: "blocked", blockedOn: "external:keeper", wakeWatchdogId: jobId, transitionNote: "shared timer" });

    expect(clear(qitemId)).toMatchObject({ cleared: true, jobEffect: "detached" });
    expect(job(jobId).state).toBe("active");
    expect(wakeRepo.findLiveQitemsByAttachedWatchdog(jobId).map((r) => r.qitemId)).toEqual([keeper]);
    expect(wakeRepo.findBlockedQitemsByWatchdog(jobId, true).map((r) => r.qitemId)).toEqual([keeper]);
    expect(repo.getParkWakeStatus(keeper)).toMatchObject({ ref: jobId, live: true });
    expect(repo.getParkWakeStatus(qitemId)).toBeNull();
    // The shared job's next fire names only the rows still attached, never the cleared one.
    const reminder = repo.resolveSharedParkReminder(jobId);
    expect(reminder).toContain(keeper);
    expect(reminder).not.toContain(qitemId);
    expect(repo.resolveWatchdogPreDeliveryTerminalReason(jobId)).toBeNull();
  });

  it("an unrelated watchdog attachment isn't a generated timer: nothing is cleared or written, and the watchdog is untouched", async () => {
    const operator = await parkedWithTimer("external:operator-origin");
    const qitemId = await item();
    repo.update({ qitemId, actorSession: OWNER, state: "blocked", blockedOn: "external:window", wakeWatchdogId: operator.jobId, transitionNote: "attached" });
    const history = transitions(qitemId);

    expect(clear(qitemId)).toMatchObject({ cleared: false, reason: "not_generated_timer", wake: { kind: "watchdog", ref: operator.jobId } });
    expect(transitions(qitemId)).toEqual(history);
    expect(job(operator.jobId).state).toBe("active");
    expect(repo.getParkWakeStatus(qitemId)).toMatchObject({ kind: "watchdog", ref: operator.jobId });
  });

  it("repeating a completed clear is harmless: nothing more is written", async () => {
    const { qitemId } = await parkedWithTimer();
    clear(qitemId);
    const history = transitions(qitemId);
    const retirements = (db.prepare("SELECT COUNT(*) AS n FROM queue_park_wake_retirements").get() as { n: number }).n;
    expect(clear(qitemId)).toMatchObject({ cleared: false, reason: "already_cleared" });
    expect(transitions(qitemId)).toEqual(history);
    expect((db.prepare("SELECT COUNT(*) AS n FROM queue_park_wake_retirements").get() as { n: number }).n).toBe(retirements);
  });

  it("a row held with no timer at all has nothing to clear", async () => {
    const qitemId = await item();
    repo.update({ qitemId, actorSession: OWNER, state: "blocked", blockedOn: "external:window", transitionNote: "event-only" });
    expect(clear(qitemId)).toMatchObject({ cleared: false, reason: "no_timer", wake: null });
  });

  it("a re-park that armed a newer timer is never cleared by a request that read the older one", async () => {
    const { qitemId, jobId } = await parkedWithTimer();
    repo.update({ qitemId, actorSession: OWNER, state: "blocked", blockedOn: "external:release-window", wakeAfterSeconds: 900, transitionNote: "new timer" });
    const newer = armedRef(qitemId);
    expect(newer).not.toBe(jobId);
    const history = transitions(qitemId);
    expect(() => clear(qitemId, { expectWakeRef: jobId })).toThrow(expect.objectContaining({ code: "qitem_state_changed" }));
    expect(transitions(qitemId)).toEqual(history);
    expect(repo.getParkWakeStatus(qitemId)).toMatchObject({ ref: newer, live: true });
    expect(job(newer).state).toBe("active");
  });

  it("a changed blocker or owner since the caller read the row: nothing is written", async () => {
    const { qitemId, jobId } = await parkedWithTimer();
    repo.update({ qitemId, actorSession: OWNER, state: "blocked", blockedOn: "external:other", transitionNote: "moved wait" });
    const history = transitions(qitemId);
    expect(() => clear(qitemId, { expectWakeRef: jobId, expectBlockedOn: "external:release-window" }))
      .toThrow(expect.objectContaining({ code: "qitem_state_changed" }));
    expect(() => clear(qitemId, { expectDestination: "someone-else@rig" })).toThrow(expect.objectContaining({ code: "qitem_state_changed" }));
    expect(transitions(qitemId)).toEqual(history);
    expect(job(jobId).state).toBe("active");
  });

  it("completed work is never reblocked: a row that left blocked is refused, and nothing is written", async () => {
    const { qitemId, jobId } = await parkedWithTimer();
    repo.update({ qitemId, actorSession: OWNER, state: "done", closureReason: "no-follow-on", transitionNote: "finished" });
    const history = transitions(qitemId);
    expect(() => clear(qitemId, { expectWakeRef: jobId })).toThrow(expect.objectContaining({ code: "qitem_not_blocked" }));
    expect(repo.getById(qitemId)!.state).toBe("done");
    expect(transitions(qitemId)).toEqual(history);
  });

  it("a failed required retirement is never reported as cleared: nothing is written and the timer still reads live", async () => {
    const { qitemId, jobId } = await parkedWithTimer();
    const history = transitions(qitemId);
    vi.spyOn(WatchdogJobsRepository.prototype, "markTerminal").mockImplementation(() => { throw new Error("disk unavailable"); });
    expect(() => clear(qitemId)).toThrow(expect.objectContaining({ code: "timer_retirement_failed" }));
    vi.restoreAllMocks();
    expect(transitions(qitemId)).toEqual(history);
    expect((db.prepare("SELECT COUNT(*) AS n FROM queue_park_wake_retirements").get() as { n: number }).n).toBe(0);
    expect(job(jobId).state).toBe("active");
    expect(repo.getParkWakeStatus(qitemId)).toMatchObject({ kind: "timer", ref: jobId, live: true });
  });

  it.each(["status", "receipt targets", "generated timers", "owed one-shot", "waiting view", "queue-only rows"])(
    "every current-wake reader agrees after a clear: %s no longer reads the cleared arm", async (reader) => {
      const { qitemId, jobId } = await parkedWithTimer();
      const readsArm = () => {
        switch (reader) {
          case "status": return repo.getParkWakeStatus(qitemId)?.ref === jobId;
          case "receipt targets": return wakeRepo.findBlockedQitemsByWatchdog(jobId, true).some((r) => r.qitemId === qitemId);
          case "generated timers": return wakeRepo.findCurrentQitemsByGeneratedTimer(jobId).some((r) => r.qitemId === qitemId);
          case "owed one-shot": return wakeRepo.hasOwedOneShotParkWake(jobId);
          case "queue-only rows": return wakeRepo.findCurrentParkRowsByWatchdog(jobId, OWNER).includes(qitemId);
          default: return readWaitingView(db, qitemId)?.nextBackstop.mechanism === `watchdog:${jobId}`;
        }
      };
      expect(readsArm()).toBe(true);
      // Keep the job active so each reader's answer comes from the association, not the job's state.
      const keeper = await item();
      repo.update({ qitemId: keeper, actorSession: OWNER, state: "blocked", blockedOn: "external:keeper", wakeWatchdogId: jobId, transitionNote: "keeps the job" });
      clear(qitemId);
      expect(job(jobId).state).toBe("active");
      expect(readsArm()).toBe(false);
    });

  it("a re-park after the clear with a new timer makes that timer current again", async () => {
    const { qitemId } = await parkedWithTimer();
    clear(qitemId);
    repo.update({ qitemId, actorSession: OWNER, state: "blocked", blockedOn: "external:release-window", wakeAfterSeconds: 300, transitionNote: "new timer" });
    const newer = armedRef(qitemId);
    expect(repo.getParkWakeStatus(qitemId)).toMatchObject({ kind: "timer", ref: newer, live: true });
  });

  it.each([["fold:", "fold:review-r2"], ["auth:", "auth:github-token"]])(
    "a %s hold keeps its own meaning after a clear: no timer is not event-only there", async (_label, blockedOn) => {
      const { qitemId } = await parkedWithTimer(blockedOn);
      expect(clear(qitemId)).toMatchObject({ cleared: true });
      expect(diagnosis().obligations.held[0]).toMatchObject({ qitemId, healthy: false });
      expect(diagnosis().obligations.held[0]).not.toHaveProperty("eventOnly");
      expect(repo.getById(qitemId)!.blockedOn).toBe(blockedOn);
    });

  it("a missing row is not found", () => {
    expect(() => clear("qitem-missing")).toThrow(QueueRepositoryError);
  });

  it("a stale clear cannot retire a newer repeating arm that reused the same watchdog job", async () => {
    const blocker = await item();
    const qitemId = await item();
    repo.update({ qitemId, actorSession: OWNER, state: "blocked", blockedOn: blocker,
      wakeAfterSeconds: 60, wakeMaxSeconds: 3600, transitionNote: "continuation: first wait" });
    const first = wakeRepo.latestArm(qitemId)!;
    const observed = { expectWakeRef: first.ref, expectBlockedOn: blocker, expectDestination: OWNER,
      expectArmTransitionId: first.transitionId };
    repo.update({ qitemId, actorSession: OWNER, state: "blocked", blockedOn: blocker,
      wakeAfterSeconds: 120, wakeMaxSeconds: 3600, transitionNote: "continuation: a newer wait" });
    const newer = wakeRepo.latestArm(qitemId)!;
    expect(newer.ref).toBe(first.ref);
    expect(newer.transitionId).toBeGreaterThan(first.transitionId);
    const history = transitions(qitemId);
    expect(() => repo.clearParkTimer({ qitemId, actorSession: OWNER, ...observed } as never))
      .toThrow(expect.objectContaining({ code: "qitem_state_changed" }));
    expect(transitions(qitemId)).toEqual(history);
    expect(job(first.ref).state).toBe("active");
    expect(repo.currentParkContinuation(qitemId)).toBe("a newer wait");
  });

  it("the current-arm history fallback still excludes a deliberately cleared timer", async () => {
    const { qitemId, jobId } = await parkedWithTimer();
    const keeper = await item();
    repo.update({ qitemId: keeper, actorSession: OWNER, state: "blocked",
      blockedOn: "external:keeper", wakeWatchdogId: jobId, transitionNote: "keeps the job live" });
    clear(qitemId);
    expect(job(jobId).state).toBe("active");
    db.exec("ALTER TABLE queue_transitions RENAME TO unavailable_queue_transitions");
    expect(wakeRepo.findBlockedQitemsByWatchdog(jobId, true).map(row => row.qitemId)).toEqual([keeper]);
  });

  it("a retirement record failure rolls back the job stop as well as the clear transition", async () => {
    const { qitemId, jobId } = await parkedWithTimer();
    const history = transitions(qitemId);
    vi.spyOn(QueueWakeRepository.prototype, "recordRetirement").mockImplementation(() => {
      throw new Error("retirement record unavailable");
    });
    expect(() => clear(qitemId)).toThrow("retirement record unavailable");
    vi.restoreAllMocks();
    expect(transitions(qitemId)).toEqual(history);
    expect(job(jobId).state).toBe("active");
    expect(repo.getParkWakeStatus(qitemId)).toMatchObject({ kind: "timer", ref: jobId, live: true });
  });

  it.each(["{", "null", "[]", "0", "false", '"not an object"'])(
    "the HTTP clear rejects malformed or non-object input without clearing anything: %s", async (body) => {
      const { qitemId, jobId } = await parkedWithTimer();
      const history = transitions(qitemId);
      const app = new Hono();
      app.use("*", async (c, next) => {
        c.set("queueRepo" as never, repo as never);
        c.set("eventBus" as never, bus as never);
        await next();
      });
      app.route("/api/queue", queueRoutes());
      const response = await app.request("/api/queue/" + qitemId + "/clear-timer", {
        method: "POST", headers: { "content-type": "application/json", "x-openrig-session": OWNER }, body,
      }, { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
      expect(response.status).toBe(400);
      expect(transitions(qitemId)).toEqual(history);
      expect(job(jobId).state).toBe("active");
      expect(repo.getParkWakeStatus(qitemId)).toMatchObject({ kind: "timer", ref: jobId });
    },
  );


  it("a seat swap keeps a shared generated timer after its generating row clears", async () => {
    const { qitemId, jobId } = await parkedWithTimer();
    const keeper = await item();
    repo.update({ qitemId: keeper, actorSession: OWNER, state: "blocked", blockedOn: "external:keeper", wakeWatchdogId: jobId });
    db.prepare("UPDATE watchdog_jobs SET registered_by_generation_uuid = ? WHERE job_id = ?").run("retiring", jobId);
    clear(qitemId);
    expect(jobs.dropArmedByRegisteringGeneration("retiring", () => true, repo.currentParkTimerIds())).toBe(0);
    expect(job(jobId).state).toBe("active");
    expect(wakeRepo.findLiveQitemsByAttachedWatchdog(jobId).map(r => r.qitemId)).toEqual([keeper]);
  });


  it.each([0, -1, 1.5, "1", true, {}, Number.MAX_SAFE_INTEGER + 1])("the HTTP clear rejects invalid arm identity %j before mutation", async (arm) => {
    const { qitemId, jobId } = await parkedWithTimer();
    const history = transitions(qitemId);
    const app = new Hono<any>();
    app.use("*", async (c, next) => { c.set("queueRepo", repo); c.set("eventBus", bus); await next(); });
    app.route("/api/queue", queueRoutes());
    const response = await app.request("/api/queue/" + qitemId + "/clear-timer", {
      method: "POST", headers: { "content-type": "application/json", "x-openrig-session": OWNER },
      body: JSON.stringify({ expectArmTransitionId: arm }),
    }, { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
    expect(response.status).toBe(400);
    expect(transitions(qitemId)).toEqual(history);
    expect(job(jobId).state).toBe("active");
  });

  it("the arm expectation remains valid when that same arm fires before the clear", async () => {
    const { qitemId, jobId } = await parkedWithTimer();
    const armed = repo.getParkWakeStatus(qitemId)!;
    repo.recordWatchdogWakeAttempt(jobId, "verified");
    expect(repo.getParkWakeStatus(qitemId)?.armedTransitionId).toBe(armed.armedTransitionId);
    expect(repo.clearParkTimer({ qitemId, actorSession: OWNER, expectWakeRef: jobId,
      expectArmTransitionId: armed.armedTransitionId })).toMatchObject({ cleared: true, jobEffect: "already_ended" });
    expect(wakes(qitemId).map(w => [w.phase, w.delivery_status])).toEqual([["armed", null], ["fired", "verified"]]);
  });


  it("a clear before scheduler dispatch starts no delivery", async () => {
    const { qitemId, jobId } = await parkedWithTimer();
    const snapshot = jobs.getByIdOrThrow(jobId);
    const deliveries: unknown[] = [];
    const engine = new WatchdogPolicyEngine({
      jobsRepo: jobs, historyLog: new WatchdogHistoryLog(db), eventBus: bus,
      now: () => new Date(Date.now() + 601_000),
      deliver: async request => { deliveries.push(request); return { status: "ok" }; },
      resolvePreDeliveryTerminalReason: ({ jobId }) => repo.resolveWatchdogPreDeliveryTerminalReason(jobId),
      onWakeAttempt: ({ jobId, deliveryStatus }) => repo.recordWatchdogWakeAttempt(jobId, deliveryStatus),
    });
    clear(qitemId);
    await engine.evaluate(snapshot);
    expect(deliveries).toEqual([]);
    expect(sent).toEqual([]);
    expect(repo.getById(qitemId)?.state).toBe("blocked");
    expect(repo.getParkWakeStatus(qitemId)).toBeNull();
  });

  it("a delivery already dispatched when cleared retains its actual receipt without reviving the timer or resuming work", async () => {
    const { qitemId, jobId } = await parkedWithTimer();
    let entered!: () => void;
    let finish!: (value: { status: "ok" }) => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const result = new Promise<{ status: "ok" }>(resolve => { finish = resolve; });
    const deliveries: unknown[] = [];
    const engine = new WatchdogPolicyEngine({
      jobsRepo: jobs, historyLog: new WatchdogHistoryLog(db), eventBus: bus,
      now: () => new Date(Date.now() + 601_000),
      deliver: async request => { deliveries.push(request); entered(); return await result; },
      resolvePreDeliveryTerminalReason: ({ jobId }) => repo.resolveWatchdogPreDeliveryTerminalReason(jobId),
      onWakeAttempt: ({ jobId, deliveryStatus }) => repo.recordWatchdogWakeAttempt(jobId, deliveryStatus),
    });
    const evaluation = engine.evaluate(jobs.getByIdOrThrow(jobId));
    await started;
    expect(clear(qitemId)).toMatchObject({ cleared: true, jobEffect: "stopped" });
    finish({ status: "ok" });
    await evaluation;
    expect(deliveries).toHaveLength(1);
    expect(db.prepare("SELECT outcome, delivery_status FROM watchdog_history WHERE job_id = ?").all(jobId))
      .toEqual([expect.objectContaining({ outcome: "sent", delivery_status: "ok" })]);
    expect(job(jobId)).toEqual({ state: "terminal", terminal_reason: "park_timer_cleared" });
    expect(repo.getById(qitemId)?.state).toBe("blocked");
    expect(repo.getParkWakeStatus(qitemId)).toBeNull();
    expect(sent).toEqual([]);
  });

});
