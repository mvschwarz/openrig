// When a blocker is handed off, each item waiting on it follows the work to a live successor or is released. The shared
// rule that decides this reads only a row's own columns, so working it out must not build a full item (delivery,
// owner-notification and waiting views) for every successor once per waiting item. These cases count those full reads
// (getById) during the handoff, and check the outcomes: one successor moves custody, two matching successors release.
// Real SQLite (all migrations) and the real queue repository.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const WAITERS = ["w1@r", "w2@r", "w3@r"];

describe("a handed-off blocker's waiting items", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  beforeEach(() => {
    db = createAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  const blocker = async () => (await repo.create({ sourceSession: "a@r", destinationSession: "c@r", body: "the blocker", nudge: false } as never)).qitemId;
  /** Items addressed to the given seats, each claimed and parked on the blocker. */
  const parkOn = async (blockerId: string, seats: string[]) => {
    const ids: string[] = [];
    for (const seat of seats) {
      const { qitemId } = await repo.create({ sourceSession: "a@r", destinationSession: seat, body: `work for ${seat}`, nudge: false } as never);
      repo.claim({ qitemId, destinationSession: seat });
      repo.update({ qitemId, actorSession: seat, state: "blocked", blockedOn: blockerId } as never);
      ids.push(qitemId);
    }
    return ids;
  };
  /** How many full reads of each id the handoff made. */
  const handOffCounting = async (blockerId: string) => {
    const reads = vi.spyOn(repo, "getById");
    const { created } = await repo.handoff({ qitemId: blockerId, fromSession: "c@r", toSession: "d@r", nudge: false } as never);
    const counts = new Map<string, number>();
    for (const [id] of reads.mock.calls) counts.set(id as string, (counts.get(id as string) ?? 0) + 1);
    reads.mockRestore();
    return { created: created.qitemId, fullReads: (id: string) => counts.get(id) ?? 0 };
  };

  it("one live successor: each waiting item's wait moves to it, and the successor is never read in full for the decision", async () => {
    // With no item waiting, the handoff's own full reads of its successor: the baseline.
    const alone = await handOffCounting(await blocker());
    const base = alone.fullReads(alone.created);

    const b = await blocker();
    const waiting = await parkOn(b, WAITERS);
    const { created, fullReads } = await handOffCounting(b);
    for (const id of waiting) {
      expect(repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: created });
      expect(repo.listTransitions(id).at(-1)?.transitionNote).toBe(`blocker custody moved from ${b} to ${created}`);
      // Each waiting item is read in full once, for its event's summary, as before this decision moved to the shared rule.
      expect(fullReads(id)).toBe(1);
    }
    // Before: two more full reads of the successor per waiting item (projected as a successor, then read to rebind).
    expect(fullReads(created)).toBe(base);
  });

  it("two matching successors: the choice is ambiguous, so every waiting item is released, and neither successor is read in full", async () => {
    const b = await blocker();
    const waiting = await parkOn(b, WAITERS);
    // Another item already handed from the same blocker to the same seat: the handoff below makes it two.
    const { qitemId: earlier } = await repo.create({ sourceSession: "c@r", destinationSession: "d@r", body: "an earlier successor", nudge: false } as never);
    db.prepare("UPDATE queue_items SET handed_off_from = ? WHERE qitem_id = ?").run(b, earlier);
    const { fullReads } = await handOffCounting(b);
    for (const id of waiting) {
      expect(repo.getById(id)).toMatchObject({ state: "pending", blockedOn: null });
      expect(repo.listTransitions(id).at(-1)?.transitionNote).toBe(`auto-unparked: blocker ${b} reached terminal state 'handed-off'`);
    }
    // Before: one full read of the earlier successor per waiting item, though no successor could be chosen.
    expect(fullReads(earlier)).toBe(0);
  });
});
