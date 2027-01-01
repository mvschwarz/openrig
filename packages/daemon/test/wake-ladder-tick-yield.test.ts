// #4489: a wake-ladder tick over thousands of rows owed to one seat held the event loop for its whole candidate loop.
// The loop now yields between rows once a stretch runs long. These tests drive the tick's clock so every few reads make a
// long stretch, and check what must hold across those yields: other work runs during the loop; the wakes, their order
// and the destination budget are what they were; a row changed during a yield is judged as it is now; and a row is never
// parked on usage-limit pools read before a yield.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { USAGE_LIMIT_BLOCKER_TAG } from "../src/domain/queue-wake-repository.js";
import { runWakeLadderTick, WAKE_ESCALATION_TAG } from "../src/domain/queue-wake-ladder.js";
import { LADDER_RUNG_PREFIX } from "../src/domain/queue-stuck-sweep.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

beforeAll(() => { vi.stubEnv("OPENRIG_WAKE_SUSPEND", undefined); });
afterAll(() => { vi.unstubAllEnvs(); });

const BATON_SQL = `SELECT qitem_id FROM queue_items WHERE state = 'pending' AND claimed_at IS NULL
  AND (handed_off_from IS NOT NULL OR last_nudge_result LIKE 'retained:%')`;

describe("a wake-ladder tick over many rows yields between them, keeping each row's decision current", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let batonReads: number;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    // Every clock read is 2 ms later, so the loop's stretch passes its yield threshold every few rows on any machine.
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (clock += 2));
    batonReads = 0;
    const getById = repo.getById.bind(repo);
    vi.spyOn(repo, "getById").mockImplementation(((id: string, opts?: { waiting?: boolean }) => {
      if (id.startsWith("b-")) batonReads++;
      return getById(id, opts);
    }) as typeof repo.getById);
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  function batons(n: number, dest: string, nudgeResult: string, minutesAgo: number) {
    const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const ins = db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body,
      handed_off_from,last_nudge_result,last_nudge_attempt) VALUES (?, ?, ?, 'relay@r', ?, 'pending', '[]', 'obligation', ?, ?, ?)`);
    db.transaction(() => { for (let i = 0; i < n; i++) ins.run(`b-${String(i).padStart(4, "0")}`, at, at, dest, `src-${i}`, nudgeResult, at); })();
    return (db.prepare(BATON_SQL).all() as Array<{ qitem_id: string }>).map((r) => r.qitem_id);
  }
  /** Runs fn from a callback each time the event loop turns while the tick runs, with the baton reads made so far. */
  async function tickWatching(deps: Partial<Parameters<typeof runWakeLadderTick>[0]>, fn: (reads: number) => void = () => {}) {
    const seen: number[] = [];
    let done = false;
    const watch = () => { if (done) return; seen.push(batonReads); fn(batonReads); setImmediate(watch); };
    setImmediate(watch);
    const result = await runWakeLadderTick({ db, queueRepo: repo, resolveOrchestrator: () => "orch@r", retryIntervalSeconds: 300,
      retryCap: 3, unconfirmedWindowMinutes: 30, swapGraceSeconds: 180, log: () => {}, ...deps });
    done = true;
    return { result, seen };
  }
  const rungsOf = (id: string) => (db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ? AND transition_note LIKE ?")
    .all(id, `${LADDER_RUNG_PREFIX}%`) as Array<{ transition_note: string }>);

  it("lets other work run in the middle of the candidate loop, and wakes the same rows in the same order within the budget", async () => {
    const ids = batons(120, "worker@r", "failed:tmux session not found", 60);
    const wakes: string[] = [];
    const { result, seen } = await tickWatching({ attemptWake: async (id) => { wakes.push(id); return "failed:tmux session not found"; } });
    expect(seen.some((n) => n > 0 && n < ids.length)).toBe(true); // a callback ran between two rows of the loop
    expect(result.outcome).not.toBe("failed");
    expect(wakes).toEqual(ids.slice(0, 3)); // the destination's three attempts in a retry interval, first rows first
  });

  it("leaves to the next tick an escalation member claimed while the loop yielded", async () => {
    const ids = batons(120, "worker@r", "delivered-ack-pending", 45);
    const claimed = ids[5]!;
    let claimedAt = -1;
    const wakes: Array<{ id: string; target: string }> = [];
    await tickWatching({ attemptWake: async (id, target) => { wakes.push({ id, target }); return "verified"; } }, (reads) => {
      if (claimedAt < 0 && reads > 60) { claimedAt = reads; repo.claim({ qitemId: claimed, destinationSession: "worker@r" }); }
    });
    expect(claimedAt).toBeGreaterThan(0);
    expect(repo.getById(claimed)?.state).toBe("in-progress");
    expect(rungsOf(claimed)).toHaveLength(0); // read before the yield, changed during it: not escalated on the old read
    for (const id of ids.filter((x) => x !== claimed)) expect(rungsOf(id)).toHaveLength(1);
    // One aggregate escalation for the destination, woken once, and nothing sent to the destination itself.
    const escalations = (db.prepare("SELECT qitem_id, tags FROM queue_items WHERE tags LIKE ?").all(`%"${WAKE_ESCALATION_TAG}"%`) as Array<{ qitem_id: string }>);
    expect(escalations).toHaveLength(1);
    expect(wakes).toEqual([{ id: escalations[0]!.qitem_id, target: "orch@r" }]);
  });

  it("holds an escalation whose seat was handed over while the loop yielded, for members read before the handover", async () => {
    // A managed seat: the session is bound to a node, whose handover time starts the post-swap grace.
    db.prepare("INSERT OR IGNORE INTO rigs (id, name) VALUES ('rig-r', 'r')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('node-w', 'rig-r', 'fixture.worker')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('sess-w', 'node-w', 'worker@r', 'running')").run();
    const ids = batons(120, "worker@r", "delivered-ack-pending", 45);
    let handedOverAt = -1;
    const wakes: string[] = [];
    await tickWatching({ attemptWake: async (id) => { wakes.push(id); return "verified"; } }, (reads) => {
      if (handedOverAt < 0 && reads > 60) {
        handedOverAt = reads;
        db.prepare("UPDATE nodes SET handover_at = ? WHERE id = 'node-w'").run(new Date().toISOString());
      }
    });
    expect(handedOverAt).toBeGreaterThan(0);
    // Inside the swap's grace, no member is escalated this tick: neither those read after the handover nor those before it.
    for (const id of ids) expect(rungsOf(id)).toHaveLength(0);
    expect(wakes).toEqual([]);
  });

  it("reads the provider model once when no seat is at a usage limit", async () => {
    batons(120, "worker@r", "failed:tmux session not found", 60);
    let reads = 0;
    const { seen } = await tickWatching({ attemptWake: async () => "failed:tmux session not found",
      getProviderReadModel: async () => { reads++; return { bindings: [], signals: [] }; } });
    expect(seen.some((n) => n > 0 && n < 120)).toBe(true);
    expect(reads).toBe(1);
  });

  it("never parks a row on usage-limit pools read before a yield: a limit that lifted meanwhile parks no later row", async () => {
    const now = new Date();
    repo.attachWatchdogJobsRepository(new WatchdogJobsRepository(db, () => now));
    const ids = batons(120, "dev-a@r", "failed:provider usage limit", 10);
    let reads = 0;
    const limited = {
      bindings: [],
      signals: [{ provider: "claude" as const, seatSession: "dev-a@r", sourceClass: "provider_statusline" as const,
        authority: "account_cross_device" as const, window: "five_hour", usedPercent: 100,
        resetsAt: new Date(now.getTime() + 15 * 60_000).toISOString(), asOf: now.toISOString(),
        staleAfter: new Date(now.getTime() + 30 * 60_000).toISOString(), supportsNotification: false,
        automationUse: "allow_switch_decision" as const }],
    };
    const wakes: string[] = [];
    // The first read finds the seat at its limit; it has lifted by the next one.
    await tickWatching({ now, usageLimitJitterSeconds: 0, attemptWake: async (id) => { wakes.push(id); return "failed:tmux session not found"; },
      getProviderReadModel: async () => (reads++ === 0 ? limited : { bindings: [], signals: [] }) });
    expect(reads).toBeGreaterThan(1);
    const parked = ids.filter((id) => repo.getById(id)?.state === "blocked");
    expect(parked.length).toBeGreaterThan(0);
    expect(parked.length).toBeLessThan(ids.length);
    expect(parked).toEqual(ids.slice(0, parked.length)); // only rows read before the first yield
    const blockers = repo.list({ limit: 500 }).filter((row) => row.tags?.includes(USAGE_LIMIT_BLOCKER_TAG));
    expect(blockers).toHaveLength(1);
    expect(wakes).toEqual(ids.slice(parked.length, parked.length + 3)); // the rest take the ordinary retry, within the budget
  });
});
