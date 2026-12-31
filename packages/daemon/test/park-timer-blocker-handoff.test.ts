// A row parked on a blocker with a reminder (`rig queue block <row> --on <blocker> --wake-after 3h`) keeps that reminder when the
// blocker is handed off and the wait follows the work to its successor: the same timer, due at its original time, still the row's
// backstop. A queue-wait timer (--wake-after with --wake-max) is retargeted as before, and a hand-back to the waiting owner still
// releases at once. Real SQLite (all migrations), the real queue and watchdog repositories.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { readWaitingView } from "../src/domain/queue-waiting.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("a parked row's reminder when its blocker is handed off", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let jobs: WatchdogJobsRepository;
  beforeEach(() => {
    db = createAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    jobs = new WatchdogJobsRepository(db);
    repo.attachWatchdogJobsRepository(jobs);
  });
  afterEach(() => db.close());

  const create = async (destination: string, body: string) =>
    (await repo.create({ sourceSession: "a@r", destinationSession: destination, body, nudge: false } as never)).qitemId;
  /** A row owned by w@r, claimed and parked on the blocker with the given wake. */
  const parked = async (blocker: string, wake: Record<string, unknown>) => {
    const row = await create("w@r", "the waiting work");
    repo.claim({ qitemId: row, destinationSession: "w@r" });
    repo.update({ qitemId: row, actorSession: "w@r", state: "blocked", blockedOn: blocker, ...wake } as never);
    return row;
  };
  const wakeOf = (row: string) => db.prepare(`SELECT wake_kind AS kind, wake_ref AS ref FROM queue_transition_wakes
    WHERE qitem_id = ? AND phase = 'armed' ORDER BY transition_id DESC LIMIT 1`).get(row) as { kind: string; ref: string };

  it("a plain --wake-after reminder survives the blocker's handoff: the same timer, due when it was, still the row's backstop", async () => {
    const blocker = await create("c@r", "the blocker");
    const row = await parked(blocker, { wakeAfterSeconds: 3 * 3600 });
    const timer = wakeOf(row);
    expect(timer.kind).toBe("timer");
    const dueBefore = readWaitingView(db, row)?.nextBackstop;
    expect(dueBefore?.mechanism).toBe(`watchdog:${timer.ref}`);

    const { created } = await repo.handoff({ qitemId: blocker, fromSession: "c@r", toSession: "d@r", nudge: false } as never);

    expect(repo.getById(row)).toMatchObject({ state: "blocked", blockedOn: created.qitemId });
    expect(repo.listTransitions(row).at(-1)?.transitionNote).toBe(`blocker custody moved from ${blocker} to ${created.qitemId}`);
    expect(jobs.getById(timer.ref)?.state).toBe("active");
    expect(wakeOf(row)).toEqual({ kind: "timer", ref: timer.ref });
    const after = readWaitingView(db, row)?.nextBackstop;
    expect(after?.mechanism).toBe(`watchdog:${timer.ref}`);
    expect(after?.dueAt).toBe(dueBefore?.dueAt);
    // The successor still releases the row when it finishes, as today.
    repo.claim({ qitemId: created.qitemId, destinationSession: "d@r" });
    repo.update({ qitemId: created.qitemId, actorSession: "d@r", state: "done", closureReason: "no-follow-on", resolution: "done" } as never);
    expect(repo.getById(row)?.state).toBe("pending");
    expect(jobs.getById(timer.ref)?.state).not.toBe("active");
  });

  it("a queue-wait timer (--wake-after with --wake-max) is still retargeted to the successor, as before", async () => {
    const blocker = await create("c@r", "the blocker");
    const row = await parked(blocker, { wakeAfterSeconds: 600, wakeMaxSeconds: 3600 });
    const timer = wakeOf(row);
    const { created } = await repo.handoff({ qitemId: blocker, fromSession: "c@r", toSession: "d@r", nudge: false } as never);
    expect(wakeOf(row)).toEqual({ kind: "timer", ref: timer.ref });
    expect(JSON.parse(jobs.getById(timer.ref)!.specYaml).context.queue_wait.blocker).toBe(created.qitemId);
  });

  it("a reminder that already ended isn't brought back: the wait follows the blocker, as today", async () => {
    const blocker = await create("c@r", "the blocker");
    const row = await parked(blocker, { wakeAfterSeconds: 3 * 3600 });
    jobs.markTerminal(wakeOf(row).ref, "park_timer_fired_once");
    const { created } = await repo.handoff({ qitemId: blocker, fromSession: "c@r", toSession: "d@r", nudge: false } as never);
    expect(wakeOf(row)).toEqual({ kind: "blocker", ref: created.qitemId });
  });

  it("a hand-back to the waiting owner still releases the row at once, and its reminder ends with the park", async () => {
    const blocker = await create("c@r", "the blocker");
    const row = await parked(blocker, { wakeAfterSeconds: 3 * 3600 });
    const timer = wakeOf(row);
    await repo.handoff({ qitemId: blocker, fromSession: "c@r", toSession: "w@r", nudge: false } as never);
    expect(repo.getById(row)?.state).toBe("pending");
    expect(jobs.getById(timer.ref)?.state).not.toBe("active");
  });
});
