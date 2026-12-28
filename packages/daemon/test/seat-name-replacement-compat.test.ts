import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { escalateUnclaimedReminder } from "../src/domain/parked-owner-escalation.js";
import { runWakeLadderTick } from "../src/domain/queue-wake-ladder.js";
import { runStuckSweep, createStuckSweepStatus, findingDedupTag, unroutableNoticeTag } from "../src/domain/queue-stuck-sweep.js";

const seat = "dev-maker@replacement", peer = "dev-peer@other", rescue = "dev-rescue@other", person = "alex@external";

// This file intentionally uses only APIs present on upstream c5c2b6e99 too. Run the identical file there as the
// reference for ordinary replacement: none of these cases performs an explicit rename.
describe.each(["seat replaced", "rig recreated", "rig archived", "stopped predecessor"])("unrenamed compatibility: %s", scenario => {
  let db: Database.Database, rigs: RigRepository, sessions: SessionRegistry, queue: QueueRepository;
  let rigId: string, oldId: string, eligible: boolean;
  beforeEach(() => {
    db = cloneAllMigrationsTestDb(); rigs = new RigRepository(db); sessions = new SessionRegistry(db);
    const rig = rigs.createRig("replacement"); rigId = rig.id;
    const old = rigs.addNode(rigId, "dev.maker", { runtime: "codex" }); oldId = old.id;
    sessions.markIntentionallyStopped(sessions.registerSession(oldId, seat).id);
    const other = rigs.createRig("other");
    for (const [name, address] of [["dev.peer", peer], ["dev.rescue", rescue]]) {
      const node = rigs.addNode(other.id, name!, { runtime: "codex" });
      const session = sessions.registerSession(node.id, address!);
      sessions.updateStatus(session.id, "running"); sessions.updateBinding(node.id, { tmuxSession: address!, tmuxPane: `%${node.id}` });
    }
    eligible = true;
    queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true,
      resolveSessionAddresses: address => sessions.sessionAddresses(address), loadHumanRegistry: () => ({ ok: true, entities: eligible ? [
        { entityId: "alex", class: "human" as const, address: person, displayName: "Alex", connectorBindings: [], prefs: {} }
      ] : [] }) });
    queue.attachOutbox(new OutboxHandler(db));
  });
  afterEach(() => db.close());

  function replace() {
    if (scenario === "seat replaced") rigs.deleteNode(oldId);
    else if (scenario === "rig recreated") rigs.deleteRig(rigId);
    else if (scenario === "rig archived") rigs.archiveRig(rigId);
    if (scenario !== "seat replaced") rigId = rigs.createRig("replacement").id;
    const node = rigs.addNode(rigId, "dev.maker", { runtime: "codex" });
    const session = sessions.registerSession(node.id, seat);
    if (scenario === "stopped predecessor") sessions.markIntentionallyStopped(session.id);
    else { sessions.updateStatus(session.id, "running"); sessions.updateBinding(node.id, { tmuxSession: seat, tmuxPane: "%replacement" }); }
    return node;
  }
  async function work() {
    const row = await queue.create({ sourceSession: seat, destinationSession: peer, body: "Owed work", nudge: false });
    const generation = `creator-${row.qitemId}`;
    db.prepare("INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES (?,?,(SELECT COALESCE(MAX(generation_ordinal),0)+1 FROM occupant_tenures WHERE node_id=?),?,'fresh')")
      .run(generation, oldId, oldId, generation);
    db.prepare("UPDATE queue_items SET minting_generation_uuid=? WHERE qitem_id=?").run(generation, row.qitemId);
    return row;
  }

  it("keeps inherited rows, returns, timers and deliveries usable by their unchanged name", async () => {
    const row=await queue.create({sourceSession:peer,destinationSession:seat,returnRoute:seat,body:"Still owned by name",nudge:false});
    const jobs=new WatchdogJobsRepository(db), job=jobs.register({policy:"workflow-keepalive",specYaml:`policy: workflow-keepalive\ntarget: ${seat}\n`,
      targetSession:seat,intervalSeconds:60,registeredBySession:seat});
    const outbox=new OutboxHandler(db),delivery=outbox.record({senderSession:peer,destinationSession:seat,body:"Still addressed"});
    replace();
    expect(queue.list({destinationSession:seat}).map(item=>item.qitemId)).toContain(row.qitemId);
    expect(jobs.getByIdOrThrow(job.jobId).targetSession).toBe(seat);
    expect(outbox.getById(delivery.outboxId)?.destinationSession).toBe(seat);
    queue.claim({qitemId:row.qitemId,destinationSession:seat});
    const handed=await queue.handoff({qitemId:row.qitemId,fromSession:seat,toSession:peer,nudge:false});
    expect(handed.created.returnRoute).toBe(seat);
  });

  it.each([false, true])("finds and automatically closes an old question's follow-up, stopped before replacement=%s", async stoppedBefore => {
    const question = await queue.create({ sourceSession: peer, destinationSession: seat, body: "Question", nudge: false,
      identityProvenance: "principal:v1", identityPrincipal: "fixture", lateAnswerRecipient: person });
    const stop = () => queue.stopLateAnswerWait(question.qitemId, peer, "fixture", person);
    if (stoppedBefore) stop();
    replace();
    const status = stop();
    expect(status.followUpId).toBe(`${status.deliveryId}-follow-up`);
    expect(queue.getById(status.followUpId!)).toMatchObject({ destinationSession: seat, state: "pending" });
    queue.update({ qitemId: question.qitemId, actorSession: seat, identityProvenance: "transport:v1", state: "done",
      closureReason: "no-follow-on", resolution: "The replacement seat's answer" });
    expect(queue.lateAnswerStatus(queue.getByIdOrThrow(question.qitemId))).toMatchObject({ hasAnswer: true, followUpId: status.followUpId });
    expect(queue.getById(status.deliveryId)).toMatchObject({ sourceSession: seat, body: "The replacement seat's answer" });
    expect(queue.getById(status.followUpId!)?.state).toBe("done");
  });

  it("sends the unclaimed reminder notice to the recorded creator name", async () => {
    const row = await work(); replace();
    expect(await escalateUnclaimedReminder(db, queue, { seat: peer, qitemIds: [row.qitemId], episodeKey: "replacement",
      deliveredAt: "2026-12-01T00:00:00Z" })).toEqual([seat]);
    expect(queue.list({ limit: 100 }).find(item => item.tags?.includes("parked-owner-escalation"))).toMatchObject({ destinationSession: seat });
  });

  it("a current-name replacement answers both conversation and late-answer readers", async () => {
    const question = await queue.create({ sourceSession: peer, destinationSession: seat, body: "Question", nudge: false,
      identityProvenance: "principal:v1", identityPrincipal: "fixture", lateAnswerRecipient: person,
      answerConversation: { id: "current-name", position: 0 } });
    replace();
    queue.update({ qitemId: question.qitemId, actorSession: seat, identityProvenance: "transport:v1", state: "done",
      closureReason: "no-follow-on", resolution: "Current-name answer" });
    const item = queue.getByIdOrThrow(question.qitemId);
    const close = queue.transitionLog.listForQitem(item.qitemId).find(t => t.state === "done")!;
    expect(queue.conversationAnswerResolution(item, close)).toBe("Current-name answer");
    expect(queue.lateAnswerStatus(item)).toMatchObject({ hasAnswer: true });
  });

  it("a current-name replacement receives a reply to its predecessor's human ask", async () => {
    const ask = await queue.create({ sourceSession: seat, destinationSession: person, body: "Which option?", nudge: false });
    replace();
    const reply = await queue.createHumanAnswer({ sourceSession: person, destinationSession: seat, body: "Small option", inboundReplyTo: ask.qitemId, nudge: false });
    expect(reply).toMatchObject({ destinationSession: seat, replyTo: ask.qitemId });
    expect(queue.getHumanAnswer(ask.qitemId, person)?.qitemId).toBe(reply.qitemId);
  });

  it("sends the held-sender notice to the recorded creator name", async () => {
    const row = await work(); replace();
    db.prepare("UPDATE queue_items SET last_nudge_result='retained:typing_guard',last_nudge_attempt=ts_created WHERE qitem_id=?").run(row.qitemId);
    await runWakeLadderTick({ db, queueRepo: queue, attemptWake: async () => "retained:typing_guard", resolveOrchestrator: () => rescue,
      now: new Date(Date.now() + 45 * 60_000), retryIntervalSeconds: 300, retryCap: 3, unconfirmedWindowMinutes: 30, swapGraceSeconds: 180, log: () => {} });
    expect(db.prepare("SELECT destination_session AS destination FROM outbox_entries WHERE body LIKE 'Your queue row % is held,%'").all()).toEqual([{ destination: seat }]);
  });

  it("leaves an existing unreachable notice where it is when operator settings change", async () => {
    const row = await work();
    const target = sessions.getSessionsForRig(rigs.findRigsByName("other")[0]!.id).find(s => s.sessionName === peer)!;
    sessions.clearBinding(target.nodeId); sessions.updateStatus(target.id, "detached");
    const sweep = (operator: string | null, recovery: string | null) => runStuckSweep({ db, queueRepo: queue, status: createStuckSweepStatus(),
      now: new Date(Date.now() + 90 * 60_000), isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => recovery,
      resolveOperatorSeat: () => operator, log: () => {} });
    await sweep(null, rescue);
    const tag = unroutableNoticeTag(seat, peer);
    const original = queue.list({ limit: 100 }).find(item => item.tags?.includes(tag))!;
    expect(original).toMatchObject({ destinationSession: rescue, state: "pending" });
    replace();
    await sweep("dev-new-operator@other", null);
    expect(queue.getById(original.qitemId)).toMatchObject({ destinationSession: rescue, state: "pending" });
    expect(queue.list({ limit: 100 }).filter(item => item.tags?.includes(tag))).toHaveLength(1);
    expect(queue.getById(row.qitemId)?.state).toBe("pending");
  });

  it("sends a failed parked-owner notice to the recorded creator name", async () => {
    const row = await work(); replace();
    queue.update({ qitemId: row.qitemId, actorSession: peer, state: "blocked", blockedOn: "external:fixture" });
    for (const note of ["parked-owner wake reserved: episode", "parked-owner wake delivery failed: episode; code retained_quota_full; input not_reached;"])
      queue.transitionLog.append({ qitemId: row.qitemId, state: "blocked", actorSession: "daemon@system", transitionNote: note });
    db.prepare("UPDATE queue_items SET last_nudge_result='failed: parked-owner wake delivery' WHERE qitem_id=?").run(row.qitemId);
    const result = await runStuckSweep({ db, queueRepo: queue, status: createStuckSweepStatus(), now: new Date(Date.now() + 90 * 60_000),
      isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => rescue, resolveOperatorSeat: () => null, log: () => {} });
    expect(result.outcome, JSON.stringify(result)).not.toBe("failed");
    expect(queue.list({ limit: 100 }).find(item => item.tags?.includes(findingDedupTag("parked-owner-no-input", row.qitemId))))
      .toMatchObject({ destinationSession: seat });
  });
});
