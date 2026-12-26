import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { runWakeLadderTick, queueRecoveryOwnsWake, WAKE_SUSPEND_OVERRIDE_ENV } from "../src/domain/queue-wake-ladder.js";
import { lastMeaningfulTransition } from "../src/domain/queue-waiting.js";
import { resolvePickupThresholdMinutes } from "../src/domain/queue-pickup.js";
import { recoveryTag } from "../src/domain/queue-recovery.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { expectSameBytes } from "./helpers/same-bytes.js";

describe("waiting face names the next action the existing ladder can actually take", () => {
  let db: Database.Database, queue: QueueRepository, sends: string[];
  const advance = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime("2026-09-08T00:00:00Z");
    vi.stubEnv("OPENRIG_QUEUE_WAKE_RETRY_INTERVAL_SECONDS", "300");
    vi.stubEnv("OPENRIG_QUEUE_WAKE_RETRY_CAP", "3");
    vi.stubEnv("OPENRIG_QUEUE_WAKE_UNCONFIRMED_WINDOW_MINUTES", "30");
    db = cloneAllMigrationsTestDb();
    db.prepare("INSERT INTO rigs (id,name) VALUES ('r','rig')").run(); sends = [];
    queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true, transport: { send: async target => {
      sends.push(target); return target === "healthy@rig" ? { ok: true, verified: true } : { ok: false, error: "synthetic unavailable" };
    } } });
    queue.attachOutbox(new OutboxHandler(db));
  });
  afterEach(() => { db.close(); vi.useRealTimers(); vi.unstubAllEnvs(); });
  async function handoff(target = "worker@rig") {
    const source = await queue.create({ sourceSession: "owner@rig", destinationSession: "owner@rig", body: "Prepare result", nudge: false });
    const id = (await queue.handoff({ qitemId: source.qitemId, fromSession: "owner@rig", toSession: target, body: "Continue exact work", nudge: true })).created.qitemId;
    // Backstop assertions describe a completed wake attempt, not the earlier persistence receipt.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(queue.getByIdOrThrow(id).lastNudgeResult).not.toBeNull();
    return id;
  }
  const view = (id: string) => queue.getByIdOrThrow(id).waiting!;
  const tick = () => runWakeLadderTick({ db, queueRepo: queue, now: new Date(), resolveOrchestrator: () => null, log: () => {} });

  it("separates failed retry and verified unclaimed grace, and advances only after the actual attempt", async () => {
    const good = await handoff("healthy@rig"), failed = await handoff();
    expect(view(good).nextBackstop).toMatchObject({ mechanism: "queue-stuck-sweep:unclaimed", dueAt: "2026-09-08T01:00:00.000Z" });
    expect(view(failed).nextBackstop).toMatchObject({ owner: "worker@rig", mechanism: "queue-wake-ladder:retry", dueAt: "2026-09-08T00:05:00.000Z" });
    expect(view(failed).laterBackstop?.mechanism).toBe("queue-stuck-sweep:unclaimed");
    const snapshot = db.serialize(); view(failed); view(failed); expectSameBytes(db.serialize(), snapshot);
    const before = sends.length; advance(299); expect((await tick()).actions).toEqual([]); expect(sends).toHaveLength(before);
    advance(2); expect((await tick()).actions).toContainEqual({ qitemId: failed, action: "retry", target: "worker@rig" });
    expect(sends).toHaveLength(before + 1);
    expect(view(failed).nextBackstop.dueAt).toBe("2026-09-08T00:10:01.000Z");
  });

  it("shows the existing suspension deadline and resumes at it without mutating policy", async () => {
    const id = await handoff();
    vi.stubEnv(WAKE_SUSPEND_OVERRIDE_ENV, "worker@rig:2026-09-08T00:20:00.000Z");
    expect(view(id).nextBackstop).toMatchObject({ mechanism: "queue-wake-ladder:retry", dueAt: "2026-09-08T00:20:00.000Z", suspendedUntil: "2026-09-08T00:20:00.000Z" });
    const count = sends.length; advance(301); expect((await tick()).actions).toContainEqual({ qitemId: id, action: "suspend" });
    expect(sends).toHaveLength(count); advance(899);
    expect((await tick()).actions).toContainEqual({ qitemId: id, action: "retry", target: "worker@rig" });
    expect(view(id).nextBackstop.suspendedUntil).toBeUndefined();
    expect(view(id).nextBackstop.dueAt).toBe("2026-09-08T00:25:00.000Z");
  });

  it("derives post-swap suspension from the current seat binding", async () => {
    const id = await handoff(); advance(301);
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id,handover_at) VALUES ('worker-node','r','work.seat',?)").run(new Date().toISOString());
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status) VALUES ('worker-session','worker-node','worker@rig','running')").run();
    expect(view(id).nextBackstop).toMatchObject({ owner: "worker@rig", dueAt: "2026-09-08T00:08:01.000Z", suspendedUntil: "2026-09-08T00:08:01.000Z" });
    expect(view(id).nextBackstop.note).toContain("post-swap grace");
    const count = sends.length; await tick(); expect(sends).toHaveLength(count);
    advance(180); expect((await tick()).actions).toContainEqual({ qitemId: id, action: "retry", target: "worker@rig" });
  });

  it("honors a closed recovery and exposes retry again only after a new meaningful source event", async () => {
    const id = await handoff();
    const recovery = await queue.create({ sourceSession: "owner@rig", destinationSession: "orch@rig", body: "Inspect failed delivery", tags: [recoveryTag(id)], nudge: false });
    await queue.update({ qitemId: recovery.qitemId, actorSession: "orch@rig", state: "done", closureReason: "no-follow-on", resolution: "Do not retry this episode" });
    expect(view(id).nextBackstop).toMatchObject({ owner: "orch@rig", mechanism: "queue-recovery:resolved", dueAt: null, recovery: { qitemId: recovery.qitemId, state: "done" } });
    const count = sends.length; advance(301); expect((await tick()).actions).toEqual([]); expect(sends).toHaveLength(count);
    await queue.update({ qitemId: id, actorSession: "owner@rig", transitionNote: "New evidence: delivery can now be retried" });
    expect(view(id).nextBackstop.mechanism).toBe("queue-wake-ladder:retry");
    expect((await tick()).actions).toContainEqual({ qitemId: id, action: "retry", target: "worker@rig" });
  });

  it("uses configured retry cadence and the shared destination budget", async () => {
    vi.stubEnv("OPENRIG_QUEUE_WAKE_RETRY_INTERVAL_SECONDS", "40");
    vi.stubEnv("OPENRIG_QUEUE_WAKE_RETRY_CAP", "1");
    const first = await handoff(), second = await handoff();
    expect(view(first).nextBackstop.dueAt).toBe("2026-09-08T00:00:40.000Z");
    advance(41); const count = sends.length; await tick(); expect(sends).toHaveLength(count + 1);
    const untried = queue.listTransitions(first).some(t => t.transitionNote?.startsWith("wake-attempt:")) ? second : first;
    expect(view(untried).nextBackstop.dueAt).toBe("2026-09-08T00:01:21.001Z");
    expect(view(untried).nextBackstop.owner).toBe("worker@rig");
  });

  it("shows confirmation escalation rather than retry, and current recovery after the rung completes", async () => {
    const id = await handoff(); queue.recordNudgeAttempt(id, "delivered-ack-pending");
    expect(view(id).nextBackstop).toMatchObject({ mechanism: "queue-wake-ladder:operator", dueAt: "2026-09-08T00:29:30.000Z" });
    const count = sends.length; advance(301); expect((await tick()).actions).toEqual([]); expect(sends).toHaveLength(count);
    advance(1500); const actions = (await tick()).actions;
    expect(actions.some(a => a.action === "retry")).toBe(false);
    expect(actions).toContainEqual({ qitemId: id, action: "escalate-operator" });
    expect(view(id).nextBackstop).toMatchObject({ mechanism: "queue-recovery:delegated", dueAt: null });
    expect(view(id).nextBackstop.recovery?.state).toBe("pending");
  });

  it.each(["daemon@kernel", "daemon@system"])("%s delivery bookkeeping preserves the episode; author notes and state changes still advance it", async (actorSession) => {
    const id = await handoff();
    const before = lastMeaningfulTransition(db, id);
    for (const transitionNote of [
      "delivery-deferral-armed notification_key=episode minutes=30",
      "slack-owner-notification-posted notification_key=episode message_ts=1",
      "delivery-termination: notification_key=episode no-fallback",
    ]) {
      advance(1);
      queue.update({ qitemId: id, actorSession, transitionNote });
      expect(lastMeaningfulTransition(db, id)).toEqual(before);
    }
    // Identical prose from an author remains testimony; no keyword classifier.
    queue.update({ qitemId: id, actorSession: "owner@rig", transitionNote: "delivery-termination: author investigated the actual outcome" });
    const authored = lastMeaningfulTransition(db, id);
    expect(authored!.id).toBeGreaterThan(before!.id);
    queue.update({ qitemId: id, actorSession, state: "blocked", blockedOn: "operator decision" });
    expect(lastMeaningfulTransition(db, id)!.id).toBeGreaterThan(authored!.id);
  });

  // ── #344: a guard-refused wake must keep the unclaimed baton's retry path ──

  it("a baton whose wake was held only by a draft keeps its retry path (#344): the draft can clear", async () => {
    queue = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true,
      transport: { send: async () => ({ outcome: "retained", reason: "draft_input_busy" }) },
    });
    queue.attachOutbox(new OutboxHandler(db));
    const id = await handoff();
    expect(queue.getByIdOrThrow(id).lastNudgeResult).toBe("retained:draft_aware");
    expect(view(id).nextBackstop).toMatchObject({ mechanism: "queue-wake-ladder:retry", dueAt: "2026-09-08T00:05:00.000Z" });
    advance(301);
    expect((await tick()).actions).toContainEqual({ qitemId: id, action: "retry", target: "worker@rig" });
  });

  it("a baton the seat's typing guard holds on purpose reads as held and is never re-nudged; one notice goes out after the window", async () => {
    queue = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true,
      transport: { send: async () => ({ outcome: "retained", reason: "typing_guard_enabled" }) },
    });
    queue.attachOutbox(new OutboxHandler(db));
    const id = await handoff();
    expect(queue.getByIdOrThrow(id).lastNudgeResult).toBe("retained:typing_guard");
    expect(view(id).nextBackstop).toMatchObject({ held: true, note: expect.stringContaining("Held by worker@rig's typing guard: nothing was typed") });
    advance(301);
    expect((await tick()).actions.filter((a) => a.qitemId === id)).toEqual([]); // no re-nudge, and not yet escalated
    advance(30 * 60);
    const later = (await tick()).actions.filter((a) => a.qitemId === id);
    expect(later.some((a) => a.action === "retry")).toBe(false);
    expect(later.some((a) => a.action.startsWith("escalate-"))).toBe(true); // the one held notice
  });

  it("a claimed pending row whose held wake is no longer on record says it keeps its claim, not that it waits unclaimed", async () => {
    const id = await handoff();
    await queue.claim({ qitemId: id, destinationSession: "worker@rig" });
    // An auto-unpark returns a row to pending and keeps its claim. Its wake was then held by the typing guard, and no held
    // wake of it is on record at the seat now.
    db.prepare("UPDATE queue_items SET state = 'pending' WHERE qitem_id = ?").run(id);
    queue.recordNudgeAttempt(id, "retained:typing_guard");
    const note = view(id).nextBackstop.note ?? "";
    expect(note).toContain("worker@rig keeps its claim on it");
    expect(note).not.toMatch(/unclaimed|foldedWakes/);
    // The sweep's unclaimed rule skips a claimed row; its stalled-pickup rule is the backstop, on the pickup threshold from
    // the row's last meaningful change.
    const from = lastMeaningfulTransition(db, id)!.at;
    expect(view(id).nextBackstop).toMatchObject({ mechanism: "queue-stuck-sweep:pickup (activity checked at detection)",
      dueAt: new Date(Date.parse(from) + resolvePickupThresholdMinutes() * 60_000).toISOString() });
  });

  it("does not let a retained nudge claim ownership of a claimed parked-owner row (#344 follow-up)", async () => {
    // The retained class is scoped to unclaimed batons. A CLAIMED in-progress row
    // whose last wake was retained must stay not-owned: the ladder's claimed-row
    // retry readback selects `failed:%` only, so owning it here would let the
    // parked-owner watchdog skip a row that nothing retries.
    queue = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true,
      transport: { send: async () => ({ outcome: "retained" }) },
    });
    queue.attachOutbox(new OutboxHandler(db));
    const id = await handoff();
    // Move it to the claimed parked-owner shape: in-progress, claimed, with the
    // consumer's FAILED origin note the claimed arm keys on.
    await queue.claim({ qitemId: id, destinationSession: "worker@rig" });
    queue.recordNudgeAttempt(id, "retained:typing_guard");
    queue.update({ qitemId: id, actorSession: "worker@rig", transitionNote: "parked-owner wake delivery failed: retained:typing_guard" });
    const row = queue.getByIdOrThrow(id);
    expect(row.state).toBe("in-progress");
    expect(row.claimedAt).not.toBeNull();
    expect(queueRecoveryOwnsWake(db, row)).toBe(false);
    expect((await tick()).actions).not.toContainEqual({ qitemId: id, action: "retry", target: "worker@rig" });
  });

  it("projects a parked row's timer when the scheduler will fire it, not now or 1970 (#860)", async () => {
    const row = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "Wait for the vendor", nudge: false });
    const jobs = new WatchdogJobsRepository(db);
    const job = jobs.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: worker@rig\nmessage: resume\n",
      targetSession: "worker@rig",
      intervalSeconds: 600,
      registeredBySession: "worker@rig",
    });
    await queue.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: "external:vendor",
      transitionNote: "continuation: resume when the vendor answers", wakeWatchdogId: job.jobId } as never);
    // Never evaluated: the reminder fires one interval after registration.
    expect(view(row.qitemId).nextBackstop).toMatchObject({ mechanism: `watchdog:${job.jobId}`, dueAt: "2026-09-08T00:10:00.000Z" });
    // A blocker change writes the epoch as a wake-now marker: due now.
    jobs.updateSchedule(job.jobId, job.specYaml, 600, new Date(0).toISOString());
    expect(view(row.qitemId).nextBackstop.dueAt).toBe("2026-09-08T00:00:00.000Z");
  });

  it("shows the owner, progress and backstop of a blocker with a custom queue ID", async () => {
    const blocker = await queue.create({ qitemId: "custom-blocker", sourceSession: "owner@rig", destinationSession: "healthy@rig", body: "Resolve dependency", nudge: false });
    const row = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "Wait for dependency", nudge: false });
    await queue.claim({ qitemId: blocker.qitemId, destinationSession: "healthy@rig" });
    await queue.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: blocker.qitemId });
    advance(1);
    await queue.update({ qitemId: blocker.qitemId, actorSession: "healthy@rig", transitionNote: "Dependency progress" });
    const waiting = view(row.qitemId);
    expect(waiting.blocker).toEqual({ ref: "custom-blocker", owner: "healthy@rig", state: "in-progress" });
    expect(waiting.liveness.subject).toBe("healthy@rig");
    expect(waiting.lastMeaningfulChange).toEqual(lastMeaningfulTransition(db, blocker.qitemId));
    expect(waiting.nextBackstop).toMatchObject({ owner: "healthy@rig", mechanism: "blocker-transition / queue-stuck-sweep" });
    await queue.update({ qitemId: blocker.qitemId, actorSession: "healthy@rig", state: "done", closureReason: "no-follow-on" });
    expect(queue.getByIdOrThrow(row.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
  });

  it.each(["external:vendor", "auth:vendor", "fold:vendor"])("keeps %s as a typed gate when an item has the same ID", async (gate) => {
    await queue.create({ qitemId: gate, sourceSession: "owner@rig", destinationSession: "healthy@rig", body: "Unrelated item", nudge: false });
    const row = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "Wait for gate", nudge: false });
    await queue.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: gate });
    expect(view(row.qitemId).blocker).toEqual({ ref: gate, owner: null, state: null });
    expect(view(row.qitemId).liveness.subject).toBe(gate);
    expect(view(row.qitemId).nextBackstop).toMatchObject({ mechanism: "UNVERIFIED: no timed backstop", dueAt: null });
  });

  it("refuses a park on a custom blocker that already finished, and a row parked on one earlier promises no transition wake", async () => {
    const blocker = await queue.create({ qitemId: "finished-blocker", sourceSession: "owner@rig", destinationSession: "healthy@rig", body: "Finished dependency", nudge: false });
    await queue.update({ qitemId: blocker.qitemId, actorSession: "healthy@rig", state: "done", closureReason: "no-follow-on" });
    const row = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "Wait for dependency", nudge: false });
    // #4868: a custom id is looked up like a qitem- id, so the park on the finished row is refused.
    expect(() => queue.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: blocker.qitemId }))
      .toThrow(expect.objectContaining({ code: "blocker_not_live" }));
    // A row parked on it before that check still reads with no timed backstop.
    db.prepare("UPDATE queue_items SET state = 'blocked', blocked_on = ? WHERE qitem_id = ?").run(blocker.qitemId, row.qitemId);
    expect(view(row.qitemId).blocker).toEqual({ ref: blocker.qitemId, owner: "healthy@rig", state: "done" });
    expect(view(row.qitemId).nextBackstop).toMatchObject({ mechanism: "UNVERIFIED: no timed backstop", dueAt: null });
  });

  it("#2739: a claimed row parked with no wake reads as having no timed backstop, and a later wake on the same blocker arms one it shows", async () => {
    const row = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "park-without-wake repro", nudge: false });
    await queue.claim({ qitemId: row.qitemId, destinationSession: "worker@rig" });
    await queue.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: "external:some-gate",
      transitionNote: "parked without a wake" } as never);
    expect(view(row.qitemId).nextBackstop).toMatchObject({ mechanism: "UNVERIFIED: no timed backstop", dueAt: null });
    expect(queue.getParkWakeStatus(row.qitemId)).toBeNull();

    // The reporter's second call: the same blocker, now with a wake.
    await queue.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: "external:some-gate",
      wakeAfterSeconds: 600, transitionNote: "adding a wake later" } as never);
    const wake = queue.getParkWakeStatus(row.qitemId);
    expect(wake).toMatchObject({ kind: "timer" });
    expect(new WatchdogJobsRepository(db).getById(wake!.ref)).toMatchObject({ state: "active", intervalSeconds: 600 });
    expect(view(row.qitemId).nextBackstop).toMatchObject({ mechanism: `watchdog:${wake!.ref}`, intervalSeconds: 600, dueAt: "2026-09-08T00:10:00.000Z" });
  });
});
