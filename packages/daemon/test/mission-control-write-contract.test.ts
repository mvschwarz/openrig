import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { missionControlActionsSchema } from "../src/db/migrations/037_mission_control_actions.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { queueItemEvidenceRefSchema } from "../src/db/migrations/048_queue_item_evidence_ref.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import {
  MissionControlWriteContract,
  MissionControlWriteContractError,
} from "../src/domain/mission-control/mission-control-write-contract.js";

describe("MissionControlWriteContract (PL-005 Phase A; atomic 7-verb)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: QueueRepository;
  let actionLog: MissionControlActionLog;
  let writeContract: MissionControlWriteContract;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema,
      eventsSchema,
      queueItemsSchema,
      queueTransitionsSchema,
      missionControlActionsSchema,
      queueItemSummarySchema,
      queueItemEvidenceRefSchema,
    ]);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    bus = new EventBus(db);
    queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
    actionLog = new MissionControlActionLog(db);
    writeContract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo, actionLog });
  });

  afterEach(() => db.close());

  async function seedQitem(): Promise<string> {
    const created = await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "dst@rig",
      body: "test work",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
    });
    return created.qitemId;
  }

  it("approve closes qitem with closure_reason=no-follow-on + records audit + emits event", async () => {
    const events: Array<{ type: string }> = [];
    bus.subscribe((e) => events.push(e));
    const qitemId = await seedQitem();
    const result = await writeContract.act({
      verb: "approve",
      qitemId,
      actorSession: "human-operator@kernel",
    });
    expect(result.actionId).toMatch(/^[0-9A-Z]{26}$/);
    expect(queueRepo.getById(qitemId)?.state).toBe("done");
    expect(queueRepo.getById(qitemId)?.closureReason).toBe("no-follow-on");
    expect(actionLog.listForQitem(qitemId)).toHaveLength(1);
    expect(actionLog.listForQitem(qitemId)[0]?.actionVerb).toBe("approve");
    expect(events.some((e) => e.type === "mission_control.action_executed")).toBe(true);
    expect(events.some((e) => e.type === "queue.updated")).toBe(true);
  });

  it("deny closes qitem with closure_reason=denied", async () => {
    const qitemId = await seedQitem();
    await writeContract.act({
      verb: "deny",
      qitemId,
      actorSession: "human@r",
      reason: "wrong scope",
    });
    expect(queueRepo.getById(qitemId)?.closureReason).toBe("denied");
  });

  it("hold transitions qitem to blocked + sets closure_reason=blocked_on + blocked_on column", async () => {
    const qitemId = await seedQitem();
    await writeContract.act({
      verb: "hold",
      qitemId,
      actorSession: "human@r",
      reason: "external-gate-x",
    });
    const closed = queueRepo.getById(qitemId);
    expect(closed?.state).toBe("blocked");
    expect(closed?.closureReason).toBe("blocked_on");
    expect(closed?.blockedOn).toBe("external-gate-x");
  });

  it("drop closes qitem with closure_reason=canceled", async () => {
    const qitemId = await seedQitem();
    await writeContract.act({
      verb: "drop",
      qitemId,
      actorSession: "human@r",
      reason: "stale work",
    });
    expect(queueRepo.getById(qitemId)?.closureReason).toBe("canceled");
  });

  // The asker hears a drop: a row to the request's source saying it was canceled and why, as a conversation's close goes back
  // to the seat that asked. Not when the asker drops its own request; and a notice that can't be written leaves the drop standing.
  const noticesTo = (session: string) => (db.prepare("SELECT qitem_id, source_session, summary, body FROM queue_items WHERE destination_session = ? AND summary LIKE 'Canceled:%'")
    .all(session) as Array<{ qitem_id: string; source_session: string; summary: string; body: string }>);

  it("drop tells the asker it was canceled, with the reason, in a row to them", async () => {
    const qitemId = await seedQitem();
    const result = await writeContract.act({ verb: "drop", qitemId, actorSession: "human@r", reason: "stale work" });
    const [notice] = noticesTo("src@rig");
    expect(notice).toBeDefined();
    expect(notice!.summary).toBe("Canceled: test summary (FR-4 human-routed fixture)");
    expect(notice!.body).toContain("canceled by human@r: stale work");
    expect(notice!.body).toContain(`In reply to: ${qitemId}`);
    // This harness attaches no wake path, so the notice is written but not woken, and the result says so.
    expect(result).toMatchObject({ notifyAttempted: true, notifyResult: `asker-notice-not-woken:${notice!.qitem_id}: no wake path is attached` });
  });

  it("drop by the asker itself tells no one", async () => {
    const qitemId = await seedQitem();
    const result = await writeContract.act({ verb: "drop", qitemId, actorSession: "src@rig", reason: "not needed" });
    expect(noticesTo("src@rig")).toEqual([]);
    expect(result).toMatchObject({ notifyAttempted: false, notifyResult: null });
  });

  it("a notice that can't be written leaves the drop standing, says so on the dropped row, and never says the asker was told", async () => {
    const strict = new QueueRepository(db, bus, { validateRig: () => true, canRecordDestination: (s) => s !== "src@rig" });
    const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: strict, actionLog });
    const qitemId = await seedQitem();
    const result = await contract.act({ verb: "drop", qitemId, actorSession: "human@r", reason: "stale work" });
    expect(strict.getById(qitemId)).toMatchObject({ state: "done", closureReason: "canceled" });
    expect(noticesTo("src@rig")).toEqual([]);
    expect(result.notifyResult).toMatch(/^failed:/);
    const notes = db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ?").all(qitemId) as Array<{ transition_note: string }>;
    expect(notes.some((n) => /couldn't tell src@rig it was canceled/.test(n.transition_note))).toBe(true);
  });

  it("handoff is atomic 4-step: source closes + destination created + audit + event in same transaction", async () => {
    const qitemId = await seedQitem();
    const result = await writeContract.act({
      verb: "handoff",
      qitemId,
      actorSession: "human@r",
      destinationSession: "next@r",
      notify: false,
    });
    expect(result.createdQitemId).not.toBeNull();
    const closed = queueRepo.getById(qitemId);
    expect(closed?.state).toBe("handed-off");
    expect(closed?.closureReason).toBe("handed_off_to");
    expect(closed?.handedOffTo).toBe("next@r");
    const created = queueRepo.getById(result.createdQitemId!);
    expect(created?.destinationSession).toBe("next@r");
    expect(created?.state).toBe("pending");
  });

  it("route mirrors handoff but tags the new packet with mission-control:route", async () => {
    const qitemId = await seedQitem();
    const result = await writeContract.act({
      verb: "route",
      qitemId,
      actorSession: "human@r",
      destinationSession: "other@r",
      notify: false,
    });
    expect(result.createdQitemId).not.toBeNull();
    const created = queueRepo.getById(result.createdQitemId!);
    expect(created?.tags).toContain("mission-control:route");
  });

  it("annotate has no queue mutation but writes audit + event", async () => {
    const qitemId = await seedQitem();
    const beforeState = queueRepo.getById(qitemId)?.state;
    await writeContract.act({
      verb: "annotate",
      qitemId,
      actorSession: "human@r",
      annotation: "operator note",
    });
    expect(queueRepo.getById(qitemId)?.state).toBe(beforeState); // unchanged
    const list = actionLog.listForQitem(qitemId);
    expect(list[0]?.actionVerb).toBe("annotate");
    expect(list[0]?.annotation).toBe("operator note");
  });

  // What a person did with a card that teaches what to bring them (Needs you notes): "more like this", "fewer like this", Later, a
  // Decline with its reason, Already done. One audit record each, from any surface (Studio today, the network's Needs you later). It
  // changes nothing on the row, and a card already closed (answered, declined, done another way) still takes it.
  it("feedback records the person's signal and words on the card, changes nothing, and works on a closed card", async () => {
    const qitemId = await seedQitem();
    const before = queueRepo.getById(qitemId)?.state;
    await writeContract.act({ verb: "feedback", qitemId, actorSession: "maya@external", signal: "fewer", annotation: "routine PR edits don't need me" });
    expect(queueRepo.getById(qitemId)?.state).toBe(before);
    await writeContract.act({ verb: "approve", qitemId, actorSession: "maya@external" });
    await writeContract.act({ verb: "feedback", qitemId, actorSession: "maya@external", signal: "already-done" });
    const list = actionLog.listForQitem(qitemId).filter((a) => a.actionVerb === "feedback");
    expect(list.map((a) => [a.auditNotes?.signal, a.annotation ?? null]).sort()).toEqual([["already-done", null], ["fewer", "routine PR edits don't need me"]]);
  });

  // A second tap of the same signal on the same card (a reload shows the pair again) is the same signal, not twice the evidence.
  it("feedback records one signal of a kind per person and card; another kind, or another person, is its own", async () => {
    const qitemId = await seedQitem();
    await writeContract.act({ verb: "feedback", qitemId, actorSession: "maya@external", signal: "fewer" });
    await writeContract.act({ verb: "feedback", qitemId, actorSession: "maya@external", signal: "fewer", annotation: "again" });
    await writeContract.act({ verb: "feedback", qitemId, actorSession: "maya@external", signal: "more" });
    await writeContract.act({ verb: "feedback", qitemId, actorSession: "rosa@external", signal: "fewer" });
    const list = actionLog.listForQitem(qitemId).filter((a) => a.actionVerb === "feedback");
    expect(list.map((a) => [a.actorSession, a.auditNotes?.signal]).sort()).toEqual([["maya@external", "fewer"], ["maya@external", "more"], ["rosa@external", "fewer"]]);
  });

  it("feedback takes only a known signal, and never a card that doesn't exist", async () => {
    const qitemId = await seedQitem();
    for (const signal of [undefined, "loud", ""]) {
      await expect(writeContract.act({ verb: "feedback", qitemId, actorSession: "maya@external", signal } as never)).rejects.toMatchObject({ code: "signal_required" });
    }
    await expect(writeContract.act({ verb: "feedback", qitemId: "qitem-missing", actorSession: "maya@external", signal: "more" })).rejects.toMatchObject({ code: "qitem_not_found" });
    expect(actionLog.listForQitem(qitemId)).toEqual([]);
  });

  it("annotate rejects unknown qitem instead of creating a ghost audit row", async () => {
    const auditCountBefore = actionLog.countAll();
    try {
      await writeContract.act({
        verb: "annotate",
        qitemId: "qitem-missing",
        actorSession: "human@r",
        annotation: "operator note",
      });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(MissionControlWriteContractError);
      expect((err as MissionControlWriteContractError).code).toBe("qitem_not_found");
    }
    expect(actionLog.countAll()).toBe(auditCountBefore);
  });

  it("annotate rejects terminal qitems like other Mission Control actions", async () => {
    const qitemId = await seedQitem();
    await writeContract.act({ verb: "approve", qitemId, actorSession: "human@r" });
    const auditCountBefore = actionLog.countAll();
    try {
      await writeContract.act({
        verb: "annotate",
        qitemId,
        actorSession: "human@r",
        annotation: "late note",
      });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(MissionControlWriteContractError);
      expect((err as MissionControlWriteContractError).code).toBe("qitem_already_terminal");
    }
    expect(actionLog.countAll()).toBe(auditCountBefore);
  });

  it("rejects mutations on terminal items with qitem_already_terminal", async () => {
    const qitemId = await seedQitem();
    await writeContract.act({ verb: "approve", qitemId, actorSession: "human@r" });
    try {
      await writeContract.act({ verb: "approve", qitemId, actorSession: "human@r" });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(MissionControlWriteContractError);
      expect((err as MissionControlWriteContractError).code).toBe("qitem_already_terminal");
    }
  });

  it("rejects route/handoff without destinationSession", async () => {
    const qitemId = await seedQitem();
    try {
      await writeContract.act({ verb: "handoff", qitemId, actorSession: "human@r" });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(MissionControlWriteContractError);
      expect((err as MissionControlWriteContractError).code).toBe("destination_required");
    }
  });

  it("ATOMIC ROLLBACK: handoff with invalid destination rolls back source close + audit + new qitem", async () => {
    const failingRepo = new QueueRepository(db, bus, { validateRig: () => false });
    const failingContract = new MissionControlWriteContract({
      db,
      eventBus: bus,
      queueRepo: failingRepo,
      actionLog,
    });
    const qitemId = await seedQitem();
    const beforeState = queueRepo.getById(qitemId)?.state;
    const auditCountBefore = actionLog.countAll();
    const queueCountBefore = db.prepare(`SELECT COUNT(*) AS n FROM queue_items`).get() as { n: number };

    let threw = false;
    try {
      await failingContract.act({
        verb: "handoff",
        qitemId,
        actorSession: "human@r",
        destinationSession: "rejected@r",
      });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    // Rollback: source unchanged, no audit row, no orphan qitem.
    expect(queueRepo.getById(qitemId)?.state).toBe(beforeState);
    expect(actionLog.countAll()).toBe(auditCountBefore);
    const queueCountAfter = db.prepare(`SELECT COUNT(*) AS n FROM queue_items`).get() as { n: number };
    expect(queueCountAfter.n).toBe(queueCountBefore.n);
  });
});

// OPR.0.4.4.19 FR-7 — resolve + unpark (the packet's one genuine design cell).
describe("resolve verb (OPR.0.4.4.19 FR-7)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: QueueRepository;
  let actionLog: MissionControlActionLog;
  let writeContract: MissionControlWriteContract;
  let sentNudges: Array<{ session: string; text: string }>;
  let failTransport: boolean;

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, missionControlActionsSchema]);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    bus = new EventBus(db);
    sentNudges = [];
    failTransport = false;
    queueRepo = new QueueRepository(db, bus, {
      validateRig: () => true,
      transport: {
        send: async (session: string, text: string) => {
          if (failTransport) throw new Error("transport down");
          sentNudges.push({ session, text });
          return { ok: true, verified: true };
        },
      },
    });
    actionLog = new MissionControlActionLog(db);
    writeContract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo, actionLog });
  });

  afterEach(() => db.close());

  async function parkedQitem(): Promise<string> {
    const created = await queueRepo.create({
      sourceSession: "orch@rig",
      destinationSession: "driver@rig",
      body: "build the thing",
      nudge: false,
    });
    queueRepo.claim({ qitemId: created.qitemId, destinationSession: "driver@rig" });
    queueRepo.update({
      qitemId: created.qitemId,
      actorSession: "driver@rig",
      state: "blocked",
      blockedOn: "human-review@kernel",
      summary: "Which timing rule ships?",
      evidenceRef: "missions/x/OPTIONS.md",
    });
    return created.qitemId;
  }

  it("happy path: one transaction — blocked->in-progress, decision in transition_note + actor, audit row, events, owner nudge with decision text; NON-CLOSURE", async () => {
    const events: Array<{ type: string }> = [];
    bus.subscribe((e) => events.push(e));
    const qitemId = await parkedQitem();
    const decision = "Ship it with the 2-regime rule; timing per option B";

    const result = await writeContract.act({
      verb: "resolve",
      qitemId,
      actorSession: "human-review@kernel",
      decision,
    });

    const item = queueRepo.getById(qitemId)!;
    // Rail 4: back to the parked owner; no ownership change, no closure.
    expect(item.state).toBe("in-progress");
    expect(item.destinationSession).toBe("driver@rig");
    expect(item.closureReason).toBeNull();
    // Rail 2: decision text queryable forever in the transition log.
    const transitions = queueRepo.transitionLog.listForQitem(qitemId);
    const resolveTransition = transitions.find((t) => t.transitionNote === decision);
    expect(resolveTransition).toBeDefined();
    expect(resolveTransition!.actorSession).toBe("human-review@kernel");
    // Audit row (append-only) records the resolve.
    const audits = actionLog.listForQitem(qitemId);
    expect(audits.some((a) => a.actionVerb === "resolve" && a.reason === decision)).toBe(true);
    // F-pre/P2 refresh contract: queue.updated emitted for the unpark.
    expect(events.some((e) => e.type === "queue.updated")).toBe(true);
    expect(events.some((e) => e.type === "mission_control.action_executed")).toBe(true);
    // Owner nudge carries the decision text.
    expect(sentNudges).toHaveLength(1);
    expect(sentNudges[0]!.session).toBe("driver@rig");
    expect(sentNudges[0]!.text).toContain(decision);
    expect(sentNudges[0]!.text).toContain("a response is not approval");
    expect(sentNudges[0]!.text).toContain("attribution, not consent or authority");
    expect(result.createdQitemId).toBeNull(); // never a new potato
  });

  it.each(["external:qa-pass", "fold:review-complete", "auth:access-granted"])("resolves typed wait %s with evidence, audit and an owner nudge, not a human decision", async (blockedOn) => {
    const created = await queueRepo.create({ sourceSession: "orch@rig", destinationSession: "driver@rig", body: "work", nudge: false });
    queueRepo.update({ qitemId: created.qitemId, actorSession: "driver@rig", state: "blocked", blockedOn });
    const decision = "Verified the recorded condition against the result";
    const result = await writeContract.act({ verb: "resolve", qitemId: created.qitemId, actorSession: "orch@rig", decision });
    expect(queueRepo.getById(created.qitemId)).toMatchObject({ state: "in-progress", destinationSession: "driver@rig", closureReason: null });
    const transition = queueRepo.transitionLog.listForQitem(created.qitemId).find((t) => t.transitionNote?.includes(decision));
    expect(transition).toMatchObject({ actorSession: "orch@rig", transitionNote: `Blocker ${blockedOn} resolved: ${decision}` });
    expect(transition!.ownerNotificationKind).not.toBe("human-decision-resolved");
    expect(actionLog.listForQitem(created.qitemId).some((a) => a.actionVerb === "resolve" && a.reason === decision)).toBe(true);
    expect(sentNudges).toHaveLength(1);
    expect(sentNudges[0]).toMatchObject({ session: "driver@rig" });
    expect(sentNudges[0]!.text).toContain(`Blocker resolved on ${created.qitemId}`);
    expect(sentNudges[0]!.text).not.toContain("a response is not approval");
    expect(result.createdQitemId).toBeNull();
  });

  it.each(["external:", "fold:   ", "auth:", "unknown:gate"])("refuses malformed or unknown persisted blocker %s without effects", async (blockedOn) => {
    const qitemId = await parkedQitem();
    db.prepare("UPDATE queue_items SET blocked_on = ? WHERE qitem_id = ?").run(blockedOn, qitemId);
    const before = queueRepo.getById(qitemId);
    const transitions = queueRepo.transitionLog.listForQitem(qitemId);
    const audits = actionLog.listForQitem(qitemId);
    await expect(writeContract.act({ verb: "resolve", qitemId, actorSession: "orch@rig", decision: "evidence" }))
      .rejects.toMatchObject({ code: "qitem_not_leg1_parked" });
    expect(queueRepo.getById(qitemId)).toEqual(before);
    expect(queueRepo.transitionLog.listForQitem(qitemId)).toEqual(transitions);
    expect(actionLog.listForQitem(qitemId)).toEqual(audits);
    expect(sentNudges).toHaveLength(0);
  });

  it("empty/whitespace decision text is rejected (enforcement symmetry)", async () => {
    const qitemId = await parkedQitem();
    await expect(
      writeContract.act({ verb: "resolve", qitemId, actorSession: "human@kernel", decision: "   " })
    ).rejects.toMatchObject({ code: "decision_required" });
    await expect(
      writeContract.act({ verb: "resolve", qitemId, actorSession: "human@kernel" })
    ).rejects.toMatchObject({ code: "decision_required" });
  });

  it("resolve against a non-parked qitem is rejected naming the expected park shape", async () => {
    const created = await queueRepo.create({
      sourceSession: "a@rig", destinationSession: "b@rig", body: "x", nudge: false,
    });
    await expect(
      writeContract.act({ verb: "resolve", qitemId: created.qitemId, actorSession: "human@kernel", decision: "d" })
    ).rejects.toMatchObject({ code: "qitem_not_leg1_parked" });
  });

  it("resolve against a qitem blocked on ANOTHER QITEM is rejected (leg-1 shape only)", async () => {
    const blocker = await queueRepo.create({ sourceSession: "a@rig", destinationSession: "b@rig", body: "blocker", nudge: false });
    const item = await queueRepo.create({ sourceSession: "a@rig", destinationSession: "b@rig", body: "x", nudge: false });
    queueRepo.update({ qitemId: item.qitemId, actorSession: "b@rig", state: "blocked", blockedOn: blocker.qitemId });
    await expect(
      writeContract.act({ verb: "resolve", qitemId: item.qitemId, actorSession: "human@kernel", decision: "d" })
    ).rejects.toMatchObject({ code: "qitem_not_leg1_parked" });
  });

  it("idempotence: re-resolving an already-resolved item is a no-op error, not a double transition", async () => {
    const qitemId = await parkedQitem();
    await writeContract.act({ verb: "resolve", qitemId, actorSession: "human@kernel", decision: "first" });
    const transitionsAfterFirst = queueRepo.transitionLog.listForQitem(qitemId).length;
    await expect(
      writeContract.act({ verb: "resolve", qitemId, actorSession: "human@kernel", decision: "second" })
    ).rejects.toMatchObject({ code: "qitem_not_leg1_parked" });
    expect(queueRepo.transitionLog.listForQitem(qitemId)).toHaveLength(transitionsAfterFirst);
  });

  it("BR-8: the resolve commits even when the owner nudge transport fails", async () => {
    const qitemId = await parkedQitem();
    failTransport = true;
    const result = await writeContract.act({
      verb: "resolve", qitemId, actorSession: "human@kernel", decision: "commit anyway",
    });
    expect(queueRepo.getById(qitemId)!.state).toBe("in-progress");
    // Nudge outcome recorded via the existing last_nudge_* mechanics.
    expect(queueRepo.getById(qitemId)!.lastNudgeResult).toMatch(/^failed:/);
    expect(result.notifyAttempted).toBe(true);
  });

  it("the write contract has NO closure mapping for resolve: closure_reason stays null after resolve", async () => {
    const qitemId = await parkedQitem();
    await writeContract.act({ verb: "resolve", qitemId, actorSession: "human@kernel", decision: "d" });
    const item = queueRepo.getById(qitemId)!;
    expect(item.state).toBe("in-progress");
    expect(item.closureReason).toBeNull();
    expect(item.closureTarget).toBeNull();
  });
});
