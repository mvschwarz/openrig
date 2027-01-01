import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { resolveSessionNodeId } from "../src/domain/queue-owner.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { SeatAddressIdentity } from "../src/domain/seat-address-identity.js";
import { withWatchdogReceipts } from "../src/domain/watchdog-delivery-receipts.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { WhoamiService } from "../src/domain/whoami-service.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { subscribe } from "../src/domain/stream-subscriptions.js";

const OLD = "dev-maker@demo";
const NEW = "build-maker@demo";
const OTHER = "review-reader@other";

describe("seat identity carries work while a released name belongs to its next holder", () => {
  let db: Database.Database;
  let rigs: RigRepository;
  let sessions: SessionRegistry;
  let queue: QueueRepository;
  let jobs: WatchdogJobsRepository;
  let identity: SeatAddressIdentity;
  let nodeId: string;
  let rigId: string;

  function seat(rigName: string, logicalId: string, address: string) {
    const rig = rigs.findRigsByName(rigName)[0] ?? rigs.createRig(rigName);
    const node = rigs.addNode(rig.id, logicalId, { runtime: "codex" });
    sessions.updateStatus(sessions.registerSession(node.id, address).id, "running");
    sessions.updateBinding(node.id, { tmuxSession: address, tmuxPane: "%1" });
    return node;
  }
  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    rigs = new RigRepository(db);
    sessions = new SessionRegistry(db);
    const maker = seat("demo", "dev.maker", OLD);
    nodeId = maker.id;
    rigId = maker.rigId;
    // A previous occupant's exact saved spelling remains historical when the current row is renamed.
    sessions.updateStatus(sessions.registerSession(maker.id, OLD).id, "running");
    seat("other", "review.reader", OTHER);
    queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true,
      resolveSessionAddresses: s => sessions.sessionAddresses(s),
      resolveOccupantGeneration: s => sessions.currentOccupantGenerationForSession(s) });
    jobs = new WatchdogJobsRepository(db);
    queue.attachWatchdogJobsRepository(jobs);
    identity = new SeatAddressIdentity(db, queue, jobs);
  });
  afterEach(() => db.close());
  const create = (destination: string, returnRoute?: string) => queue.create({ sourceSession: OLD,
    destinationSession: destination, returnRoute, body: "owned work", nudge: false });
  // The lifecycle owner supplies this synchronous mutation inside the identity transaction. No process is launched here.
  function changeName() {
    db.prepare("UPDATE nodes SET logical_id='build.maker' WHERE id=?").run(nodeId);
    db.prepare("UPDATE sessions SET session_name=? WHERE id=(SELECT id FROM sessions WHERE node_id=? ORDER BY id DESC LIMIT 1)")
      .run(NEW, nodeId);
    sessions.updateBinding(nodeId, { tmuxSession: NEW });
  }

  it("refuses a target subscription before carrying any work even when the source has no subscription", async () => {
    await create(OLD);
    subscribe(db, { readerSession: NEW, actor: OTHER });
    const plan = identity.preview(nodeId), before = db.serialize();
    expect(plan.references.readers).toEqual([]);
    expect(() => identity.carry(plan, NEW, "target-reader", changeName)).toThrow("The target already has a stream subscription");
    expect(db.serialize()).toEqual(before);
  });

  it.each([false, true])("inherits name-based rows, returns, timers and deliveries unless the predecessor released it: %s", async released => {
    const own = await create(OLD), away = await create(OTHER, OLD);
    const job = jobs.register({ policy: "workflow-keepalive", specYaml: `policy: workflow-keepalive\ntarget: ${OLD}\n`,
      targetSession: OLD, intervalSeconds: 60, registeredBySession: OLD });
    const outbox = new OutboxHandler(db), delivery = outbox.record({ senderSession: OTHER, destinationSession: OLD, body: "still owed" });
    const original = nodeId;
    if (released) identity.carry(identity.preview(original), NEW, "predecessor-release", changeName);
    rigs.deleteNode(original);
    nodeId = seat("demo", "dev.maker", OLD).id;
    if (released) {
      // Retained references to the released spelling still record A, never its later holder B.
      db.prepare("UPDATE queue_items SET destination_session=? WHERE qitem_id=?").run(OLD,own.qitemId);
      db.prepare("UPDATE queue_items SET return_route=? WHERE qitem_id=?").run(OLD,away.qitemId);
      db.prepare("UPDATE watchdog_jobs SET target_session=? WHERE job_id=?").run(OLD,job.jobId);
      db.prepare("UPDATE outbox_entries SET destination_session=? WHERE outbox_id=?").run(OLD,delivery.outboxId);
    }
    if (!released) expect(queue.list({ destinationSession: OLD }).map(row=>row.qitemId)).toContain(own.qitemId);
    const plan = identity.preview(nodeId);
    expect(plan.rows.map(row => row.qitemId).sort()).toEqual(released ? [] : [own.qitemId,away.qitemId].sort());
    expect(plan.jobs.map(row => row.jobId)).toEqual(released ? [] : [job.jobId]);
    expect(plan.deliveries.map(row => row.outboxId)).toEqual(released ? [] : [delivery.outboxId]);
    identity.carry(plan, NEW, "replacement-release", changeName);
    expect(queue.getById(own.qitemId)?.destinationSession).toBe(released ? OLD : NEW);
    expect(queue.getById(away.qitemId)?.returnRoute).toBe(released ? OLD : NEW);
    expect(jobs.getByIdOrThrow(job.jobId).targetSession).toBe(released ? OLD : NEW);
    expect(outbox.getById(delivery.outboxId)?.destinationSession).toBe(released ? OLD : NEW);
  });

  it("previews without writes, preserves claims and cross-rig returns, and frees the spelling without an alias", async () => {
    const own = await create(OLD);
    queue.claim({ qitemId: own.qitemId, destinationSession: OLD });
    const away = await create(OTHER, OLD);
    const closed = await create(OTHER, OLD);
    queue.update({ qitemId: closed.qitemId, actorSession: OTHER, state: "done", closureReason: "no-follow-on" });
    const before = queue.getById(own.qitemId)!;
    const claimStamp = db.prepare("SELECT claimed_by_generation_uuid FROM queue_items WHERE qitem_id=?").get(own.qitemId);
    const histories = queue.listTransitions(own.qitemId);
    const changes = db.prepare("SELECT total_changes() AS n").get();
    const preview = identity.preview(nodeId);
    expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
    expect(preview.rows.map(r => r.qitemId).sort()).toEqual([own.qitemId, away.qitemId].sort());
    identity.carry(preview, NEW, "rename-one", changeName);
    const whoami = new WhoamiService({ db, rigRepo: rigs, sessionRegistry: sessions,
      transcriptStore: new TranscriptStore({ enabled: false, transcriptsRoot: "identity-test-transcripts" }) });
    expect(sessions.resolveAddress(OLD)).toBeNull();
    expect(resolveSessionNodeId(db, OLD)).toBeNull();
    expect(whoami.resolve({ sessionName: OLD, compact: true })).toBeNull();
    expect(sessions.carriesSessionName(OLD)).toBe(false);
    expect(sessions.currentOccupantGenerationForSession(OLD)).toBeNull();
    expect(sessions.findResumeContextByName(OLD)).toBeNull();
    expect(sessions.senderIsSendable(OLD)).toBe(false);
    const next = seat("demo", "dev.maker", OLD);
    expect(next.rigId).toBe(rigId);
    expect(sessions.resolveAddress(OLD)?.nodeId).toBe(next.id);
    expect(resolveSessionNodeId(db, OLD)).toBe(next.id);
    expect(whoami.resolve({ sessionName: OLD, compact: true })?.identity.nodeId).toBe(next.id);
    expect(sessions.resolveAddress(NEW)?.nodeId).toBe(nodeId);
    expect(queue.list({ destinationSession: OLD })).toEqual([]);
    expect(queue.getById(own.qitemId)).toMatchObject({ destinationSession: NEW, state: "in-progress", claimedAt: before.claimedAt });
    expect(db.prepare("SELECT claimed_by_generation_uuid FROM queue_items WHERE qitem_id=?").get(own.qitemId)).toEqual(claimStamp);
    expect(queue.getById(away.qitemId)).toMatchObject({ returnRoute: NEW, sourceSession: OLD });
    expect(queue.getById(closed.qitemId)).toMatchObject({ returnRoute: OLD, sourceSession: OLD });
    const successor = await queue.create({ sourceSession: OTHER, destinationSession: OTHER, body: "later follow-up",
      handedOffFrom: closed.qitemId, nudge: false });
    expect(successor.returnRoute).toBe(NEW);
    expect(queue.listTransitions(own.qitemId).slice(0, histories.length)).toEqual(histories);
    expect((await create(OLD)).destinationSession).toBe(OLD);
    expect(identity.preview(nodeId).rows.some(r => r.qitemId === own.qitemId)).toBe(true);
    expect(identity.preview(next.id).rows.some(r => r.qitemId === own.qitemId)).toBe(false);
    const afterRetry = queue.listTransitions(own.qitemId);
    identity.carry(preview, NEW, "rename-one", () => { throw new Error("must not run on retry"); });
    expect(queue.listTransitions(own.qitemId)).toEqual(afterRetry);
    expect(() => identity.carry(preview, OLD, "rename-one", changeName)).toThrow(/reused/);
  });

  it("refuses new work or a changed claim after preview and rolls every write back on interruption", async () => {
    const own = await create(OLD);
    const plan = identity.preview(nodeId);
    queue.claim({ qitemId: own.qitemId, destinationSession: OLD });
    expect(() => identity.carry(plan, NEW, "stale", changeName)).toThrow(/changed/);
    const fresh = identity.preview(nodeId);
    expect(() => identity.carry(fresh, NEW, "no-name-change", () => {})).toThrow(/identity was not changed/);
    expect(() => identity.carry(fresh, NEW, "interrupted", () => { changeName(); throw new Error("interrupted"); })).toThrow("interrupted");
    expect(sessions.resolveAddress(OLD)?.nodeId).toBe(nodeId);
    expect(queue.getById(own.qitemId)?.destinationSession).toBe(OLD);
    expect(identity.preview(nodeId)).toEqual(fresh);
    await create(OLD);
    expect(() => identity.carry(fresh, NEW, "new-work", changeName)).toThrow(/changed/);
  });

  it("refuses an occupied target and ambiguous legacy ownership, without assigning either by spelling", async () => {
    const own = await create(OLD);
    const preview = identity.preview(nodeId);
    expect(() => identity.carry(preview, OTHER, "occupied", changeName)).toThrow(/conflict/);
    const competing = rigs.addNode(rigId, "legacy.other", { runtime: "codex" });
    // Historical legacy import: the competing seat saved this exact raw address, never released it.
    db.prepare(`INSERT INTO sessions(id,node_id,session_name,status) VALUES ('legacy-saved',?,?,'exited')`).run(competing.id, OLD);
    expect(() => identity.preview(nodeId)).toThrow(/ambiguous/);
    expect(queue.getById(own.qitemId)?.destinationSession).toBe(OLD);
  });

  it("adopts only unambiguous unpinned legacy work and keeps its identity on subsequent carries", async () => {
    const own = await create(OLD);
    db.prepare("DELETE FROM queue_seat_owners WHERE qitem_id=?").run(own.qitemId);
    identity.carry(identity.preview(nodeId), NEW, "legacy", changeName);
    const next = seat("demo", "dev.maker", OLD);
    expect(queue.getById(own.qitemId)?.destinationSession).toBe(NEW);
    expect(identity.preview(next.id).rows).toEqual([]);
    expect(identity.preview(nodeId).rows.map(r => r.qitemId)).toContain(own.qitemId);
  });

  it("keeps main's inherited route behavior for a generation that has not been renamed", async () => {
    const historical = await create(OTHER, OLD);
    queue.update({ qitemId: historical.qitemId, actorSession: OTHER, state: "done", closureReason: "no-follow-on" });
    db.prepare("UPDATE rigs SET archived_at='2026-12-26T00:00:00Z' WHERE id=?").run(rigId);
    const successor = await queue.create({ sourceSession: OTHER, destinationSession: OTHER, handedOffFrom: historical.qitemId,
      body: "ordinary generation replacement", nudge: false });
    expect(successor.returnRoute).toBe(OLD);
  });

  it("does not give a legacy closed row's unbound return to a later holder of its spelling", async () => {
    const historical = await create(OTHER, OLD);
    queue.update({ qitemId: historical.qitemId, actorSession: OTHER, state: "done", closureReason: "no-follow-on" });
    db.prepare("DELETE FROM queue_seat_owners WHERE qitem_id=?").run(historical.qitemId);
    identity.carry(identity.preview(nodeId), NEW, "legacy-closed", changeName);
    seat("demo", "dev.maker", OLD);
    const before = queue.list().length;
    await expect(queue.create({ sourceSession: OTHER, destinationSession: OTHER, handedOffFrom: historical.qitemId,
      body: "follow-up without a known return owner", nudge: false })).rejects.toMatchObject({ code: "return_route_identity_unknown" });
    expect(queue.list()).toHaveLength(before);
    const explicit = await queue.create({ sourceSession: OTHER, destinationSession: OTHER, handedOffFrom: historical.qitemId,
      returnRoute: NEW, body: "explicit return owner", nudge: false });
    expect(explicit.returnRoute).toBe(NEW);
  });

  it("keeps parked timers' identity, deadline, generation and history, including stopped jobs that can resume", async () => {
    const own = await create(OLD);
    queue.update({ qitemId: own.qitemId, actorSession: OLD, state: "blocked", blockedOn: "external:test",
      wakeAfterSeconds: 3600, transitionNote: "resume the same work" });
    const stopped = jobs.register({ policy: "workflow-keepalive", specYaml: `policy: workflow-keepalive\ntarget: ${OLD}\n`,
      targetSession: OLD, intervalSeconds: 60, registeredBySession: OLD });
    jobs.stop(stopped.jobId);
    const before = jobs.listAll();
    identity.carry(identity.preview(nodeId), NEW, "timers", changeName);
    expect(queue.getById(own.qitemId)).toMatchObject({ destinationSession: NEW, state: "blocked", blockedOn: "external:test" });
    for (const prior of before) {
      const now = jobs.getByIdOrThrow(prior.jobId);
      expect(now).toMatchObject({ targetSession: NEW, intervalSeconds: prior.intervalSeconds, state: prior.state,
        registeredAt: prior.registeredAt, lastEvaluationAt: prior.lastEvaluationAt, lastFireAt: prior.lastFireAt,
        targetGeneration: prior.targetGeneration, registeredBySession: OLD });
    }
  });


  it.each(["pending", "in-progress", "blocked"] as const)("reactivates closed work for its original seat into %s after name reuse", async target => {
    const closed = [];
    for (const state of ["failed", "denied", "canceled", "done"] as const) {
      const row = await create(OLD, OLD);
      queue.update({ qitemId: row.qitemId, actorSession: OLD, state,
        ...(state === "done" ? { closureReason: "no-follow-on" as const } : {}) });
      closed.push({ row, state, history: queue.listTransitions(row.qitemId) });
    }
    identity.carry(identity.preview(nodeId), NEW, "reopen", changeName);
    seat("demo", "dev.maker", OLD);
    for (const { row, state, history } of closed) {
      // A rename never rewrites the historical closed row or its transitions.
      expect(queue.getById(row.qitemId)).toMatchObject({ destinationSession: OLD, returnRoute: OLD, state });
      expect(queue.listTransitions(row.qitemId)).toEqual(history);
      queue.update({ qitemId: row.qitemId, actorSession: OTHER, state: target,
        ...(state === "done" || state === "canceled" ? { reopen: true } : {}),
        ...(target === "blocked" ? { blockedOn: "external:resume", wakeAfterSeconds: 60 } : {}),
        transitionNote: "resume original owner's work" });
      expect(queue.getById(row.qitemId)).toMatchObject({ destinationSession: NEW, returnRoute: NEW, state: target });
      if (target === "in-progress") expect(queue.claimedByCurrentOccupant(row.qitemId)).toBe(true);
      if (target === "blocked") expect(jobs.listAll().find(j => j.specYaml.includes(row.qitemId))?.targetSession).toBe(NEW);
    }
    expect(queue.list({ destinationSession: OLD })).toEqual([]);
  });

  it("refuses reactivation with a lost historical owner without giving its work to a later holder", async () => {
    const unknown = await create(OLD);
    const unavailable = await create(OLD);
    for (const row of [unknown, unavailable]) queue.update({ qitemId: row.qitemId, actorSession: OLD, state: "failed" });
    db.prepare("DELETE FROM queue_seat_owners WHERE qitem_id=?").run(unknown.qitemId);
    identity.carry(identity.preview(nodeId), NEW, "reactivation-owner", changeName);
    seat("demo", "dev.maker", OLD);
    const before = queue.getById(unknown.qitemId);
    expect(() => queue.update({ qitemId: unknown.qitemId, actorSession: OTHER, state: "pending" }))
      .toThrowError(expect.objectContaining({ code: "destination_identity_unknown" }));
    expect(queue.getById(unknown.qitemId)).toEqual(before);
    db.prepare("UPDATE nodes SET logical_id='unavailable.maker' WHERE id=?").run(nodeId);
    sessions.updateBinding(nodeId, { tmuxSession: OLD });
    expect(() => queue.update({ qitemId: unavailable.qitemId, actorSession: OTHER, state: "pending" }))
      .toThrowError(expect.objectContaining({ code: "destination_seat_unavailable" }));
    expect(queue.getById(unavailable.qitemId)?.state).toBe("failed");
  });

  it("honors a new explicit unbound return route at a freed name during handoff", async () => {
    identity.carry(identity.preview(nodeId), NEW, "explicit-return", changeName);
    // Explicitly authored after release, before another seat takes the name; not a legacy reference.
    const explicit = await create(OTHER, OLD);
    const result = await queue.handoff({ qitemId: explicit.qitemId, fromSession: OTHER, toSession: NEW, nudge: false });
    expect(result.created.returnRoute).toBe(OLD);
    expect(result.closed.state).toBe("handed-off");
  });

  it.each(["unknown", "unavailable"] as const)("retains an unreleased current return name and offers recovery for a released unknown name (%s)", async reason => {
    const source = await create(OTHER, OLD);
    if (reason === "unknown") db.prepare("DELETE FROM queue_seat_owners WHERE qitem_id=?").run(source.qitemId);
    // This open historical reference cannot be identified for an actual cutover when it lacks a pin. Model its
    // already-released legacy spelling at the recovery seam rather than letting preview adopt it first.
    if (reason === "unknown") {
      db.prepare("INSERT INTO seat_address_releases(node_id,address,rename_id) VALUES (?,?,?)").run(nodeId, OLD, "historical-release");
    } else {
      identity.carry(identity.preview(nodeId), NEW, "unavailable-return", changeName);
      db.prepare("UPDATE rigs SET archived_at='2026-12-26T00:00:00Z' WHERE id=?").run(rigId);
    }
    const count = queue.list().length;
    if (reason === "unavailable") {
      const result = await queue.handoff({ qitemId: source.qitemId, fromSession: OTHER, toSession: OTHER, nudge: false });
      expect(result.created.returnRoute).toBe(NEW);
      expect(result.closed.state).toBe("handed-off");
      return;
    }
    await expect(queue.handoff({ qitemId: source.qitemId, fromSession: OTHER, toSession: OTHER, nudge: false }))
      .rejects.toMatchObject({ code: "return_route_identity_unknown",
        message: expect.stringContaining("rig queue create --destination <seat> --return-route <address> --body-file <file>") });
    expect(queue.list()).toHaveLength(count);
    expect(queue.getById(source.qitemId)?.state).toBe("pending");
    const successor = await queue.create({ sourceSession: OTHER, destinationSession: OTHER, returnRoute: OTHER,
      body: "explicit recovery of original work", nudge: false });
    queue.update({ qitemId: source.qitemId, actorSession: OTHER, state: "canceled", closureReason: "superseded", closureTarget: successor.qitemId });
    expect(queue.getById(source.qitemId)).toMatchObject({ state: "canceled", closureReason: "superseded", closureTarget: successor.qitemId });
    expect(successor.returnRoute).toBe(OTHER);
  });

  it("keeps an outbox destination unchanged when its owner cannot be stored, and never redirects in-flight custody", () => {
    const outbox = new OutboxHandler(db);
    const row = outbox.record({ senderSession: OTHER, destinationSession: OLD, body: "owed work" });
    db.exec("CREATE TRIGGER reject_owner_update BEFORE UPDATE ON outbox_seat_owners BEGIN SELECT RAISE(ABORT, 'owner unavailable'); END");
    expect(() => outbox.retargetUnstarted(row.outboxId, OTHER)).toThrow("owner unavailable");
    expect(outbox.getById(row.outboxId)?.destinationSession).toBe(OLD);
    db.exec("DROP TRIGGER reject_owner_update");
    outbox.claimForDelivery(row.outboxId);
    expect(outbox.retargetUnstarted(row.outboxId, OTHER)).toBe(false);
    expect(outbox.getById(row.outboxId)).toMatchObject({ destinationSession: OLD, deliveryState: "sending" });
  });

  it.each([false, true])("pins a watchdog delivery to its actual recipient (queue-only=%s)", async queueOnly => {
    const outbox = new OutboxHandler(db);
    const id = "watchdog-occurrence-moved-owner";
    outbox.record({ outboxId: id, senderSession: "watchdog@system", destinationSession: OLD, body: "owed work" });
    // A real rolled-back no-input claim is still owed, with attempts=0 under its original occurrence id.
    db.prepare("UPDATE outbox_entries SET guard_delivery=? WHERE outbox_id=?")
      .run(JSON.stringify({ watchdog: { attempts: 0, message: "owed work" } }), id);
    const deliver = withWatchdogReceipts(async () => queueOnly
      ? { status: "ok", code: "queued_as_row", targetSession: OTHER, queuedQitemId: "qitem-written" }
      : { status: "failed", recipientChanged: true, sent: false, inputPhase: "not_reached" },
      { outbox, isQueueOnlySeat: () => queueOnly });
    await deliver({ targetSession: OTHER, message: "owed work" },
      { jobId: "moved-owner", occurrenceId: "moved-owner", policy: "edge-artifact-required" });
    expect(outbox.getById(id)).toMatchObject({ destinationSession: OTHER, deliveryState: queueOnly ? "delivered" : "pending" });
    if (queueOnly) {
      expect(db.prepare("SELECT destination_node_id FROM outbox_seat_owners WHERE outbox_id=?").get(id))
        .toEqual({ destination_node_id: sessions.resolveAddress(OTHER)!.nodeId });
    } else {
      expect(identity.preview(nodeId).deliveries).toEqual([]);
      expect(identity.preview(sessions.resolveAddress(OTHER)!.nodeId).deliveries.map(d => d.outboxId)).toEqual([id]);
      identity.carry(identity.preview(nodeId), NEW, "moved-delivery", changeName);
      expect(outbox.getById(id)?.destinationSession).toBe(OTHER);
    }
  });

  it("carries owed outbox messages and held guard identity, while an uncertain send blocks the whole cutover", () => {
    const outbox = new OutboxHandler(db);
    const pending = outbox.record({ senderSession: OTHER, destinationSession: OLD, body: "pending work" });
    const held = outbox.record({ senderSession: OTHER, destinationSession: OLD, body: "held work" });
    outbox.retain({ outboxId: held.outboxId, senderSession: OTHER, destinationSession: OLD, body: "held work" },
      { nodeId, session: OLD, occupant: "same-occupant", pane: "%1" });
    const uncertain = outbox.record({ senderSession: OTHER, destinationSession: OLD, body: "in flight" });
    outbox.claimForDelivery(uncertain.outboxId);
    const blocked = identity.preview(nodeId);
    expect(blocked.blocked).toEqual([{ kind: "delivery", id: uncertain.outboxId, reason: expect.stringContaining("sending") }]);
    expect(() => identity.carry(blocked, NEW, "unsettled", changeName)).toThrow(/unresolved deliveries/);
    expect(outbox.getById(pending.outboxId)?.destinationSession).toBe(OLD);
    outbox.finalizeDelivery(uncertain.outboxId, "delivered");
    const original = outbox.getById(held.outboxId)!;
    identity.carry(identity.preview(nodeId), NEW, "deliveries", changeName);
    expect(outbox.getById(pending.outboxId)).toMatchObject({ destinationSession: NEW, deliveryState: "pending", body: "pending work" });
    expect(outbox.getById(held.outboxId)).toEqual({ ...original, destinationSession: NEW, guardBinding: { ...original.guardBinding!, session: NEW } });
    expect(outbox.getById(uncertain.outboxId)).toMatchObject({ destinationSession: OLD, deliveryState: "delivered" });
  });
});
