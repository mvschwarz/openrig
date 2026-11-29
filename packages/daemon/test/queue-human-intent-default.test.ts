// #4165 — a row created without humanIntent is stored unset, and every reader treats an unset intent as an ask (the
// legacy decision behaviour); an intent given explicitly is kept exactly. Real SQLite (all migrations) and the real
// repository, so the storage and the readers are pinned together.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { isAttentionItem } from "../src/routes/queue.js";

describe("humanIntent on a created row (#4165)", () => {
  let db: Database.Database;
  let repo: QueueRepository;

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS);
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
  });
  afterEach(() => db.close());

  function create(id: string, humanIntent?: "decision" | "update") {
    repo.create({
      qitemId: id, sourceSession: "worker@r", destinationSession: "founder@external",
      body: "Your decision: (a) ship it or (b) hold.", summary: "Ship it?", evidenceRef: "rig queue show qitem-source",
      ...(humanIntent ? { humanIntent } : {}),
    });
    return repo.getById(id)!;
  }

  async function createAwaited(id: string, humanIntent?: "decision" | "update") {
    await repo.create({
      qitemId: id, sourceSession: "worker@r", destinationSession: "founder@external",
      body: "Your decision: (a) ship it or (b) hold.", summary: "Ship it?", evidenceRef: "rig queue show qitem-source",
      nudge: false,
      ...(humanIntent ? { humanIntent } : {}),
    });
    return repo.getById(id)!;
  }

  it("stores an omitted intent as unset, and reads it as an ask in isAttentionItem and the attention listing", async () => {
    const row = await createAwaited("q-omitted");
    expect(row.humanIntent).toBeNull();
    const stored = db.prepare("SELECT human_intent FROM queue_items WHERE qitem_id = ?").get("q-omitted") as { human_intent: string | null };
    expect(stored.human_intent).toBeNull();
    expect(isAttentionItem(row)).toBe(true);
    const listed = repo.listAttention({ destinationSession: "founder@external" });
    expect(listed.map(r => r.qitemId)).toContain("q-omitted");
  });

  it.each(["decision", "update"] as const)("keeps an explicit %s", async (intent) => {
    await createAwaited(`q-${intent}`, intent);
    const row = repo.getById(`q-${intent}`)!;
    expect(row.humanIntent).toBe(intent);
    expect(isAttentionItem(row)).toBe(intent !== "update");
  });
});
