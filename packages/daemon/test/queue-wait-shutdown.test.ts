import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { waitForInboxWork } from "../src/domain/queue-inbox-wait.js";
import { answerOpenQueueWaits, waitForQueueItem } from "../src/domain/queue-read-wait.js";

// A file of its own: answerOpenQueueWaits marks this process's daemon as stopping, so every wait after it answers at once.
// An open wait holds its HTTP request for up to 50 s; a stopping daemon answers it, so shutdown's connections phase
// isn't held past its budget and the caller gets an answer rather than a cut connection.
describe("a stopping daemon answers its open queue waits", () => {
  let db: ReturnType<typeof createDb>;
  let bus: EventBus;
  let repo: QueueRepository;
  const SEAT = "dev-impl@team";
  const signal = new AbortController().signal;

  beforeEach(() => {
    db = createDb(":memory:");
    migrate(db, ALL_MIGRATIONS);
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true });
  });
  afterEach(() => { db.close(); });

  it("an open inbox wait and a read's wait answer now with what's there; a wait that starts afterwards answers at once", async () => {
    const row = await repo.create({ sourceSession: "lead@team", destinationSession: "other@team", body: "Review it.", summary: "Review it", nudge: false });
    const { cursor } = await waitForInboxWork(repo, bus, SEAT, null, 0, signal);
    const started = Date.now();
    const inbox = waitForInboxWork(repo, bus, SEAT, cursor, 50, signal);
    const read = waitForQueueItem(repo, bus, row.qitemId, 50, signal);
    await new Promise((resolve) => setTimeout(resolve, 50));

    answerOpenQueueWaits();
    expect(await inbox).toMatchObject({ seat: SEAT, items: [], cursor, outcome: "timeout" });
    expect(await read).toMatchObject({ item: { qitemId: row.qitemId, state: "pending" }, parked: true, waited: { outcome: "timeout", seconds: 50 } });

    expect(await waitForInboxWork(repo, bus, SEAT, cursor, 50, signal)).toMatchObject({ items: [], outcome: "timeout", seconds: 0 });
    expect(await waitForQueueItem(repo, bus, row.qitemId, 50, signal)).toMatchObject({ item: { qitemId: row.qitemId }, parked: false });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("the daemon answers them in a shutdown phase just before its connections close", () => {
    const source = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    expect(source).toMatch(/\["queue-waits", \(\) => answerOpenQueueWaits\(\)\],\s*(?:\/\/[^\n]*\n\s*)*\["connections",/);
  });
});
