// The real watchdog loop and receipt store; terminal input is inert.
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport, type SendResult } from "../src/domain/session-transport.js";
import { makeWatchdogDeliver, watchdogQueueWriters } from "../src/domain/watchdog-delivery.js";
import { withWatchdogReceipts } from "../src/domain/watchdog-delivery-receipts.js";
import type { DeliveryOutcome, WatchdogDeliverySource } from "../src/domain/watchdog-policy-engine.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { WatchdogScheduler } from "../src/domain/watchdog-scheduler.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const seat = "worker@test";
const unavailable: SendResult = { ok: false, sessionName: seat, sent: false, inputPhase: "not_reached",
  reason: "tmux_unavailable", error: "The terminal service is not listening yet." };
const delivered: SendResult = { ok: true, sessionName: seat, sent: true };
const stores: Database.Database[] = [];
// Only the clock is faked: a pass takes a real event-loop turn between due jobs, which a faked setImmediate never runs.
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-01-01T00:00:00Z")); });
afterEach(() => { for (const db of stores.splice(0)) if (db.open) db.close(); vi.useRealTimers(); });
const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
function database(saved?: Buffer) {
  const db = saved ? new Database(saved) : cloneAllMigrationsTestDb(); stores.push(db);
  return db;
}
function boot(db: Database.Database, send: (session: string, body: string) => Promise<SendResult>, digest = false,
  policies: unknown[] = [], deliveryOverrides: Record<string, unknown> = {}, engineOverrides: Record<string, unknown> = {}) {
  const jobs = new WatchdogJobsRepository(db), history = new WatchdogHistoryLog(db), outbox = new OutboxHandler(db);
  const deps = { sessionTransport: { send }, outbox, now: () => new Date(), retryIntervalSeconds: 300, retryCap: 3, ...deliveryOverrides };
  const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: history, eventBus: new EventBus(db),
    deliver: makeWatchdogDeliver(deps as never), now: () => new Date(), additionalPolicies: policies as never[],
    resolveDigestEntry: digest ? ({ jobId, message }) => ({ qitemId: jobId, summary: message }) : undefined,
    ...engineOverrides });
  const errors: unknown[] = [];
  const scheduler = new WatchdogScheduler({ jobsRepo: jobs, policyEngine: engine, now: () => new Date(), onTickError: e => errors.push(e) });
  return { db, jobs, history, outbox, scheduler, errors };
}
function arm(f: ReturnType<typeof boot>) {
  const job = f.jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${seat} }\nmessage: Check the work\n`,
    targetSession: seat, intervalSeconds: 3600, registeredBySession: "owner@test" });
  later(3600);
  return job;
}
function occurrence(f: ReturnType<typeof boot>, jobId: string) {
  return f.outbox.listForSender("watchdog@system").find(e => e.auditPointer === jobId)!;
}

describe("an undelivered scheduled occurrence remains owed", () => {
  it("recovers after the recipient starts, with bounded repeated passes and durable identity across restart", async () => {
    let result = unavailable;
    const send = vi.fn(async () => result);
    const first = boot(database(), send), job = arm(first);
    await first.scheduler.runTickNow();
    expect(first.history.listForJob(job.jobId)[0]?.deliveryStatus).toBe("failed");
    expect(send).toHaveBeenCalledTimes(1);
    expect(first.jobs.getByIdOrThrow(job.jobId).lastFireAt).toBeNull();
    const id = occurrence(first, job.jobId).outboxId;
    await first.scheduler.runTickNow(); later(299); await first.scheduler.runTickNow();
    expect(send).toHaveBeenCalledTimes(1);
    const saved = first.db.serialize(); first.db.close();
    const resumed = boot(database(saved), send);
    expect(occurrence(resumed, job.jobId).outboxId).toBe(id);
    result = delivered; later(1); await resumed.scheduler.runTickNow();
    expect(send).toHaveBeenCalledTimes(2);
    expect(resumed.outbox.getById(id)?.deliveryState).toBe("delivered");
    expect(resumed.jobs.getByIdOrThrow(job.jobId).lastFireAt).toBe(new Date().toISOString());
    await resumed.scheduler.runTickNow();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("reconciles a confirmed delivery after accounting was interrupted, without typing it twice", async () => {
    const send = vi.fn(async () => delivered), first = boot(database(), send), job = arm(first);
    vi.spyOn(first.jobs, "recordEvaluation").mockImplementationOnce(() => { throw new Error("accounting interrupted"); });
    await first.scheduler.runTickNow();
    expect(first.errors).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(first.jobs.getByIdOrThrow(job.jobId).lastFireAt).toBeNull();
    const saved = first.db.serialize(); first.db.close();
    const resumed = boot(database(saved), send);
    later(1); // Distinct evaluation times: random ULIDs do not order two records at the same fake instant.
    await resumed.scheduler.runTickNow();
    expect(send).toHaveBeenCalledTimes(1);
    expect(resumed.jobs.getByIdOrThrow(job.jobId).lastFireAt).not.toBeNull();
    expect(resumed.history.listForJob(job.jobId)[0]?.skipReason).toBe("delivery_receipt_reconciled");
  });

  it("ends an uncertain occurrence across restart without treating it as unsent", async () => {
    const send = vi.fn(async () => ({ ok: false, sessionName: seat, inputPhase: "attempted" as const,
      reason: "delivery_indeterminate", error: "Input acknowledgement was lost." }));
    const first = boot(database(), send), job = arm(first);
    await first.scheduler.runTickNow();
    expect(first.jobs.getByIdOrThrow(job.jobId).lastFireAt).toBe("2026-01-01T01:00:00.000Z");
    const id = occurrence(first, job.jobId).outboxId;
    expect(first.outbox.getById(id)?.deliveryState).toBe("indeterminate");
    const saved = first.db.serialize(); first.db.close();
    const resumed = boot(database(saved), send);
    later(600); await resumed.scheduler.runTickNow(); await resumed.scheduler.runTickNow();
    expect(send).toHaveBeenCalledTimes(1);
    expect(resumed.outbox.getById(id)?.deliveryState).toBe("indeterminate");
    expect(resumed.jobs.getByIdOrThrow(job.jobId).lastFireAt).toBe("2026-01-01T01:00:00.000Z");
    expect(resumed.history.listForJob(job.jobId)[0]?.evaluationNotes?.nextAction).toContain("unconfirmed");
  });

  it("keeps a non-retryable failure visible with its cause and next action", async () => {
    const send = vi.fn(async () => ({ ...unavailable, reason: "transport_unavailable", error: "This external CLI target has no inbound terminal transport." }));
    const f = boot(database(), send), job = arm(f);
    await f.scheduler.runTickNow();
    expect(f.history.listForJob(job.jobId)[0]?.evaluationNotes?.deliveryReason).toContain("external CLI");
    expect(f.jobs.getByIdOrThrow(job.jobId).state).toBe("terminal");
    expect(f.jobs.getByIdOrThrow(job.jobId).lastFireAt).not.toBeNull();
    expect(f.history.listForJob(job.jobId)[0]?.evaluationNotes?.nextAction).toEqual(expect.any(String));
    later(86_400); await f.scheduler.runTickNow();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("tries a scheduled duty's definite no-input occurrence for the rest of its service day at a bounded pace, then ends it, never churning past its next regular occurrence", async () => {
    const send = vi.fn(async () => unavailable), f = boot(database(), send), job = arm(f);
    const outboxIds = () => new Set(f.outbox.listForSender("watchdog@system").filter(e => e.auditPointer === job.jobId).map(e => e.outboxId));
    await f.scheduler.runTickNow();
    // The original attempt and the three-retry cap (to +900 s), then owed tries every 300 s while the next one fits before
    // the next regular occurrence at +3600 s: the last at +3300 s, twelve in all, one occurrence.
    for (let i = 0; i < 11; i++) { later(300); await f.scheduler.runTickNow(); }
    expect(send).toHaveBeenCalledTimes(12);
    expect(outboxIds().size).toBe(1);
    expect(f.history.listForJob(job.jobId)[0]?.evaluationNotes?.nextAction).toContain("was missed");
    expect(f.jobs.getByIdOrThrow(job.jobId).state).toBe("active");
    expect(f.jobs.getByIdOrThrow(job.jobId).lastFireAt).not.toBeNull();
    // Nothing more for it: the next try is the next regular occurrence, on its own schedule and under a new identity.
    later(299); await f.scheduler.runTickNow(); expect(send).toHaveBeenCalledTimes(12);
    later(1); await f.scheduler.runTickNow(); expect(send).toHaveBeenCalledTimes(13);
    expect(outboxIds().size).toBe(2);
  });

  // #4707 review: an artifact job keeps its receipt for custody only. A refusal before input leaves it active and owed, as
  // main leaves an artifact job; a reminder refused the same way still ends, as on main.
  it.each((["artifact-pool-ready", "edge-artifact-required"] as const).flatMap((policy) => [
    ["a full held-message quota", { ...unavailable, reason: undefined, noInputCode: "retained_quota_full" as const, error: "Held-message quota is full." }],
    ["a terminal seat", { ...unavailable, reason: undefined, noInputCode: "terminal_seat" as const, error: "A terminal seat cannot take this input." }],
    ["an unavailable transport", { ...unavailable, reason: "transport_unavailable", error: "This external CLI target has no inbound terminal transport." }],
  ].map(([cause, refused]) => [policy, cause, refused] as const)))("an %s job refused before input by %s stays active and owed, and is sent at its retry; reminders refused so still end", async (policy, _cause, refused) => {
    const artifactPolicy = { name: policy, async evaluate(job: { target: { session: string } }) {
      return { action: "send" as const, target: job.target, message: "artifact ready", conditionReceipt: "manifest:one" };
    } };
    const results: SendResult[] = [refused as SendResult];
    const send = vi.fn(async (_session: string, _body: string) => results.shift() ?? delivered);
    const f = boot(database(), send, false, [artifactPolicy]);
    const job = f.jobs.register({ policy, specYaml: `target: { session: ${seat} }\nmessage: artifact\n`,
      targetSession: seat, intervalSeconds: 3600, registeredBySession: "owner@test" });
    later(3600);
    await f.scheduler.runTickNow();
    expect(send).toHaveBeenCalledTimes(1);
    expect(f.jobs.getByIdOrThrow(job.jobId).state).toBe("active");
    expect(occurrence(f, job.jobId).deliveryState).toBe("failed");
    later(300); await f.scheduler.runTickNow();
    expect(send).toHaveBeenCalledTimes(2);
    expect(occurrence(f, job.jobId).deliveryState).toBe("delivered");
    expect(f.jobs.getByIdOrThrow(job.jobId).state).toBe("active");
    // Its receipt never replays uncertain input, so the typed text doesn't warn that it may repeat.
    expect(send.mock.calls[1]?.[1]).toContain("artifact ready");
    expect(send.mock.calls[1]?.[1]).not.toContain("Delivery may repeat");

    const reminderSend = vi.fn(async () => refused as SendResult);
    const r = boot(database(), reminderSend), reminder = arm(r);
    await r.scheduler.runTickNow();
    expect(r.jobs.getByIdOrThrow(reminder.jobId).state).toBe("terminal");
    // A digest of reminders refused the same way ends each of its jobs.
    const d = boot(database(), reminderSend, true);
    const register = () => d.jobs.register({ policy: "periodic-reminder", specYaml: `message: Check the work\n`,
      targetSession: seat, intervalSeconds: 3600, registeredBySession: "owner@test" });
    const members = [register(), register()]; later(3600);
    await d.scheduler.runTickNow();
    expect(members.map((member) => d.jobs.getByIdOrThrow(member.jobId).state)).toEqual(["terminal", "terminal"]);
  });

  it("keeps a successful reminder's selected recurrence unchanged", async () => {
    const send = vi.fn(async () => delivered), f = boot(database(), send), job = arm(f);
    await f.scheduler.runTickNow();
    expect(send).toHaveBeenCalledTimes(1);
    expect(f.jobs.getByIdOrThrow(job.jobId).lastFireAt).toBe(new Date().toISOString());
    later(3599); await f.scheduler.runTickNow(); expect(send).toHaveBeenCalledTimes(1);
    later(1); await f.scheduler.runTickNow(); expect(send).toHaveBeenCalledTimes(2);
  });

  it("records a real terminal-service preflight failure as definitely before input", async () => {
    const db = database();
    db.exec(`INSERT INTO rigs(id,name) VALUES ('r','test');
      INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES ('n','r','worker','claude-code');
      INSERT INTO sessions(id,node_id,session_name,status) VALUES ('s','n','worker@test','running');`);
    const exec = vi.fn(async () => ""), tmux = new TmuxAdapter(exec);
    vi.spyOn(tmux, "probeSession").mockResolvedValue({ state: "transport_unavailable", cause: "terminal service has not started" });
    const transport = new SessionTransport({ db, tmuxAdapter: tmux, rigRepo: new RigRepository(db), sessionRegistry: new SessionRegistry(db) });
    const result = await transport.send(seat, "The reminder is owed", { actorSession: "watchdog@system", openrigNotice: true });
    expect(result.reason).toBe("tmux_unavailable");
    expect(exec).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached" });
  });

  it("accounts for every confirmed digest member after interrupted accounting without repeating the digest", async () => {
    const send = vi.fn(async () => delivered), first = boot(database(), send, true);
    const register = () => first.jobs.register({ policy: "periodic-reminder", specYaml: `message: Check the work\n`,
      targetSession: seat, intervalSeconds: 3600, registeredBySession: "owner@test" });
    const a = register(), b = register(); later(3600);
    vi.spyOn(first.jobs, "recordEvaluation").mockImplementationOnce(() => { throw new Error("digest accounting interrupted"); });
    await first.scheduler.runTickNow();
    expect(first.errors).toHaveLength(1); expect(send).toHaveBeenCalledTimes(1);
    expect(first.jobs.getByIdOrThrow(a.jobId).lastFireAt).toBeNull();
    expect(first.jobs.getByIdOrThrow(b.jobId).lastFireAt).toBeNull();
    const saved = first.db.serialize(); first.db.close();
    const resumed = boot(database(saved), send, true); await resumed.scheduler.runTickNow();
    expect(send).toHaveBeenCalledTimes(1);
    expect(resumed.jobs.getByIdOrThrow(a.jobId).lastFireAt).not.toBeNull();
    expect(resumed.jobs.getByIdOrThrow(b.jobId).lastFireAt).not.toBeNull();
  });

  it("keeps each digest member's own retry budget when an older failure joins a new reminder", async () => {
    let result = unavailable;
    const send = vi.fn(async () => result), f = boot(database(), send, true), old = arm(f);
    await f.scheduler.runTickNow();
    later(300); await f.scheduler.runTickNow(); later(300); await f.scheduler.runTickNow();
    expect(send).toHaveBeenCalledTimes(3);
    later(299);
    const fresh = f.jobs.register({ policy: "periodic-reminder", specYaml: `message: Fresh work\n`,
      targetSession: seat, intervalSeconds: 1, registeredBySession: "owner@test" });
    later(1); await f.scheduler.runTickNow();
    expect(send).toHaveBeenCalledTimes(4);
    expect(f.jobs.getByIdOrThrow(old.jobId).state).toBe("active");
    expect(f.jobs.getByIdOrThrow(fresh.jobId).state).toBe("active");
    expect(f.jobs.getByIdOrThrow(fresh.jobId).lastFireAt).toBeNull();
    result = delivered; later(300); await f.scheduler.runTickNow();
    expect(send).toHaveBeenCalledTimes(5);
    expect(f.jobs.getByIdOrThrow(fresh.jobId).lastFireAt).not.toBeNull();
  });

  it("a move during a delivery wait sends nothing then, and the next pass sends to the moved recipient once", async () => {
    let release!: (accepted: boolean) => void;
    let entered = false;
    const gate = new Promise<boolean>((resolve) => { release = resolve; });
    const send = vi.fn(async (session: string) => ({ ...delivered, sessionName: session }));
    const f = boot(database(), send, false, [], {
      wakeStandby: () => { entered = true; return gate; },
      resolveParkedRows: () => ["parked-row"],
    });
    const job = arm(f);
    const tick = f.scheduler.runTickNow();
    for (let i = 0; i < 50 && !entered; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(entered).toBe(true);
    const current = f.jobs.getByIdOrThrow(job.jobId);
    expect(f.jobs.retargetForMove({ jobId: job.jobId, expectedTargetSession: seat,
      expectedSpecHash: createHash("sha256").update(current.specYaml).digest("hex"), destinationSession: "successor@test" })).toBe(true);
    release(true);
    await tick;
    // Moved during the wait, before any input: nothing sent and nothing recorded; the next pass sends to the successor.
    expect(send).not.toHaveBeenCalled();
    expect(f.history.listForJob(job.jobId)).toEqual([]);
    await f.scheduler.runTickNow();

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("successor@test", expect.any(String), expect.anything());
    expect(occurrence(f, job.jobId).destinationSession).toBe("successor@test");
    expect(f.history.listForJob(job.jobId)[0]?.deliveryTargetSession).toBe("successor@test");

    later(1);
    await f.scheduler.runTickNow();
    expect(send).toHaveBeenCalledTimes(1); // Retargeting the in-flight recipient must not erase the one-hour due boundary.
  });

  it("a move during standby leaves the wake owed to the current blocked-row owner, who gets it on the next pass", async () => {
    const successor = "successor@test";
    let release!: () => void;
    let entered = false;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const send = vi.fn(async (session: string) => ({ ...delivered, sessionName: session }));
    let f!: ReturnType<typeof boot>;
    const deliveryOverrides = {
      wakeStandby: (target: string, owed: () => boolean) => {
        if (target !== seat) return undefined;
        entered = true;
        return gate.then(() => owed());
      },
      resolveParkedRows: ({ jobId, targetSession }: { jobId: string; targetSession: string }) => queue.parkedRowsOwnedBy(jobId, targetSession),
    };
    f = boot(database(), send, false, [], deliveryOverrides);
    const queue = new QueueRepository(f.db, new EventBus(f.db), { validateRig: () => true });
    queue.attachWatchdogJobsRepository(f.jobs);
    const job = arm(f);
    const row = (await queue.create({ sourceSession: "owner@test", destinationSession: seat, body: "parked work", nudge: false } as never) as unknown as { qitemId: string }).qitemId;
    queue.update({ qitemId: row, actorSession: seat, state: "blocked", blockedOn: "external:wait", transitionNote: "continue", wakeWatchdogId: job.jobId } as never);
    const tick = f.scheduler.runTickNow();
    for (let i = 0; i < 50 && !entered; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(entered).toBe(true);
    const current = f.jobs.getByIdOrThrow(job.jobId);
    expect(f.jobs.retargetForMove({ jobId: job.jobId, expectedTargetSession: seat,
      expectedSpecHash: createHash("sha256").update(current.specYaml).digest("hex"), destinationSession: successor })).toBe(true);
    f.db.prepare("UPDATE queue_items SET destination_session = ? WHERE qitem_id = ?").run(successor, row);
    release();
    await tick;
    expect(send).not.toHaveBeenCalled();
    await f.scheduler.runTickNow();

    expect(queue.parkedRowsOwnedBy(job.jobId, seat)).toEqual([]);
    expect(queue.parkedRowsOwnedBy(job.jobId, successor)).toEqual([row]);
    expect(send).toHaveBeenCalledWith(successor, expect.any(String), expect.anything());
    expect(occurrence(f, job.jobId).destinationSession).toBe(successor);
  });

  it("retargets an owed periodic receipt before retrying a send that has not started", async () => {
    const successor = "successor@test";
    const send = vi.fn(async (session: string) => ({ ...delivered, sessionName: session }));
    const f = boot(database(), send), job = arm(f);
    const occurrenceId = createHash("sha256").update(JSON.stringify([job.jobId, null, job.lastFireAt])).digest("hex");
    const id = `watchdog-occurrence-${occurrenceId}`;
    f.outbox.record({ outboxId: id, senderSession: "watchdog@system", destinationSession: seat, body: "Check the work", auditPointer: job.jobId });
    const current = f.jobs.getByIdOrThrow(job.jobId);
    expect(f.jobs.retargetForMove({ jobId: job.jobId, expectedTargetSession: seat,
      expectedSpecHash: createHash("sha256").update(current.specYaml).digest("hex"), destinationSession: successor })).toBe(true);

    await f.scheduler.runTickNow();

    expect(f.errors).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(successor, expect.any(String), expect.anything());
    expect(f.outbox.getById(id)).toMatchObject({ destinationSession: successor, deliveryState: "delivered" });
    expect(f.history.listForJob(job.jobId)[0]?.deliveryTargetSession).toBe(successor);
  });

  it("a move to a queue-only seat during a standby wait is noted there on the next pass, never typed", async () => {
    let release!: (accepted: boolean) => void;
    let entered = false;
    const successor = "queue-only@test";
    const gate = new Promise<boolean>((resolve) => { release = resolve; });
    const typedSend = vi.fn(async () => delivered);
    const notedOwners: string[] = [];
    const f = boot(database(), typedSend, false, [], {
      isQueueOnlySeat: (session: string) => session === successor,
      createQueueRow: async ({ qitemId }: { qitemId: string }) => ({ qitemId, state: "pending" }),
      wakeStandby: () => { entered = true; return gate; },
      resolveParkedRows: () => ["parked-row"],
      noteParkedRows: ({ owner }: { owner: string }) => { notedOwners.push(owner); return ["parked-row"]; },
    });
    const job = arm(f);
    const tick = f.scheduler.runTickNow();
    for (let i = 0; i < 50 && !entered; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(entered).toBe(true);
    const current = f.jobs.getByIdOrThrow(job.jobId);
    expect(f.jobs.retargetForMove({ jobId: job.jobId, expectedTargetSession: seat,
      expectedSpecHash: createHash("sha256").update(current.specYaml).digest("hex"), destinationSession: successor })).toBe(true);
    release(true);
    await tick;
    expect(notedOwners).toEqual([]);
    await f.scheduler.runTickNow();

    expect(typedSend).not.toHaveBeenCalled();
    expect(notedOwners).toEqual([successor]);
    expect(occurrence(f, job.jobId).destinationSession).toBe(successor);
    expect(occurrence(f, job.jobId).deliveryState).toBe("delivered");
  });

  it("a queue-only reminder whose row was made before a crash, then moved to another seat, is recovered as delivered at the row's seat", async () => {
    const successor = "queue-only-successor@test";
    const queueOnly = (session: string) => session === seat || session === successor;
    let snapshot: Buffer | undefined;
    const firstDb = database();
    const queue = new QueueRepository(firstDb, new EventBus(firstDb), { validateRig: () => true });
    // The cold row is stored, then the daemon stops before the occurrence is finalized: the saved database has the claim and the open row.
    const first = boot(firstDb, vi.fn(async () => delivered), false, [], { isQueueOnlySeat: queueOnly,
      createQueueRow: async (row: { qitemId: string; destinationSession: string; body: string }) => {
        await queue.create({ qitemId: row.qitemId, sourceSession: "watchdog@system", destinationSession: row.destinationSession, body: row.body, nudge: false } as never);
        snapshot = firstDb.serialize();
        return new Promise<{ qitemId: string; state: string }>(() => {});
      } });
    const job = arm(first);
    void first.scheduler.runTickNow();
    for (let i = 0; i < 50 && !snapshot; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(snapshot).toBeDefined();

    const resumed = boot(database(snapshot), vi.fn(async () => delivered), false, [], { isQueueOnlySeat: queueOnly,
      createQueueRow: async ({ qitemId }: { qitemId: string }) => ({ qitemId, state: "pending" }) });
    const current = resumed.jobs.getByIdOrThrow(job.jobId);
    expect(resumed.jobs.retargetForMove({ jobId: job.jobId, expectedTargetSession: seat,
      expectedSpecHash: createHash("sha256").update(current.specYaml).digest("hex"), destinationSession: successor })).toBe(true);
    later(600);
    await resumed.scheduler.runTickNow();

    // The recovered occurrence's row and outbox entry are at the seat the row was made for, and so are the history and the wake.
    const id = occurrence(resumed, job.jobId).outboxId;
    expect(resumed.outbox.getById(id)).toMatchObject({ destinationSession: seat, deliveryState: "delivered" });
    expect(resumed.history.listForJob(job.jobId)[0]?.deliveryTargetSession).toBe(seat);
  });

  it("keeps a due reminder accounted when a move lands while its transport is in flight", async () => {
    let release!: () => void;
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const send = vi.fn(async (session: string) => { entered(); await gate; return { ...delivered, sessionName: session }; });
    const onWakeAttempt = vi.fn();
    const f = boot(database(), send, false, [], {}, { onWakeAttempt });
    const job = arm(f);
    const tick = f.scheduler.runTickNow();
    await reached;
    const current = f.jobs.getByIdOrThrow(job.jobId);
    expect(f.jobs.retargetForMove({ jobId: job.jobId, expectedTargetSession: seat,
      expectedSpecHash: createHash("sha256").update(current.specYaml).digest("hex"), destinationSession: "successor@test" })).toBe(true);
    release();
    await tick;

    expect(onWakeAttempt).toHaveBeenCalledOnce();
    expect(f.jobs.getByIdOrThrow(job.jobId).lastEvaluationAt).toBe(new Date().toISOString());
    later(1);
    await f.scheduler.runTickNow();
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(["periodic-reminder", "artifact-pool-ready"] as const)("an occurrence of a %s job whose seat starts draining during the send, before input, stays owed without spending an attempt, however often", async (policy) => {
    const artifactPolicy = { name: "artifact-pool-ready", async evaluate(job: { target: { session: string } }) {
      return { action: "send" as const, target: job.target, message: "artifact ready", conditionReceipt: "manifest:one" };
    } };
    let draining = false, drainsLeft = 5;
    // The drain starts once the send is under way; the transport's pre-input check then refuses it with nothing written.
    const send = vi.fn(async (_session: string, _body: string, options?: { beforeWrite?: () => void }) => {
      if (drainsLeft-- <= 0) return delivered;
      draining = true;
      try { options?.beforeWrite?.(); } catch (error) {
        return { ok: false, sessionName: seat, sent: false, inputPhase: "not_reached", error: (error as Error).message } as SendResult;
      }
      return delivered;
    });
    const f = boot(database(), send, false, [artifactPolicy], {}, { deliveryDeferred: () => draining });
    const job = f.jobs.register({ policy, specYaml: `target: { session: ${seat} }\nmessage: Check the work\n`,
      targetSession: seat, intervalSeconds: 3600, registeredBySession: "owner@test" });
    later(3600);
    for (let drain = 1; drain <= 5; drain++) {
      await f.scheduler.runTickNow();
      expect(send).toHaveBeenCalledTimes(drain);
      expect(occurrence(f, job.jobId)).toMatchObject({ deliveryState: "pending" });
      // While the seat drains, nothing is sent.
      later(1); await f.scheduler.runTickNow();
      expect(send).toHaveBeenCalledTimes(drain);
      draining = false; later(1);
    }
    await f.scheduler.runTickNow();
    expect(send).toHaveBeenCalledTimes(6);
    expect(occurrence(f, job.jobId)).toMatchObject({ deliveryState: "delivered" });
    expect(JSON.parse(f.db.prepare("SELECT guard_delivery FROM outbox_entries WHERE outbox_id = ?")
      .pluck().get(occurrence(f, job.jobId).outboxId) as string).watchdog.attempts).toBe(1);
    expect(f.jobs.getByIdOrThrow(job.jobId).state).toBe("active");
    expect(f.history.listForJob(job.jobId).map((entry) => entry.deliveryStatus)).toEqual(["ok"]);
  });

  it.each([
    ["periodic-reminder", false], ["artifact-pool-ready", false], ["edge-artifact-required", false], ["workflow-keepalive", true],
  ] as const)("a typed %s send warns that delivery may repeat: %s", async (policy, warns) => {
    const f = boot(database(), async () => delivered);
    const texts: string[] = [];
    const deliver = makeWatchdogDeliver({ sessionTransport: { send: async (_session: string, text: string) => { texts.push(text); return delivered; } },
      outbox: f.outbox, now: () => new Date() } as never);
    // Only a receipt-tracked policy never replays uncertain input; an untracked one keeps the warning.
    expect(await deliver({ targetSession: seat, message: "the work is ready" }, { jobId: `warn-${policy}`, policy, occurrenceId: `warn-${policy}` }))
      .toMatchObject({ status: "ok" });
    expect(texts).toHaveLength(1);
    expect(texts[0]!.includes("Delivery may repeat after an unconfirmed attempt.")).toBe(warns);
  });

  it.each([
    // As the engine's own reconcile does before it delivers: the unconfirmed input ends the occurrence, with no row.
    ["an uncertain earlier attempt's receipt is kept as it is, and no row is written", "indeterminate", "indeterminate", seat,
      { status: "failed", occurrenceComplete: true, inputPhase: "attempted" }, 0],
    ["an owed receipt from a no-input attempt at another seat is delivered at the queue-only seat", "failed", "delivered", "queue-only-successor@test",
      { status: "ok", code: "queued_as_row" }, 1],
    // The #4420 follow-up: a receipt that already shows the occurrence delivered as typed input is its delivery.
    ["a receipt already delivered as typed input is the delivery, and no row is written", "delivered", "delivered", seat,
      { status: "ok", reconciled: true }, 0],
  ] as const)("when an artifact wake is written at a queue-only seat, %s", async (_case, before, after, destination, outcome, writes) => {
    const f = boot(database(), async () => delivered);
    const id = "watchdog-occurrence-typed-then-queued", successor = "queue-only-successor@test";
    f.outbox.record({ outboxId: id, senderSession: "watchdog@system", destinationSession: seat, body: "artifact ready", auditPointer: "typed-then-queued" });
    f.db.prepare("UPDATE outbox_entries SET delivery_state = ? WHERE outbox_id = ?").run(before, id);
    let written = 0;
    const deliver = withWatchdogReceipts(async () => {
      written++;
      return { status: "ok" as const, code: "queued_as_row" as const, queuedQitemId: "qitem-watchdog-x", targetSession: successor };
    }, { outbox: f.outbox, isQueueOnlySeat: () => true });
    const source: WatchdogDeliverySource = { jobId: "typed-then-queued", policy: "edge-artifact-required", occurrenceId: "typed-then-queued" };
    expect(await deliver({ targetSession: successor, message: "artifact ready" }, source)).toMatchObject(outcome);
    expect(written).toBe(writes);
    expect(f.outbox.getById(id)).toMatchObject({ deliveryState: after, destinationSession: destination });
  });

  // The #4420 follow-up: a queue write that fails before input at a queue-only seat writes no delivered receipt; the
  // occurrence stays owed.
  it("a failed artifact queue write at a queue-only seat records no receipt and leaves the occurrence owed", async () => {
    const f = boot(database(), async () => delivered);
    const deliver = withWatchdogReceipts(async () => ({ status: "failed" as const, sent: false, inputPhase: "not_reached" as const,
      error: "row not written" }), { outbox: f.outbox, isQueueOnlySeat: () => true });
    const source: WatchdogDeliverySource = { jobId: "queued-write-failed", policy: "artifact-pool-ready", occurrenceId: "queued-write-failed" };

    expect(await deliver({ targetSession: seat, message: "artifact ready" }, source))
      .toMatchObject({ status: "failed", inputPhase: "not_reached", targetSession: seat });
    expect(f.outbox.getById("watchdog-occurrence-queued-write-failed")).toBeFalsy();
    expect(deliver.reconcile?.(source)).toBeNull();
  });

  it.each([
    ["changed", { recipientChanged: true }], ["stopped resolving", { recipientUnresolved: true }],
  ] as const)("a queue-only artifact send whose recipient %s only after input started is not deferred: the attempt is the seat's", async (_how, flag) => {
    const f = boot(database(), async () => delivered);
    const deliver = withWatchdogReceipts(async () => ({ status: "failed" as const, sent: true, inputPhase: "attempted" as const, error: "late", ...flag }),
      { outbox: f.outbox, isQueueOnlySeat: () => true });
    const outcome = await deliver({ targetSession: seat, message: "artifact ready" },
      { jobId: "late-change", policy: "artifact-pool-ready", occurrenceId: "late-change" });
    expect(outcome).toMatchObject({ status: "failed", inputPhase: "attempted" });
    expect(outcome.deferred).toBeUndefined();
  });

  // The #4420 follow-up: a caller that passes its own refresh (the receipts, after a claim) chose the attempt's
  // recipient. A different recipient at the first refresh is a move: nothing is typed. Without that refresh, the attempt
  // starts at the current recipient, as before.
  it.each([
    { name: "with the caller's refresh, a different recipient is a move and nothing is typed", own: true, sent: [] as string[],
      outcome: { status: "failed", recipientChanged: true, sent: false, inputPhase: "not_reached", targetSession: seat } },
    { name: "without it, the attempt starts at the current recipient", own: false, sent: ["moved@test"],
      outcome: { status: "ok", targetSession: "moved@test" } },
  ])("the first recipient refresh: $name", async ({ own, sent, outcome }) => {
    const typed: string[] = [];
    const deliver = makeWatchdogDeliver({ sessionTransport: { send: async (session: string) => { typed.push(session); return delivered; } } } as never);
    const source: WatchdogDeliverySource = { jobId: "first-refresh", policy: "periodic-reminder", occurrenceId: "first-refresh" };
    Object.defineProperty(source, "resolveTarget", { value: () => "moved@test", enumerable: false });

    const result = await deliver({ targetSession: seat, message: "check CI", ...(own ? { refreshTarget: () => "moved@test" } : {}) }, source);

    expect(result).toMatchObject(outcome);
    expect(typed).toEqual(sent);
  });

  it("defers a queue-only artifact send that a draining seat stops before any input, with no row written", async () => {
    const f = boot(database(), async () => delivered);
    const rows: string[] = [];
    const deliver = makeWatchdogDeliver({ sessionTransport: { send: async () => delivered }, outbox: f.outbox, now: () => new Date(),
      isQueueOnlySeat: () => true, createQueueRow: async ({ qitemId }: { qitemId: string }) => { rows.push(qitemId); return { qitemId, state: "pending" }; } } as never);
    // The recipient resolves for the receipt's first check, then the seat starts draining.
    const targets: Array<string | null> = [seat];
    const source: WatchdogDeliverySource = { jobId: "queued-drain", policy: "artifact-pool-ready", occurrenceId: "queued-drain" };
    Object.defineProperty(source, "resolveTarget", { value: () => targets.length ? targets.shift()! : null, enumerable: false });
    expect(await deliver({ targetSession: seat, message: "artifact ready" }, source))
      .toMatchObject({ status: "failed", deferred: true, recipientUnresolved: true, inputPhase: "not_reached" });
    expect(rows).toEqual([]);
    expect(f.outbox.getById("watchdog-occurrence-queued-drain")).toBeFalsy();
  });

  it("releases a claimed receipt back to pending if the dispatch target disappears before transport", async () => {
    const targets: Array<string | null> = [seat, null, seat, seat, seat];
    const send = vi.fn(async () => ({ status: "ok" as const }));
    const f = boot(database(), async () => delivered);
    const source: WatchdogDeliverySource = { jobId: "target-disappears", policy: "edge-artifact-required", occurrenceId: "target-disappears" };
    Object.defineProperty(source, "resolveTarget", { value: () => targets.length > 0 ? targets.shift()! : seat, enumerable: false });
    const deliver = withWatchdogReceipts(send, { outbox: f.outbox });
    const request = { targetSession: seat, message: "artifact ready" };
    const first = await deliver(request, source);
    expect(first).toMatchObject({ status: "failed", sent: false, inputPhase: "not_reached" });
    const id = "watchdog-occurrence-target-disappears";
    expect(f.outbox.getById(id)).toMatchObject({ deliveryState: "pending" });
    const retry = await deliver(request, source);
    expect(retry).toMatchObject({ status: "ok" });
    expect(send).toHaveBeenCalledOnce();
    expect(f.outbox.getById(id)).toMatchObject({ deliveryState: "delivered" });
  });

  it("records an artifact-policy send intent and reconciles acceptance after restart without replay", async () => {
    const send = vi.fn(async () => delivered);
    const artifactPolicy = { name: "artifact-pool-ready", async evaluate(job: { target: { session: string } }) {
      return { action: "send" as const, target: job.target, message: "artifact ready", conditionReceipt: "manifest:one" };
    } };
    const first = boot(database(), send, false, [artifactPolicy]);
    const job = first.jobs.register({ policy: "artifact-pool-ready", specYaml: `target: { session: ${seat} }\nmessage: artifact\n`,
      targetSession: seat, intervalSeconds: 3600, registeredBySession: "owner@test" });
    later(3600);
    vi.spyOn(first.history, "record").mockImplementationOnce(() => { throw new Error("crash after transport acceptance"); });
    await first.scheduler.runTickNow();
    expect(first.errors).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(first.jobs.getByIdOrThrow(job.jobId).lastFireAt).toBeNull();
    expect(occurrence(first, job.jobId).deliveryState).toBe("delivered");
    const saved = first.db.serialize(); first.db.close();

    const resumed = boot(database(saved), send, false, [artifactPolicy]);
    await resumed.scheduler.runTickNow();
    expect(send).toHaveBeenCalledTimes(1);
    expect(resumed.jobs.getByIdOrThrow(job.jobId).lastFireAt).not.toBeNull();
    expect(resumed.history.listForJob(job.jobId)[0]?.skipReason).toBe("delivery_receipt_reconciled");
  });

  it("recovers a real artifact-pool policy receipt after transport acceptance without scanning into a duplicate send", async () => {
    const directory = mkdtempSync(join(tmpdir(), "rig-artifact-recovery-"));
    try {
      writeFileSync(join(directory, "ready.md"), "---\nstatus: ready\nentry: recovery probe\n---\nEvidence is ready.\n");
      const send = vi.fn(async () => delivered);
      const first = boot(database(), send);
      const job = first.jobs.register({ policy: "artifact-pool-ready", specYaml:
        `policy: artifact-pool-ready\ntarget:\n  session: ${seat}\ninterval_seconds: 3600\nmessage: artifact ready\ncontext:\n  pools:\n    - path: ${directory}\n      include_statuses: [ready]\n`,
        targetSession: seat, intervalSeconds: 3600, registeredBySession: "owner@test" });
      later(3600);
      vi.spyOn(first.history, "record").mockImplementationOnce(() => { throw new Error("history interrupted after acceptance"); });
      await first.scheduler.runTickNow();
      expect(first.errors).toHaveLength(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(first.jobs.getByIdOrThrow(job.jobId).lastFireAt).toBeNull();
      const occurrenceId = createHash("sha256").update(JSON.stringify([job.jobId, null, "conditional-cycle"])).digest("hex");
      expect(first.outbox.getById(`watchdog-occurrence-${occurrenceId}`)?.deliveryState).toBe("delivered");
      const saved = first.db.serialize(); first.db.close();

      const resumed = boot(database(saved), send);
      await resumed.scheduler.runTickNow();
      expect(send).toHaveBeenCalledTimes(1);
      expect(resumed.jobs.getByIdOrThrow(job.jobId).lastFireAt).not.toBeNull();
      expect(resumed.history.listForJob(job.jobId)[0]?.skipReason).toBe("delivery_receipt_reconciled");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("names an artifact wake's row at a queue-only seat with main's message-based occurrence id, and records the row as its delivered receipt", async () => {
    const directory = mkdtempSync(join(tmpdir(), "rig-artifact-queue-only-"));
    try {
      writeFileSync(join(directory, "ready.md"), "---\nstatus: ready\nentry: queue-only probe\n---\nEvidence is ready.\n");
      const send = vi.fn(async () => delivered);
      const rows: string[] = [];
      const f = boot(database(), send, false, [], { isQueueOnlySeat: (session: string) => session === seat,
        createQueueRow: async ({ qitemId }: { qitemId: string }) => { rows.push(qitemId); return { qitemId, state: "pending" }; } });
      const job = f.jobs.register({ policy: "artifact-pool-ready", specYaml:
        `policy: artifact-pool-ready\ntarget:\n  session: ${seat}\ninterval_seconds: 3600\nmessage: artifact ready\ncontext:\n  pools:\n    - path: ${directory}\n      include_statuses: [ready]\n`,
        targetSession: seat, intervalSeconds: 3600, registeredBySession: "owner@test" });
      later(3600);
      await f.scheduler.runTickNow();

      expect(send).not.toHaveBeenCalled();
      const message = f.history.listForJob(job.jobId)[0]?.deliveryMessage;
      expect(message).toBeTruthy();
      // Main's id for this wake: the job, the generation and the rendered message (no earlier fire to append).
      const mainId = createHash("sha256").update(JSON.stringify([job.jobId, null, message])).digest("hex");
      expect(rows).toEqual([`qitem-watchdog-${mainId}`]);
      expect(f.outbox.listForSender("watchdog@system").filter(e => e.auditPointer === job.jobId)
        .map(e => [e.destinationSession, e.deliveryState])).toEqual([[seat, "delivered"]]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["a cold row", {}, "queued_as_row"],
    ["a note on its earlier open row", { noteQueuedRow: () => "qitem-earlier-row" }, "noted_on_queued_row"],
  ] as const)("an artifact wake written at a queue-only seat as %s, whose history then failed, is reconciled after a move to a typed seat, never typed", async (_written, writer, code) => {
    const artifactPolicy = { name: "artifact-pool-ready", async evaluate(job: { target: { session: string } }) {
      return { action: "send" as const, target: job.target, message: "artifact ready", conditionReceipt: "manifest:one" };
    } };
    const typed = "typed-successor@test", rows: string[] = [];
    const send = vi.fn(async (session: string) => ({ ...delivered, sessionName: session }));
    const f = boot(database(), send, false, [artifactPolicy], { isQueueOnlySeat: (session: string) => session === seat,
      createQueueRow: async ({ qitemId }: { qitemId: string }) => { rows.push(qitemId); return { qitemId, state: "pending" }; }, ...writer });
    const job = f.jobs.register({ policy: "artifact-pool-ready", specYaml: `target: { session: ${seat} }\nmessage: artifact\n`,
      targetSession: seat, intervalSeconds: 3600, registeredBySession: "owner@test" });
    later(3600);
    vi.spyOn(f.history, "record").mockImplementationOnce(() => { throw new Error("history interrupted after the queue write"); });
    await f.scheduler.runTickNow();
    expect(f.errors).toHaveLength(1);
    expect(rows).toHaveLength(code === "queued_as_row" ? 1 : 0);
    expect(f.jobs.getByIdOrThrow(job.jobId).lastFireAt).toBeNull();

    const current = f.jobs.getByIdOrThrow(job.jobId);
    expect(f.jobs.retargetForMove({ jobId: job.jobId, expectedTargetSession: seat,
      expectedSpecHash: createHash("sha256").update(current.specYaml).digest("hex"), destinationSession: typed })).toBe(true);
    later(1);
    await f.scheduler.runTickNow();

    expect(send).not.toHaveBeenCalled();
    expect(f.history.listForJob(job.jobId)[0]).toMatchObject({ skipReason: "delivery_receipt_reconciled", deliveryStatus: code });
    expect(f.jobs.getByIdOrThrow(job.jobId)).toMatchObject({ state: "active", lastFireAt: new Date().toISOString() });
    later(3600);
    await f.scheduler.runTickNow();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["row", "note", "parked note"] as const)("commits an artifact %s and receipt together before the writer returns, then moves without typing", async kind => {
    const artifactPolicy = { name: "artifact-pool-ready", async evaluate(job: { target: { session: string } }) {
      return { action: "send" as const, target: job.target, message: "artifact ready", conditionReceipt: "manifest:atomic" };
    } };
    const db = database(), queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const writers = watchdogQueueWriters(queue);
    let snapshot: Buffer | undefined;
    const send = vi.fn(async () => delivered);
    const f = boot(db, send, false, [artifactPolicy], { isQueueOnlySeat: () => true, ...writers,
      resolveParkedRows: ({ jobId, targetSession }: { jobId: string; targetSession: string }) => queue.parkedRowsOwnedBy(jobId, targetSession),
      noteParkedRows: (input: Parameters<typeof writers.noteParkedRows>[0]) => {
        const noted = writers.noteParkedRows(input);
        if (noted.length) {
          snapshot = db.serialize();
          throw new Error("stop after committed parked note, before returning to receipt wrapper");
        }
        return noted;
      },
      createQueueRow: async (input: Parameters<typeof writers.createQueueRow>[0]) => {
        await writers.createQueueRow(input);
        snapshot = db.serialize();
        throw new Error("stop after committed row, before returning to receipt wrapper");
      },
      noteQueuedRow: (input: Parameters<typeof writers.noteQueuedRow>[0]) => {
        const noted = writers.noteQueuedRow(input);
        if (noted) {
          snapshot = db.serialize();
          throw new Error("stop after committed note, before returning to receipt wrapper");
        }
        return noted;
      },
    });
    const job = f.jobs.register({ policy: "artifact-pool-ready", specYaml: `target: { session: ${seat} }\nmessage: artifact\n`,
      targetSession: seat, intervalSeconds: 3600, registeredBySession: "owner@test" });
    queue.attachWatchdogJobsRepository(f.jobs);
    if (kind === "parked note") {
      const row = await queue.create({ sourceSession: "owner@test", destinationSession: seat, body: "parked work", nudge: false });
      queue.update({ qitemId: row.qitemId, actorSession: seat, state: "blocked", blockedOn: "external:artifact",
        transitionNote: "continue when ready", wakeWatchdogId: job.jobId });
    }
    if (kind === "note") await queue.create({ qitemId: "qitem-prior-artifact", sourceSession: "watchdog@system",
      destinationSession: seat, body: "earlier occurrence", tags: ["queue-only", `watchdog-job:${job.jobId}`], nudge: false });
    later(3600); await f.scheduler.runTickNow();
    expect(snapshot).toBeDefined();
    const resumed = boot(database(snapshot), send, false, [artifactPolicy]);
    const current = resumed.jobs.getByIdOrThrow(job.jobId);
    expect(resumed.jobs.retargetForMove({ jobId: job.jobId, expectedTargetSession: seat,
      expectedSpecHash: createHash("sha256").update(current.specYaml).digest("hex"), destinationSession: "typed@test" })).toBe(true);
    later(1); await resumed.scheduler.runTickNow();
    expect(send).not.toHaveBeenCalled();
    expect(occurrence(resumed, job.jobId)).toMatchObject({ destinationSession: seat, deliveryState: "delivered" });
    expect(resumed.history.listForJob(job.jobId)[0]?.skipReason).toBe("delivery_receipt_reconciled");
  });

  it("rolls back a new artifact queue row when its receipt cannot be written", async () => {
    const db = database(), queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const outbox = new OutboxHandler(db), send = vi.fn(async () => delivered);
    const deliver = makeWatchdogDeliver({ outbox, sessionTransport: { send }, isQueueOnlySeat: () => true,
      ...watchdogQueueWriters(queue) });
    vi.spyOn(outbox, "record").mockImplementationOnce(() => { throw new Error("receipt write failed"); });
    await Promise.resolve(deliver({ targetSession: seat, message: "artifact ready" },
      { policy: "artifact-pool-ready", jobId: "artifact-job", occurrenceId: "atomic-write" })).catch(() => {});
    expect(db.prepare("SELECT count(*) AS count FROM queue_items").get()).toEqual({ count: 0 });
    expect(outbox.listForSender("watchdog@system")).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    const retried = await deliver({ targetSession: seat, message: "artifact ready" },
      { policy: "artifact-pool-ready", jobId: "artifact-job", occurrenceId: "atomic-write" });
    expect(retried.status).toBe("ok");
    expect(db.prepare("SELECT count(*) AS count FROM queue_items").get()).toEqual({ count: 1 });
  });

  it("ends an artifact send intent with no result as indeterminate and never replays it", async () => {
    const db = database();
    const outbox = new OutboxHandler(db);
    const source: WatchdogDeliverySource = { jobId: "edge-job", policy: "edge-artifact-required", occurrenceId: "edge-occurrence" };
    const request = { targetSession: seat, message: "edge ready" };
    const inFlight = withWatchdogReceipts(() => new Promise<DeliveryOutcome>(() => {}), { outbox });
    void inFlight(request, source);
    const id = "watchdog-occurrence-edge-occurrence";
    expect(outbox.getById(id)?.deliveryState).toBe("sending");

    const retrySend = vi.fn(async () => ({ status: "ok" as const }));
    const resumed = withWatchdogReceipts(retrySend, { outbox });
    const reconciled = resumed.reconcile?.(source);
    expect(reconciled).toMatchObject({ status: "failed", occurrenceComplete: true, inputPhase: "attempted", targetSession: seat });
    await resumed(request, source);
    expect(retrySend).not.toHaveBeenCalled();
    expect(outbox.getById(id)?.deliveryState).toBe("sending");

    const pendingSource: WatchdogDeliverySource = { jobId: "artifact-pending-job", policy: "artifact-pool-ready", occurrenceId: "artifact-pending-occurrence" };
    const pendingId = "watchdog-occurrence-artifact-pending-occurrence";
    outbox.record({ outboxId: pendingId, senderSession: "watchdog@system", destinationSession: seat, body: "artifact ready", auditPointer: pendingSource.jobId });
    expect(resumed.reconcile?.(pendingSource)).toMatchObject({ status: "failed", occurrenceComplete: true, targetSession: seat });
    await resumed({ targetSession: seat, message: "artifact ready" }, pendingSource);
    expect(retrySend).not.toHaveBeenCalled();
    expect(outbox.getById(pendingId)?.deliveryState).toBe("indeterminate");
  });

  it("does not send a changed artifact message as a new occurrence while an earlier send is unresolved", async () => {
    const artifactPolicy = (message: string) => ({ name: "artifact-pool-ready", async evaluate(job: { target: { session: string } }) {
      return { action: "send" as const, target: job.target, message };
    } });
    const firstSend = vi.fn(async (_session: string, _body: string) => new Promise<SendResult>(() => {}));
    const first = boot(database(), firstSend, false, [artifactPolicy("artifact revision one")]);
    const job = first.jobs.register({ policy: "artifact-pool-ready", specYaml: `target: { session: ${seat} }\ncontext: { pools: [{ path: /tmp/artifacts }] }\n`,
      targetSession: seat, intervalSeconds: 3600, registeredBySession: "owner@test" });
    later(3600);
    void first.scheduler.runTickNow();
    for (let i = 0; i < 100 && firstSend.mock.calls.length === 0; i++) await new Promise<void>(resolve => setImmediate(resolve));
    expect(firstSend).toHaveBeenCalledTimes(1);
    const oldIntent = first.outbox.listForSender("watchdog@system").find(entry => entry.auditPointer === job.jobId)!;
    expect(oldIntent.deliveryState).toBe("sending");
    const saved = first.db.serialize();

    const secondSend = vi.fn(async () => delivered);
    const resumed = boot(database(saved), secondSend, false, [artifactPolicy("artifact revision two")]);
    await resumed.scheduler.runTickNow();

    expect(secondSend).not.toHaveBeenCalled();
    expect(resumed.outbox.getById(oldIntent.outboxId)?.deliveryState).toBe("sending");
    expect(resumed.outbox.listForSender("watchdog@system").filter(entry => entry.auditPointer === job.jobId)).toHaveLength(1);
  });

  it("keeps deliberate input retention in its existing custody", async () => {
    const send = vi.fn(async () => ({ ok: true, sessionName: seat, outcome: "retained" as const,
      sent: false, outboxIds: ["held-original"] }));
    const f = boot(database(), send), job = arm(f); await f.scheduler.runTickNow();
    expect(f.jobs.getByIdOrThrow(job.jobId).lastFireAt).not.toBeNull();
    expect(occurrence(f, job.jobId).deliveryState).toBe("retained");
    expect(f.history.listForJob(job.jobId)[0]?.evaluationNotes?.outboxIds).toContain("held-original");
    later(300); await f.scheduler.runTickNow(); expect(send).toHaveBeenCalledTimes(1);
  });
});
