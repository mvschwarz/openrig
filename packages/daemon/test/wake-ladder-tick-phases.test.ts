// The wake-ladder tick runs every 300 s and, on a busy daemon, lined up with multi-second event-loop freezes that no
// span named. tickPhaseClock names the tick's phases in the slow-operation log, with the recorder's own threshold.

import { afterEach, describe, expect, it, vi } from "vitest";
import { runWakeLadderTick, tickPhaseClock, WAKE_LADDER_YIELD_AFTER_MS } from "../src/domain/queue-wake-ladder.js";

/** Makes the tick's first read (its escalation aggregates, before the prompt refusals) as slow as the yield threshold,
 *  synchronously, as a busy daemon's reads are. */
function slowFirstRead(db: { prepare: (sql: string) => unknown }) {
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    if (sql.startsWith("SELECT qitem_id, source_session, tags, ts_created FROM queue_items")) {
      const end = performance.now() + WAKE_LADDER_YIELD_AFTER_MS + 10;
      while (performance.now() < end) { /* synchronous work */ }
    }
    return prepare(sql);
  };
}

/** A provider read as slow as the yield threshold, synchronously, as a busy daemon's is. */
const slowProviderRead = async () => {
  const end = performance.now() + WAKE_LADDER_YIELD_AFTER_MS + 10;
  while (performance.now() < end) { /* synchronous work */ }
  return { bindings: [], signals: [] } as never;
};
import { QueueRepository } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { configureSyncSiteRecorder } from "../src/domain/sync-site-wrap.js";
import { SLOW_OPERATION_THRESHOLD_MS } from "../src/domain/slow-op-recorder.js";

describe("wake-ladder tick phase spans", () => {
  afterEach(() => configureSyncSiteRecorder(undefined));

  it("records each slow phase as the time since the previous mark, and nothing for a quick one", () => {
    const spans: Array<{ site: string; durationMs: number; outcome: string }> = [];
    configureSyncSiteRecorder({ recordSlowSync: (site, durationMs, outcome) => { spans.push({ site, durationMs, outcome }); } });
    let t = 1_000;
    const mark = tickPhaseClock(() => t);
    t += 40; mark("retire_aggregates");
    t += SLOW_OPERATION_THRESHOLD_MS + 900; mark("prompt_refusals");
    t += 10; mark("sender_notices");
    t += 2_400; mark("ladders");
    expect(spans).toEqual([
      { site: "queue.wake_ladder.tick.prompt_refusals", durationMs: SLOW_OPERATION_THRESHOLD_MS + 900, outcome: "ok" },
      { site: "queue.wake_ladder.tick.ladders", durationMs: 2_400, outcome: "ok" },
    ]);
  });

  it("restarts unrecorded when marked without a phase, so a yield isn't counted in the next phase", () => {
    const spans: string[] = [];
    configureSyncSiteRecorder({ recordSlowSync: (site, durationMs) => { spans.push(`${site} ${durationMs}`); } });
    let t = 0;
    const mark = tickPhaseClock(() => t);
    t += 5_000; mark();
    t += SLOW_OPERATION_THRESHOLD_MS + 1; mark("usage_pools");
    expect(spans).toEqual([`queue.wake_ladder.tick.usage_pools ${SLOW_OPERATION_THRESHOLD_MS + 1}`]);
  });

  it("lets other work run after a long early phase, so one tick doesn't hold the event loop for all of them", async () => {
    const run = async (slow: boolean) => {
      const db = cloneAllMigrationsTestDb();
      try {
        const queueRepo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
        const old = new Date(Date.now() - 3_600_000).toISOString();
        db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,priority,tier,body,
          handed_off_from,last_nudge_result,last_nudge_attempt) VALUES('qitem-a',?,?,'a@r','a@r','pending','routine','mode-2','x','prior@r','failed: no pane',?)`)
          .run(old, old, old);
        if (slow) slowFirstRead(db);
        const order: string[] = [];
        // Due before the tick: without a yield, the tick's synchronous phases all run before it.
        setTimeout(() => order.push("other work"), 0);
        await runWakeLadderTick({
          db, queueRepo, resolveOrchestrator: () => null, retryIntervalSeconds: 300, usageLimitJitterSeconds: 0, log: () => {},
          attemptWake: async () => { order.push("wake"); return "typed"; },
          getProviderReadModel: async () => ({ bindings: [], signals: [] }) as never,
        });
        await new Promise((resolve) => setTimeout(resolve, 5));
        return order;
      } finally { db.close(); }
    };
    expect(await run(true)).toEqual(["other work", "wake"]);
    // A quick tick runs straight through, as before.
    expect(await run(false)).toEqual(["wake", "other work"]);
  });

  it("acts on rows as they stand after the yields: a row closed, claimed or sent elsewhere meanwhile gets no stale wake", async () => {
    const run = async (interleave: boolean) => {
      const db = cloneAllMigrationsTestDb();
      try {
        const queueRepo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
        const old = new Date(Date.now() - 3_600_000).toISOString();
        const ins = db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,priority,tier,body,
          handed_off_from,last_nudge_result,last_nudge_attempt) VALUES(?,?,?,'a@r',?,'pending','routine','mode-2','x','prior@r','failed: no pane',?)`);
        for (const id of ["closed", "claimed", "moved", "kept"]) ins.run(`qitem-${id}`, old, old, `${id}@r`, old);
        slowFirstRead(db);
        if (interleave) setTimeout(() => {
          db.prepare("UPDATE queue_items SET state='done', closure_reason='no-follow-on' WHERE qitem_id='qitem-closed'").run();
          db.prepare("UPDATE queue_items SET state='in-progress', claimed_at=? WHERE qitem_id='qitem-claimed'").run(new Date().toISOString());
          db.prepare("UPDATE queue_items SET destination_session='elsewhere@r' WHERE qitem_id='qitem-moved'").run();
        }, 0);
        const wakes: string[] = [];
        await runWakeLadderTick({
          db, queueRepo, resolveOrchestrator: () => null, retryIntervalSeconds: 300, usageLimitJitterSeconds: 0, log: () => {},
          attemptWake: async (qitemId, target) => { wakes.push(`${qitemId}->${target}`); return "typed"; },
          getProviderReadModel: async () => ({ bindings: [], signals: [] }) as never,
        });
        return wakes.sort();
      } finally { db.close(); }
    };
    expect(await run(false)).toEqual(["qitem-claimed->claimed@r", "qitem-closed->closed@r", "qitem-kept->kept@r", "qitem-moved->moved@r"]);
    expect(await run(true)).toEqual(["qitem-kept->kept@r", "qitem-moved->elsewhere@r"]);
  });

  it("parks no row on usage-limit pools read before a wait: the pools and the rows they park are read together", async () => {
    const db = cloneAllMigrationsTestDb();
    try {
      const now = new Date();
      const queueRepo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
      queueRepo.attachWatchdogJobsRepository(new WatchdogJobsRepository(db, () => now));
      let limited = true;
      const signal = () => ({
        provider: "claude" as const, seatSession: "dev-a@r", sourceClass: "provider_statusline" as const,
        authority: "account_cross_device" as const, window: "five_hour", usedPercent: limited ? 100 : 10,
        resetsAt: new Date(now.getTime() + 15 * 60_000).toISOString(), asOf: now.toISOString(),
        staleAfter: new Date(now.getTime() + 30 * 60_000).toISOString(), supportsNotification: false,
        automationUse: "allow_switch_decision" as const,
      });
      // While the tick runs, the account's limit lifts and new work is handed to the seat.
      setTimeout(() => {
        limited = false;
        const old = new Date(now.getTime() - 3_600_000).toISOString();
        db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,priority,tier,body,
          handed_off_from,last_nudge_result,last_nudge_attempt) VALUES('qitem-new',?,?,'a@r','dev-a@r','pending','routine','mode-2','x','prior@r','failed: no pane',?)`)
          .run(old, old, old);
      }, 0);
      const tick = () => runWakeLadderTick({
        db, queueRepo, now, resolveOrchestrator: () => null, retryIntervalSeconds: 300, usageLimitJitterSeconds: 0, log: () => {},
        attemptWake: async () => "typed",
        getProviderReadModel: async () => { await slowProviderRead(); return { bindings: [], signals: [signal()] } as never; },
      });
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(queueRepo.getById("qitem-new")!.state).toBe("pending");
      // The next tick reads the lifted limit and leaves the row to its ladder.
      await tick();
      expect(queueRepo.getById("qitem-new")!.state).not.toBe("blocked");
    } finally { db.close(); }
  });

  it("keeps a seat whose swap lands during the tick in its post-swap grace: no wake that tick, a wake after the grace", async () => {
    const db = cloneAllMigrationsTestDb();
    try {
      const queueRepo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
      db.exec(`INSERT INTO rigs(id,name) VALUES('r','r');
        INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES('n','r','dev.a','claude-code');
        INSERT INTO sessions(id,node_id,session_name,status,created_at) VALUES('s','n','dev-a@r','running','2026-01-01')`);
      const start = new Date();
      const old = new Date(start.getTime() - 3_600_000).toISOString();
      db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,priority,tier,body,
        handed_off_from,last_nudge_result,last_nudge_attempt) VALUES('qitem-a',?,?,'a@r','dev-a@r','pending','routine','mode-2','x','prior@r','failed: no pane',?)`)
        .run(old, old, old);
      slowFirstRead(db);
      // The seat's swap finishes while the tick waits: after the tick's start time, at the time it's written. (5 ms back
      // only for clock resolution; the slow first read keeps it well after the start.)
      let handoverAt = "";
      setTimeout(() => {
        handoverAt = new Date(Date.now() - 5).toISOString();
        db.prepare("UPDATE nodes SET handover_at = ? WHERE id = 'n'").run(handoverAt);
      }, 0);
      const wakes: string[] = [];
      const tick = (now: Date) => runWakeLadderTick({
        db, queueRepo, now, resolveOrchestrator: () => null, retryIntervalSeconds: 300, swapGraceSeconds: 120,
        usageLimitJitterSeconds: 0, log: () => {},
        attemptWake: async (qitemId, target) => { wakes.push(`${qitemId}->${target}`); return "typed"; },
        getProviderReadModel: async () => ({ bindings: [], signals: [] }) as never,
      });
      const tickStart = new Date();
      await tick(tickStart);
      expect(Date.parse(handoverAt)).toBeGreaterThan(tickStart.getTime());
      expect(wakes).toEqual([]);
      await tick(new Date(tickStart.getTime() + 600_000));
      expect(wakes).toEqual(["qitem-a->dev-a@r"]);
    } finally { db.close(); }
  });

  it("without an injected clock, keeps a swap written at the wall clock's own time during the tick in grace", async () => {
    // No backdating: the handover is stamped with the wall clock at the moment it's written, as a real swap stamps it,
    // and the tick runs on its own clock. The monotonic clock runs at half speed here, so a check that extrapolated the
    // tick's start by it would trail the wall clock (as at the millisecond edge, made large so the case is certain); the
    // suspension check must read the wall clock itself.
    const real = performance.now.bind(performance);
    const origin = real();
    const slowClock = vi.spyOn(performance, "now").mockImplementation(() => origin + (real() - origin) / 2);
    const db = cloneAllMigrationsTestDb();
    try {
      const queueRepo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
      db.exec(`INSERT INTO rigs(id,name) VALUES('r','r');
        INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES('n','r','dev.a','claude-code');
        INSERT INTO sessions(id,node_id,session_name,status,created_at) VALUES('s','n','dev-a@r','running','2026-01-01')`);
      const old = new Date(Date.now() - 3_600_000).toISOString();
      db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,priority,tier,body,
        handed_off_from,last_nudge_result,last_nudge_attempt) VALUES('qitem-a',?,?,'a@r','dev-a@r','pending','routine','mode-2','x','prior@r','failed: no pane',?)`)
        .run(old, old, old);
      slowFirstRead(db);
      let handoverAt = "";
      setTimeout(() => {
        handoverAt = new Date().toISOString();
        db.prepare("UPDATE nodes SET handover_at = ? WHERE id = 'n'").run(handoverAt);
      }, 0);
      const wakes: string[] = [];
      const tickStart = Date.now();
      await runWakeLadderTick({
        db, queueRepo, resolveOrchestrator: () => null, retryIntervalSeconds: 300, swapGraceSeconds: 120,
        usageLimitJitterSeconds: 0, log: () => {},
        attemptWake: async (qitemId, target) => { wakes.push(`${qitemId}->${target}`); return "typed"; },
        getProviderReadModel: async () => ({ bindings: [], signals: [] }) as never,
      });
      expect(Date.parse(handoverAt)).toBeGreaterThan(tickStart);
      expect(wakes).toEqual([]);
    } finally { slowClock.mockRestore(); db.close(); }
  });

  it("holds nothing for a handover time stored in the future: a seat is never held past a finite bound", async () => {
    const db = cloneAllMigrationsTestDb();
    try {
      const queueRepo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
      const start = new Date();
      db.exec(`INSERT INTO rigs(id,name) VALUES('r','r');
        INSERT INTO nodes(id,rig_id,logical_id,runtime,handover_at) VALUES('n','r','dev.a','claude-code','${new Date(start.getTime() + 86_400_000).toISOString()}');
        INSERT INTO sessions(id,node_id,session_name,status,created_at) VALUES('s','n','dev-a@r','running','2026-01-01')`);
      const old = new Date(start.getTime() - 3_600_000).toISOString();
      db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,priority,tier,body,
        handed_off_from,last_nudge_result,last_nudge_attempt) VALUES('qitem-a',?,?,'a@r','dev-a@r','pending','routine','mode-2','x','prior@r','failed: no pane',?)`)
        .run(old, old, old);
      const wakes: string[] = [];
      await runWakeLadderTick({
        db, queueRepo, now: start, resolveOrchestrator: () => null, retryIntervalSeconds: 300, swapGraceSeconds: 120,
        usageLimitJitterSeconds: 0, log: () => {},
        attemptWake: async (qitemId, target) => { wakes.push(`${qitemId}->${target}`); return "typed"; },
        getProviderReadModel: async () => ({ bindings: [], signals: [] }) as never,
      });
      // A day-ahead timestamp isn't a swap that happened: the seat is woken, as without the timestamp.
      expect(wakes).toEqual(["qitem-a->dev-a@r"]);
    } finally { db.close(); }
  });

  it("records nothing and never throws with no recorder configured", () => {
    let t = 0;
    const mark = tickPhaseClock(() => t);
    t += 5_000;
    expect(() => mark("ladders")).not.toThrow();
  });
});
