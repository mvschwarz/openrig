import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { makeParkedOwnerConsumerPolicy, makeRigAnchor, PARKED_OWNER_POLICY_NAME, FAILED_PREFIX, NUDGE_FAIL_PREFIX } from "../src/domain/policies/parked-owner-consumer.js";
import type { PolicyJob } from "../src/domain/policies/types.js";
import { queueRecoveryOwnsWake, readWakeLadderBackstop, PROMPT_ALERT_TAG } from "../src/domain/queue-wake-ladder.js";
import * as ladder from "../src/domain/queue-wake-ladder.js";
import { findQueueRecovery, recoveryTag } from "../src/domain/queue-recovery.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const seat = "builder@fixture";
const epoch = Date.parse("2026-11-22T02:37:00.000Z");
const at = (seconds: number) => new Date(epoch + seconds * 1000);

describe("closed recovery wake custody", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(0));
    vi.stubEnv("OPENRIG_WAKE_SUSPEND", "");
    vi.stubEnv("OPENRIG_QUEUE_STUCK_SWEEP_INTERVAL_SECONDS", "300");
    db = cloneAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
  });
  afterEach(() => { db.close(); vi.useRealTimers(); vi.unstubAllEnvs(); });

  // The consumer's row reads, wired as the daemon wires them: the batched custody read, and the owner reads this build has.
  function ladderRows() {
    const exported = ladder as unknown as Record<string, unknown>;
    const getRow = (x: string) => repo.getById(x, { waiting: false });
    type Owners = (d: Database.Database, ids: string[], get: typeof getRow) => ReadonlyMap<string, "recovery" | "ladder">;
    return {
      recoveryOwnsWake: (x: string) => queueRecoveryOwnsWake(db, getRow(x)),
      recoveryOwnedAmong: (ids: string[]) => ladder.queueRecoveryOwnedAmong(db, ids, getRow),
      ...(exported.hasWakeRecovery ? { hasWakeRecovery: (x: string) => (exported.hasWakeRecovery as (d: Database.Database, id: string) => boolean)(db, x) } : {}),
      ...(exported.queueRecoveryOwnersAmong ? { recoveryOwnersAmong: (ids: string[]) => (exported.queueRecoveryOwnersAmong as Owners)(db, ids, getRow) } : {}),
    };
  }

  function consumerFor(ids: string[]) {
    const items = ids.map((qitemId) => ({ qitemId, state: repo.getById(qitemId)!.state, summary: "build it" }));
    return makeParkedOwnerConsumerPolicy({
      diagnoseRig: () => ({ seats: [{ sessionName: seat, parked: true,
        activity: { value: "idle-at-prompt", needsInput: { count: 0, reason: null }, since: at(0).toISOString() },
        obligations: { items, held: [] },
      }] }),
      history: { listForJob: () => [], countForJob: () => 0 },
      occupantGeneration: () => "fixture-generation",
      rows: { listTransitions: x => repo.listTransitions(x), appendNote: () => ({ ok: true }),
        recordNudgeResult: (x, result) => repo.recordNudgeAttempt(x, result), listOpenIds: () => ids, ...ladderRows() },
    });
  }
  const consumerJob = { jobId: "fixture-job", policy: PARKED_OWNER_POLICY_NAME, target: { session: makeRigAnchor("fixture") }, context: {} } as PolicyJob;

  // A handed-off row whose wake reached input without confirmation, not picked up: the ladder owns its next wake, with no
  // recovery row and no failure.
  async function unconfirmedHandoff() {
    const row = await repo.create({ sourceSession: "lead@fixture", destinationSession: seat, body: "build it", nudge: false });
    db.prepare("UPDATE queue_items SET handed_off_from = 'lead@fixture', last_nudge_result = 'delivered-ack-pending' WHERE qitem_id = ?").run(row.qitemId);
    return row.qitemId;
  }

  async function fixture({ closed = true, prompt = false, failedReminder = false, recovery: withRecovery = true } = {}) {
    const task = await repo.create({ sourceSession: "lead@fixture", destinationSession: seat, body: "build it", nudge: false });
    repo.claim({ qitemId: task.qitemId, destinationSession: seat });
    if (failedReminder) {
      vi.setSystemTime(at(300));
      await repo.update({ qitemId: task.qitemId, actorSession: "watchdog@system",
        transitionNote: `${FAILED_PREFIX} fixture-reminder; transport unavailable` });
      repo.recordNudgeAttempt(task.qitemId, `${NUDGE_FAIL_PREFIX} — transport unavailable`);
    }
    vi.setSystemTime(at(360));
    const recovery = withRecovery ? await repo.create({ sourceSession: "lead@fixture", destinationSession: "lead@fixture", body: "stalled after claim",
      tags: [prompt ? PROMPT_ALERT_TAG : "stuck-sweep-finding", `stuck-sweep:stalled-after-claim:${task.qitemId}`, recoveryTag(task.qitemId)], nudge: false })
      : null as never;
    if (withRecovery && closed) await repo.update({ qitemId: recovery.qitemId, actorSession: "lead@fixture", state: "done", closureReason: "no-follow-on",
      transitionNote: prompt ? "prompt escalation retired: the seat's prompt read clear; not a delivery receipt" : "healthy wait" });
    const policy = makeParkedOwnerConsumerPolicy({
      diagnoseRig: () => ({ seats: [{ sessionName: seat, parked: true,
        activity: { value: "idle-at-prompt", needsInput: { count: 0, reason: null }, since: at(0).toISOString() },
        obligations: { items: [{ qitemId: task.qitemId, state: repo.getById(task.qitemId)!.state, summary: "build it" }], held: [] },
      }] }),
      history: { listForJob: () => [], countForJob: () => 0 },
      occupantGeneration: () => "fixture-generation",
      rows: {
        listTransitions: x => repo.listTransitions(x), appendNote: () => ({ ok: true }),
        recordNudgeResult: (x, result) => repo.recordNudgeAttempt(x, result), listOpenIds: () => [task.qitemId],
        ...ladderRows(),
      },
    });
    const job = { jobId: "fixture-job", policy: PARKED_OWNER_POLICY_NAME, target: { session: makeRigAnchor("fixture") }, context: {} } as PolicyJob;
    return { task, recovery, evaluate: () => policy.evaluate(job) };
  }

  it("releases a closed finding to the idle owner's reminder after one sweep interval", async () => {
    const f = await fixture();
    vi.setSystemTime(at(659));
    expect(queueRecoveryOwnsWake(db, repo.getById(f.task.qitemId))).toBe(true);
    expect((await f.evaluate()).action).toBe("skip");
    vi.setSystemTime(at(660));
    expect(queueRecoveryOwnsWake(db, repo.getById(f.task.qitemId))).toBe(false);
    expect((await f.evaluate()).action).toBe("send");
    // Consumer custody expires; the ladder still honors the settled diagnostic episode.
    expect(findQueueRecovery(db, f.task.qitemId)).toMatchObject({ qitemId: f.recovery.qitemId, state: "done" });
    expect(readWakeLadderBackstop(db, f.task.qitemId)?.mechanism).toBe("queue-recovery:resolved");
    expect(repo.list({ tag: recoveryTag(f.task.qitemId) })).toHaveLength(1);
  });

  it("releases a closed recovery despite an owner reminder failing before closure", async () => {
    const f = await fixture({ failedReminder: true });
    expect(repo.getById(f.task.qitemId)?.lastNudgeResult).toContain(NUDGE_FAIL_PREFIX);
    vi.setSystemTime(at(659));
    expect((await f.evaluate()).action).toBe("skip");
    vi.setSystemTime(at(660));
    expect(queueRecoveryOwnsWake(db, repo.getById(f.task.qitemId))).toBe(false);
    expect((await f.evaluate()).action).toBe("send");
    expect(readWakeLadderBackstop(db, f.task.qitemId)?.mechanism).toBe("queue-recovery:resolved");
    expect(findQueueRecovery(db, f.task.qitemId)).toMatchObject({ qitemId: f.recovery.qitemId, state: "done" });
  });

  // A failed owner wake with no recovery row is still the ladder's (no second wake), and the skip says the ladder owns it,
  // not that a recovery does: none exists.
  it("a failed owner wake with no recovery row is skipped as the wake ladder's, never as a recovery's", async () => {
    const f = await fixture({ failedReminder: true, recovery: false });
    expect(queueRecoveryOwnsWake(db, repo.getById(f.task.qitemId))).toBe(true);
    const result = await f.evaluate();
    expect(result.action).toBe("skip");
    expect(JSON.stringify(result)).toContain("wake-ladder-owns-wake");
    expect(JSON.stringify(result)).not.toContain("recovery-already-owns-wake");
  });

  // An unconfirmed handoff wake nobody picked up is the ladder's too, and nothing failed: the skip doesn't say failed, nor
  // that the stuck sweep has it.
  it("an unconfirmed handoff wake with no recovery is skipped as the wake ladder's, not as a failure", async () => {
    const id = await unconfirmedHandoff();
    vi.setSystemTime(at(659));
    expect(queueRecoveryOwnsWake(db, repo.getById(id))).toBe(true);
    const result = await consumerFor([id]).evaluate(consumerJob);
    expect(result.action).toBe("skip");
    expect(JSON.stringify(result)).toContain("wake-ladder-owns-wake");
    expect(JSON.stringify(result)).not.toMatch(/failed-wake|stuck-sweep|recovery-already-owns-wake/);
  });

  // Many owned rows and no recovery: the owners are read in the one batched pass (one recovery index), never one recovery
  // history scan per row.
  it("reads the owners of many owned rows in one pass, with no per-row recovery scan", async () => {
    const ids: string[] = [];
    for (let n = 0; n < 8; n++) ids.push(await unconfirmedHandoff());
    vi.setSystemTime(at(659));
    const consumer = consumerFor(ids);
    const prepare = db.prepare.bind(db);
    const sql: string[] = [];
    vi.spyOn(db, "prepare").mockImplementation(((text: string) => { sql.push(text); return prepare(text); }) as never);
    const result = await consumer.evaluate(consumerJob);
    vi.mocked(db.prepare).mockRestore();
    expect(result.action).toBe("skip");
    expect(JSON.stringify(result)).toContain("wake-ladder-owns-wake");
    const perRowScans = sql.filter((text) => text.includes("EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)") && text.includes("FROM queue_items"));
    const indexBuilds = sql.filter((text) => text.includes("FROM queue_items q, json_each(q.tags) j"));
    expect(perRowScans).toEqual([]);
    expect(indexBuilds.length).toBeLessThanOrEqual(1);
  });

  it("an open recovery row's custody is still named as the recovery's", async () => {
    const f = await fixture({ closed: false });
    const result = await f.evaluate();
    expect(result.action).toBe("skip");
    expect(JSON.stringify(result)).toContain("recovery-already-owns-wake");
  });

  it("keeps an open finding's custody beyond the interval", async () => {
    const f = await fixture({ closed: false });
    vi.setSystemTime(at(3600));
    expect(queueRecoveryOwnsWake(db, repo.getById(f.task.qitemId))).toBe(true);
    expect((await f.evaluate()).action).toBe("skip");
  });

  it("releases a closed finding immediately when the task moves", async () => {
    const f = await fixture();
    vi.setSystemTime(at(361));
    await repo.update({ qitemId: f.task.qitemId, actorSession: seat, transitionNote: "resumed" });
    expect(findQueueRecovery(db, f.task.qitemId)).toBeNull();
    expect((await f.evaluate()).action).toBe("send");
  });

  it("keeps the producer-retired prompt exception immediate", async () => {
    const f = await fixture({ prompt: true });
    expect(queueRecoveryOwnsWake(db, repo.getById(f.task.qitemId))).toBe(false);
    expect((await f.evaluate()).action).toBe("send");
  });

  it("uses the configured sweep cadence rather than a new custody setting", async () => {
    vi.stubEnv("OPENRIG_QUEUE_STUCK_SWEEP_INTERVAL_SECONDS", "60");
    const f = await fixture();
    vi.setSystemTime(at(419));
    expect(queueRecoveryOwnsWake(db, repo.getById(f.task.qitemId))).toBe(true);
    vi.setSystemTime(at(420));
    expect((await f.evaluate()).action).toBe("send");
  });

  it.each([null, "invalid", at(1000).toISOString()])("wakes when the closure time is unusable: %s", async ts => {
    const f = await fixture({ failedReminder: true });
    if (ts === null) db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ? AND closure_reason IS NOT NULL").run(f.recovery.qitemId);
    else db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND closure_reason IS NOT NULL").run(ts, f.recovery.qitemId);
    expect((await f.evaluate()).action).toBe("send");
  });

  it("later bookkeeping does not renew a closed finding's custody", async () => {
    const f = await fixture();
    vi.setSystemTime(at(650));
    await repo.update({ qitemId: f.recovery.qitemId, actorSession: "watchdog@system", transitionNote: "bookkeeping" });
    vi.setSystemTime(at(660));
    expect((await f.evaluate()).action).toBe("send");
  });
});
