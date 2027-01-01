import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { queueRoutes } from "../src/routes/queue.js";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { SeatAddressIdentity, queueCreatorAddress } from "../src/domain/seat-address-identity.js";
import { unclaimedReminderRecipient } from "../src/domain/parked-owner-escalation.js";
import { subscribe, listSubscriptions, readPage } from "../src/domain/stream-subscriptions.js";
import { StreamStore } from "../src/domain/stream-store.js";
import { unappliedDispositions } from "../src/domain/stream-dispositions.js";
import { lastMeaningfulTransition } from "../src/domain/queue-waiting.js";
import { pruneStreamItems } from "../src/domain/queue-retention.js";
import { runWakeLadderTick } from "../src/domain/queue-wake-ladder.js";
import { SeatRenameLifecycle } from "../src/domain/seat-rename-lifecycle.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { eraseQueue } from "../src/domain/queue-erasure.js";
import { stagePull } from "../src/domain/queue-pull.js";
import { waitForInboxWork } from "../src/domain/queue-inbox-wait.js";
import { pinSlackConversationOwner, slackSeatNode, slackSeatBindingFacts } from "../src/domain/gateway/slack/seat-identity.js";
import { ThreadSeatMap } from "../src/domain/gateway/slack/thread-seat-map.js";
import { runStuckSweep, createStuckSweepStatus, STUCK_SWEEP_FINDING_TAG, findingDedupTag } from "../src/domain/queue-stuck-sweep.js";

const OLD = "dev-maker@demo", NEW = "build-maker@demo", PEER = "dev-peer@other";

describe("rename preserves the owner of returns and publishes committed work", () => {
  let db: Database.Database, rigs: RigRepository, sessions: SessionRegistry, bus: EventBus;
  let queue: QueueRepository, identity: SeatAddressIdentity, service: SeatRenameLifecycle;
  let rigId: string, nodeId: string, home: string;

  function add(rigName: string, logicalId: string) {
    const rig = rigs.findRigsByName(rigName)[0] ?? rigs.createRig(rigName);
    const [namespace, member] = logicalId.split(".");
    const pods = new PodRepository(db);
    const pod = pods.getPodByNamespace(rig.id, namespace!) ?? pods.createPod(rig.id, namespace!, namespace!);
    const node = rigs.addNode(rig.id, logicalId, { runtime: "codex", podId: pod.id, cwd: home,
      launchRecipe: { version: 1, rigRoot: home, rigSpec: { version: "1", name: rigName, pods: [{ id: namespace!, label: namespace!,
        members: [{ id: member!, agentRef: "worker", profile: "default", runtime: "codex", cwd: home }], edges: [] }], edges: [] } } });
    const session = sessions.registerSession(node.id, `${logicalId.replaceAll(".", "-")}@${rigName}`);
    sessions.markIntentionallyStopped(session.id);
    return node;
  }
  beforeEach(() => {
    db = cloneAllMigrationsTestDb(); rigs = new RigRepository(db); sessions = new SessionRegistry(db); bus = new EventBus(db);
    home = mkdtempSync(join(tmpdir(), "rename-return-"));
    const node = add("demo", "dev.maker"); nodeId = node.id; rigId = node.rigId;
    add("other", "dev.peer");
    queue = new QueueRepository(db, bus, { validateRig: () => true,
      resolveSessionAddresses: address => sessions.sessionAddresses(address) });
    identity = new SeatAddressIdentity(db, queue, new WatchdogJobsRepository(db));
    service = new SeatRenameLifecycle(db, identity, new SeatDeliveryGuard(db, address => resolveGuardTarget(db, address)),
      { probeSession: async () => ({ state: "absent" }) }, { topologyRoot: () => join(home, "topology") });
  });
  afterEach(() => { vi.useRealTimers(); db.close(); rmSync(home, { recursive: true, force: true }); });
  const rename = async () => service.apply({ renameId: "rename-owner", plan: await service.preview(nodeId, "build.maker"),
    reason: "change role", actor: "operator@demo" });
  const stampCreator = (id: string, node: string, generation: string) => {
    db.prepare("INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES (?,?,(SELECT COALESCE(MAX(generation_ordinal),0)+1 FROM occupant_tenures WHERE node_id=?),?,'fresh')").run(generation,node,node,generation);
    db.prepare("UPDATE queue_items SET minting_generation_uuid=? WHERE qitem_id=?").run(generation,id);
  };
  const closedReturn = async () => {
    const row = await queue.create({ sourceSession: PEER, destinationSession: PEER, returnRoute: OLD, body: "external follow-up", nudge: false });
    queue.update({ qitemId: row.qitemId, actorSession: PEER, state: "done", closureReason: "no-follow-on" });
    return row;
  };

  it.each(["predecessor", "unbound", "no pin", "released"])("keeps a closed answer reachable for its replacement asker: %s", async kind => {
    const person = "alex@external", original = nodeId;
    if (kind === "released") await rename();
    rigs.deleteNode(original); const replacement = add("demo", "dev.maker");
    const qa = new QueueRepository(db,bus,{validateRig:()=>true,loadHumanRegistry:()=>({ok:true,entities:[
      {entityId:"alex",class:"human",address:person,displayName:"Alex",connectorBindings:[],prefs:{}}]})});
    const ask = await qa.create({sourceSession:OLD,destinationSession:person,body:"Pick one",nudge:false});
    const answer = await qa.createHumanAnswer({sourceSession:person,destinationSession:OLD,body:"Small option",inboundReplyTo:ask.qitemId,nudge:false});
    db.prepare("UPDATE queue_seat_owners SET destination_node_id=? WHERE qitem_id=?").run(kind === "unbound" ? null : original,answer.qitemId);
    if (kind === "no pin") db.prepare("DELETE FROM queue_seat_owners WHERE qitem_id=?").run(answer.qitemId);
    qa.update({qitemId:answer.qitemId,actorSession:OLD,state:"done",closureReason:"no-follow-on"});
    const historical = db.prepare("SELECT * FROM queue_items WHERE qitem_id=?").get(answer.qitemId);
    await service.apply({renameId:"replacement-answer",plan:await service.preview(replacement.id,"ops.maker"),reason:"role",actor:"operator@demo"});
    expect(qa.getHumanAnswer(ask.qitemId,person)?.body ?? null).toBe(kind === "released" ? null : "Small option");
    if (kind !== "released") {
      expect(qa.listHumanAnswers(ask.qitemId,person).map(row=>row.qitemId)).toContain(answer.qitemId);
    }
    add("demo","dev.maker");
    const unrelated = await qa.create({sourceSession:person,destinationSession:OLD,body:"For the later holder",inboundReplyTo:ask.qitemId,tags:["human-answer"],nudge:false});
    expect(qa.answersForAsk(ask.qitemId).map(row=>row.qitemId)).not.toContain(unrelated.qitemId);
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id=?").get(answer.qitemId)).toEqual(historical);
  });

  it("keeps pre-rename unread stream matches once in order across two renames without claiming later old-name items", async () => {
    subscribe(db,{readerSession:OLD,actor:OLD},"2020-01-01T00:00:00.000Z");
    const stream = new StreamStore(db,bus);
    stream.emit({streamItemId:"already-read",sourceSession:PEER,body:"read",hintDestination:OLD});
    expect(readPage(db,OLD)!.items.map(item=>item.streamItemId)).toEqual(["already-read"]);
    stream.emit({streamItemId:"before-addressed",sourceSession:PEER,body:"first unread",hintDestination:OLD});
    stream.emit({streamItemId:"before-tagged",sourceSession:PEER,body:"second unread",hintTags:["dev.maker"]});
    const historical = db.prepare("SELECT * FROM stream_items ORDER BY rowid").all();
    await rename(); add("demo","dev.maker");
    stream.emit({streamItemId:"later-old",sourceSession:PEER,body:"next holder",hintDestination:OLD});
    stream.emit({streamItemId:"middle",sourceSession:PEER,body:"third unread",hintDestination:NEW});
    await service.apply({renameId:"reader-again",plan:await service.preview(nodeId,"ops.maker"),reason:"role",actor:"operator@demo"});
    const current="ops-maker@demo";
    expect(listSubscriptions(db).find(item=>item.readerSession===current)?.unread.items).toBe(3);
    expect(readPage(db,current,{limit:1})!.items.map(item=>item.streamItemId)).toEqual(["before-addressed"]);
    expect(readPage(db,current)!.items.map(item=>item.streamItemId)).toEqual(["before-tagged","middle"]);
    expect(readPage(db,current)!.items).toEqual([]);
    subscribe(db,{readerSession:OLD,actor:OLD},"2020-01-01T00:00:00.000Z");
    expect(readPage(db,OLD)!.items.map(item=>item.streamItemId)).toContain("later-old");
    expect(db.prepare("SELECT * FROM stream_items ORDER BY rowid LIMIT 3").all()).toEqual(historical);
  });

  it.each(["predecessor", "unbound"].flatMap(pin => ["removed", "archived"].map(end => ({ pin, end }))))(
    "keeps inherited closed answers after the replacement is $end with a $pin pin", async ({ pin, end }) => {
      const person = "alex@external", original = nodeId;
      const qa = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [
        { entityId: "alex", class: "human", address: person, displayName: "Alex", connectorBindings: [], prefs: {} }] }) });
      const ask = await qa.create({ sourceSession: OLD, destinationSession: person, body: "Pick one", nudge: false });
      if (pin === "unbound") rigs.deleteNode(original);
      const answer = await qa.createHumanAnswer({ sourceSession: person, destinationSession: OLD, body: "Small option", inboundReplyTo: ask.qitemId, nudge: false });
      qa.update({ qitemId: answer.qitemId, actorSession: OLD, state: "done", closureReason: "no-follow-on" });
      const historical = db.prepare("SELECT * FROM queue_items WHERE qitem_id=?").get(answer.qitemId);
      if (pin === "predecessor") rigs.deleteNode(original);
      const replacement = add("demo", "dev.maker");
      await service.apply({ renameId: "removed-answer", plan: await service.preview(replacement.id, "ops.maker"), reason: "role", actor: "operator@demo" });
      expect(qa.getHumanAnswer(ask.qitemId, person)?.qitemId).toBe(answer.qitemId);
      if (end === "removed") rigs.deleteNode(replacement.id); else rigs.archiveRig(rigId);
      expect(qa.getHumanAnswer(ask.qitemId, person)?.qitemId).toBe(answer.qitemId);
      expect(qa.listHumanAnswers(ask.qitemId, person).map(row => row.qitemId)).toEqual([answer.qitemId]);
      expect(qa.answersForAsk(ask.qitemId).map(row => row.qitemId)).toEqual([answer.qitemId]);
      expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id=?").get(answer.qitemId)).toEqual(historical);
    });

  it("still reads new stream items after retention removes every cutover row", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const stream = new StreamStore(db, bus);
    subscribe(db, { readerSession: OLD, actor: OLD }, "2020-01-01T00:00:00.000Z");
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    stream.emit({ streamItemId: "retired-cutover", sourceSession: PEER, body: "old match", hintDestination: OLD });
    await rename();
    const pruned = pruneStreamItems(db, { nowIso: "2050-01-01T00:00:00.000Z", streamRetentionDays: 1 });
    expect(pruned.deletedRows).toBe(1);
    vi.setSystemTime(new Date("2050-01-01T00:00:00.000Z"));
    stream.emit({ streamItemId: "after-retention", sourceSession: PEER, body: "new match", hintDestination: NEW });
    expect(readPage(db, NEW)!.items.map(item => item.streamItemId)).toEqual(["after-retention"]);
  });

  it("does not acquire a released name's earlier unread items", async () => {
    const stream = new StreamStore(db, bus), other = add("demo", "build.maker");
    subscribe(db, { readerSession: OLD, actor: OLD }, "2020-01-01T00:00:00.000Z");
    subscribe(db, { readerSession: NEW, actor: NEW }, "2020-01-01T00:00:00.000Z");
    stream.emit({ streamItemId: "other-unread", sourceSession: PEER, body: "other", hintDestination: NEW });
    await service.apply({ renameId: "other-releases", plan: await service.preview(other.id, "ops.maker"), reason: "role", actor: "operator@demo" });
    await rename();
    stream.emit({ streamItemId: "mine-after", sourceSession: PEER, body: "mine", hintDestination: NEW });
    expect(listSubscriptions(db).find(s => s.readerSession === NEW)?.unread.items).toBe(1);
    expect(readPage(db, NEW)!.items.map(item => item.streamItemId)).toEqual(["mine-after"]);
    expect(readPage(db, "ops-maker@demo")!.items.map(item => item.streamItemId)).toEqual(["other-unread"]);
  });

  it("renames back without taking the intervening holder's unread items", async () => {
    const stream = new StreamStore(db, bus);
    subscribe(db, { readerSession: OLD, actor: OLD }, "2020-01-01T00:00:00.000Z");
    stream.emit({ streamItemId: "mine-before", sourceSession: PEER, body: "mine", hintDestination: OLD });
    await rename();
    const other = add("demo", "dev.maker");
    subscribe(db, { readerSession: OLD, actor: OLD }, "2020-01-01T00:00:00.000Z");
    expect(readPage(db, OLD)!.items.map(item => item.streamItemId)).toEqual(["mine-before"]);
    stream.emit({ streamItemId: "intervening", sourceSession: PEER, body: "other", hintDestination: OLD });
    await service.apply({ renameId: "other-leaves", plan: await service.preview(other.id, "ops.maker"), reason: "role", actor: "operator@demo" });
    await service.apply({ renameId: "back", plan: await service.preview(nodeId, "dev.maker"), reason: "role", actor: "operator@demo" });
    stream.emit({ streamItemId: "mine-after-back", sourceSession: PEER, body: "mine again", hintDestination: OLD });
    expect(readPage(db, OLD, { limit: 1 })!.items.map(item => item.streamItemId)).toEqual(["mine-before"]);
    expect(readPage(db, OLD)!.items.map(item => item.streamItemId)).toEqual(["mine-after-back"]);
    expect(readPage(db, OLD)!.items).toEqual([]);
    expect(readPage(db, "ops-maker@demo")!.items.map(item => item.streamItemId)).toEqual(["intervening"]);
  });

  it("freezes all pre-cutover unread matches while a changed filter applies only after cutover", async () => {
    const stream = new StreamStore(db, bus);
    subscribe(db, { readerSession: OLD, hintTags: ["ci"], actor: OLD }, "2020-01-01T00:00:00.000Z");
    stream.emit({ streamItemId: "ci-before", sourceSession: PEER, body: "ci", hintTags: ["ci"] });
    stream.emit({ streamItemId: "direct-before", sourceSession: PEER, body: "direct", hintDestination: OLD });
    stream.emit({ streamItemId: "security-before", sourceSession: PEER, body: "not mine at cutover", hintTags: ["security"], hintType: "alert" });
    await rename();
    subscribe(db, { readerSession: NEW, hintTags: ["security"], hintType: "alert", actor: NEW });
    stream.emit({ streamItemId: "ci-after", sourceSession: PEER, body: "no longer matched", hintTags: ["ci"] });
    stream.emit({ streamItemId: "wrong-type-after", sourceSession: PEER, body: "wrong type", hintTags: ["security"], hintType: "note" });
    stream.emit({ streamItemId: "security-after", sourceSession: PEER, body: "new match", hintTags: ["security"], hintType: "alert" });
    expect(readPage(db, NEW)!.items.map(item => item.streamItemId)).toEqual(["ci-before", "direct-before", "security-after"]);
    expect(readPage(db, NEW)!.items).toEqual([]);
  });

  it("a generated stuck finding keeps the original creator generation after old-name reuse", async () => {
    const original = await queue.create({sourceSession:OLD,destinationSession:PEER,body:"unclaimed original",nudge:false});
    stampCreator(original.qitemId,nodeId,"original-generation");
    await rename(); const later=add("demo","dev.maker");
    stampCreator((await queue.create({sourceSession:OLD,destinationSession:PEER,body:"later work",nudge:false})).qitemId,later.id,"later-generation");
    const sweepQueue = new QueueRepository(db,bus,{validateRig:()=>true,
      resolveOccupantGeneration:address=>address===OLD ? "later-generation" : null});
    add("other","dev.orch");
    const result=await runStuckSweep({db,queueRepo:sweepQueue,status:createStuckSweepStatus(),now:new Date(Date.now()+120*60_000),
      resolveOrchestrator:()=>"dev-orch@other",isRegisteredHost:()=>false,log:()=>{}});
    expect(result.outcome,result.error).not.toBe("failed");
    const finding=sweepQueue.list({limit:100}).find(row=>row.tags?.includes(findingDedupTag("unclaimed-obligation",original.qitemId)));
    expect(finding,JSON.stringify(result)).toBeDefined();
    expect(queueCreatorAddress(db,finding!)).toBe(NEW);
    expect(db.prepare("SELECT minting_generation_uuid AS generation FROM queue_items WHERE qitem_id=?").get(finding!.qitemId))
      .toEqual({generation:"original-generation"});
  });

  it("Slack current-name replacement agrees by thread, pair and conversation, then follows its own rename", async () => {
    await rename();
    const person = "alex@external", map = new ThreadSeatMap(db);
    const ask = await queue.create({ sourceSession: NEW, destinationSession: person, body: "Which option?", nudge: false });
    const inbound = await queue.create({ sourceSession: person, destinationSession: NEW, body: "Review this", nudge: false });
    pinSlackConversationOwner(db, inbound.qitemId, NEW);
    queue.update({ qitemId: inbound.qitemId, actorSession: NEW, state: "done", closureReason: "no-follow-on" });
    map.open({ channel: "C1", threadTs: "100.1", human: person, seat: NEW, conversationId: ask.qitemId });
    map.recordPart({ channel: "C1", threadTs: "100.1", messageTs: "100.2", seat: NEW, conversationId: ask.qitemId });
    rigs.deleteNode(nodeId); const replacement = add("demo", "build.maker");
    const three = (address: string) => [map.resolveByThread("100.1", "C1"), map.resolveOpenForPair(person, address),
      map.resolveOpenForConversation(person, address, ask.qitemId)].map(row => row?.seat ?? null);
    expect(three(NEW)).toEqual([NEW, NEW, NEW]);
    expect(slackSeatBindingFacts(db, replacement.id, NEW)).toMatchObject({ roots: [expect.objectContaining({ thread_ts: "100.1" })],
      parts: [expect.objectContaining({ message_ts: "100.2" })] });
    await service.apply({ renameId: "replacement-renames", plan: await service.preview(replacement.id, "ops.maker"), reason: "role", actor: "operator@demo" });
    const final = "ops-maker@demo";
    expect(three(final)).toEqual([final, final, final]);
    expect(slackSeatNode(db, "source", ask.qitemId)).toBe(replacement.id);
    expect(slackSeatNode(db, "source", inbound.qitemId)).toBe(replacement.id);
    expect(map.partOf("100.2", "C1")?.seat).toBe(final);
    add("demo", "dev.maker"); add("demo", "build.maker");
    for (const released of [OLD, NEW]) {
      expect(map.resolveOpenForPair(person, released)).toBeNull();
      expect(map.resolveOpenForConversation(person, released, ask.qitemId)).toBeNull();
    }
  });

  it.each([false, true])("an unanswered question carried before replacement agrees with its conversation reader, late=%s", async late => {
    const person = "alex@external";
    const qa = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [
      { entityId: "alex", class: "human", address: person, displayName: "Alex", connectorBindings: [], prefs: {} }] }) });
    qa.attachOutbox(new OutboxHandler(db));
    const question = await qa.create({ sourceSession: PEER, destinationSession: OLD, body: "Question", nudge: false,
      identityProvenance: "principal:v1", identityPrincipal: "fixture", ...(late ? { lateAnswerRecipient: person } : {}),
      answerConversation: { id: "carried-question", position: 0 } });
    await rename(); rigs.deleteNode(nodeId); add("demo", "build.maker");
    qa.claim({ qitemId: question.qitemId, destinationSession: NEW });
    qa.update({ qitemId: question.qitemId, actorSession: NEW, identityProvenance: "transport:v1", state: "done",
      closureReason: "no-follow-on", resolution: "The current seat's answer" });
    const item = qa.getByIdOrThrow(question.qitemId), closing = qa.closingTransition(question.qitemId, "done")!;
    expect(qa.conversationAnswerResolution(item, closing)).toBe("The current seat's answer");
    if (late) expect(qa.lateAnswerStatus(item)).toMatchObject({ hasAnswer: true });
  });

  it.each(["other lead", "answered", "closed unanswered", "return only"])("does not carry late-answer metadata for %s", async kind => {
    const row = await queue.create({ sourceSession: PEER, destinationSession: kind === "return only" ? PEER : OLD,
      ...(kind === "return only" ? { returnRoute: OLD } : {}), body: "Question", nudge: false });
    db.prepare("INSERT INTO queue_late_answers(question_id,delivery_id,principal,lead,recipient) VALUES (?,?,?,?,?)")
      .run(row.qitemId, `delivery-${kind}`, "synthetic", kind === "other lead" ? PEER : OLD, "alex@external");
    if (kind === "answered" || kind === "closed unanswered") queue.update({ qitemId: row.qitemId, actorSession: OLD,
      identityProvenance: "transport:v1", state: "done", closureReason: "no-follow-on", ...(kind === "answered" ? { resolution: "Recorded answer" } : {}) });
    if (kind === "answered") {
      expect((db.prepare("SELECT answer_transition_id AS id FROM queue_late_answers WHERE question_id=?").get(row.qitemId) as { id: number | null }).id).not.toBeNull();
      queue.update({ qitemId: row.qitemId, actorSession: OLD, state: "pending", reopen: true, transitionNote: "Resume the same question deliberately" });
    }
    const before = db.prepare("SELECT * FROM queue_late_answers WHERE question_id=?").get(row.qitemId);
    await rename();
    expect(db.prepare("SELECT * FROM queue_late_answers WHERE question_id=?").get(row.qitemId)).toEqual(before);
  });

  it.each(["current", "released"])("only the released name is protected when a replacement takes the %s name", async name => {
    const person = "alex@external";
    const qa = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [
      { entityId: "alex", class: "human", address: person, displayName: "Alex", connectorBindings: [], prefs: {} }] }) });
    qa.attachOutbox(new OutboxHandler(db));
    if (name === "current") await rename();
    const address = name === "current" ? NEW : OLD;
    const question = await qa.create({ sourceSession: PEER, destinationSession: address, body: "Question", nudge: false,
      identityProvenance: "principal:v1", identityPrincipal: "fixture", lateAnswerRecipient: person,
      answerConversation: { id: "replacement", position: 0 } });
    const ask = await qa.create({ sourceSession: address, destinationSession: person, body: "Which option?", nudge: false });
    stampCreator(ask.qitemId, nodeId, "asking-generation");
    if (name === "released") await rename();
    rigs.deleteNode(nodeId); add("demo", name === "current" ? "build.maker" : "dev.maker");
    const answer = () => qa.update({ qitemId: question.qitemId, actorSession: address, identityProvenance: "transport:v1", state: "done",
      closureReason: "no-follow-on", resolution: "Replacement answer" });
    if (name === "current") {
      answer();
      const item = qa.getByIdOrThrow(question.qitemId);
      const close = qa.transitionLog.listForQitem(item.qitemId).find(t => t.state === "done")!;
      expect(qa.conversationAnswerResolution(item, close)).toBe("Replacement answer");
      expect(qa.lateAnswerStatus(item)).toMatchObject({ hasAnswer: true });
    } else {
      answer();
      const item = qa.getByIdOrThrow(question.qitemId);
      const close = qa.transitionLog.listForQitem(item.qitemId).find(t => t.state === "done")!;
      expect(qa.conversationAnswerResolution(item, close)).toBeNull();
      expect(qa.lateAnswerStatus(item)).toMatchObject({ hasAnswer: false });
    }
    const reply = await qa.createHumanAnswer({ sourceSession: person, destinationSession: address, body: "Small option", inboundReplyTo: ask.qitemId, nudge: false });
    if (name === "current") expect(reply).toMatchObject({ destinationSession: NEW, replyTo: ask.qitemId });
    else expect(reply.qitemId).toBe(ask.qitemId);
  });

  it.each([false,true])("carries the late-answer lead while leaving its historical sender unchanged (wait stopped=%s)", async stopped => {
    const row = await queue.create({ sourceSession: PEER, destinationSession: OLD, body: "answer later", nudge: false });
    db.prepare("INSERT INTO queue_late_answers(question_id,delivery_id,principal,lead,recipient) VALUES (?,?,?,?,?)")
      .run(row.qitemId, "delivery-late", "synthetic", OLD, "alex@external");
    if(stopped) db.prepare("UPDATE queue_late_answers SET stopped=1 WHERE question_id=?").run(row.qitemId);
    await rename(); add("demo", "dev.maker");
    expect(db.prepare("SELECT lead FROM queue_late_answers WHERE question_id=?").get(row.qitemId)).toEqual({ lead: NEW });
    expect(queue.getById(row.qitemId)?.sourceSession).toBe(PEER);
    queue.stopLateAnswerWait(row.qitemId,PEER,"synthetic","alex@external");
    expect(queue.getById("delivery-late-follow-up")?.destinationSession).toBe(NEW);
  });

  it.each([false, true])("carries exact self-ID stream tags and leaves topics intact: explicit=%s", async explicit => {
    subscribe(db, { readerSession: OLD, actor: OLD, ...(explicit ? { hintTags: [OLD, "dev-maker", "dev.maker", "topic", `${OLD}-extra`] } : {}) }, "2026-12-01T00:00:00Z");
    await rename(); add("demo", "dev.maker");
    const stream = new StreamStore(db, bus);
    stream.emit({ streamItemId: "old-holder-topic", sourceSession: PEER, body: "old", hintTags: [OLD] });
    stream.emit({ streamItemId: "new-seat-topic", sourceSession: PEER, body: "new", hintTags: [NEW] });
    expect(listSubscriptions(db)[0]?.hintTags).toEqual([NEW, "build-maker", "build.maker", ...(explicit ? ["topic", `${OLD}-extra`] : [])]);
    expect(readPage(db, NEW)?.items.map(item => item.streamItemId)).toEqual(["new-seat-topic"]);
  });

  it.each(["closed answer", "queued without follow-up", "queued with follow-up", "answer after rename"])("late answers retain history and resolve their owner: %s", async scenario => {
    const person = "alex@external", answer = "Keep the recorded answer";
    let eligible = true;
    const qa = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: eligible ? [
      { entityId: "alex", class: "human" as const, address: person, displayName: "Alex", connectorBindings: [
        { kind: "slack" as const, connectorRef: "fixture", secretsRef: "fixture", role: "primary" as const, handle: "U_SYNTHETIC" }], prefs: {} }
    ] : [] }) });
    qa.attachOutbox(new OutboxHandler(db));
    const question = await qa.create({ sourceSession: PEER, destinationSession: OLD, body: "Question", nudge: false,
      identityProvenance: "principal:v1", identityPrincipal: "fixture", lateAnswerRecipient: person, answerConversation: { id: "fixture", position: 0 } });
    const stop = () => qa.stopLateAnswerWait(question.qitemId, PEER, "fixture", person);
    const close = (actor: string) => qa.update({ qitemId: question.qitemId, actorSession: actor, identityProvenance: "transport:v1",
      state: "done", closureReason: "no-follow-on", resolution: answer });
    if (scenario === "queued with follow-up") stop();
    if (scenario !== "answer after rename") close(OLD);
    if (scenario.startsWith("queued")) stop();
    await rename(); add("demo", "dev.maker");
    if (scenario === "answer after rename") close(NEW);
    const item = qa.getById(question.qitemId)!, closing = qa.closingTransition(question.qitemId, "done")!;
    expect(qa.conversationAnswerResolution(item, closing)).toBe(answer);
    expect(db.prepare("SELECT lead FROM queue_late_answers WHERE question_id=?").get(question.qitemId)).toEqual({ lead: scenario === "answer after rename" ? NEW : OLD });
    if (scenario.startsWith("queued")) {
      const deliveryId = qa.lateAnswerStatus(item)!.deliveryId;
      eligible = false;
      expect(qa.recoverLateAnswerDelivery(deliveryId)).toBe(true);
      const status = qa.lateAnswerStatus(item)!;
      expect(status.followUpId).toBe(`${deliveryId}-follow-up`);
      expect(qa.getById(status.followUpId!)!).toMatchObject({ destinationSession: NEW, state: "pending" });
      eligible = true;
      qa.update({ qitemId: deliveryId, actorSession: "daemon@system", transitionNote: "check the same delivery" });
      expect(qa.getById(status.followUpId!)!.state).toBe("done");
    } else {
      const status = stop();
      expect(qa.getById(status.deliveryId)).toMatchObject({ sourceSession: NEW, body: answer });
    }
  });

  it.each(["removed", "archived", "legacy", "old schema"].flatMap(gone => [false, true].map(priorFollowUp => ({ gone, priorFollowUp }))))(
    "keeps reads, stops and the whole sweep usable with no current lead: $gone / prior=$priorFollowUp", async ({gone, priorFollowUp}) => {
      const person = "alex@external";
      let eligible = true;
      const qa = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: eligible ? [
        { entityId: "alex", class: "human" as const, address: person, displayName: "Alex", connectorBindings: [], prefs: {} }
      ] : [] }) });
      qa.attachOutbox(new OutboxHandler(db));
      const question = await qa.create({ sourceSession: PEER, destinationSession: OLD, body: "Question", nudge: false,
        identityProvenance: "principal:v1", identityPrincipal: "fixture", lateAnswerRecipient: person, answerConversation: { id: "fixture", position: 0 } });
      const stop = () => qa.stopLateAnswerWait(question.qitemId, PEER, "fixture", person);
      if (priorFollowUp) stop();
      qa.update({ qitemId: question.qitemId, actorSession: OLD, identityProvenance: "transport:v1", state: "done",
        closureReason: "no-follow-on", resolution: "Recorded answer" });
      const { delivery_id: deliveryId } = db.prepare("SELECT delivery_id FROM queue_late_answers WHERE question_id=?").get(question.qitemId) as { delivery_id: string };
      await rename();
      if (gone === "removed") rigs.deleteNode(nodeId);
      else if (gone === "archived") rigs.archiveRig(rigId);
      else if (gone === "old schema") db.exec("DROP TABLE queue_seat_owners");
      else db.prepare("DELETE FROM queue_seat_owners WHERE qitem_id IN (?,?)").run(question.qitemId, `${deliveryId}-follow-up`);
      eligible = false;
      const app = new Hono();
      app.use("*", async (c, next) => { c.set("queueRepo" as never, qa); c.set("eventBus" as never, bus); await next(); });
      app.route("/api/queue", queueRoutes());
      const response = await app.request(`/api/queue/${question.qitemId}`);
      expect(response.status).toBe(200);
      expect((await response.json()).lateAnswer).toMatchObject({ state: "manual-required", hasAnswer: true });
      expect(stop()).toMatchObject({ state: "manual-required" });
      const key = (db.prepare("SELECT conversation_key FROM queue_answer_questions WHERE question_id=?").get(question.qitemId) as { conversation_key: string }).conversation_key;
      expect(qa.stopAnswerConversation(key, { id: "fixture", principal: "fixture", caller: PEER }, person, () => {})).toEqual([{ qitemId: question.qitemId, followUp: "recorded" }]);
      expect(db.prepare("SELECT stopped FROM queue_late_answers WHERE question_id=?").get(question.qitemId)).toEqual({ stopped: 1 });
      const peer = sessions.getSessionsForRig(rigs.findRigsByName("other")[0]!.id)[0]!;
      sessions.updateStatus(peer.id, "running");
      sessions.updateBinding(peer.nodeId, { tmuxSession: PEER, tmuxPane: "%healthy" });
      const healthy = await qa.create({ sourceSession: PEER, destinationSession: PEER, body: "Other owed work", nudge: false });
      const result = await runStuckSweep({ db, queueRepo: qa, status: createStuckSweepStatus(), now: new Date(Date.now() + 90 * 60_000),
        isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => PEER, resolveOperatorSeat: () => null, log: () => {} });
      expect(result.outcome, JSON.stringify(result)).not.toBe("failed");
      expect(result.findings.some(f => f.action === "created")).toBe(true);
      expect(qa.list({ limit: 100 }).some(row => row.tags?.includes(STUCK_SWEEP_FINDING_TAG) && (row.body.includes(healthy.qitemId) || row.body.includes("worker@gone"))),
        JSON.stringify({ result, notices: qa.list({ limit: 100 }).filter(row => row.tags?.includes(STUCK_SWEEP_FINDING_TAG)).map(row => ({ id: row.qitemId, body: row.body })) })).toBe(true);
      expect(qa.getById(`${deliveryId}-follow-up`)?.state ?? null).toBe(priorFollowUp ? "done" : null);
    });

  it.each(["reader", "disposition"])("carries the stream %s by identity while preserving applied history", async kind => {
    subscribe(db, { readerSession: OLD, hintTags: ["ci"], actor: OLD }, "2026-12-01T00:00:00Z");
    const stream = new StreamStore(db, bus);
    for (const id of ["pending-disposition", "applied-disposition"]) {
      stream.emit({ streamItemId: id, sourceSession: PEER, body: "synthetic" });
      db.prepare(`INSERT INTO stream_dispositions(stream_item_id,disposition,accepted_by,effect_operation,effect_destination,
        template_digest,template_text,request_json,provenance_json,accepted_at,applied_at)
        VALUES (?,'deferred',?,'create',?,'digest','template','{}','{}','then',?)`)
        .run(id, OLD, OLD, id.startsWith("applied") ? "done" : null);
    }
    await rename(); add("demo", "dev.maker");
    if (kind === "reader") expect(listSubscriptions(db)).toMatchObject([{ readerSession: NEW, hintTags: ["ci"], readThrough: { ts: "2026-12-01T00:00:00Z" } }]);
    else expect(unappliedDispositions(db, 10)).toMatchObject([{ effect: { destination: NEW } }]);
    expect(db.prepare("SELECT effect_destination FROM stream_dispositions WHERE stream_item_id='applied-disposition'").get())
      .toEqual({ effect_destination: OLD });
  });

  it.each([false, true].flatMap(stamped => ["renamed", "later holder"].map(epoch => ({ epoch, stamped }))))("creator recovery follows the minting identity: $epoch / stamped=$stamped", async ({epoch, stamped}) => {
    const first = await queue.create({ sourceSession: OLD, destinationSession: PEER, body: "earlier work", nudge: false });
    if (stamped) stampCreator(first.qitemId,nodeId,"earlier-generation");
    await rename(); const later = add("demo", "dev.maker");
    const current = epoch === "renamed" ? first : await queue.create({ sourceSession: OLD, destinationSession: PEER, body: "later work", nudge: false });
    if (stamped && epoch !== "renamed") stampCreator(current.qitemId,later.id,"later-generation");
    const creator = epoch === "renamed" ? NEW : OLD;
    expect(queueCreatorAddress(db,current)).toBe(stamped ? creator : null);
    if (stamped) expect(unclaimedReminderRecipient(db,queue,PEER,current)).toBe(creator);
    else expect(() => unclaimedReminderRecipient(db,queue,PEER,current)).toThrow(/no human configured/);
  });

  it.each([false, true].flatMap(stamped => ["renamed", "later holder"].map(epoch => ({ epoch, stamped }))))("keeps an undelivered human finding when a creator spelling was released: $epoch / stamped=$stamped", async ({epoch, stamped}) => {
    const human = {entityId:"alex",class:"human" as const,displayName:"Alex",address:"alex@external",
      connectorBindings:[{connector:"slack",ref:"U_SYNTHETIC",primary:true}],prefs:{}};
    const notices = new QueueRepository(db,bus,{validateRig:()=>true,loadHumanRegistry:()=>({ok:true,entities:[human]})});
    const ask=()=>notices.create({sourceSession:OLD,destinationSession:human.address,body:"Synthetic status",summary:"Status",
      humanIntent:"decision",humanAlert:true,evidenceRef:"https://example.test/status",nudge:false});
    const first=await ask();
    if(stamped) stampCreator(first.qitemId,nodeId,"earlier-generation");
    await rename(); const later=add("demo","dev.maker");
    const row=epoch==="later holder" ? await ask() : first;
    if(stamped && epoch==="later holder") stampCreator(row.qitemId,later.id,"later-generation");
    const episode=notices.transitionLog.latestOwnerNotificationForQitem(row.qitemId)!;
    db.prepare("UPDATE queue_transitions SET ts=? WHERE transition_id=?")
      .run(new Date(Date.now()-5*60_000).toISOString(),episode.transitionId);
    expect(notices.findUndelivered().find(item=>item.qitemId===row.qitemId)?.deliveryOutcome).toBe("never-posted");
    const result=await runStuckSweep({db,queueRepo:notices,status:createStuckSweepStatus(),now:new Date(Date.now()+5*60_000),
      resolveOrchestrator:()=>PEER,isRegisteredHost:()=>false,log:()=>{}});
    expect(result.outcome,result.error).not.toBe("failed");
    const finding=notices.list({limit:100}).find(item=>item.tags?.includes(findingDedupTag("undelivered-human-notice",row.qitemId)));
    expect(finding).toMatchObject({destinationSession:!stamped ? PEER : epoch==="renamed" ? NEW : OLD});
  });

  it.each([false, true].flatMap(known => ["renamed", "later holder"].map(epoch => ({ epoch, known }))))("a held-sender notice follows only the recorded creator: $epoch / known=$known", async ({known, epoch}) => {
    const first=await queue.create({sourceSession:OLD,destinationSession:PEER,body:"Held work",nudge:false});
    if(known) stampCreator(first.qitemId,nodeId,"earlier-generation");
    await rename(); const later = add("demo","dev.maker"); add("other","dev.orch");
    const row = epoch === "renamed" ? first : await queue.create({sourceSession:OLD,destinationSession:PEER,body:"Later held work",nudge:false});
    if (known && epoch === "later holder") stampCreator(row.qitemId, later.id, "later-generation");
    queue.attachOutbox(new OutboxHandler(db));
    db.prepare("UPDATE queue_items SET last_nudge_result='retained:typing_guard',last_nudge_attempt=ts_created WHERE qitem_id=?").run(row.qitemId);
    await runWakeLadderTick({db,queueRepo:queue,attemptWake:async()=>"retained:typing_guard",resolveOrchestrator:()=>"dev-orch@other",
      now:new Date(Date.now()+45*60_000),retryIntervalSeconds:300,retryCap:3,unconfirmedWindowMinutes:30,swapGraceSeconds:180,log:()=>{}});
    const notices=db.prepare("SELECT destination_session AS destination FROM outbox_entries WHERE body LIKE 'Your queue row % is held,%'").all();
    expect(notices).toEqual(known ? [{destination:epoch === "renamed" ? NEW : OLD}] : []);
  });

  it.each([false, true])("a conversation returns to its recorded requester, parked=%s", async parked => {
    const conversation = "conversation-0123456789ab@kernel";
    const goal = await queue.create({ sourceSession: conversation, destinationSession: OLD, body: "goal", nudge: false,
      returnRoute: conversation, returnRouteBasis: "issued" });
    const question = await queue.create({ sourceSession: OLD, destinationSession: conversation, body: "Which option?", nudge: false });
    if (parked) queue.update({ qitemId: goal.qitemId, actorSession: OLD, state: "blocked", blockedOn: question.qitemId });
    await rename();
    add("demo", "dev.maker");
    queue.update({ qitemId: question.qitemId, actorSession: conversation, state: "done", closureReason: "no-follow-on", resolution: "Use the small option" });
    const answers = queue.list({ limit: 100 }).filter(row => row.replyTo === question.qitemId);
    if (parked) {
      expect(answers).toEqual([]);
      expect(queue.getById(goal.qitemId)).toMatchObject({ state: "pending", destinationSession: NEW });
    } else {
      expect(answers).toHaveLength(1);
      expect(answers[0]).toMatchObject({ destinationSession: NEW, body: expect.stringContaining("Use the small option") });
    }
  });

  it("destination-only fallback preserves a closed row's recorded return owner", async () => {
    const row = await closedReturn();
    await rename();
    add("demo", "dev.maker");
    queue.routeToFallback(row.qitemId, PEER, "move destination only");
    const successor = await queue.create({ sourceSession: PEER, destinationSession: PEER,
      handedOffFrom: row.qitemId, body: "follow up", nudge: false });
    expect(successor.returnRoute).toBe(NEW);
  });

  it("only the recorded asking seat can make a delegated decision after name reuse", async () => {
    const ask = await queue.create({ sourceSession: OLD, destinationSession: "alex@external", humanIntent: "decision",
      summary: "Which local layout?", body: "Pick one", nudge: false });
    await rename(); add("demo", "dev.maker");
    const decision = { qitemId: ask.qitemId, expectedApplicationId: "application-one", choices: [{ chosen: "small layout" }],
      reason: "inside the decision room", reversible: true, currentApplication: () => ({ applicationId: "application-one",
        entityId: "alex", modeName: "away", decisionRoom: { words: "choose a local layout", exclusions: [] } }) };
    expect(queue.recordDelegatedDecision({ ...decision, actorSession: OLD })).toMatchObject({ status: "refused", reason: "not-the-asking-agent" });
    expect(queue.getById(ask.qitemId)).toMatchObject({ state: "pending", delegatedDecision: null });
    expect(queue.recordDelegatedDecision({ ...decision, actorSession: NEW })).toMatchObject({ status: "recorded" });
    expect(queue.getById(ask.qitemId)?.delegatedDecision?.decidedBy).toBe(NEW);
  });

  it("a conversation keeps the answer on the question when the renamed requester was removed", async () => {
    const conversation = "conversation-0123456789ab@kernel";
    await queue.create({ sourceSession: conversation, destinationSession: OLD, body: "goal", nudge: false,
      returnRoute: conversation, returnRouteBasis: "issued" });
    const question = await queue.create({ sourceSession: OLD, destinationSession: conversation, body: "Which option?", nudge: false });
    await rename(); rigs.deleteNode(nodeId); add("demo", "dev.maker");
    queue.update({ qitemId: question.qitemId, actorSession: conversation, state: "done", closureReason: "no-follow-on", resolution: "Keep these words" });
    expect(queue.list({ limit: 100 }).filter(row => row.replyTo === question.qitemId)).toEqual([]);
    expect(queue.getById(question.qitemId)).toMatchObject({ state: "done", resolution: "Keep these words" });
  });

  it("an orphaned finding refuses a released creator when its epoch cannot be proved", async () => {
    const finding = await queue.create({ sourceSession: OLD, destinationSession: "dev-worker@gone", body: "STUCK SWEEP FINDING (unclaimed-obligation)",
      tags: [STUCK_SWEEP_FINDING_TAG, findingDedupTag("unclaimed-obligation", "qitem-original")], nudge: false });
    await rename();
    const replacement = add("demo", "dev.maker");
    for (const id of [nodeId, replacement.id]) {
      const session = sessions.getSessionsForRig(rigId).find(session => session.nodeId === id)!;
      sessions.updateStatus(session.id, "running");
      sessions.updateBinding(id, { tmuxSession: session.sessionName, tmuxPane: id === nodeId ? "%1" : "%2" });
    }
    const recoveryQueue = new QueueRepository(db, bus, { validateRig: address => [OLD, NEW, PEER].includes(address),
      loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    recoveryQueue.attachOutbox(new OutboxHandler(db));
    const result = await runStuckSweep({ db, queueRepo: recoveryQueue, status: createStuckSweepStatus(),
      isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null, log: () => {} });
    const successor = recoveryQueue.list({ limit: 100 }).find(row => row.handedOffFrom === finding.qitemId);
    expect(successor, JSON.stringify(result)).toBeUndefined();
    expect(recoveryQueue.getById(finding.qitemId)).toMatchObject({ state: "pending", destinationSession: "dev-worker@gone" });
    expect(result.findings).toContainEqual(expect.objectContaining({ findingQitemId: finding.qitemId, action: "unreported" }));
  });

  it.each(["renamed creator", "renamed destination", "later holder"] as const)("local recovery keeps creator and recipient distinct: %s", async scenario => {
    const creator = OLD;
    let destination = PEER;
    const peer = rigs.getRig(rigs.findRigsByName("other")[0]!.id)!.nodes.find(node => node.logicalId === "dev.peer")!;
    const earlier = scenario === "later holder" ? null : await queue.create({ sourceSession: creator, destinationSession: destination, body: "local task", nudge: false });
    if (earlier) pinSlackConversationOwner(db, earlier.qitemId, destination);
    if (scenario === "renamed destination") {
      await service.apply({ renameId: "rename-recipient", plan: await service.preview(peer.id, "build.peer"), reason: "role", actor: "operator@other" });
      destination = "build-peer@other";
    } else {
      await rename();
      add("demo", "dev.maker");
    }
    const row = earlier ?? await queue.create({ sourceSession: creator, destinationSession: destination, body: "new holder's local task", nudge: false });
    if (!earlier) pinSlackConversationOwner(db, row.qitemId, destination);
    add("other", "dev.rescue");
    const rescueAddress = "dev-rescue@other";
    let pane = 0;
    for (const rig of rigs.listRigs()) for (const session of sessions.getSessionsForRig(rig.id)) {
      sessions.updateStatus(session.id, "running");
      sessions.updateBinding(session.nodeId, { tmuxSession: session.sessionName, tmuxPane: `%${++pane}` });
    }
    db.prepare("UPDATE nodes SET runtime='terminal' WHERE id=?").run(peer.id);
    queue.attachOutbox(new OutboxHandler(db));
    const result = await runStuckSweep({ db, queueRepo: queue, status: createStuckSweepStatus(), now: new Date(Date.now() + 90 * 60_000),
      isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => rescueAddress, resolveOperatorSeat: () => null, log: () => {} });
    const finding = queue.list({ limit: 100 }).find(item => item.tags?.includes(findingDedupTag("unclaimed-obligation", row.qitemId)));
    expect(finding, JSON.stringify(result)).toMatchObject({ destinationSession: scenario === "renamed destination" ? OLD : rescueAddress });
    expect(queue.getById(row.qitemId)).toMatchObject({ sourceSession: creator, destinationSession: destination, state: "pending" });
  });

  it.each([false, true].flatMap(stamped => ["released", "later holder", "unrenamed"].flatMap(epoch =>
    ["mixed backlog", "backlog refile", "failed wake", "missing owner", "blocker loop", "parked failure", "unconsumed wait", "staged pull", "orphan finding", "custody"].map(path => ({ epoch, path, stamped })))))("creator routing keeps every row: $epoch / $path / stamped=$stamped", async ({ epoch, path, stamped }) => {
    const conversation = "conversation-0123456789cd@kernel", rescue = "dev-rescue@other", first = "dev-first@other";
    add("other", "dev.rescue"); add("other", "dev.first"); add("other", "dev.target");
    const destination = path === "custody" ? "human@kernel" : ["mixed backlog", "backlog refile"].includes(path) ? conversation : "dev-target@other";
    const source = epoch === "unrenamed" ? PEER : OLD;
    let makerNode = nodeId;
    const work = async (from: string) => {
      const row = await queue.create({ sourceSession: from, destinationSession: destination, body: path === "orphan finding" ? "STUCK SWEEP FINDING (unclaimed-obligation)" : "owed work", nudge: false,
        summary: "Synthetic scope decision", evidenceRef: "synthetic local fixture",
        ...(path === "orphan finding" ? { tags: [STUCK_SWEEP_FINDING_TAG, findingDedupTag("unclaimed-obligation", "qitem-original")] } : {}),
        returnRoute: conversation, returnRouteBasis: "issued" });
      db.prepare("UPDATE queue_items SET last_nudge_result=? WHERE qitem_id=?").run(path === "failed wake" ? "failed:no_route" : "awaiting-pickup:issued", row.qitemId);
      if (stamped) stampCreator(row.qitemId, from === OLD ? makerNode : rigs.findRigsByName("other").flatMap(r => rigs.getRig(r.id)!.nodes).find(n => `${n.logicalId.replaceAll(".", "-")}@other` === from)!.id, `generation-${row.qitemId}`);
      return row;
    };
    const earlier = epoch === "released" ? await work(source) : null;
    await rename(); makerNode = add("demo", "dev.maker").id;
    let pane = 0;
    for (const rig of rigs.listRigs()) for (const session of sessions.getSessionsForRig(rig.id)) {
      sessions.updateStatus(session.id, "running");
      sessions.updateBinding(session.nodeId, { tmuxSession: session.sessionName, tmuxPane: `%${++pane}` });
    }
    const sweep = () => runStuckSweep({ db, queueRepo: queue, status: createStuckSweepStatus(), now: new Date(Date.now() + 90 * 60_000),
      isRegisteredHost: () => false, isPullReceiver: () => true, resolveRecoveryAgentSeat: () => path === "missing owner" ? null : rescue, resolveOperatorSeat: () => null, log: () => {} });
    queue.attachOutbox(new OutboxHandler(db));
    let originalNotice: string | undefined;
    if (path === "backlog refile") {
      // A creator-owned standing notice already exists, but its creator's row is now resolved.
      const seed = await work(first);
      if (earlier) queue.update({ qitemId: earlier.qitemId, actorSession: source, state: "done", closureReason: "no-follow-on" });
      await sweep();
      originalNotice = queue.list({ limit: 100 }).find(item => item.tags?.includes(`stuck-sweep:unclaimed-backlog:${conversation}`))?.qitemId;
      expect(originalNotice).toBeDefined();
      queue.update({ qitemId: seed.qitemId, actorSession: first, state: "done", closureReason: "no-follow-on" });
    }
    const row = path === "backlog refile" ? await work(source) : earlier ?? await work(source);
    if (path === "custody") queue.update({ qitemId: row.qitemId, actorSession: source, state: "done", closureReason: "handed_off_to", closureTarget: "qitem-missing-successor" });
    if (path === "staged pull") {
      queue.update({ qitemId: row.qitemId, actorSession: source, state: "done", closureReason: "no-follow-on" });
      stagePull(db, { qitemId: "staged-creator", receiver: "synthetic-receiver", now: new Date(),
        payload: { create: { qitemId: "staged-creator", sourceSession: source, destinationSession: "dev@remote", body: "staged work" }, carriedProvenance: "transport:v1" } });
      const result = await sweep();
      const notice = queue.list({ limit: 100 }).find(item => item.tags?.includes(findingDedupTag("pull-wait", `${source}~>synthetic-receiver`)));
      if (epoch === "unrenamed") expect(notice).toMatchObject({ destinationSession: PEER });
      else { expect(notice).toBeUndefined(); expect(result.findings).toContainEqual(expect.objectContaining({ kind: "pull-wait", action: "unreported" })); }
      return;
    }
    if (path === "missing owner") {
      const target = rigs.getRig(rigs.findRigsByName("other")[0]!.id)!.nodes.find(node => node.logicalId === "dev.target")!;
      for (const session of sessions.getSessionsForRig(target.rigId).filter(session => session.nodeId === target.id)) sessions.updateStatus(session.id, "detached");
      sessions.clearBinding(target.id);
    }
    if (path === "blocker loop") {
      const a = await work(first), b = await work(first);
      queue.update({ qitemId: a.qitemId, actorSession: destination, state: "blocked", blockedOn: b.qitemId });
      queue.update({ qitemId: b.qitemId, actorSession: destination, state: "blocked", blockedOn: a.qitemId });
      queue.update({ qitemId: row.qitemId, actorSession: destination, state: "blocked", blockedOn: a.qitemId });
    }
    if (path === "parked failure") {
      queue.update({ qitemId: row.qitemId, actorSession: destination, state: "blocked", blockedOn: "external:synthetic" });
      for (const note of ["parked-owner wake reserved: episode", "parked-owner wake delivery failed: episode; code retained_quota_full; input not_reached;"])
        queue.transitionLog.append({ qitemId: row.qitemId, state: "blocked", actorSession: "daemon@system", transitionNote: note });
      db.prepare("UPDATE queue_items SET last_nudge_result='failed: parked-owner wake delivery' WHERE qitem_id=?").run(row.qitemId);
    }
    if (path === "unconsumed wait") {
      queue.update({ qitemId: row.qitemId, actorSession: destination, state: "blocked", blockedOn: "external:synthetic", wakeAfterSeconds: 600, wakeMaxSeconds: 2400 });
      const jobId = queue.getParkWakeStatus(row.qitemId)!.ref!;
      const job = new WatchdogJobsRepository(db).getByIdOrThrow(jobId), spec = JSON.parse(job.specYaml);
      spec.context.queue_wait.notice = { transition: null, at: new Date(Date.now() + 1).toISOString(), deliveryStatus: "ok" };
      db.prepare("UPDATE watchdog_jobs SET spec_yaml=? WHERE job_id=?").run(JSON.stringify(spec), jobId);
    }
    if (path === "orphan finding") {
      db.prepare("UPDATE queue_items SET destination_session='dev-worker@gone' WHERE qitem_id=?").run(row.qitemId);
      queue = new QueueRepository(db, bus, { validateRig: destination => !destination.endsWith("@gone"), resolveSessionAddresses: address => sessions.sessionAddresses(address) });
      queue.attachOutbox(new OutboxHandler(db));
    }
    const retainedKind = ({ "blocker loop": "blocker-loop", "parked failure": "parked-owner-no-input", "unconsumed wait": "unconsumed-wait" } as Record<string, string>)[path];
    const existing = retainedKind && epoch === "released" ? await queue.create({ sourceSession: "stuck-sweep@system", destinationSession: rescue,
      body: `STUCK SWEEP FINDING (${retainedKind}) on ${row.qitemId}`, nudge: false,
      tags: [STUCK_SWEEP_FINDING_TAG, findingDedupTag(retainedKind, row.qitemId)] }) : null;
    const other = path === "mixed backlog" ? await work(rescue) : null;
    const result = await sweep();
    const notices = queue.list({ limit: 100 }).filter(item => item.state === "pending" && item.tags?.includes(STUCK_SWEEP_FINDING_TAG));
    const notice = notices.find(item => item.body.includes(row.qitemId) || item.handedOffFrom === row.qitemId
      || item.body.includes(`source: ${source}`) && item.body.includes(`destination: ${destination}`));
    if (["orphan finding", "missing owner"].includes(path) && epoch !== "unrenamed" && !stamped) {
      expect(notices.filter(item => item.qitemId !== row.qitemId).some(item => item.body.includes(row.qitemId))).toBe(false);
      return;
    }
    expect(notice, JSON.stringify({ result, notices })).toBeDefined();
    const knownCreator = epoch === "unrenamed" ? PEER : epoch === "released" && path !== "backlog refile" ? NEW : OLD;
    const ownDestination = retainedKind && epoch === "later holder" && path !== "parked failure" && !stamped;
    expect(notice!.destinationSession).toBe(ownDestination ? destination : existing || path === "mixed backlog" ? rescue : stamped ? knownCreator : epoch !== "unrenamed" ? rescue : PEER);
    if (existing) {
      expect(queue.getById(existing.qitemId)?.state).toBe("pending");
      await sweep();
      expect(queue.getById(existing.qitemId)?.state).toBe("pending");
    }
    if (other) {
      expect(notice!.body).toContain(other.qitemId);
      expect(notice!.tags?.some(tag => tag.startsWith("stuck-sweep-backlog-to-creator:"))).toBe(false);
      db.prepare("UPDATE queue_items SET body=? WHERE qitem_id=?").run(notice!.body.split("\n").filter(line => !line.startsWith("Every row this notice stands for: ")).join("\n"), notice!.qitemId);
      await sweep();
      expect(queue.getById(notice!.qitemId)!.body).toContain(row.qitemId);
      expect(queue.getById(notice!.qitemId)!.body).toContain(other.qitemId);
    }
    if (originalNotice) expect(queue.getById(originalNotice)!.state).toBe("done");
  });

  it.each([false, true])("partial step replies follow the recorded asker, removed=%s", async removed => {
    const person = "alex@external";
    const ask = await queue.create({ sourceSession: OLD, destinationSession: person, body: "Two steps", humanIntent: "decision",
      humanQuestions: ["first", "second"].map(id => ({ id, question: `Do ${id}`, options: [{ id: "done", label: "Done" }, { id: "later", label: "Later" }] })), nudge: false });
    await rename();
    if (removed) rigs.deleteNode(nodeId);
    add("demo", "dev.maker");
    db.prepare("UPDATE queue_items SET human_answers=? WHERE qitem_id=?").run(JSON.stringify({ first: "done" }), ask.qitemId);
    const result = queue.returnStepProgress({ qitemId: ask.qitemId, actorSession: person, questionId: "first", nudge: false });
    expect(result.created).toBe(!removed);
    const replies = queue.list({ limit: 100 }).filter(row => row.replyTo === ask.qitemId);
    expect(replies.map(row => row.destinationSession)).toEqual(removed ? [] : [NEW]);
    expect(queue.getById(ask.qitemId)).toMatchObject({ state: "pending", humanAnswers: { first: "done" } });
  });

  it("keeps an unreadable creator notice open when rename leaves its creator uncertain", async () => {
    const conversation = "conversation-0123456789cd@kernel";
    const row = await queue.create({ sourceSession: OLD, destinationSession: conversation, body: "Still waiting", nudge: false });
    stampCreator(row.qitemId, nodeId, "unreadable-notice-creator");
    const notice = await queue.create({ sourceSession: conversation, destinationSession: OLD, body: "Unreadable row list", nudge: false,
      tags: [STUCK_SWEEP_FINDING_TAG, `stuck-sweep:unclaimed-backlog:${conversation}`, `stuck-sweep-backlog-to-creator:${OLD}`] });
    await rename(); add("demo", "dev.maker");
    // Below the detection age: absence from this pass's candidates isn't evidence of resolution.
    db.prepare("UPDATE queue_transitions SET ts=? WHERE qitem_id=?").run(new Date().toISOString(), row.qitemId);
    queue.attachOutbox(new OutboxHandler(db));
    const result = await runStuckSweep({ db, queueRepo: queue, status: createStuckSweepStatus(),
      isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => PEER, resolveOperatorSeat: () => null, log: () => {} });
    expect(result.outcome, JSON.stringify(result)).not.toBe("failed");
    expect(queue.getById(notice.qitemId)?.state).toBe("pending");
    expect(queue.getById(row.qitemId)?.state).toBe("pending");
  });

  it("return-only rename bookkeeping doesn't consume a wait notice filed before the rename", async () => {
    const row = await queue.create({ sourceSession: PEER, destinationSession: PEER, returnRoute: OLD, body: "Waiting on outside work", nudge: false });
    queue.update({ qitemId: row.qitemId, actorSession: PEER, state: "blocked", blockedOn: "external:synthetic", wakeAfterSeconds: 600, wakeMaxSeconds: 2400,
      transitionNote: "Owner parked on vendor" });
    const before = lastMeaningfulTransition(db, row.qitemId)!;
    const jobId = queue.getParkWakeStatus(row.qitemId)!.ref!;
    const job = new WatchdogJobsRepository(db).getByIdOrThrow(jobId), spec = JSON.parse(job.specYaml);
    spec.context.queue_wait.notice = { transition: before.id, at: new Date(Date.now() - 1000).toISOString(), deliveryStatus: "ok" };
    db.prepare("UPDATE queue_transitions SET ts=? WHERE qitem_id=?").run(new Date(Date.now() - 2000).toISOString(), row.qitemId);
    db.prepare("UPDATE watchdog_jobs SET spec_yaml=? WHERE job_id=?").run(JSON.stringify(spec), jobId);
    const expected = lastMeaningfulTransition(db, row.qitemId);
    await rename();
    expect(lastMeaningfulTransition(db, row.qitemId)).toEqual(expected);
    queue.attachOutbox(new OutboxHandler(db));
    const result = await runStuckSweep({ db, queueRepo: queue, status: createStuckSweepStatus(), now: new Date(Date.now() + 90 * 60_000),
      isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => PEER, resolveOperatorSeat: () => null, log: () => {} });
    expect(result.outcome, JSON.stringify(result)).not.toBe("failed");
    const finding = queue.list({ limit: 100 }).find(item => item.tags?.includes(findingDedupTag("unconsumed-wait", row.qitemId)));
    expect(finding?.body).toContain("last transition: Owner parked on vendor at ");
    expect(finding?.body).not.toContain("last transition: seat-renamed:");
  });

  it.each(["unclaimed", "mixed", "mixed operator", "claimed", "operator", "person", "handed off"])("keeps a standing unreachable notice with the current creator unless held: %s", async held => {
    const first = await queue.create({ sourceSession: OLD, destinationSession: "worker@gone", body: "First obligation", nudge: false });
    stampCreator(first.qitemId, nodeId, "first-notice-generation");
    await rename();
    const later = add("demo", "dev.maker");
    for (const rig of rigs.listRigs()) for (const session of sessions.getSessionsForRig(rig.id)) {
      sessions.updateStatus(session.id, "running");
      sessions.updateBinding(session.nodeId, { tmuxSession: session.sessionName, tmuxPane: `%${session.nodeId}` });
    }
    const sweepQueue = new QueueRepository(db, bus, { validateRig: name => name !== "gone",
      resolveSessionAddresses: address => sessions.sessionAddresses(address) });
    sweepQueue.attachOutbox(new OutboxHandler(db));
    const sweep = () => runStuckSweep({ db, queueRepo: sweepQueue, status: createStuckSweepStatus(), now: new Date(Date.now() + 90 * 60_000),
      isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => held === "mixed operator" ? null : PEER,
      resolveOperatorSeat: () => held === "operator" ? NEW : held === "mixed operator" ? PEER : null, log: () => {} });
    expect((await sweep()).outcome).not.toBe("failed");
    let original = queue.list({ limit: 100 }).find(row => row.tags?.includes(STUCK_SWEEP_FINDING_TAG) && row.destinationSession === NEW)!;
    expect(original).toBeDefined();
    if (held === "claimed") queue.update({ qitemId: original.qitemId, actorSession: NEW, state: "in-progress" });
    if (held === "person") db.prepare("UPDATE queue_items SET destination_session='human@kernel' WHERE qitem_id=?").run(original.qitemId);
    if (held === "handed off") original = (await queue.handoff({ qitemId: original.qitemId, fromSession: NEW, toSession: NEW, nudge: false })).created;
    const mixed = held === "mixed" || held === "mixed operator";
    if (!mixed) queue.update({ qitemId: first.qitemId, actorSession: NEW, state: "done", closureReason: "no-follow-on" });
    const second = await queue.create({ sourceSession: OLD, destinationSession: "worker@gone", body: "Later holder obligation", nudge: false });
    stampCreator(second.qitemId, later.id, "later-notice-generation");
    const result = await sweep();
    expect(result.outcome, JSON.stringify(result)).not.toBe("failed");
    if (held === "unclaimed" || mixed) {
      expect(queue.getById(original.qitemId)?.state).toBe("handed-off");
      expect(queue.list({ limit: 100 }).find(row => row.handedOffFrom === original.qitemId)).toMatchObject({ destinationSession: mixed ? PEER : OLD, state: "pending" });
    } else expect(queue.getById(original.qitemId)).toMatchObject({ state: held === "claimed" ? "in-progress" : "pending",
      destinationSession: held === "person" ? "human@kernel" : NEW });
  });

  it.each([false, true])("account erasure removes a surviving released return before deleting its releases, removed node=%s", async removed => {
    const row = await closedReturn();
    await rename();
    if (removed) rigs.deleteNode(nodeId);
    const options = { scope: { kind: "members" as const, rig: rigId, members: [OLD, NEW] } };
    await eraseQueue(db, { ...options, apply: false });
    expect(queue.getById(row.qitemId)?.returnRoute).toBe(OLD);
    await eraseQueue(db, { ...options, apply: true });
    expect(queue.getById(row.qitemId)?.returnRoute ?? null).toBeNull();
    expect(db.prepare("SELECT return_node_id AS owner FROM queue_seat_owners WHERE qitem_id=?").get(row.qitemId)).toEqual({ owner: null });
    expect(db.prepare("SELECT 1 FROM seat_address_releases WHERE node_id=?").get(nodeId)).toBeUndefined();
    add("demo", "dev.maker");
    const successor = await queue.create({ sourceSession: PEER, destinationSession: PEER,
      handedOffFrom: row.qitemId, body: "follow up without erased route", nudge: false });
    expect(successor.returnRoute ?? null).toBeNull();
  });

  it("an existing inbox wait sees carried work only after the rename commits", async () => {
    const row = await queue.create({ sourceSession: PEER, destinationSession: OLD, body: "new role work", nudge: false });
    const controller = new AbortController();
    const wait = waitForInboxWork(queue, bus, NEW, null, 2, controller.signal);
    void wait.catch(() => {}); // Cleanup also handles a setup/rename failure before the awaited observation.
    const observations: Array<{ inTransaction: boolean; logicalId: string | undefined }> = [];
    const unsubscribe = bus.subscribe(event => {
      if (event.type === "queue.updated" && event.qitemId === row.qitemId) observations.push({ inTransaction: db.inTransaction,
        logicalId: rigs.getRig(rigId)?.nodes.find(node => node.id === nodeId)?.logicalId });
    });
    try {
      await rename();
      expect(await wait).toMatchObject({ outcome: "work", items: [{ qitemId: row.qitemId, destinationSession: NEW }] });
      expect(observations).toEqual([{ inTransaction: false, logicalId: "build.maker" }]);
    } finally { unsubscribe(); controller.abort(); }
  });

  it("a rolled back identity carry publishes nothing and leaves the original inbox intact", async () => {
    const row = await queue.create({ sourceSession: PEER, destinationSession: OLD, body: "same work", nudge: false });
    const changes: string[] = [];
    const unsubscribe = bus.subscribe(event => { if (event.type === "queue.updated") changes.push(event.qitemId); });
    try {
      expect(() => identity.carry(identity.preview(nodeId), NEW, "rollback", () => { throw new Error("interrupted"); })).toThrow("interrupted");
      expect(changes).toEqual([]);
      expect(queue.getById(row.qitemId)?.destinationSession).toBe(OLD);
    } finally { unsubscribe(); }
  });
});
