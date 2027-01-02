import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { runWakeLadderTick } from "../src/domain/queue-wake-ladder.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

beforeAll(() => { vi.stubEnv("OPENRIG_WAKE_SUSPEND", undefined); });
afterAll(() => { vi.unstubAllEnvs(); });

// The ladder reads each baton owed to a seat. A row read with its waiting view also works out the row's next backstop,
// which reads the destination's recent wake attempts across every row ever sent there. For a tick that reads each of
// thousands of rows owed to one seat, those per-row reads cost about as much as the rows the seat has ever had. On a
// 6,637-row TEST snapshot a tick took about 50 s of synchronous work, and the daemon answered nothing meanwhile.
// The ladder never uses that view, so a tick's attempt reads mustn't grow with the rows it walks.
describe("a wake-ladder tick over many rows owed to one seat", () => {
  let db: Database.Database | undefined;
  afterEach(() => { db?.close(); db = undefined; });

  async function tickOver(batons: number) {
    db = cloneAllMigrationsTestDb();
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const rows: QueueItem[] = [];
    for (let i = 0; i < batons; i++) {
      const src = await repo.create({ sourceSession: "sender@r", destinationSession: "relay@r", body: `obligation ${i}` });
      const { created } = await repo.handoff({ qitemId: src.qitemId, fromSession: "relay@r", toSession: "worker@r", nudge: false });
      rows.push(created);
    }
    const longAgo = new Date(Date.now() - 60 * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET last_nudge_result = 'failed:tmux session not found', last_nudge_attempt = ? WHERE destination_session = 'worker@r'").run(longAgo);

    // Count the destination attempt reads a row's next-backstop view makes.
    const prepare = db.prepare.bind(db);
    let attemptReads = 0;
    db.prepare = ((sql: string) => {
      if (/destination_session = \? AND t\.transition_note LIKE \? AND t\.ts >= \? ORDER BY t\.ts DESC LIMIT \?/.test(sql.replace(/\s+/g, " "))) attemptReads++;
      return prepare(sql);
    }) as typeof db.prepare;
    const wakes: string[] = [];
    const result = await runWakeLadderTick({ db, queueRepo: repo, resolveOrchestrator: () => null,
      attemptWake: async (qitemId) => { wakes.push(qitemId); return "failed:tmux session not found"; } });
    db.prepare = prepare as typeof db.prepare;
    return { attemptReads, wakes, rows, result };
  }

  it("reads the seat's recent attempts no more often for 18 rows than for 6, and wakes within the same budget", async () => {
    const few = await tickOver(6);
    expect(few.result.outcome).not.toBe("failed");
    expect(few.wakes).toHaveLength(3); // the per-destination budget: three attempts in a retry interval
    const fewReads = few.attemptReads;
    db!.close(); db = undefined;

    const many = await tickOver(18);
    expect(many.result.outcome).not.toBe("failed");
    expect(many.wakes).toHaveLength(3);
    expect(many.attemptReads).toBe(fewReads);
  });
});
