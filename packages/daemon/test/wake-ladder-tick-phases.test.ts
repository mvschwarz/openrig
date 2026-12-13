// The wake-ladder tick runs every 300 s and, on a busy daemon, lined up with multi-second event-loop freezes that no
// span named. tickPhaseClock names the tick's phases in the slow-operation log, with the recorder's own threshold.

import { afterEach, describe, expect, it } from "vitest";
import { runWakeLadderTick, tickPhaseClock, WAKE_LADDER_YIELD_AFTER_MS } from "../src/domain/queue-wake-ladder.js";

/** A provider read as slow as the yield threshold, synchronously, as a busy daemon's is. */
const slowProviderRead = async () => {
  const end = performance.now() + WAKE_LADDER_YIELD_AFTER_MS + 10;
  while (performance.now() < end) { /* synchronous work */ }
  return { bindings: [], signals: [] } as never;
};
import { QueueRepository } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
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

  it("lets other work run after a long phase, so one tick doesn't hold the event loop for all of them", async () => {
    const run = async (slow: boolean) => {
      const db = cloneAllMigrationsTestDb();
      try {
        const queueRepo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
        const old = new Date(Date.now() - 3_600_000).toISOString();
        db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,priority,tier,body,
          handed_off_from,last_nudge_result,last_nudge_attempt) VALUES('qitem-a',?,?,'a@r','a@r','pending','routine','mode-2','x','prior@r','failed: no pane',?)`)
          .run(old, old, old);
        const order: string[] = [];
        // Due before the tick: without a yield, the tick's synchronous phases all run before it.
        setTimeout(() => order.push("other work"), 0);
        await runWakeLadderTick({
          db, queueRepo, resolveOrchestrator: () => null, retryIntervalSeconds: 300, usageLimitJitterSeconds: 0, log: () => {},
          attemptWake: async () => { order.push("wake"); return "typed"; },
          getProviderReadModel: slow ? slowProviderRead : async () => ({ bindings: [], signals: [] }) as never,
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
        if (interleave) setTimeout(() => {
          db.prepare("UPDATE queue_items SET state='done', closure_reason='no-follow-on' WHERE qitem_id='qitem-closed'").run();
          db.prepare("UPDATE queue_items SET state='in-progress', claimed_at=? WHERE qitem_id='qitem-claimed'").run(new Date().toISOString());
          db.prepare("UPDATE queue_items SET destination_session='elsewhere@r' WHERE qitem_id='qitem-moved'").run();
        }, 0);
        const wakes: string[] = [];
        await runWakeLadderTick({
          db, queueRepo, resolveOrchestrator: () => null, retryIntervalSeconds: 300, usageLimitJitterSeconds: 0, log: () => {},
          attemptWake: async (qitemId, target) => { wakes.push(`${qitemId}->${target}`); return "typed"; },
          getProviderReadModel: slowProviderRead,
        });
        return wakes.sort();
      } finally { db.close(); }
    };
    expect(await run(false)).toEqual(["qitem-claimed->claimed@r", "qitem-closed->closed@r", "qitem-kept->kept@r", "qitem-moved->moved@r"]);
    expect(await run(true)).toEqual(["qitem-kept->kept@r", "qitem-moved->elsewhere@r"]);
  });

  it("records nothing and never throws with no recorder configured", () => {
    let t = 0;
    const mark = tickPhaseClock(() => t);
    t += 5_000;
    expect(() => mark("ladders")).not.toThrow();
  });
});
