import { afterEach, expect, it } from "vitest";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { assignWaitingAskReferences, humanAskAttention } from "../src/domain/human-ask-attention.js";
import { refOfTags } from "../src/domain/queue-ref.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });

function fixture() {
  const db = cloneAllMigrationsTestDb();
  cleanups.push(() => db.close());
  let code: string | null = null;
  const registry = { ok: true, entities: [{ entityId: "maya", class: "human", displayName: "Maya", address: "maya@external", connectorBindings: [], prefs: { deliveryClass: "A" } }] };
  const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true,
    loadHumanRegistry: () => registry as never, refCode: () => code });
  const ask = (humanIntent: "decision" | "update" = "decision") => queue.create({
    sourceSession: "lead@starter", destinationSession: "maya@external", humanIntent,
    summary: "Choose the paper", evidenceRef: "/fixture/brief.md", body: "Matte or gloss?", nudge: false,
  });
  return { db, queue, ask, enable: () => { code = "PAP"; } };
}

it("startup can number every waiting legacy ask, beyond the display page, without moving any card", async () => {
  const f = fixture(), ids: string[] = [];
  for (let i = 0; i < 1001; i++) {
    const q = await f.ask(); ids.push(q.qitemId);
    f.db.prepare("UPDATE queue_items SET ts_created = ?, ts_updated = ? WHERE qitem_id = ?")
      .run(new Date(1700000000000 + i).toISOString(), new Date(1700000000000 + i).toISOString(), q.qitemId);
  }
  const before = f.db.prepare("SELECT qitem_id, state, ts_created, ts_updated FROM queue_items ORDER BY qitem_id").all();
  const historyCount = f.db.prepare("SELECT count(*) AS n FROM queue_transitions").get();
  expect(humanAskAttention(f.queue).current).toHaveLength(1000);
  expect(humanAskAttention(f.queue).partial).toBe(true);
  f.enable();
  expect(assignWaitingAskReferences(f.queue)).toBe(1001);
  expect(refOfTags(f.queue.getById(ids[0]!)?.tags)).toBe("PAP-0001");
  expect(refOfTags(f.queue.getById(ids[1000]!)?.tags)).toBe("PAP-1001");
  expect(f.db.prepare("SELECT qitem_id, state, ts_created, ts_updated FROM queue_items ORDER BY qitem_id").all()).toEqual(before);
  expect(f.db.prepare("SELECT count(*) AS n FROM queue_transitions").get()).toEqual(historyCount);
  expect(assignWaitingAskReferences(f.queue)).toBe(0);
});

it("an informational update to a person uses no reference or counter number", async () => {
  const f = fixture(); f.enable();
  const update = await f.ask("update"), decision = await f.ask();
  expect(refOfTags(f.queue.getById(update.qitemId)?.tags)).toBeNull();
  expect(refOfTags(f.queue.getById(decision.qitemId)?.tags)).toBe("PAP-0001");
});
