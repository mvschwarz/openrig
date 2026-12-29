// A mission-control drop's notice to the asker rides the queue's own wake path: its wake is staged as OpenRig's in the drop's
// transaction, so the same delivery (and, after a restart, the same recovery) carries it as any other row's wake.
import { afterEach, describe, expect, it, vi } from "vitest";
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
    expect(result.notifyResult).toMatch(/^asker-notice-staged:/);
    const noticeId = String(result.notifyResult).replace("asker-notice-staged:", "");
    const wake = db.prepare("SELECT destination_session, sender_session, tags FROM outbox_entries WHERE outbox_id = ?").get(`wake-intent-${noticeId}`) as
      { destination_session: string; sender_session: string; tags: string | null } | undefined;
    expect(wake).toMatchObject({ destination_session: "asker@rig" });
    expect(JSON.parse(wake!.tags ?? "[]")).toContain("queue:wake-trigger:openrig");
  });

  it("a person who asked gets the notice as an update that names its evidence", async () => {
    const db = cloneAllMigrationsTestDb(); open.push(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')").run();
    const bus = new EventBus(db);
    const queueRepo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
    queueRepo.attachOutbox(new OutboxHandler(db));
    const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo, actionLog: new MissionControlActionLog(db) });
    const { qitemId } = await queueRepo.create({ sourceSession: "human@kernel", destinationSession: "worker@rig", body: "please do this", summary: "A person's request", nudge: false });
    const result = await contract.act({ verb: "drop", qitemId, actorSession: "lead@rig", reason: "out of scope" });
    expect(result.notifyResult).toMatch(/^asker-notice-staged:/);
    const row = db.prepare("SELECT evidence_ref, human_intent, summary FROM queue_items WHERE destination_session = 'human@kernel' AND summary LIKE 'Canceled:%'")
      .get() as { evidence_ref: string; human_intent: string | null; summary: string } | undefined;
    expect(row).toMatchObject({ evidence_ref: `rig queue show ${qitemId}`, human_intent: "update", summary: "Canceled: A person's request" });
  });

  // A wake the asker's guard holds (their held list) is staged, not delivered: the result says held, never notified.
  it("a notice whose wake the asker's guard holds says held, not notified", async () => {
    const db = cloneAllMigrationsTestDb(); open.push(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')").run();
    const bus = new EventBus(db);
    const transport = { retentionTarget: (session: string) => (session === "asker@rig" ? { nodeId: "n-asker", session: "asker@rig", pane: "%1", occupant: null } : null),
      draftAwareTarget: () => null };
    const queueRepo = new QueueRepository(db, bus, { validateRig: () => true, transport: transport as never, loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
    queueRepo.attachOutbox(new OutboxHandler(db));
    const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo, actionLog: new MissionControlActionLog(db) });
    const { qitemId } = await queueRepo.create({ sourceSession: "asker@rig", destinationSession: "worker@rig", body: "work", summary: "Build the report", nudge: false });
    const result = await contract.act({ verb: "drop", qitemId, actorSession: "lead@rig", reason: "dropped" });
    expect(result.notifyResult).toMatch(/^asker-notice-held:qitem-dropped-[0-9a-f]+$/);
    const noticeId = String(result.notifyResult).replace("asker-notice-held:", "");
    expect(db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id = ?").get(`wake-intent-${noticeId}`)).toEqual({ delivery_state: "retained" });
    // The held wake's receipt is on the notice row, as for any wake the guard holds, once the after-commit delivery has run:
    // nothing is typed, and the row reads as held at the seat (which the stuck sweep leaves alone), not as stuck.
    await new Promise((resolve) => setImmediate(resolve));
    expect(db.prepare("SELECT last_nudge_result FROM queue_items WHERE qitem_id = ?").get(noticeId)).toEqual({ last_nudge_result: "retained:typing_guard" });
    expect(queueRepo.waitingView(noticeId)?.nextBackstop).toMatchObject({ mechanism: "held by the seat's typing guard", held: true });
  });

  it("a notice whose wake can't be staged is written but not woken: said in the result and on the dropped row, never as told", async () => {
    const db = cloneAllMigrationsTestDb(); open.push(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')").run();
    const bus = new EventBus(db);
    const queueRepo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
    queueRepo.attachOutbox(new OutboxHandler(db));
    const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo, actionLog: new MissionControlActionLog(db) });
    const { qitemId } = await queueRepo.create({ sourceSession: "asker@rig", destinationSession: "worker@rig", body: "work", summary: "Build the report", nudge: false });
    vi.spyOn(queueRepo, "stageWakeIntent").mockImplementation(() => { throw Object.assign(new Error("held-message quota full"), { code: "retained_quota_full" }); });
    const result = await contract.act({ verb: "drop", qitemId, actorSession: "lead@rig", reason: "dropped" });
    expect(result.notifyResult).toMatch(/^asker-notice-not-woken:qitem-dropped-[0-9a-f]+: held-message quota full$/);
    expect(queueRepo.getById(qitemId)).toMatchObject({ state: "done", closureReason: "canceled" });
    const notes = db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ?").all(qitemId) as Array<{ transition_note: string }>;
    expect(notes.some((n) => /couldn't wake them for it \(held-message quota full\); the drop stands/.test(n.transition_note))).toBe(true);
  });
});
