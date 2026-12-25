// #5019: erasing a parked row retires its park timer the way closing does. Its wake records go with the row, so a timer
// left active would read as an operator's reminder and keep firing at a row that no longer exists. A timer another row
// still attaches to keeps running for that row, unless that row was transferred to another host.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { eraseQueue } from "../src/domain/queue-erasure.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const NOW = "2026-11-09T12:00:00.000Z";
const OWNER = "worker@rig";
const ORCH = "orch@rig";

describe("#5019: erasing a parked row retires its park timer", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;
  let jobs: WatchdogJobsRepository;
  let delivered: unknown[];

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus);
    repo.attachOutbox(new OutboxHandler(db));
    jobs = new WatchdogJobsRepository(db);
    delivered = [];
  });
  afterEach(() => db.close());

  /** A row parked with a generated --wake-after timer, and the timer's job. */
  async function parked(): Promise<{ qitemId: string; jobId: string }> {
    const { qitemId } = await repo.create({ sourceSession: ORCH, destinationSession: OWNER,
      body: "work", summary: "waiting", nudge: false } as never);
    repo.update({ qitemId, actorSession: OWNER, state: "blocked", blockedOn: "external:release-window", wakeAfterSeconds: 600,
      transitionNote: "continuation: resume on the event" });
    const armed = db.prepare("SELECT wake_ref FROM queue_transition_wakes WHERE qitem_id = ? AND phase = 'armed' ORDER BY transition_id DESC LIMIT 1")
      .get(qitemId) as { wake_ref: string };
    return { qitemId, jobId: armed.wake_ref };
  }

  /** Run the job's timer through the policy engine as a scheduler pass would, 601 seconds after registration. */
  async function fireTimer(jobId: string): Promise<void> {
    const engine = new WatchdogPolicyEngine({
      jobsRepo: jobs, historyLog: new WatchdogHistoryLog(db), eventBus: bus,
      now: () => new Date(Date.now() + 601_000),
      deliver: async (request) => { delivered.push(request); return { status: "ok" }; },
      resolvePreDeliveryTerminalReason: ({ jobId: id }) => repo.resolveWatchdogPreDeliveryTerminalReason(id),
      onWakeAttempt: ({ jobId: id, deliveryStatus }) => repo.recordWatchdogWakeAttempt(id, deliveryStatus),
    });
    const current = jobs.getById(jobId);
    if (current) await engine.evaluate(current);
  }

  const jobState = (jobId: string) => db.prepare("SELECT state, terminal_reason FROM watchdog_jobs WHERE job_id = ?")
    .get(jobId) as { state: string; terminal_reason: string | null };

  it("erasing by id stops the timer: no later fire delivers the parked message", async () => {
    const { qitemId, jobId } = await parked();
    expect(repo.getParkWakeStatus(qitemId)).toMatchObject({ kind: "timer", ref: jobId, live: true });

    const report = await eraseQueue(db, { scope: { kind: "ids", entries: [{ qitemId, action: "delete" }] }, apply: true, nowIso: NOW });

    expect(report.qitems.map((q) => q.qitemId)).toEqual([qitemId]);
    expect(repo.getById(qitemId)).toBeNull();
    for (let fire = 0; fire < 3; fire++) await fireTimer(jobId);
    expect(delivered).toEqual([]);
    expect(jobState(jobId).state).toBe("terminal");
  });

  it("erasing by member stops the timer: no later fire delivers the parked message", async () => {
    const { qitemId, jobId } = await parked();

    const report = await eraseQueue(db, { scope: { kind: "members", members: [OWNER, ORCH] }, apply: true, nowIso: NOW });

    expect(report.qitems.map((q) => q.qitemId)).toEqual([qitemId]);
    expect(repo.getById(qitemId)).toBeNull();
    for (let fire = 0; fire < 3; fire++) await fireTimer(jobId);
    expect(delivered).toEqual([]);
    expect(jobState(jobId).state).toBe("terminal");
  });

  it("an attachment on a row transferred to another host doesn't keep the erased row's timer running", async () => {
    const { qitemId, jobId } = await parked();
    const moved = await parked();
    repo.update({ qitemId: moved.qitemId, actorSession: OWNER, state: "blocked", blockedOn: "external:moved",
      wakeWatchdogId: jobId, transitionNote: "shared timer" });
    db.prepare(`INSERT INTO queue_transfer_ledger (record_id, side, kind, transfer_id, archive_digest, origin_host_id,
      origin_minted_at, destination_host_id, authorization_digest, mapping_digest, actor, recorded_at)
      VALUES (?, 'origin', 'relinquished', 'xfer-1', 'digest', 'origin', 'minted', 'target', 'auth', 'map', 'operator', '1')`)
      .run(`rel-${moved.qitemId}`);
    db.prepare(`INSERT INTO queue_transfer_relinquished (qitem_id, record_id, archive_digest, destination_host_id, source_state)
      VALUES (?, ?, 'digest', 'target', 'blocked')`).run(moved.qitemId, `rel-${moved.qitemId}`);

    await eraseQueue(db, { scope: { kind: "ids", entries: [{ qitemId, action: "delete" }] }, apply: true, nowIso: NOW });

    expect(repo.getById(qitemId)).toBeNull();
    expect(jobState(jobId)).toMatchObject({ state: "terminal", terminal_reason: "park_ended:erased" });
  });

  /** A timer row and a row attached to its timer, with the timer row sorting first or last (erasure orders rows by id). */
  async function sharedPair(timerSortsFirst: boolean): Promise<{ owner: string; attached: string; jobId: string }> {
    const [low, high] = [await parked(), await parked()].sort((a, b) => (a.qitemId < b.qitemId ? -1 : 1));
    const owner = timerSortsFirst ? low : high;
    const other = timerSortsFirst ? high : low;
    repo.update({ qitemId: other.qitemId, actorSession: OWNER, state: "blocked", blockedOn: "external:attached",
      wakeWatchdogId: owner.jobId, transitionNote: "shared timer" });
    return { owner: owner.qitemId, attached: other.qitemId, jobId: owner.jobId };
  }
  const both = (a: string, b: string) => [a, b].map((id) => ({ qitemId: id, action: "delete" as const }));

  it.each([["timer row first", true], ["attached row first", false]])("a timer and its only attachment erased in separate batches stops it (%s)", async (_name, timerFirst) => {
    const { owner, attached, jobId } = await sharedPair(timerFirst);

    await eraseQueue(db, { scope: { kind: "ids", entries: both(owner, attached) }, apply: true, nowIso: NOW, batchSize: 1 });

    expect(repo.getById(owner)).toBeNull();
    expect(repo.getById(attached)).toBeNull();
    expect(jobState(jobId)).toMatchObject({ state: "terminal", terminal_reason: "park_ended:erased" });
    for (let fire = 0; fire < 3; fire++) await fireTimer(jobId);
    expect(delivered).toEqual([]);
  });

  it("a later row the run keeps (unreadable event) keeps the erased row's shared timer for it", async () => {
    const { owner, attached, jobId } = await sharedPair(true);
    db.prepare("INSERT INTO events (type, payload) VALUES ('queue.updated', ?)").run(`{"qitemId":"${attached}","summary":"truncated`);

    await eraseQueue(db, { scope: { kind: "ids", entries: both(owner, attached) }, apply: true, nowIso: NOW, batchSize: 1 });

    expect(repo.getById(owner)).toBeNull();
    expect(repo.getById(attached)).not.toBeNull();
    expect(jobState(jobId).state).toBe("active");
    expect(repo.getParkWakeStatus(attached)).toMatchObject({ ref: jobId, live: true });
  });

  it("a later batch that fails keeps the erased row's shared timer for the row it didn't delete", async () => {
    const { owner, attached, jobId } = await sharedPair(true);
    db.prepare(`CREATE TRIGGER fail_later_delete BEFORE DELETE ON queue_items WHEN OLD.qitem_id = '${attached}'
      BEGIN SELECT RAISE(ABORT, 'later batch fails'); END`).run();

    await eraseQueue(db, { scope: { kind: "ids", entries: both(owner, attached) }, apply: true, nowIso: NOW, batchSize: 1 });

    expect(repo.getById(owner)).toBeNull();
    expect(repo.getById(attached)).not.toBeNull();
    expect(jobState(jobId).state).toBe("active");
    expect(repo.getParkWakeStatus(attached)).toMatchObject({ ref: jobId, live: true });
  });

  it("an unrelated later batch that fails doesn't leave the timer of two erased rows active", async () => {
    const [owner, attached, third] = (await Promise.all([parked(), parked(), parked()]))
      .sort((a, b) => (a.qitemId < b.qitemId ? -1 : 1));
    repo.update({ qitemId: attached.qitemId, actorSession: OWNER, state: "blocked", blockedOn: "external:attached",
      wakeWatchdogId: owner.jobId, transitionNote: "shared timer" });
    db.prepare(`CREATE TRIGGER fail_third_delete BEFORE DELETE ON queue_items WHEN OLD.qitem_id = '${third.qitemId}'
      BEGIN SELECT RAISE(ABORT, 'third batch fails'); END`).run();

    const report = await eraseQueue(db, { scope: { kind: "ids", entries: [owner, attached, third].map((row) => ({ qitemId: row.qitemId, action: "delete" as const })) },
      apply: true, nowIso: NOW, batchSize: 1 });

    expect(report.complete).toBe(false);
    expect(repo.getById(owner.qitemId)).toBeNull();
    expect(repo.getById(attached.qitemId)).toBeNull();
    expect(repo.getById(third.qitemId)).not.toBeNull();
    expect(jobState(owner.jobId)).toMatchObject({ state: "terminal", terminal_reason: "park_ended:erased" });
    for (let fire = 0; fire < 3; fire++) await fireTimer(owner.jobId);
    expect(delivered.filter((message) => message.includes(owner.qitemId) || message.includes(attached.qitemId))).toEqual([]);
  });

  it("a timer another row still attaches to keeps running for that row", async () => {
    const { qitemId, jobId } = await parked();
    const keeper = await parked();
    repo.update({ qitemId: keeper.qitemId, actorSession: OWNER, state: "blocked", blockedOn: "external:keeper",
      wakeWatchdogId: jobId, transitionNote: "shared timer" });

    await eraseQueue(db, { scope: { kind: "ids", entries: [{ qitemId, action: "delete" }] }, apply: true, nowIso: NOW });

    expect(repo.getById(qitemId)).toBeNull();
    expect(jobState(jobId).state).toBe("active");
    expect(repo.getParkWakeStatus(keeper.qitemId)).toMatchObject({ ref: jobId, live: true });
  });
});
