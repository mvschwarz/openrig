// A mission-control drop's notice to the asker rides the queue's own wake path: its wake is staged as OpenRig's in the drop's
// transaction, so the same delivery (and, after a restart, the same recovery) carries it as any other row's wake.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const open: Database.Database[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); });

describe("a mission-control drop tells the asker", () => {
  it("its notice row's wake is staged as OpenRig's own, to the asker", async () => {
    const db = cloneAllMigrationsTestDb(); open.push(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')").run();
    const bus = new EventBus(db);
    const queueRepo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
    queueRepo.attachOutbox(new OutboxHandler(db));
    const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo, actionLog: new MissionControlActionLog(db) });
    const { qitemId } = await queueRepo.create({ sourceSession: "asker@rig", destinationSession: "worker@rig", body: "work", summary: "Build the report", nudge: false });
    const result = await contract.act({ verb: "drop", qitemId, actorSession: "lead@rig", reason: "the report was dropped from this release" });
    const noticeId = String(result.notifyResult).replace("asker-notified:", "");
    const wake = db.prepare("SELECT destination_session, sender_session, tags FROM outbox_entries WHERE outbox_id = ?").get(`wake-intent-${noticeId}`) as
      { destination_session: string; sender_session: string; tags: string | null } | undefined;
    expect(wake).toMatchObject({ destination_session: "asker@rig" });
    expect(JSON.parse(wake!.tags ?? "[]")).toContain("queue:wake-trigger:openrig");
  });
});
