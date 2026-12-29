// Reviewer's R13 adversarial reproductions, with assertions for the repaired behavior.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import fs, { mkdtempSync, rmSync } from "node:fs";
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
import { SeatAddressIdentity } from "../src/domain/seat-address-identity.js";
import { lastMeaningfulTransition } from "../src/domain/queue-waiting.js";
import { SeatRenameLifecycle } from "../src/domain/seat-rename-lifecycle.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { runStuckSweep, createStuckSweepStatus, STUCK_SWEEP_FINDING_TAG, findingDedupTag } from "../src/domain/queue-stuck-sweep.js";
import { DEFAULT_CONFIG, INHERIT_INBOUND_DESTINATION, configPathFor, loadConfig, saveConfig } from "../src/domain/gateway/slack/config.js";
import { applySeatRenameConfigMove, previewSeatRenameConfiguration, journalSeatRenameConfigMoves } from "../src/domain/seat-rename-config.js";

const OLD = "dev-maker@demo", NEW = "build-maker@demo", NEW2 = "qa-maker@demo", PEER = "dev-peer@other";

describe("rename preserves stuck-sweep recovery through creator changes", () => {
  let db: Database.Database, rigs: RigRepository, sessions: SessionRegistry, bus: EventBus;
  let queue: QueueRepository, identity: SeatAddressIdentity, service: SeatRenameLifecycle;
  let nodeId: string, home: string;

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

  const stampCreator = (id: string, node: string, generation: string) => {
    db.prepare("INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES (?,?,(SELECT COALESCE(MAX(generation_ordinal),0)+1 FROM occupant_tenures WHERE node_id=?),?,'fresh')").run(generation, node, node, generation);
    db.prepare("UPDATE queue_items SET minting_generation_uuid=? WHERE qitem_id=?").run(generation, id);
  };

  beforeEach(() => {
    db = cloneAllMigrationsTestDb(); rigs = new RigRepository(db); sessions = new SessionRegistry(db); bus = new EventBus(db);
    home = mkdtempSync(join(tmpdir(), "r2-adv-r13-"));
    const node = add("demo", "dev.maker"); nodeId = node.id;
    add("other", "dev.peer");
    queue = new QueueRepository(db, bus, { validateRig: () => true,
      resolveSessionAddresses: address => sessions.sessionAddresses(address) });
    identity = new SeatAddressIdentity(db, queue, new WatchdogJobsRepository(db));
    service = new SeatRenameLifecycle(db, identity, new SeatDeliveryGuard(db, address => resolveGuardTarget(db, address)),
      { probeSession: async () => ({ state: "absent" }) }, { topologyRoot: () => join(home, "topology") });
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(home, { recursive: true, force: true }); });

  it("Point 3 attack: unreadable creator-only notice after rename blackholes new qualifying rows from another creator", async () => {
    const conversation = "conversation-0123456789cd@kernel";
    const row1 = await queue.create({ sourceSession: OLD, destinationSession: conversation, body: "Old work", nudge: false,
      returnRoute: conversation, returnRouteBasis: "issued" });
    db.prepare("UPDATE queue_items SET last_nudge_result='awaiting-pickup:issued' WHERE qitem_id=?").run(row1.qitemId);
    stampCreator(row1.qitemId, nodeId, "gen-old");
    const notice = await queue.create({ sourceSession: conversation, destinationSession: OLD, body: "Unreadable row list", nudge: false,
      tags: [STUCK_SWEEP_FINDING_TAG, `stuck-sweep:unclaimed-backlog:${conversation}`, `stuck-sweep-backlog-to-creator:${OLD}`] });
    await service.apply({ renameId: "r-p3", plan: await service.preview(nodeId, "build.maker"), reason: "role", actor: "operator@demo" });

    // Unrelated creator PEER sends a new row to conversation that ages past detection threshold
    const peerNode = rigs.getRig(rigs.findRigsByName("other")[0]!.id)!.nodes[0]!;
    for (const rig of rigs.listRigs()) for (const session of sessions.getSessionsForRig(rig.id)) {
      sessions.updateStatus(session.id, "running");
      sessions.updateBinding(session.nodeId, { tmuxSession: session.sessionName, tmuxPane: `%${session.nodeId}` });
    }
    const row2 = await queue.create({ sourceSession: PEER, destinationSession: conversation, body: "Unrelated peer work waiting 90m", nudge: false,
      returnRoute: conversation, returnRouteBasis: "issued" });
    db.prepare("UPDATE queue_items SET last_nudge_result='awaiting-pickup:issued' WHERE qitem_id=?").run(row2.qitemId);
    stampCreator(row2.qitemId, peerNode.id, "gen-peer");

    queue.attachOutbox(new OutboxHandler(db));
    const result = await runStuckSweep({ db, queueRepo: queue, status: createStuckSweepStatus(),
      now: new Date(Date.now() + 90 * 60_000),
      isRegisteredHost: () => false, isPullReceiver: () => true,
      resolveRecoveryAgentSeat: () => PEER, resolveOperatorSeat: () => null, log: () => {} });

    const allNotices = queue.list({ limit: 100 }).filter(r => r.tags?.includes(STUCK_SWEEP_FINDING_TAG));
    console.log("POINT3_RESULT", JSON.stringify({
      findings: result.findings,
      notices: allNotices.map(n => ({ id: n.qitemId, state: n.state, dest: n.destinationSession, hasRow2: n.body.includes(row2.qitemId) })),
    }));
    const replacement = allNotices.find(n => n.state === "pending" && n.destinationSession === PEER);
    expect(replacement?.body).toContain(row1.qitemId);
    expect(replacement?.body).toContain(row2.qitemId);
    expect(queue.getById(notice.qitemId)?.state).toBe("done");
    expect(result.findings).toContainEqual(expect.objectContaining({ findingQitemId: replacement?.qitemId, action: "created" }));
  });

  it("Point 4 attack: removing stuck-sweep handoff exception strands an unclaimed sweep-moved notice when group later becomes mixed", async () => {
    const first = await queue.create({ sourceSession: OLD, destinationSession: "worker@gone", body: "First", nudge: false });
    stampCreator(first.qitemId, nodeId, "gen-1");
    await service.apply({ renameId: "r-p4-1", plan: await service.preview(nodeId, "build.maker"), reason: "role1", actor: "operator@demo" });
    const later = add("demo", "dev.maker");
    for (const rig of rigs.listRigs()) for (const session of sessions.getSessionsForRig(rig.id)) {
      sessions.updateStatus(session.id, "running");
      sessions.updateBinding(session.nodeId, { tmuxSession: session.sessionName, tmuxPane: `%${session.nodeId}` });
    }
    const sweepQueue = new QueueRepository(db, bus, { validateRig: name => name !== "gone",
      resolveSessionAddresses: address => sessions.sessionAddresses(address) });
    sweepQueue.attachOutbox(new OutboxHandler(db));
    const sweep = () => runStuckSweep({ db, queueRepo: sweepQueue, status: createStuckSweepStatus(), now: new Date(Date.now() + 90 * 60_000),
      isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => PEER, resolveOperatorSeat: () => null, log: () => {} });

    // Sweep 1: files notice1 at NEW
    await sweep();
    const notice1 = queue.list({ limit: 100 }).find(r => r.tags?.includes(STUCK_SWEEP_FINDING_TAG) && r.destinationSession === NEW)!;
    expect(notice1).toBeDefined();

    // First closes; later (now OLD) creates second -> Sweep 2 hands off notice1 to notice2 at OLD (sourceSession = stuck-sweep@system, handedOffFrom = notice1)
    queue.update({ qitemId: first.qitemId, actorSession: NEW, state: "done", closureReason: "no-follow-on" });
    const second = await queue.create({ sourceSession: OLD, destinationSession: "worker@gone", body: "Second", nudge: false });
    stampCreator(second.qitemId, later.id, "gen-2");
    await sweep();
    const notice2 = queue.list({ limit: 100 }).find(r => r.handedOffFrom === notice1.qitemId)!;
    expect(notice2).toMatchObject({ destinationSession: OLD, sourceSession: "stuck-sweep@system", state: "pending" });

    // Now stop `later` and rename OLD -> qa.maker (NEW2); notice2 carries to NEW2; thirdSeat takes OLD and creates third -> worker@gone (mixed creators: NEW2 + OLD!)
    const laterSession = sessions.getSessionsForRig(later.rigId).find(s => s.nodeId === later.id)!;
    sessions.markIntentionallyStopped(laterSession.id);
    db.prepare("UPDATE bindings SET tmux_session=NULL, tmux_pane=NULL, external_session_name=NULL WHERE node_id=?").run(later.id);
    await service.apply({ renameId: "r-p4-2", plan: await service.preview(later.id, "qa.maker"), reason: "role2", actor: "operator@demo" });
    const thirdSeat = add("demo", "dev.maker");
    for (const rig of rigs.listRigs()) for (const session of sessions.getSessionsForRig(rig.id)) {
      sessions.updateStatus(session.id, "running");
      sessions.updateBinding(session.nodeId, { tmuxSession: session.sessionName, tmuxPane: `%${session.nodeId}` });
    }
    const third = await queue.create({ sourceSession: OLD, destinationSession: "worker@gone", body: "Third", nudge: false });
    stampCreator(third.qitemId, thirdSeat.id, "gen-3");

    // Sweep 3: group now has 2 creators (NEW2 and OLD), target should be PEER (recovery), notice2 is unclaimed & sweep-owned
    await sweep();
    const afterNotice2 = queue.getById(notice2.qitemId)!;
    const movedToPeer = queue.list({ limit: 100 }).find(r => r.handedOffFrom === notice2.qitemId);
    console.log("POINT4_RESULT", JSON.stringify({
      notice2State: afterNotice2.state,
      notice2Dest: afterNotice2.destinationSession,
      notice2Source: afterNotice2.sourceSession,
      notice2HandedOffFrom: afterNotice2.handedOffFrom,
      movedToPeer: movedToPeer ? { id: movedToPeer.qitemId, dest: movedToPeer.destinationSession } : null,
    }));
    expect(afterNotice2.state).toBe("handed-off");
    expect(afterNotice2.destinationSession).toBe(NEW2);
    expect(movedToPeer).toMatchObject({ destinationSession: PEER, state: "pending" });
  });

  it("Point 6 attack: lastTransitionLine in stuck-sweep still displays system:seat-rename bookkeeping", async () => {
    const row = await queue.create({ sourceSession: PEER, destinationSession: PEER, returnRoute: OLD, body: "Waiting on outside work", nudge: false });
    queue.update({ qitemId: row.qitemId, actorSession: PEER, state: "blocked", blockedOn: "external:synthetic", transitionNote: "Owner parked on vendor", wakeAfterSeconds: 600, wakeMaxSeconds: 2400 });
    const before = lastMeaningfulTransition(db, row.qitemId)!;
    const jobId = queue.getParkWakeStatus(row.qitemId)!.ref!;
    const job = new WatchdogJobsRepository(db).getByIdOrThrow(jobId), spec = JSON.parse(job.specYaml);
    spec.context.queue_wait.notice = { transition: before.id, at: new Date(Date.now() - 1000).toISOString(), deliveryStatus: "ok" };
    db.prepare("UPDATE queue_transitions SET ts=? WHERE qitem_id=?").run(new Date(Date.now() - 2000).toISOString(), row.qitemId);
    db.prepare("UPDATE watchdog_jobs SET spec_yaml=? WHERE job_id=?").run(JSON.stringify(spec), jobId);
    await service.apply({ renameId: "r-p6", plan: await service.preview(nodeId, "build.maker"), reason: "role", actor: "operator@demo" });

    queue.attachOutbox(new OutboxHandler(db));
    await runStuckSweep({ db, queueRepo: queue, status: createStuckSweepStatus(), now: new Date(Date.now() + 90 * 60_000),
      isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => PEER, resolveOperatorSeat: () => null, log: () => {} });
    const finding = queue.list({ limit: 100 }).find(item => item.tags?.includes(findingDedupTag("unconsumed-wait", row.qitemId)))!;
    const lastLine = finding.body.split("\n").find(l => l.startsWith("last transition:"));
    console.log("POINT6_RESULT", JSON.stringify({ lastLine }));
    expect(lastLine).toContain("Owner parked on vendor");
    expect(lastLine).not.toContain("seat-renamed:");
  });

  it("Point 1 edge probe: 0-byte truncation + inherited inbound + multiple Slack slots recovers cleanly", () => {
    saveConfig({ ...DEFAULT_CONFIG, inboundDestination: INHERIT_INBOUND_DESTINATION, sourceLabel: "multi",
      channelMap: [{ match: OLD, channel: "C1", inbound: OLD }], outboundDestinations: [OLD, PEER] }, home);
    const plan = previewSeatRenameConfiguration(OLD, NEW, { home });
    expect(plan.moves.length).toBe(3);
    const recordedMoves = journalSeatRenameConfigMoves(plan.moves);
    // Simulate O_TRUNC 0-byte crash before writing any bytes
    fs.writeFileSync(configPathFor(home), "");
    for (const move of recordedMoves) applySeatRenameConfigMove(move, OLD, NEW);
    const recovered = loadConfig(home, { strict: true });
    expect(recovered).toMatchObject({ inboundDestination: INHERIT_INBOUND_DESTINATION, sourceLabel: "multi",
      channelMap: [{ match: NEW, channel: "C1", inbound: NEW }], outboundDestinations: [NEW, PEER] });
    // Inherited inboundDestination still omitted on disk
    expect(JSON.parse(fs.readFileSync(configPathFor(home), "utf8"))).not.toHaveProperty("inboundDestination");
  });
});
