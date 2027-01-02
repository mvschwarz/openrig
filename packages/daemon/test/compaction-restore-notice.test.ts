import { createHash } from "node:crypto";
import * as humanSelection from "../src/domain/workflow-human-destination.js";
import * as queueOwner from "../src/domain/queue-owner.js";
import * as escalationOwner from "../src/domain/escalation-owner.js";
import { makeTopologyDestinationCheck } from "../src/domain/queue-destination-check.js";
import { KERNEL_OPERATOR_SESSION } from "../src/domain/default-receiver.js";
import type { HumanFragment, LoadResult } from "../src/domain/gateway/human-registry.js";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { closeNoticesOfRemovedSeats, reportPreparationFailure, reportRestoreDeliveryFailure, reportRestoreUptakeUnknown, seatNameCarried, settleCompactionNotices, settleRestoreUptakeNotice, wireCompactionNoticeSeatRemoval } from "../src/domain/compaction-restore-notice.js";
import { deriveCanonicalSessionName } from "../src/domain/session-name.js";
import type { PreparationFailure, RestoreDeliveryFailure } from "../src/domain/claude-compaction-enforcer.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

// Keep the host's receiving-agent setting out of these isolated queue fixtures.
beforeEach(() => { vi.spyOn(queueOwner, "readReceivingAgentSetting").mockReturnValue({ session: null }); });
afterEach(() => { vi.restoreAllMocks(); });

it.each(["disabled", "conversation_identity_unknown", "target_needs_input", "session_missing", "restore_submission_unconfirmed"])("a completion-wait notice preserves delivery uncertainty and sends no more input: %s", async reason => {
  const db = createAllMigrationsTestDb();
  try {
    const rigs = new RigRepository(db), sessions = new SessionRegistry(db), rig = rigs.createRig("completion-notice");
    const owner = rigs.addNode(rig.id, "owner", {runtime:"claude-code"}), seat = rigs.addNode(rig.id, "writer", {runtime:"claude-code"});
    sessions.registerSession(owner.id,"owner@completion-notice"); sessions.updateBinding(owner.id,{tmuxSession:"owner@completion-notice"});
    sessions.registerSession(seat.id,"writer@completion-notice"); rigs.addEdge(rig.id,owner.id,seat.id,"delegates_to");
    const send = vi.fn(async()=>({ok:true,verified:true}));
    const queue = new QueueRepository(db,new EventBus(db),{validateRig:()=>true,loadHumanRegistry:()=>({ok:true,entities:[]}),transport:{send}});
    const failure: RestoreDeliveryFailure = {sessionName:"writer@completion-notice",attemptId:"waiting",mapPath:"/maps/waiting/RESTORE-MAP.md",postRestoreAuditMode:"with_restore",
      lastDelivery:{stage:"compliance_prompt",at:"2026-12-30T18:00:00Z",ok:false,reason,failures:2,...(reason==='restore_submission_unconfirmed'?{submissionStaged:true}:{})},
      pendingOverThreshold:{stage:"compliance_prompt",pendingSince:"2026-12-30T17:59:00Z",pendingMs:60_000,usedPercentage:92,thresholdPercent:80,sampledAt:"2026-12-30T18:00:00Z"}};
    await reportRestoreDeliveryFailure(db,queue,failure);
    const row = queue.getById("qitem-compaction-restore-waiting")!;
    expect(row.summary).toContain("with context at 92% (threshold 80%)");
    if(reason==='conversation_identity_unknown'){
      expect(row.summary).toContain("confirm the conversation before manual restore");
      expect(row.body).toContain("Do not reuse that map or packet without this match");
    }
    expect(row.summary).toContain(reason==='restore_submission_unconfirmed'?'restore submission pending for':"restore completion pending for");
    expect(row.summary).not.toContain("compliance_prompt");
    await reportRestoreDeliveryFailure(db,queue,failure);
    expect(row.destinationSession).toBe("owner@completion-notice"); expect(send).toHaveBeenCalledTimes(1);
    if(reason==='restore_submission_unconfirmed'){
      expect(row.summary).toContain('restore submission unconfirmed');
      expect(row.summary).not.toContain('restore delivered');
      expect(row.body).not.toContain('already delivered');
      expect(row.body).toContain('may still be staged');
      expect(row.body).toContain('Readiness cannot confirm delivery');
      expect(row.body).toContain('--cancel');
    }else expect(row.summary).toContain("restore delivered, completion waiting for readiness");
    expect(row.summary).not.toContain("compliance_prompt undeliverable");
    expect(row.body).toContain("No separate audit or repeated restore request is sent");
    expect(row.body).not.toContain("after repeated delivery failures");
  } finally {db.close();}
});

it.each([false,undefined])("completion with unconfirmed unstaged submission settles notices without claiming delivery (staged=%s)", async submissionStaged => {
  const db=createAllMigrationsTestDb();
  try {
    const rigs=new RigRepository(db),sessions=new SessionRegistry(db),rig=rigs.createRig("uncertain-completion");
    const owner=rigs.addNode(rig.id,"owner",{runtime:"claude-code"}),seat=rigs.addNode(rig.id,"writer",{runtime:"claude-code"});
    sessions.registerSession(owner.id,"owner@uncertain-completion");sessions.updateBinding(owner.id,{tmuxSession:"owner@uncertain-completion"});
    sessions.registerSession(seat.id,"writer@uncertain-completion");rigs.addEdge(rig.id,owner.id,seat.id,"delegates_to");
    const send=vi.fn(async()=>({ok:true,verified:true}));
    const queue=new QueueRepository(db,new EventBus(db),{validateRig:()=>true,loadHumanRegistry:()=>({ok:true,entities:[]}),transport:{send}});
    const failure:RestoreDeliveryFailure={sessionName:"writer@uncertain-completion",attemptId:"uncertain",mapPath:"/maps/restore.md",postRestoreAuditMode:"with_restore",
      lastDelivery:{stage:"compliance_prompt",at:"2027-01-01T00:00:00Z",ok:false,reason:"restore_submission_unconfirmed",submissionStaged,failures:2}};
    await reportRestoreDeliveryFailure(db,queue,failure);
    const id="qitem-compaction-restore-uncertain";
    expect(queue.getById(id)?.body).not.toContain("to release its hold");
    failure.lastDelivery={...failure.lastDelivery,readinessReason:"disabled",activity:{state:"needs_input",reason:"permission_prompt"}};
    await reportRestoreDeliveryFailure(db,queue,failure);
    expect(queue.getById(id)?.summary).toContain("disabled");
    expect(queue.getById(id)?.summary).toContain("permission_prompt");
    failure.lastDelivery={...failure.lastDelivery,readinessReason:"target_needs_input",activity:{state:"needs_input",reason:"selection_prompt"}};
    await reportRestoreDeliveryFailure(db,queue,failure);
    expect(queue.getById(id)?.summary).toContain("selection_prompt");
    expect(queue.getById(id)?.summary).not.toContain("disabled");
    failure.lastDelivery={...failure.lastDelivery,stage:"restore_prompt",failures:0};
    await reportRestoreDeliveryFailure(db,queue,failure,{completed:true});
    const row=queue.getById(id)!;
    expect(row.state).toBe("done");expect(row.summary).toContain("submission remains unconfirmed");
    expect(row.summary).not.toContain("delivered");expect(row.resolution).toContain("not confirmed delivery");
    await reportRestoreDeliveryFailure(db,queue,failure,{completed:true});
    expect(send).toHaveBeenCalledTimes(1);
  } finally {db.close();}
});

it.each(["target_activity_unknown", "input_box_not_empty"])("notifies the seat's owner once for %s, updates a changed refusal without another wake, and honors the owner's closure", async (reason) => {
  const db = createAllMigrationsTestDb();
  try {
    const rigs = new RigRepository(db), sessions = new SessionRegistry(db);
    const rig = rigs.createRig("restore-notice");
    const owner = rigs.addNode(rig.id, "owner", { runtime: "claude-code" });
    const seat = rigs.addNode(rig.id, "writer", { runtime: "claude-code" });
    sessions.registerSession(owner.id, "owner@restore-notice");
    sessions.updateBinding(owner.id, { tmuxSession: "owner@restore-notice" });
    sessions.registerSession(seat.id, "writer@restore-notice");
    rigs.addEdge(rig.id, owner.id, seat.id, "delegates_to");
    const send = vi.fn(async () => ({ ok: true, verified: true }));
    const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }), transport: { send } });
    const failure: RestoreDeliveryFailure = { sessionName: "writer@restore-notice", attemptId: "attempt-one", mapPath: "/maps/attempt-one/RESTORE-MAP.md",
      markerPath: "/openrig/compaction/restore-pending/writer.json",
      lastDelivery: { stage: "turn_boundary", at: "2026-01-01T00:00:00Z", ok: false, reason, failures: 2 } };
    await reportRestoreDeliveryFailure(db, queue, failure);
    await Promise.all([reportRestoreDeliveryFailure(db, queue, failure), reportRestoreDeliveryFailure(db, queue, failure)]);
    const id = "qitem-compaction-restore-attempt-one";
    expect(queue.getById(id)?.destinationSession).toBe("owner@restore-notice");
    // #2575: the owner is told how to take the restore over with existing verbs, and that it isn't race-free.
    const body = queue.getById(id)?.body ?? "";
    expect(body).toContain("Restore input follows ordinary delivery defaults");
    expect(body).toContain("transport.draft_delivery=refuse");
    const possibleWriteHold = "This step waits because this attempt's /compact may be waiting unsubmitted in the input box, where Enter could submit it; inspect the pane and clear or submit that text so the next poll can retry this restore step.";
    if (reason === "input_box_not_empty") {
      expect(body).toContain(possibleWriteHold);
      expect(body).toContain("If the box can't be read, cancel and restore by hand using the route below.");
    }
    else expect(body).not.toContain(possibleWriteHold);
    expect(body).toContain("first run rig compact 'writer@restore-notice' --cancel, so OpenRig stops owing the remaining steps (a step it is already pasting at that moment can still land)");
    expect(body).toContain("naming the restore map, its restore-pending marker /openrig/compaction/restore-pending/writer.json and the packet the marker names.");
    // #2845: an agent owner keeps the paths it works from.
    expect(body).toContain("Restore map: /maps/attempt-one/RESTORE-MAP.md.");
    expect(queue.getById(id)?.evidenceRef).toBe("/maps/attempt-one/RESTORE-MAP.md");
    expect(send).toHaveBeenCalledTimes(1);
    // A restarted reporter uses the same persisted item, not an in-memory dedup list.
    const restarted = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }), transport: { send } });
    failure.lastDelivery = { ...failure.lastDelivery, reason: "typing_guard_enabled", failures: 4 };
    await reportRestoreDeliveryFailure(db, restarted, failure);
    await reportRestoreDeliveryFailure(db, restarted, failure);
    expect(restarted.getById(id)?.summary).toContain("typing_guard_enabled");
    expect(restarted.listTransitions(id).filter(t => t.transitionNote?.includes("summary updated"))).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    failure.lastDelivery.reason = "input_box_not_empty";
    await reportRestoreDeliveryFailure(db, restarted, failure);
    expect(restarted.listTransitions(id).at(-1)?.transitionNote).toContain(possibleWriteHold);
    expect(restarted.listTransitions(id).at(-1)?.transitionNote).toContain("If the box can't be read, cancel and restore by hand using the route below.");
    failure.lastDelivery = { ...failure.lastDelivery, ok: true, reason: "delivered_over_unreadable_pane", failures: 0 };
    await reportRestoreDeliveryFailure(db, restarted, failure);
    expect(restarted.getById(id)?.summary).toContain("delivered over an unreadable pane");
    expect(send).toHaveBeenCalledTimes(1);
    restarted.update({ qitemId: id, actorSession: "owner@restore-notice", state: "done", closureReason: "no-follow-on" });
    failure.lastDelivery.reason = "target_needs_input";
    await reportRestoreDeliveryFailure(db, restarted, failure);
    expect(restarted.getById(id)?.state).toBe("done");
    expect(send).toHaveBeenCalledTimes(1);
  } finally { db.close(); }
});

it("a human fallback is a plain ask: urgent-only stays on Steering while every-ask subscribers see it", async () => {
  const db = createAllMigrationsTestDb();
  const human = { entityId: "human-owner", class: "human", displayName: "Owner", address: "human-owner@external", connectorBindings: [{ kind: "slack", connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary", handle: "U0" }], prefs: {},
    subscriptions: [{ destination: { connector: "slack" }, filter: { preset: "urgent-only" } }] } as HumanFragment;
  const selected = vi.spyOn(humanSelection, "workflowHumanDestination").mockReturnValue(human.address);
  try {
    const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [human] }) });
    const failure: RestoreDeliveryFailure = { sessionName: "writer@demo", attemptId: "human-plain", mapPath: "/maps/restore.md", lastDelivery: { stage: "restore_prompt", at: "2026-01-01T00:00:00Z", ok: false, reason: "typing_guard_enabled", failures: 2 } };
    await reportRestoreDeliveryFailure(db, queue, failure);
    expect(queue.listTransitions("qitem-compaction-restore-human-plain")[0]).toMatchObject({ ownerNotificationKind: "human-required", ownerNotificationLevel: "RECORD" });
    human.subscriptions = [];
    await reportRestoreDeliveryFailure(db, queue, { ...failure, attemptId: "human-every-ask" });
    expect(queue.listTransitions("qitem-compaction-restore-human-every-ask")[0]).toMatchObject({ ownerNotificationKind: "human-required", ownerNotificationLevel: "ALERT" });
  } finally { selected.mockRestore(); db.close(); }
});

// #2845: a notice to a person may be relayed to chat, so it names the seat, the stage and the local command, and leaves
// the restore map, the marker and any session id on the host.
it.each(["target_activity_unknown", "input_box_not_empty"])("a person's notice names the seat, stage and command, with no local path or session id (%s)", async (reason) => {
  const db = createAllMigrationsTestDb();
  const human = { entityId: "human-owner", class: "human", displayName: "Owner", address: "human-owner@external", connectorBindings: [], prefs: {}, subscriptions: [] } as unknown as HumanFragment;
  const selected = vi.spyOn(humanSelection, "workflowHumanDestination").mockReturnValue(human.address);
  try {
    const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [human] }) });
    const sessionId = "0f9c3b1e-5a7d-4c2e-9b8a-1d2e3f4a5b6c";
    const failure: RestoreDeliveryFailure = { sessionName: "writer@demo", attemptId: "person", mapPath: `/tmp/claude-compaction-restore/${sessionId}-20261110/RESTORE-MAP.md`,
      markerPath: "/openrig/compaction/restore-pending/writer.json",
      lastDelivery: { stage: "restore_prompt", at: "2026-01-01T00:00:00Z", ok: false, reason, failures: 2 } };
    await reportRestoreDeliveryFailure(db, queue, failure);
    const row = queue.getById("qitem-compaction-restore-person")!;
    expect(row.destinationSession).toBe("human-owner@external");
    expect(row.evidenceRef).toBeNull();
    for (const text of [row.body, row.summary, row.evidenceRef ?? ""]) {
      expect(text).not.toContain(sessionId);
      expect(text).not.toContain("/tmp/claude-compaction-restore");
      expect(text).not.toContain("/openrig/compaction");
    }
    expect(row.body).toContain("Managed restore for writer@demo: restore_prompt undeliverable");
    expect(row.body).toContain("rig compact 'writer@demo' --state shows the stage, why it waits and, when this compaction has one, its restore map.");
    expect(row.body).toContain("run rig compact 'writer@demo' --cancel");
    // A --skip-map compaction has no map to name (owedRestore.mapPath is absent), so the route without one is in words.
    expect(row.body).toContain("If it showed none, because this compaction skipped its map, ask the seat to restore from its restore-pending marker, or from its own transcript if the marker is missing.");
    expect(row.body.includes("inspect the pane and clear or submit that text")).toBe(reason === "input_box_not_empty");
    // An uptake notice to a person keeps the map on the host too.
    await reportRestoreUptakeUnknown(db, queue, { sessionName: failure.sessionName, attemptId: "person-uptake", mapPath: failure.mapPath,
      doneAt: "2026-01-01T00:10:00.000Z", waitedMinutes: 30 });
    const uptake = queue.getById("qitem-compaction-uptake-person-uptake")!;
    expect(uptake.destinationSession).toBe(human.address);
    expect(uptake.evidenceRef).toBeNull();
    for (const text of [uptake.body, uptake.summary]) {
      expect(text).not.toContain(sessionId);
      expect(text).not.toContain("/tmp/claude-compaction-restore");
    }
    expect(uptake.body).toContain("ask it to restore from its newest restore map.");
  } finally { selected.mockRestore(); db.close(); }
});

it.each(["separate", "with_restore", "unconfirmed"] as const)("a restore whose uptake is unknown tells the seat's owner once without calling it failed (%s)", async mode => {
  const postRestoreAuditMode = mode === "separate" ? "separate" : "with_restore";
  const db = createAllMigrationsTestDb();
  try {
    const rigs = new RigRepository(db), sessions = new SessionRegistry(db);
    const rig = rigs.createRig("uptake-notice");
    const ownerName = deriveCanonicalSessionName("dev", "owner", "uptake-notice");
    const seatName = deriveCanonicalSessionName("dev", "writer", "uptake-notice");
    const owner = rigs.addNode(rig.id, "owner", { runtime: "claude-code" });
    const seat = rigs.addNode(rig.id, "writer", { runtime: "claude-code" });
    sessions.registerSession(owner.id, ownerName);
    sessions.updateBinding(owner.id, { tmuxSession: ownerName });
    sessions.registerSession(seat.id, seatName);
    rigs.addEdge(rig.id, owner.id, seat.id, "delegates_to");
    const send = vi.fn(async () => ({ ok: true, verified: true }));
    const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }), transport: { send } });
    const unknown = { sessionName: seatName, attemptId: "attempt-up", mapPath: "/maps/attempt-up/RESTORE-MAP.md", doneAt: "2026-11-21T03:00:00.000Z", waitedMinutes: 30, postRestoreAuditMode, ...(mode === "unconfirmed" ? { submissionUnconfirmed: true as const } : {}) };
    await reportRestoreUptakeUnknown(db, queue, unknown);
    await reportRestoreUptakeUnknown(db, queue, unknown);
    const row = queue.getById("qitem-compaction-uptake-attempt-up")!;
    expect(row.destinationSession).toBe(ownerName);
    expect(row.summary).toBe(postRestoreAuditMode === "with_restore"
      ? `Managed restore for ${seatName}: uptake unknown (no restore note 30 minutes after OpenRig ended its restore sequence)`
      : `Managed restore for ${seatName}: uptake unknown (no restore note 30 minutes after the audit was sent)`);
    if(mode === "unconfirmed"){expect(row.body).toContain("submission remains unconfirmed");expect(row.body).not.toContain("OpenRig delivered");}
    expect(row.body).toContain("at 2026-11-21T03:00:00.000Z");
    expect(row.body.toLowerCase()).toContain("whether the seat took up the restore is unknown");
    expect(row.body).toContain("OpenRig resends nothing.");
    expect(row.body).toContain("send it a restore request naming this map: /maps/attempt-up/RESTORE-MAP.md.");
    expect(row.body).not.toMatch(/undeliverable|restore failed/);
    expect(row.evidenceRef).toBe("/maps/attempt-up/RESTORE-MAP.md");
    expect(row.tags).toEqual(expect.arrayContaining(["restore-uptake", "attempt:attempt-up"]));
    expect(send).toHaveBeenCalledTimes(1);
  } finally { db.close(); }
});

it("routes an uptake notice to a cross-rig escalates_to agent before the registered person", async () => {
  const db = createAllMigrationsTestDb();
  try {
    const human = { entityId: "alice", class: "human", displayName: "Owner", address: "alice@external",
      connectorBindings: [], prefs: {}, subscriptions: [] } as unknown as HumanFragment;
    vi.spyOn(humanSelection, "workflowHumanDestination").mockReturnValue(human.address);
    const rigs = new RigRepository(db);
    const sessions = new SessionRegistry(db);
    const rigA = rigs.createRig("a");
    const rigB = rigs.createRig("b");
    const seat = (rig: string, name: string, session: string) => {
      const node = rigs.addNode(rig.id, name, { runtime: "claude-code" });
      const row = sessions.registerSession(node.id, session);
      sessions.updateBinding(node.id, { tmuxSession: session });
      sessions.updateStatus(row.id, "running");
      return node;
    };
    const writer = seat(rigA, "writer", "writer@a");
    const advisor = seat(rigB, "advisor", "advisor@b");
    rigs.addEdge(rigA.id, writer.id, "advisor@b", "escalates_to");
    const send = vi.fn(async () => ({ ok: true, verified: true }));
    const queue = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [human] }), transport: { send },
    });
    const unknown = { sessionName: "writer@a", attemptId: "esc-up", mapPath: "/maps/esc-up/RESTORE-MAP.md",
      doneAt: "2026-12-18T00:00:00.000Z", waitedMinutes: 30 };
    await reportRestoreUptakeUnknown(db, queue, unknown);
    const row = queue.getById("qitem-compaction-uptake-esc-up")!;
    expect(row.destinationSession).toBe("advisor@b");
    expect(row.evidenceRef).toBe("/maps/esc-up/RESTORE-MAP.md");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toBe("advisor@b");
    expect(row.body).toContain("escalates_to");
    expect(row.body).not.toContain("goes to the registered person");
  } finally { db.close(); }
});

it("keeps the person route when a routed escalation owner is recorded unable", async () => {
  const db = createAllMigrationsTestDb();
  try {
    const human = { entityId: "alice", class: "human", displayName: "Owner", address: "alice@external",
      connectorBindings: [], prefs: {}, subscriptions: [] } as unknown as HumanFragment;
    vi.spyOn(humanSelection, "workflowHumanDestination").mockReturnValue(human.address);
    const rigs = new RigRepository(db);
    const sessions = new SessionRegistry(db);
    const rigA = rigs.createRig("a");
    const rigB = rigs.createRig("b");
    const seat = (rig: string, name: string, session: string) => {
      const node = rigs.addNode(rig.id, name, { runtime: "claude-code" });
      const row = sessions.registerSession(node.id, session);
      sessions.updateBinding(node.id, { tmuxSession: session });
      sessions.updateStatus(row.id, "running");
      return node;
    };
    const writer = seat(rigA, "writer", "writer@a");
    seat(rigB, "advisor", "advisor@b");
    rigs.addEdge(rigA.id, writer.id, "advisor@b", "escalates_to");
    const queue = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [human] }),
    });
    const unknown = { sessionName: "writer@a", attemptId: "esc-unable", mapPath: "/maps/esc-unable/RESTORE-MAP.md",
      doneAt: "2026-12-18T00:00:00.000Z", waitedMinutes: 30 };
    await reportRestoreUptakeUnknown(db, queue, unknown, (candidate) =>
      candidate === "advisor@b" ? "advisor is at capacity" : null);
    const row = queue.getById("qitem-compaction-uptake-esc-unable")!;
    expect(row.destinationSession).toBe("alice@external");
    expect(row.evidenceRef).toBeNull();
    expect(row.body).toContain("advisor@b can't act on it now: advisor is at capacity");
    expect(row.body).toContain("the escalated owner advisor@b could not take the notice");
  } finally { db.close(); }
});

it("keeps the person route when the escalates_to target has no running session", async () => {
  const db = createAllMigrationsTestDb();
  try {
    const human = { entityId: "alice", class: "human", displayName: "Owner", address: "alice@external",
      connectorBindings: [], prefs: {}, subscriptions: [] } as unknown as HumanFragment;
    vi.spyOn(humanSelection, "workflowHumanDestination").mockReturnValue(human.address);
    const rigs = new RigRepository(db);
    const sessions = new SessionRegistry(db);
    const rigA = rigs.createRig("a");
    const rigB = rigs.createRig("b");
    const writer = rigs.addNode(rigA.id, "writer", { runtime: "claude-code" });
    const advisor = rigs.addNode(rigB.id, "advisor", { runtime: "claude-code" });
    const writerRow = sessions.registerSession(writer.id, "writer@a");
    sessions.updateBinding(writer.id, { tmuxSession: "writer@a" });
    sessions.updateStatus(writerRow.id, "running");
    const advisorRow = sessions.registerSession(advisor.id, "advisor@b");
    sessions.updateBinding(advisor.id, { tmuxSession: "advisor@b" });
    sessions.updateStatus(advisorRow.id, "exited");
    rigs.addEdge(rigA.id, writer.id, "advisor@b", "escalates_to");
    const queue = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [human] }),
    });
    const unknown = { sessionName: "writer@a", attemptId: "esc-down", mapPath: "/maps/esc-down/RESTORE-MAP.md",
      doneAt: "2026-12-18T00:00:00.000Z", waitedMinutes: 30 };
    await reportRestoreUptakeUnknown(db, queue, unknown);
    const row = queue.getById("qitem-compaction-uptake-esc-down")!;
    expect(row.destinationSession).toBe("alice@external");
    expect(row.evidenceRef).toBeNull();
    expect(row.body).toContain("escalates_to unavailable");
  } finally { db.close(); }
});

it("keeps the person route when the escalates_to target is a bound terminal seat", async () => {
  const db = createAllMigrationsTestDb();
  try {
    const human = { entityId: "alice", class: "human", displayName: "Owner", address: "alice@external",
      connectorBindings: [], prefs: {}, subscriptions: [] } as unknown as HumanFragment;
    vi.spyOn(humanSelection, "workflowHumanDestination").mockReturnValue(human.address);
    const rigs = new RigRepository(db);
    const sessions = new SessionRegistry(db);
    const rigA = rigs.createRig("a");
    const rigB = rigs.createRig("b");
    const seat = (rig: string, name: string, session: string, runtime: string) => {
      const node = rigs.addNode(rig.id, name, { runtime });
      const row = sessions.registerSession(node.id, session);
      sessions.updateBinding(node.id, { tmuxSession: session });
      sessions.updateStatus(row.id, "running");
      return node;
    };
    const writer = seat(rigA, "writer", "writer@a", "claude-code");
    seat(rigB, "advisor", "advisor@b", "terminal");
    rigs.addEdge(rigA.id, writer.id, "advisor@b", "escalates_to");
    const queue = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [human] }),
    });
    const unknown = { sessionName: "writer@a", attemptId: "esc-terminal", mapPath: "/maps/esc-terminal/RESTORE-MAP.md",
      doneAt: "2026-12-18T00:00:00.000Z", waitedMinutes: 30 };
    await reportRestoreUptakeUnknown(db, queue, unknown);
    const row = queue.getById("qitem-compaction-uptake-esc-terminal")!;
    expect(row.destinationSession).toBe("alice@external");
    expect(row.body).toContain("bound terminal seat");
    expect(row.body).toContain("the escalated owner advisor@b could not take the notice");
  } finally { db.close(); }
});

it("tries a cross-rig escalates_to owner when the single delegates parent is rejected as unable", async () => {
  const db = createAllMigrationsTestDb();
  try {
    const human = { entityId: "alice", class: "human", displayName: "Owner", address: "alice@external",
      connectorBindings: [], prefs: {}, subscriptions: [] } as unknown as HumanFragment;
    vi.spyOn(humanSelection, "workflowHumanDestination").mockReturnValue(human.address);
    const rigs = new RigRepository(db);
    const sessions = new SessionRegistry(db);
    const rigA = rigs.createRig("a");
    const rigB = rigs.createRig("b");
    const seat = (rig: string, name: string, session: string) => {
      const node = rigs.addNode(rig.id, name, { runtime: "claude-code" });
      const row = sessions.registerSession(node.id, session);
      sessions.updateBinding(node.id, { tmuxSession: session });
      sessions.updateStatus(row.id, "running");
      return node;
    };
    const owner = seat(rigA, "owner", "owner@a");
    const writer = seat(rigA, "writer", "writer@a");
    const advisor = seat(rigB, "advisor", "advisor@b");
    rigs.addEdge(rigA.id, owner.id, writer.id, "delegates_to");
    rigs.addEdge(rigA.id, writer.id, "advisor@b", "escalates_to");
    const send = vi.fn(async () => ({ ok: true, verified: true }));
    const queue = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [human] }), transport: { send },
    });
    const unknown = { sessionName: "writer@a", attemptId: "esc-after-parent", mapPath: "/maps/esc-after-parent/RESTORE-MAP.md",
      doneAt: "2026-12-18T00:00:00.000Z", waitedMinutes: 30 };
    await reportRestoreUptakeUnknown(db, queue, unknown, (candidate) =>
      candidate === "owner@a" ? "owner is at capacity" : null);
    const row = queue.getById("qitem-compaction-uptake-esc-after-parent")!;
    expect(row.destinationSession).toBe("advisor@b");
    expect(send.mock.calls[0]![0]).toBe("advisor@b");
    expect(row.body).toContain("escalates_to routed");
  } finally { db.close(); }
});

it("leaves the person note unchanged for ambiguous delegates parents with no escalates edge", async () => {
  const db = createAllMigrationsTestDb();
  try {
    const human = { entityId: "alice", class: "human", displayName: "Owner", address: "alice@external",
      connectorBindings: [], prefs: {}, subscriptions: [] } as unknown as HumanFragment;
    vi.spyOn(humanSelection, "workflowHumanDestination").mockReturnValue(human.address);
    const rigs = new RigRepository(db);
    const sessions = new SessionRegistry(db);
    const rig = rigs.createRig("a");
    const seat = (name: string, session: string) => {
      const node = rigs.addNode(rig.id, name, { runtime: "claude-code" });
      const row = sessions.registerSession(node.id, session);
      sessions.updateBinding(node.id, { tmuxSession: session });
      sessions.updateStatus(row.id, "running");
      return node;
    };
    const owner1 = seat("owner1", "owner1@a");
    const owner2 = seat("owner2", "owner2@a");
    const writer = seat("writer", "writer@a");
    rigs.addEdge(rig.id, owner1.id, writer.id, "delegates_to");
    rigs.addEdge(rig.id, owner2.id, writer.id, "delegates_to");
    const queue = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [human] }),
    });
    const unknown = { sessionName: "writer@a", attemptId: "amb-parent", mapPath: "/maps/amb-parent/RESTORE-MAP.md",
      doneAt: "2026-12-18T00:00:00.000Z", waitedMinutes: 30 };
    await reportRestoreUptakeUnknown(db, queue, unknown, (candidate) =>
      candidate === "owner1@a" || candidate === "owner2@a" ? "owner at capacity" : null);
    const row = queue.getById("qitem-compaction-uptake-amb-parent")!;
    expect(row.destinationSession).toBe("alice@external");
    expect(row.body).not.toContain("delegates_to ambiguous");
    expect(row.body).not.toContain("escalates_to");
  } finally { db.close(); }
});

it("records that escalation lookup failed but still routes the notice to the person", async () => {
  const db = createAllMigrationsTestDb();
  try {
    const human = { entityId: "alice", class: "human", displayName: "Owner", address: "alice@external",
      connectorBindings: [], prefs: {}, subscriptions: [] } as unknown as HumanFragment;
    vi.spyOn(humanSelection, "workflowHumanDestination").mockReturnValue(human.address);
    vi.spyOn(escalationOwner, "resolveEscalationOwner").mockImplementation(() => {
      throw new Error("topology boom");
    });
    const rigs = new RigRepository(db);
    const sessions = new SessionRegistry(db);
    const rig = rigs.createRig("a");
    const writer = rigs.addNode(rig.id, "writer", { runtime: "claude-code" });
    const row = sessions.registerSession(writer.id, "writer@a");
    sessions.updateBinding(writer.id, { tmuxSession: "writer@a" });
    sessions.updateStatus(row.id, "running");
    const queue = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [human] }),
    });
    const unknown = { sessionName: "writer@a", attemptId: "esc-throw", mapPath: "/maps/esc-throw/RESTORE-MAP.md",
      doneAt: "2026-12-18T00:00:00.000Z", waitedMinutes: 30 };
    await reportRestoreUptakeUnknown(db, queue, unknown);
    const notice = queue.getById("qitem-compaction-uptake-esc-throw")!;
    expect(notice.destinationSession).toBe("alice@external");
    expect(notice.body).toContain("escalation owner lookup failed");
  } finally { db.close(); }
});

it("settling a human-owned notice omits the local path, and so does one whose recipient class is unknown", async () => {
  const seatName = deriveCanonicalSessionName("dev", "writer", "uptake-human");
  const unknown = { sessionName: seatName, attemptId: "attempt-human", mapPath: "/maps/attempt-human/RESTORE-MAP.md",
    doneAt: "2026-11-21T03:00:00.000Z", waitedMinutes: 30 };
  const notePath = "/maps/attempt-human/RESTORED-20261121-0335.md";
  const id = "qitem-compaction-uptake-attempt-human";
  const humanFragment = { entityId: "maxim", class: "human" as const, displayName: "Maxim", address: "maxim@external",
    connectorBindings: [], prefs: {} } as never;

  // Human-owned: the destination resolves to a registered person.
  {
    const db = createAllMigrationsTestDb();
    try {
      const send = vi.fn(async () => ({ ok: true, verified: true }));
      const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true,
        loadHumanRegistry: () => ({ ok: true, entities: [humanFragment] }), transport: { send } });
      queue.create({ qitemId: id, sourceSession: seatName, destinationSession: "maxim@external",
        body: "uptake unknown", summary: "uptake unknown", nudge: false, tags: ["compaction", "restore-uptake", "attempt:attempt-human"] });
      await settleRestoreUptakeNotice(queue, { ...unknown, notePath });
      const note = queue.listTransitions(id).at(-1)!.transitionNote;
      expect(note).not.toContain(notePath);
      expect(note).toContain("restore note appeared");
    } finally { db.close(); }
  }

  // Unknown recipient class: the human registry itself can't be read.
  {
    const db = createAllMigrationsTestDb();
    try {
      const send = vi.fn(async () => ({ ok: true, verified: true }));
      const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true,
        loadHumanRegistry: () => ({ ok: false, error: "registry unreadable" }), transport: { send } });
      queue.create({ qitemId: id, sourceSession: seatName, destinationSession: "owner@rig",
        body: "uptake unknown", summary: "uptake unknown", nudge: false, tags: ["compaction", "restore-uptake", "attempt:attempt-human"] });
      await settleRestoreUptakeNotice(queue, { ...unknown, notePath });
      const note = queue.listTransitions(id).at(-1)!.transitionNote;
      expect(note).not.toContain(notePath);
    } finally { db.close(); }
  }

  // Registry readable, but the person has since been removed: the destination is still human-SHAPED
  // (@external), so the lookup returning null must not fall back to treating it as agent-owned.
  {
    const db = createAllMigrationsTestDb();
    try {
      const send = vi.fn(async () => ({ ok: true, verified: true }));
      const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true,
        loadHumanRegistry: () => ({ ok: true, entities: [] }), transport: { send } });
      queue.create({ qitemId: id, sourceSession: seatName, destinationSession: "maxim@external",
        body: "uptake unknown", summary: "uptake unknown", nudge: false, tags: ["compaction", "restore-uptake", "attempt:attempt-human"] });
      await settleRestoreUptakeNotice(queue, { ...unknown, notePath });
      const note = queue.listTransitions(id).at(-1)!.transitionNote;
      expect(note).not.toContain(notePath);
    } finally { db.close(); }
  }
});

it("a late restore note settles the open uptake notice once, and leaves closed or missing rows alone", async () => {
  const db = createAllMigrationsTestDb();
  try {
    const rigs = new RigRepository(db), sessions = new SessionRegistry(db);
    const rig = rigs.createRig("uptake-settle");
    const ownerName = deriveCanonicalSessionName("dev", "owner", "uptake-settle");
    const seatName = deriveCanonicalSessionName("dev", "writer", "uptake-settle");
    const owner = rigs.addNode(rig.id, "owner", { runtime: "claude-code" });
    const seat = rigs.addNode(rig.id, "writer", { runtime: "claude-code" });
    sessions.registerSession(owner.id, ownerName);
    sessions.updateBinding(owner.id, { tmuxSession: ownerName });
    sessions.registerSession(seat.id, seatName);
    rigs.addEdge(rig.id, owner.id, seat.id, "delegates_to");
    const send = vi.fn(async () => ({ ok: true, verified: true }));
    const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }), transport: { send } });
    const unknown = { sessionName: seatName, attemptId: "attempt-late", mapPath: "/maps/attempt-late/RESTORE-MAP.md", doneAt: "2026-11-21T03:00:00.000Z", waitedMinutes: 30 };
    await reportRestoreUptakeUnknown(db, queue, unknown);
    const id = "qitem-compaction-uptake-attempt-late";
    // A settle for an attempt whose notice never existed is a no-op.
    await settleRestoreUptakeNotice(queue, { ...unknown, attemptId: "attempt-none", notePath: "/maps/attempt-late/RESTORED-20261121-0335.md" });
    expect(queue.getById(id)).toMatchObject({ state: "pending" });
    // The real settle closes the open row and says why.
    await settleRestoreUptakeNotice(queue, { ...unknown, notePath: "/maps/attempt-late/RESTORED-20261121-0335.md" });
    const row = queue.getById(id)!;
    expect(row.state).toBe("done");
    expect(row.summary).toContain("uptake confirmed");
    const last = queue.listTransitions(id).at(-1)!;
    expect(last.transitionNote).toContain("restore note appeared");
    // An agent-owned notice keeps the path - only a human/unknown recipient omits it.
    expect(last.transitionNote).toContain("/maps/attempt-late/RESTORED-20261121-0335.md");
    // Settling again, or after an owner closed it, changes nothing.
    await settleRestoreUptakeNotice(queue, { ...unknown, notePath: "/maps/attempt-late/RESTORED-20261121-0336.md" });
    expect(queue.listTransitions(id).at(-1)!.transitionId).toBe(last.transitionId);
    expect(send).toHaveBeenCalledTimes(1);
  } finally { db.close(); }
});

it("never settles a foreign row that happens to occupy the uptake notice's id (#5361 round 3)", async () => {
  const db = createAllMigrationsTestDb();
  try {
    const seatName = deriveCanonicalSessionName("dev", "writer", "uptake-foreign");
    const send = vi.fn(async () => ({ ok: true, verified: true }));
    const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [] }), transport: { send } });
    const id = "qitem-compaction-uptake-attempt-foreign";
    // No "restore-uptake" tag at all, and no "attempt:" tag: a row OpenRig never wrote, that
    // just happens to occupy this id.
    queue.create({ qitemId: id, sourceSession: seatName, destinationSession: "owner@rig",
      body: "unrelated work", summary: "unrelated work", nudge: false, tags: ["other"] });
    const transitionsBefore = queue.listTransitions(id).length;
    const unknown = { sessionName: seatName, attemptId: "attempt-foreign", mapPath: "/maps/attempt-foreign/RESTORE-MAP.md",
      doneAt: "2026-11-21T03:00:00.000Z", waitedMinutes: 30, notePath: "/maps/attempt-foreign/RESTORED-20261121-0335.md" };
    await expect(settleRestoreUptakeNotice(queue, unknown)).resolves.toBeUndefined();
    const row = queue.getById(id)!;
    expect(row.state).toBe("pending");
    expect(row.summary).toBe("unrelated work");
    expect(queue.listTransitions(id)).toHaveLength(transitionsBefore);
  } finally { db.close(); }
});

it("preparation loop finds its owner once across attempts and honors the owner's disposition", async () => {
  const db = createAllMigrationsTestDb();
  try {
    const rigs = new RigRepository(db), sessions = new SessionRegistry(db), rig = rigs.createRig("prep-notice");
    const owner = rigs.addNode(rig.id, "owner", { runtime: "claude-code" });
    const seat = rigs.addNode(rig.id, "writer", { runtime: "claude-code" });
    sessions.registerSession(owner.id, "owner@prep-notice"); sessions.updateBinding(owner.id, { tmuxSession: "owner@prep-notice" });
    sessions.registerSession(seat.id, "writer@prep-notice"); rigs.addEdge(rig.id, owner.id, seat.id, "delegates_to");
    const send = vi.fn(async () => ({ ok: true, verified: true }));
    const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }), transport: { send } });
    const f: PreparationFailure = { sessionName: "writer@prep-notice", occupantGeneration: "g1", attemptId: "three", endedAttempts: 3,
      mapPath: "/maps/three/RESTORE-MAP.md", statePath: "/maps/three/COMPACTION-STATE.json", reason: "typing_guard_enabled" };
    await reportPreparationFailure(db, queue, f);
    const rows = db.prepare("SELECT qitem_id AS id FROM queue_items WHERE tags LIKE '%preparation-delivery%'").all() as { id: string }[];
    expect(rows).toHaveLength(1); const id = rows[0]!.id;
    expect(queue.getById(id)).toMatchObject({ destinationSession: "owner@prep-notice", evidenceRef: "/maps/three/COMPACTION-STATE.json", summary: expect.stringContaining("3 ended unsent attempts"), body: expect.stringContaining("reading unavailable") });
    await reportPreparationFailure(db, queue, { ...f, attemptId: "four", endedAttempts: 4, inputBox: { status: "typed", confidence: "high", cursor: null, evidence: ["cursor unavailable"] } });
    expect(queue.listTransitions(id).at(-1)?.transitionNote).toContain('"status":"typed"');
    expect(send).toHaveBeenCalledTimes(1);
    await queue.update({ qitemId: id, actorSession: "owner@prep-notice", state: "done", closureReason: "no-follow-on" });
    await reportPreparationFailure(db, new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }), transport: { send } }), { ...f, attemptId: "five", endedAttempts: 5 });
    expect(queue.getById(id)?.state).toBe("done"); expect(send).toHaveBeenCalledTimes(1);
  } finally { db.close(); }
});

interface RouteCase {
  name: string;
  chosen?: string;
  receiverStatus?: string;
  kernelStatus?: string;
  parent?: boolean;
  parentStatus?: string;
  physicalWriter?: string;
  reportAlias?: boolean;
  wakeExpected?: boolean;
  resolvedParent?: string;
  unreadable?: boolean;
  humanFailure?: "missing" | "registry-unavailable" | "unregistered" | "ambiguous";
  createFailure?: boolean;
  expected: string;
  detail?: string;
}
const humanAddress = "alice@external";
const routes: RouteCase[] = [
  { name: "actual delegation parent precedes the configured agent", parent: true, chosen: "receiver@notice", receiverStatus: "running", expected: "owner@notice" },
  { name: "idle parent remains owner", parent: true, parentStatus: "idle", expected: "owner@notice" },
  { name: "stopped parent stays ahead of the configured agent", parent: true, parentStatus: "exited", chosen: "receiver@notice", receiverStatus: "running", expected: "owner@notice", detail: "recorded state stopped (exited)" },
  { name: "unknown parent remains owner", parent: true, parentStatus: "unknown", expected: "owner@notice" },
  { name: "missing parent seat keeps its eligible address", resolvedParent: "owner@notice", expected: "owner@notice", wakeExpected: false },
  { name: "self parent goes to the person despite configured agents", resolvedParent: "writer@notice", chosen: "receiver@notice", receiverStatus: "running", kernelStatus: "running", expected: humanAddress, detail: "is the seat this notice is about" },
  { name: "logical parent alias cannot recover its own physical seat", resolvedParent: "writer@notice", physicalWriter: "r42-original", kernelStatus: "running", expected: humanAddress, detail: "is the seat this notice is about" },
  { name: "physical parent spelling cannot recover its own logical seat", resolvedParent: "original@notice", physicalWriter: "original@notice", reportAlias: true, kernelStatus: "running", expected: humanAddress, detail: "is the seat this notice is about" },
  { name: "registered person parent alias gets human-safe content", resolvedParent: "alice@notice", kernelStatus: "running", expected: humanAddress, detail: "resolves to a registered person" },
  { name: "ineligible parent rig goes to the person despite configured agents", resolvedParent: "owner@not-created", chosen: "receiver@notice", receiverStatus: "running", kernelStatus: "running", expected: humanAddress, detail: "cannot hold this notice in its destination rig" },
  { name: "parentless with a configured running agent goes to the person", chosen: "receiver@notice", receiverStatus: "running", expected: humanAddress },
  { name: "parentless with a configured idle agent goes to the person", chosen: "receiver@notice", receiverStatus: "idle", expected: humanAddress },
  { name: "parentless with a configured stopped agent goes to the person", chosen: "receiver@notice", receiverStatus: "exited", kernelStatus: "running", expected: humanAddress },
  { name: "parentless with a configured missing agent goes to the person", chosen: "receiver@notice", kernelStatus: "running", expected: humanAddress },
  { name: "parentless with a configured unknown agent goes to the person", chosen: "receiver@notice", receiverStatus: "unknown", expected: humanAddress },
  { name: "unreadable receiver telemetry does not change the person fallback", chosen: "receiver@notice", receiverStatus: "unknown", unreadable: true, expected: humanAddress },
  { name: "parentless with a running kernel goes to the person", kernelStatus: "running", expected: humanAddress },
  { name: "parentless with a stopped kernel goes to the person", kernelStatus: "exited", expected: humanAddress },
  { name: "self receiving agent is not consulted", chosen: "writer@notice", kernelStatus: "running", expected: humanAddress },
  { name: "registered person receiver alias stays on the human route", chosen: "alice@notice", kernelStatus: "running", expected: humanAddress },
  { name: "absent receiver rig is not consulted", chosen: "receiver@not-created", kernelStatus: "running", expected: humanAddress },
  { name: "no parent goes to the person, never an unrelated running seat", expected: humanAddress },
  { name: "no registered person falls back to the kernel with a reason", humanFailure: "missing", kernelStatus: "running", expected: KERNEL_OPERATOR_SESSION },
  { name: "unreadable person registry falls back to the kernel with a reason", humanFailure: "registry-unavailable", kernelStatus: "running", expected: KERNEL_OPERATOR_SESSION },
  { name: "an unregistered person selection falls back to the kernel with a reason", humanFailure: "unregistered", kernelStatus: "running", expected: KERNEL_OPERATOR_SESSION },
  { name: "ambiguous people fall back to the kernel with a reason", humanFailure: "ambiguous", kernelStatus: "running", expected: KERNEL_OPERATOR_SESSION },
  { name: "person resolution failure uses the configured receiver before the kernel", humanFailure: "missing", chosen: "receiver@notice", receiverStatus: "exited", kernelStatus: "running", expected: "receiver@notice" },
  { name: "fallback still excludes the failing seat's physical receiver alias", humanFailure: "missing", physicalWriter: "original@notice", reportAlias: true, chosen: "original@notice", kernelStatus: "running", expected: KERNEL_OPERATOR_SESSION },
  { name: "fallback still excludes a registered-person receiver alias", humanFailure: "unregistered", chosen: "alice@notice", kernelStatus: "running", expected: KERNEL_OPERATOR_SESSION },
  { name: "fallback still excludes an ineligible destination rig", humanFailure: "missing", chosen: "receiver@not-created", kernelStatus: "running", expected: KERNEL_OPERATOR_SESSION },
  { name: "an eligible parent does not need person resolution", humanFailure: "missing", parent: true, expected: "owner@notice" },
  { name: "no person or receiver preserves the unresolved case", humanFailure: "missing", expected: "unresolved" },
  { name: "a self receiver without a kernel preserves the unresolved case", humanFailure: "missing", chosen: "writer@notice", expected: "unresolved" },
  { name: "queue creation failure is not a person-resolution failure", createFailure: true, kernelStatus: "running", expected: humanAddress },
];

describe.each(["restore", "preparation"] as const)("%s recovery routing", (kind) => {
  it.each(routes)("$name", async (route) => {
    const db = createAllMigrationsTestDb();
    const human = { entityId: "alice", class: "human", displayName: "Owner", address: humanAddress,
      connectorBindings: [], prefs: {}, subscriptions: [] } as unknown as HumanFragment;
    const selected = vi.spyOn(humanSelection, "workflowHumanDestination").mockReturnValue(humanAddress);
    vi.mocked(queueOwner.readReceivingAgentSetting).mockReturnValue({ session: route.chosen ?? null });
    try {
      const rigs = new RigRepository(db), sessions = new SessionRegistry(db), rig = rigs.createRig("notice");
      const seat = (name: string, status: string, physical?: string) => {
        const node = rigs.addNode(rig.id, name, { runtime: "claude-code" });
        const session = physical ?? `${name}@notice`;
        const row = sessions.registerSession(node.id, session);
        sessions.updateBinding(node.id, { tmuxSession: session });
        sessions.updateStatus(row.id, status);
        return node;
      };
      const writer = seat("writer", "running", route.physicalWriter); seat("unrelated", "running");
      const failedSession = route.reportAlias ? "writer@notice" : route.physicalWriter ?? "writer@notice";
      if (route.receiverStatus) seat("receiver", route.receiverStatus);
      if (route.parent) { const owner = seat("owner", route.parentStatus ?? "running"); rigs.addEdge(rig.id, owner.id, writer.id, "delegates_to"); }
      if (route.resolvedParent) vi.spyOn(queueOwner, "defaultResolveOrchestrator").mockReturnValue(route.resolvedParent);
      if (route.kernelStatus) {
        const row = sessions.registerSession(rigs.addNode(rigs.createRig("kernel").id, "operator-agent", { runtime: "claude-code" }).id, KERNEL_OPERATOR_SESSION);
        sessions.updateBinding(row.nodeId, { tmuxSession: KERNEL_OPERATOR_SESSION });
        sessions.updateStatus(row.id, route.kernelStatus);
      }
      if (route.unreadable) {
        const prepare = db.prepare.bind(db);
        vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
          if (sql.startsWith("SELECT status FROM sessions WHERE session_name")) throw new Error("fixture unreadable seat telemetry");
          return prepare(sql);
        }) as typeof db.prepare);
      }
      const send = vi.fn(async (_session: string, _text: string) => ({ ok: true, verified: true }));
      const loadHumans = (): LoadResult => route.humanFailure === "registry-unavailable"
        ? { ok: false, error: "fixture person registry unreadable" }
        : { ok: true, entities: route.humanFailure === "missing" ? [] : route.humanFailure === "ambiguous"
          ? [human, { ...human, entityId: "bob", address: "bob@external" }] : [human] };
      let personError: unknown;
      if (route.humanFailure) selected.mockImplementation(() => {
        try { return humanSelection.resolveWorkflowHumanDestination(
          () => route.humanFailure === "unregistered" ? "not-registered@external" : null, loadHumans); }
        catch (error) { personError = error; throw error; }
      });
      const validateRig = makeTopologyDestinationCheck({
        findRigsByName: name => db.prepare("SELECT id FROM rigs WHERE name=? AND archived_at IS NULL").all(name),
        loadHumanRegistry: loadHumans, sharedChannels: () => [],
      });
      const queue = new QueueRepository(db, new EventBus(db), { validateRig,
        loadHumanRegistry: loadHumans, transport: { send } });
      const restore: RestoreDeliveryFailure = { sessionName: failedSession, attemptId: "routing-attempt",
        mapPath: "/private/maps/RESTORE-MAP.md", markerPath: "/private/markers/restore.json",
        lastDelivery: { stage: "restore_prompt", at: "2026-01-01T00:00:00Z", ok: false, reason: "target_activity_unknown", failures: 2 } };
      const prep: PreparationFailure = { sessionName: failedSession, occupantGeneration: "generation-one", attemptId: "routing-attempt",
        endedAttempts: 3, reason: "typing_guard_enabled", mapPath: restore.mapPath, statePath: "/private/maps/COMPACTION-STATE.json",
        inputBox: { status: "unknown", confidence: "low", cursor: null, evidence: ["/private/pane-evidence"] } };
      const report = (repository: QueueRepository, changed = false) => kind === "restore"
        ? reportRestoreDeliveryFailure(db, repository, changed ? { ...restore, lastDelivery: { ...restore.lastDelivery, reason: "typing_guard_enabled" } } : restore)
        : reportPreparationFailure(db, repository, changed ? { ...prep, attemptId: "next-attempt", endedAttempts: 4 } : prep);
      if (route.createFailure) {
        const error = new Error("fixture queue write failed");
        vi.spyOn(queue, "create").mockRejectedValue(error);
        await expect(report(queue)).rejects.toBe(error);
        expect(selected).toHaveBeenCalledTimes(1);
        expect(queueOwner.readReceivingAgentSetting).not.toHaveBeenCalled();
        return;
      }
      if (route.expected === "unresolved") {
        // A preparation notice says why for the seat's compaction record (rig compact --state); a restore notice's failure
        // surfaces in its delivery record, as before. Neither invents a recipient.
        if (kind === "restore") await expect(report(queue)).rejects.toMatchObject({ code: "workflow_human_destination_unavailable" });
        else expect(await report(queue)).toEqual({ unaddressed: expect.stringContaining(`registered person couldn't be resolved: ${(personError as Error).message}`) });
        expect(queue.list({ limit: 20 })).toEqual([]);
        expect(send).not.toHaveBeenCalled();
        return;
      }
      await report(queue);
      const rows = queue.list({ limit: 20 }); expect(rows).toHaveLength(1);
      const id = rows[0]!.qitemId, row = queue.getById(id)!;
      expect(row.destinationSession).toBe(route.expected);
      expect(row.state).toBe("pending"); expect(row.claimedAt).toBeNull();
      if (route.expected === humanAddress) {
        expect(send).not.toHaveBeenCalled();
        expect(row.evidenceRef).toBeNull();
        expect(row.body).toContain("No eligible independent delegating parent could be resolved");
        expect(row.body).not.toContain("/private/");
      } else {
        expect(send).toHaveBeenCalledTimes(route.wakeExpected === false ? 0 : 1);
        if (route.wakeExpected !== false) expect(send.mock.calls[0]![0]).toBe(route.expected);
        else expect(row.lastNudgeResult).toContain("unroutable");
        expect(row.evidenceRef).toBe(kind === "restore" ? restore.mapPath : prep.statePath);

      }
      if (route.detail) expect(row.body).toContain(route.detail);
      if (route.humanFailure && !route.parent) {
        expect(row.body).toContain("The registered person could not be resolved:");
        expect(row.body).toContain((personError as Error).message);
        expect(row.body).toContain("This is a receiver fallback, not the person's selection.");
      }
      if (route.parent) expect(selected).not.toHaveBeenCalled();
      // A new repository/changed configuration does not reroute or wake an existing notice.
      vi.mocked(queueOwner.readReceivingAgentSetting).mockReturnValue({ session: "unrelated@notice" });
      const restarted = new QueueRepository(db, new EventBus(db), { validateRig,
        loadHumanRegistry: loadHumans, transport: { send } });
      await report(restarted, true); await report(restarted, true);
      expect(restarted.getById(id)?.destinationSession).toBe(route.expected);
      expect(restarted.list({ limit: 20 })).toHaveLength(1);
      if (route.expected === humanAddress) expect(JSON.stringify(restarted.listTransitions(id))).not.toContain("/private/");
      else expect(send).toHaveBeenCalledTimes(route.wakeExpected === false ? 0 : 1);
      if (kind === "restore") {
        await reportRestoreDeliveryFailure(db, restarted, { ...restore, lastDelivery: { ...restore.lastDelivery,
          stage: "compliance_prompt", ok: true, reason: "delivered", failures: 0 } }, { completed: true });
        expect(restarted.getById(id)).toMatchObject({ state: "done", destinationSession: route.expected });
        await report(restarted, true);
        expect(restarted.getById(id)).toMatchObject({ state: "pending", destinationSession: route.expected });
        expect(restarted.list({ limit: 20 })).toHaveLength(1);
      }
      await restarted.update({ qitemId: id, actorSession: route.expected, state: "done", closureReason: "no-follow-on" });
      await report(restarted, true);
      expect(restarted.getById(id)?.state).toBe("done");
      expect(send).toHaveBeenCalledTimes(route.expected === humanAddress || route.wakeExpected === false ? 0 : 1);
    } finally { db.close(); }
  });

  it("the kernel cannot receive its own recovery", async () => {
    const db = createAllMigrationsTestDb();
    vi.spyOn(humanSelection, "workflowHumanDestination").mockReturnValue(humanAddress);
    vi.mocked(queueOwner.readReceivingAgentSetting).mockReturnValue({ session: KERNEL_OPERATOR_SESSION });
    const create = vi.fn(async () => ({}));
    const queue = { getById: () => null, create } as unknown as QueueRepository;
    try {
      if (kind === "restore") await reportRestoreDeliveryFailure(db, queue, { sessionName: KERNEL_OPERATOR_SESSION, attemptId: "kernel-self", mapPath: "/private/map",
        lastDelivery: { stage: "restore_prompt", at: "2026-01-01T00:00:00Z", ok: false, reason: "target_activity_unknown", failures: 2 } });
      else await reportPreparationFailure(db, queue, { sessionName: KERNEL_OPERATOR_SESSION, occupantGeneration: "g", attemptId: "kernel-self",
        endedAttempts: 3, reason: "typing_guard_enabled", mapPath: "/private/map", statePath: "/private/state" });
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ destinationSession: humanAddress, evidenceRef: null }));
    } finally { db.close(); }
  });
});

it("updates a persisted registered-person alias without adding agent-only preparation evidence", async () => {
  const db = createAllMigrationsTestDb();
  try {
    new RigRepository(db).createRig("notice");
    const human = { entityId: "alice", class: "human", displayName: "Alice", address: humanAddress,
      connectorBindings: [], prefs: {}, subscriptions: [] } as unknown as HumanFragment;
    const loadHumanRegistry = () => ({ ok: true as const, entities: [human] });
    const validateRig = makeTopologyDestinationCheck({
      findRigsByName: name => db.prepare("SELECT id FROM rigs WHERE name=? AND archived_at IS NULL").all(name),
      loadHumanRegistry, sharedChannels: () => [],
    });
    const queue = new QueueRepository(db, new EventBus(db), { validateRig, loadHumanRegistry });
    const failure: PreparationFailure = { sessionName: "writer@notice", occupantGeneration: "alias-generation", attemptId: "later",
      endedAttempts: 4, reason: "typing_guard_enabled", mapPath: "/private/map", statePath: "/private/state",
      inputBox: { status: "unknown", confidence: "low", cursor: null, evidence: ["/private/reading"] } };
    const key = createHash("sha256").update(`${failure.sessionName}\0${failure.occupantGeneration}`).digest("hex").slice(0, 24);
    const qitemId = `qitem-compaction-preparation-${key}`;
    await queue.create({ qitemId, sourceSession: failure.sessionName, destinationSession: "alice@notice", body: "Earlier person notice", summary: "Earlier evidence", nudge: false });
    await reportPreparationFailure(db, queue, failure);
    expect(queue.getById(qitemId)?.destinationSession).toBe("alice@notice");
    expect(queue.listTransitions(qitemId).at(-1)?.transitionNote).toContain("4 ended unsent attempts");
    expect(JSON.stringify(queue.listTransitions(qitemId))).not.toContain("/private/");
  } finally { db.close(); }
});

// Completion is distinct from an intermediate delivery: only the final owed stage retires the notice.
it.each([
  {reason:"delivered",postRestoreAuditMode:"separate",stage:"compliance_prompt",unknownAllowed:false},
  {reason:"delivered_over_unreadable_pane",postRestoreAuditMode:"separate",stage:"compliance_prompt",unknownAllowed:false},
  {reason:"delivered",postRestoreAuditMode:"with_restore",stage:"restore_prompt",unknownAllowed:false},
  {reason:"delivered_over_unreadable_pane",postRestoreAuditMode:"with_restore",stage:"restore_prompt",unknownAllowed:false},
  {reason:"delivered",postRestoreAuditMode:"with_restore",stage:"restore_prompt",unknownAllowed:true},
] satisfies {reason:string;postRestoreAuditMode:NonNullable<RestoreDeliveryFailure["postRestoreAuditMode"]>;stage:RestoreDeliveryFailure["lastDelivery"]["stage"];unknownAllowed:boolean}[])("closes only the completed attempt's open notice without another wake: $postRestoreAuditMode/$reason/$unknownAllowed", async ({reason,postRestoreAuditMode,stage,unknownAllowed}) => {
  const db = createAllMigrationsTestDb();
  try {
    const send = vi.fn(async () => ({ ok: true, verified: true }));
    const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true, transport: { send } });
    const failure: RestoreDeliveryFailure = { sessionName: "writer@demo", attemptId: "completed", mapPath: "/maps/restore.md",
      lastDelivery: { stage: "compliance_prompt", at: "2026-01-01T00:00:00Z", ok: false, reason: "target_activity_unknown", failures: 2 } };
    for (const id of ["completed", "other"]) await queue.create({ qitemId: `qitem-compaction-restore-${id}`, sourceSession: "writer@demo", destinationSession: "owner@demo", body: "Restore still owed", nudge: false });
    const landed = { ...failure, postRestoreAuditMode, lastDelivery: { ...failure.lastDelivery, stage, ok: true, reason, failures: 0, at: "2026-01-01T00:01:00Z", ...(unknownAllowed ? {unknownAllowed:true as const} : {}),
      ...(reason === "delivered_over_unreadable_pane" ? { activity: { state: "unknown" as const, reason: "no_activity_signal" } } : {}) } };
    await reportRestoreDeliveryFailure(db, queue, landed, { completed: true });
    const row = queue.getById("qitem-compaction-restore-completed")!;
    expect(row).toMatchObject({ state: "done", closureReason: "no-follow-on" });
    expect(row.summary).toContain(`${postRestoreAuditMode==='with_restore'?'restore request':stage} delivered at 2026-01-01T00:01:00Z`);
    if(postRestoreAuditMode==='with_restore')expect(row.summary).toContain(unknownAllowed?'unverified activity after bounded unknown polls':'completion readiness accepted');
    const closed = queue.listTransitions(row.qitemId).at(-1)!;
    expect(closed.actorSession).toBe("system:compaction");
    expect(closed.transitionNote).toContain("not proof the seat read it");
    if (reason === "delivered_over_unreadable_pane") expect(closed.transitionNote).toContain("unreadable pane");
    expect(queue.getById("qitem-compaction-restore-other")?.state).toBe("pending");
    const before = queue.listTransitions(row.qitemId);
    await reportRestoreDeliveryFailure(db, queue, landed, { completed: true });
    expect(queue.listTransitions(row.qitemId)).toEqual(before);
    expect(send).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it.each(["intermediate", "failed", "owner-closed", "absent"])("preserves a notice without completed owed stages or after owner disposition: %s", async (kind) => {
  const db = createAllMigrationsTestDb();
  try {
    const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const id = "qitem-compaction-restore-kept";
    if (kind !== "absent") await queue.create({ qitemId: id, sourceSession: "writer@demo", destinationSession: "owner@demo", body: "owed", nudge: false });
    if (kind === "owner-closed") queue.update({ qitemId: id, actorSession: "owner@demo", state: "done", closureReason: "no-follow-on", resolution: "Handled by owner" });
    const before = queue.listTransitions(id);
    await reportRestoreDeliveryFailure(db, queue, { sessionName: "writer@demo", attemptId: "kept", mapPath: "/maps/restore.md",
      lastDelivery: { stage: kind === "intermediate" ? "restore_prompt" : "compliance_prompt", at: "2026-01-01T00:01:00Z", ok: kind !== "failed", reason: "delivery", failures: 0 } }, { completed: true });
    expect(queue.getById(id)?.state).toBe(kind === "absent" ? undefined : kind === "owner-closed" ? "done" : "pending");
    if (kind === "owner-closed" || kind === "absent") expect(queue.listTransitions(id)).toEqual(before);
  } finally { db.close(); }
});

// #3688: a notice whose debt ended without a delivery closes with the reason, or says OpenRig can't tell.
describe("notices whose compaction debt ended without a delivery", () => {
  const seat = "writer@demo";
  const preparationId = (session: string, generation: string) =>
    `qitem-compaction-preparation-${createHash("sha256").update(`${session}\0${generation}`).digest("hex").slice(0, 24)}`;
  async function fixture() {
    const db = createAllMigrationsTestDb();
    const send = vi.fn(async () => ({ ok: true, verified: true }));
    const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true, transport: { send } });
    // The rows as the reporters open them: their ids and tags.
    const restore = async (attemptId: string, session = seat) => {
      const qitemId = `qitem-compaction-restore-${attemptId}`;
      await queue.create({ qitemId, sourceSession: session, destinationSession: "owner@demo", body: "restore owed", nudge: false,
        tags: ["compaction", "restore-delivery", `attempt:${attemptId}`] });
      return qitemId;
    };
    const uptake = async (attemptId: string, session = seat) => {
      const qitemId = `qitem-compaction-uptake-${attemptId}`;
      await queue.create({ qitemId, sourceSession: session, destinationSession: "owner@demo", body: "uptake unknown", nudge: false,
        tags: ["compaction", "restore-delivery", "restore-uptake", `attempt:${attemptId}`] });
      return qitemId;
    };
    const preparation = async (generation: string, session = seat) => {
      const qitemId = preparationId(session, generation);
      await queue.create({ qitemId, sourceSession: session, destinationSession: "owner@demo", body: "ended attempts", nudge: false,
        tags: ["compaction", "preparation-delivery", `occupant:${generation}`] });
      return qitemId;
    };
    const closedWith = (qitemId: string, closureReason: string, reason: string) => {
      expect(queue.getById(qitemId)).toMatchObject({ state: "done", closureReason });
      const last = queue.listTransitions(qitemId).at(-1)!;
      expect(last.actorSession).toBe("system:compaction");
      expect(last.transitionNote).toContain("no longer owed");
      expect(last.transitionNote).toContain(reason);
      expect(queue.getById(qitemId)?.resolution).toContain(reason);
    };
    return { db, queue, send, restore, uptake, preparation, closedWith };
  }

  it("a cancel closes the restore and uptake notices of the attempt it ended and leaves the others", async () => {
    const f = await fixture();
    try {
      const restore = await f.restore("one"), uptake = await f.uptake("one"), preparation = await f.preparation("gen-1");
      const earlier = await f.uptake("zero"), theirs = await f.restore("theirs", "other@demo");
      settleCompactionNotices(f.queue, { sessionName: seat, reason: "compaction_cancelled", attemptId: "one" });
      f.closedWith(restore, "canceled", "the compaction was cancelled (rig compact --cancel)");
      f.closedWith(uptake, "canceled", "the compaction was cancelled (rig compact --cancel)");
      for (const id of [preparation, earlier, theirs]) expect(f.queue.getById(id)?.state).toBe("pending");
      expect(f.send).not.toHaveBeenCalled();
    } finally { f.db.close(); }
  });

  it("a cancel never re-closes a notice its owner already reopened", async () => {
    const f = await fixture();
    try {
      const restore = await f.restore("one");
      // The owner's own recorded reopen: closed once, then explicitly brought back to open.
      await f.queue.update({ qitemId: restore, actorSession: "owner@demo", state: "done", closureReason: "no-follow-on" });
      await f.queue.update({ qitemId: restore, actorSession: "owner@demo", state: "pending", reopen: true,
        transitionNote: "owner reopened: still needs a look" });
      const beforeState = f.queue.getById(restore)!.state;
      const beforeTransitions = f.queue.listTransitions(restore).length;
      settleCompactionNotices(f.queue, { sessionName: seat, reason: "compaction_cancelled", attemptId: "one" });
      // The cancel's own debt-ended signal never overrides the owner's later disposition.
      expect(f.queue.getById(restore)!.state).toBe(beforeState);
      expect(f.queue.listTransitions(restore)).toHaveLength(beforeTransitions);
    } finally { f.db.close(); }
  });

  it("a cancel closes a notice OpenRig itself reopened after its own completion, once no owner reopen stands", async () => {
    const f = await fixture();
    try {
      const restore = await f.restore("one");
      const failure: RestoreDeliveryFailure = { sessionName: seat, attemptId: "one", mapPath: "/maps/restore.md",
        lastDelivery: { stage: "compliance_prompt", at: "2026-01-01T00:00:00Z", ok: true, reason: "delivered", failures: 0 } };
      await reportRestoreDeliveryFailure(f.db, f.queue, failure, { completed: true });
      expect(f.queue.getById(restore)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
      // OpenRig's own automatic reopen (a re-owed sequence failing after this completion), not an owner's.
      await reportRestoreDeliveryFailure(f.db, f.queue, { ...failure,
        lastDelivery: { ...failure.lastDelivery, ok: false, reason: "target_activity_unknown", failures: 1 } });
      expect(f.queue.getById(restore)).toMatchObject({ state: "pending" });
      expect(f.queue.listTransitions(restore).at(-1)!.actorSession).toBe("system:compaction");
      settleCompactionNotices(f.queue, { sessionName: seat, reason: "compaction_cancelled", attemptId: "one" });
      f.closedWith(restore, "canceled", "the compaction was cancelled (rig compact --cancel)");
    } finally { f.db.close(); }
  });

  it("a cancel never re-closes a notice an owner reopened even after OpenRig's own earlier reopen", async () => {
    const f = await fixture();
    try {
      const restore = await f.restore("one");
      const failure: RestoreDeliveryFailure = { sessionName: seat, attemptId: "one", mapPath: "/maps/restore.md",
        lastDelivery: { stage: "compliance_prompt", at: "2026-01-01T00:00:00Z", ok: true, reason: "delivered", failures: 0 } };
      await reportRestoreDeliveryFailure(f.db, f.queue, failure, { completed: true });
      await reportRestoreDeliveryFailure(f.db, f.queue, { ...failure,
        lastDelivery: { ...failure.lastDelivery, ok: false, reason: "target_activity_unknown", failures: 1 } });
      expect(f.queue.getById(restore)).toMatchObject({ state: "pending" });
      // The owner's own disposition, recorded after OpenRig's automatic reopen above.
      await f.queue.update({ qitemId: restore, actorSession: "owner@demo", state: "done", closureReason: "no-follow-on" });
      await f.queue.update({ qitemId: restore, actorSession: "owner@demo", state: "pending", reopen: true,
        transitionNote: "owner reopened: still needs a look" });
      const beforeState = f.queue.getById(restore)!.state;
      const beforeTransitions = f.queue.listTransitions(restore).length;
      settleCompactionNotices(f.queue, { sessionName: seat, reason: "compaction_cancelled", attemptId: "one" });
      expect(f.queue.getById(restore)!.state).toBe(beforeState);
      expect(f.queue.listTransitions(restore)).toHaveLength(beforeTransitions);
    } finally { f.db.close(); }
  });

  it("a cancel never re-closes a notice an owner reopened after closing it as canceled themselves", async () => {
    const f = await fixture();
    try {
      const restore = await f.restore("one");
      // The owner's own disposition: closes it as canceled, then changes their mind and reopens it.
      await f.queue.update({ qitemId: restore, actorSession: "owner@demo", state: "canceled" });
      await f.queue.update({ qitemId: restore, actorSession: "owner@demo", state: "pending", reopen: true,
        transitionNote: "owner reopened: still needs a look" });
      const beforeState = f.queue.getById(restore)!.state;
      const beforeTransitions = f.queue.listTransitions(restore).length;
      settleCompactionNotices(f.queue, { sessionName: seat, reason: "compaction_cancelled", attemptId: "one" });
      expect(f.queue.getById(restore)!.state).toBe(beforeState);
      expect(f.queue.listTransitions(restore)).toHaveLength(beforeTransitions);
    } finally { f.db.close(); }
  });

  it("r12 a conversation retirement closes only its notices without claiming a manual cancel", async () => {
    const f = await fixture();
    try {
      const restore = await f.restore("one"), uptake = await f.uptake("one"), other = await f.restore("two");
      settleCompactionNotices(f.queue, { sessionName: seat, reason: "conversation_changed", attemptId: "one" });
      f.closedWith(restore, "canceled", "conversation changed");
      f.closedWith(uptake, "canceled", "conversation changed");
      expect(f.queue.getById(restore)?.resolution).not.toContain("rig compact --cancel");
      expect(f.queue.getById(other)?.state).toBe("pending");
    } finally { f.db.close(); }
  });

  it("a new attempt supersedes the earlier attempts' notices and keeps its own", async () => {
    const f = await fixture();
    try {
      const earlier = await f.restore("one"), earlierUptake = await f.uptake("one"), own = await f.uptake("two");
      const preparation = await f.preparation("gen-1");
      const before = f.queue.listTransitions(own);
      settleCompactionNotices(f.queue, { sessionName: seat, reason: "attempt_superseded", attemptId: "two" });
      f.closedWith(earlier, "superseded", "attempt two replaced attempt one on this seat");
      f.closedWith(earlierUptake, "superseded", "attempt two replaced attempt one on this seat");
      // No successor row is named, so no unverified-successor advisory is attached.
      expect(f.queue.getById(earlier)?.closureTarget ?? null).toBeNull();
      expect(f.queue.listTransitions(own)).toEqual(before);
      expect(f.queue.getById(preparation)?.state).toBe("pending");
    } finally { f.db.close(); }
  });

  it("a replaced occupant closes the seat's restore and uptake notices and that occupant's preparation notice only", async () => {
    const f = await fixture();
    try {
      const restore = await f.restore("one"), uptake = await f.uptake("one");
      const retiring = await f.preparation("gen-1"), successor = await f.preparation("gen-2");
      settleCompactionNotices(f.queue, { sessionName: seat, reason: "occupant_replaced", occupantGeneration: "gen-1" });
      for (const id of [restore, uptake, retiring]) f.closedWith(id, "canceled", "OpenRig invalidated the seat's occupant state (retiring generation gen-1)");
      expect(f.queue.getById(successor)?.state).toBe("pending");
    } finally { f.db.close(); }
  });

  it.each([
    ["an invalidation", undefined, ["OpenRig invalidated the seat's occupant state (retiring generation gen-1)", "before a handover or runtime-switch rollback"]],
    ["a generation change after a restart", { live: "gen-2", when: "restart" as const },
      ["OpenRig found after a restart that the seat's occupant generation changed from gen-1 to gen-2", "a reboot that adopts the same conversation"]],
    ["a generation change on a poll", { live: "gen-2", when: "poll" as const },
      ["OpenRig found on a poll that the seat's occupant generation changed from gen-1 to gen-2", "a reboot that adopts the same conversation"]],
  ])("the closing reason reports what OpenRig observed: %s, and keeps the same-conversation caveat", async (_label, observedGeneration, says) => {
    const f = await fixture();
    try {
      const restore = await f.restore("one");
      settleCompactionNotices(f.queue, { sessionName: seat, reason: "occupant_replaced", occupantGeneration: "gen-1", ...(observedGeneration ? { observedGeneration } : {}) });
      for (const text of [...says, "doesn't by itself mean", "If the seat resumed the same conversation, check whether it still needs the restore"]) f.closedWith(restore, "canceled", text);
      expect(f.queue.getById(restore)?.resolution).not.toContain("occupant was replaced");
    } finally { f.db.close(); }
  });

  it("says once that it can't tell when the retiring occupant's generation wasn't recorded, and leaves the preparation notice open", async () => {
    const f = await fixture();
    try {
      const preparation = await f.preparation("gen-1"), restore = await f.restore("one"), uptake = await f.uptake("one");
      for (let i = 0; i < 2; i++) settleCompactionNotices(f.queue, { sessionName: seat, reason: "occupant_replaced", occupantGeneration: null });
      // The enforcer dropped the seat's restore and uptake by name, whatever the generation.
      for (const id of [restore, uptake]) f.closedWith(id, "canceled", "OpenRig invalidated the seat's occupant state and dropped this compaction");
      expect(f.queue.getById(preparation)?.state).toBe("pending");
      const notes = f.queue.listTransitions(preparation).map(t => t.transitionNote ?? "").filter(n => n.includes("can't tell whether this is still owed"));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("the retiring occupant's generation wasn't recorded");
    } finally { f.db.close(); }
  });

  it("says once that it can't tell when a restart stops retrying a stranded attempt, and leaves the restore notice open", async () => {
    const f = await fixture();
    try {
      const stranded = await f.restore("one"), other = await f.restore("two");
      const before = f.queue.listTransitions(other);
      settleCompactionNotices(f.queue, { sessionName: seat, reason: "owed_unknown", attemptId: "one" });
      // Another transition in between (the owner parks it with a note) doesn't make the next restart say it again.
      f.queue.update({ qitemId: stranded, actorSession: "owner@demo", transitionNote: "looking at it" });
      settleCompactionNotices(f.queue, { sessionName: seat, reason: "owed_unknown", attemptId: "one" });
      expect(f.queue.getById(stranded)?.state).toBe("pending");
      const notes = f.queue.listTransitions(stranded).map(t => t.transitionNote ?? "").filter(n => n.includes("can't tell whether this is still owed"));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("no longer retries these steps");
      expect(f.queue.listTransitions(other)).toEqual(before);
    } finally { f.db.close(); }
  });

  it("says once on the preparing occupant's notice that its generation can't be read, and leaves every notice open", async () => {
    const f = await fixture();
    try {
      const preparing = await f.preparation("gen-1"), other = await f.preparation("gen-2"), restore = await f.restore("one");
      const before = [other, restore].map(id => f.queue.listTransitions(id));
      settleCompactionNotices(f.queue, { sessionName: seat, reason: "owed_unknown", occupantGeneration: "gen-1" });
      f.queue.update({ qitemId: preparing, actorSession: "owner@demo", transitionNote: "looking at it" });
      settleCompactionNotices(f.queue, { sessionName: seat, reason: "owed_unknown", occupantGeneration: "gen-1" });
      expect(f.queue.getById(preparing)?.state).toBe("pending");
      const notes = f.queue.listTransitions(preparing).map(t => t.transitionNote ?? "").filter(n => n.includes("can't tell whether this is still owed"));
      expect(notes).toEqual([expect.stringContaining("the seat's live occupant generation couldn't be read")]);
      expect([other, restore].map(id => f.queue.listTransitions(id))).toEqual(before);
    } finally { f.db.close(); }
  });

  it.each(["owner-closed", "owner-claimed"])("keeps the owner's disposition: %s", async (kind) => {
    const f = await fixture();
    try {
      const id = await f.restore("one");
      if (kind === "owner-closed") f.queue.update({ qitemId: id, actorSession: "owner@demo", state: "done", closureReason: "no-follow-on", resolution: "Handled by owner" });
      else f.queue.update({ qitemId: id, actorSession: "owner@demo", state: "in-progress" });
      const before = f.queue.listTransitions(id);
      settleCompactionNotices(f.queue, { sessionName: seat, reason: "compaction_cancelled", attemptId: "one" });
      if (kind === "owner-closed") {
        expect(f.queue.listTransitions(id)).toEqual(before);
        expect(f.queue.getById(id)?.closureReason).toBe("no-follow-on");
      } else f.closedWith(id, "canceled", "the compaction was cancelled");
    } finally { f.db.close(); }
  });

  it("a notice closed this way stays closed when a late failure of the same attempt is reported", async () => {
    const f = await fixture();
    try {
      const id = await f.restore("one");
      settleCompactionNotices(f.queue, { sessionName: seat, reason: "compaction_cancelled", attemptId: "one" });
      const before = f.queue.listTransitions(id);
      await reportRestoreDeliveryFailure(f.db, f.queue, { sessionName: seat, attemptId: "one", mapPath: "/maps/restore.md",
        lastDelivery: { stage: "turn_boundary", at: "2026-01-01T00:02:00Z", ok: false, reason: "target_activity_unknown", failures: 2 } });
      expect(f.queue.listTransitions(id)).toEqual(before);
      expect(f.queue.getById(id)?.state).toBe("done");
    } finally { f.db.close(); }
  });

  it("at startup, the notices of a seat removed while no daemon ran close", async () => {
    const f = await fixture();
    try {
      const gone = [await f.restore("one"), await f.preparation("gen-1")];
      const kept = await f.restore("two", "kept@demo");
      wireCompactionNoticeSeatRemoval({ subscribe: () => () => {} }, f.queue, (name) => name === "kept@demo");
      await new Promise(resolve => setImmediate(resolve));
      for (const id of gone) f.closedWith(id, "canceled", "writer@demo no longer exists on this host");
      expect(f.queue.getById(kept)?.state).toBe("pending");
    } finally { f.db.close(); }
  });

  it("past the settle limit, an older removed seat's notice behind newer kept ones stays open, and the warning doesn't promise a later settle reaches it", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = await fixture();
    try {
      const older = await f.restore("gone-seat-attempt");
      // A fast runner can create several notices in one millisecond; make this fixture strictly older.
      f.db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run("2000-01-01T00:00:00.000Z", older);
      for (let i = 0; i < 1000; i++) await f.restore(`kept-${i}`, "kept@demo");
      for (let pass = 0; pass < 2; pass++) closeNoticesOfRemovedSeats(f.queue, (name) => name === "kept@demo");
      expect(f.queue.getById(older)?.state).toBe("pending");
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("aren't checked"), { limit: 1000 });
      expect(warning.mock.calls.map(([message]) => String(message)).join("\n")).not.toContain("next settle");
    } finally { warning.mockRestore(); f.db.close(); }
  });

  it("a deleted rig's seats lose their notices; an archived rig's seats keep theirs", async () => {
    const f = await fixture();
    try {
      const rigs = new RigRepository(f.db), sessions = new SessionRegistry(f.db);
      const doomed = rigs.createRig("doomed"), archived = rigs.createRig("archived");
      sessions.registerSession(rigs.addNode(doomed.id, "writer", { runtime: "claude-code" }).id, seat);
      sessions.registerSession(rigs.addNode(archived.id, "kept", { runtime: "claude-code" }).id, "kept@archived");
      const gone = [await f.restore("one"), await f.uptake("one")];
      const stays = await f.restore("two", "kept@archived");
      let listener: ((event: never) => void) | undefined;
      wireCompactionNoticeSeatRemoval({ subscribe: (cb) => { listener = cb as never; return () => {}; } }, f.queue, seatNameCarried(f.db));
      rigs.archiveRig(archived.id);
      rigs.deleteRig(doomed.id);
      // A rig deletion records rig.deleted only, not a detach per seat.
      listener!({ type: "rig.deleted", rigId: doomed.id } as never);
      await new Promise(resolve => setImmediate(resolve));
      for (const id of gone) f.closedWith(id, "canceled", "writer@demo no longer exists on this host");
      // An archived rig can be restored, and a seat still running in it is still monitored.
      expect(f.queue.getById(stays)?.state).toBe("pending");
    } finally { f.db.close(); }
  });

  it("a removed seat's notices close; a seat a node still carries keeps its own", async () => {
    const f = await fixture();
    try {
      const rigs = new RigRepository(f.db), sessions = new SessionRegistry(f.db);
      const rig = rigs.createRig("demo");
      const kept = rigs.addNode(rig.id, "kept", { runtime: "claude-code" });
      sessions.registerSession(kept.id, "kept@demo");
      const gone = [await f.restore("one"), await f.uptake("one"), await f.preparation("gen-1")];
      const stays = [await f.restore("two", "kept@demo"), await f.preparation("gen-2", "kept@demo")];
      // Carried at startup, so the startup settle keeps them.
      const writer = rigs.addNode(rig.id, "writer", { runtime: "claude-code" });
      sessions.registerSession(writer.id, seat);
      let listener: ((event: never) => void) | undefined;
      wireCompactionNoticeSeatRemoval({ subscribe: (cb) => { listener = cb as never; return () => {}; } }, f.queue,
        seatNameCarried(f.db));
      await new Promise(resolve => setImmediate(resolve));
      for (const id of gone) expect(f.queue.getById(id)?.state).toBe("pending");
      rigs.deleteNode(writer.id);
      listener!({ type: "session.status_changed", rigId: rig.id, nodeId: kept.id, status: "running" } as never);
      await new Promise(resolve => setImmediate(resolve));
      for (const id of gone) expect(f.queue.getById(id)?.state).toBe("pending");
      listener!({ type: "session.detached", rigId: rig.id, nodeId: writer.id, sessionName: seat } as never);
      await new Promise(resolve => setImmediate(resolve));
      for (const id of gone) f.closedWith(id, "canceled", "writer@demo no longer exists on this host");
      for (const id of stays) expect(f.queue.getById(id)?.state).toBe("pending");
      // Another sweep changes nothing.
      const before = stays.map(id => f.queue.listTransitions(id));
      closeNoticesOfRemovedSeats(f.queue, seatNameCarried(f.db));
      expect(stays.map(id => f.queue.listTransitions(id))).toEqual(before);
    } finally { f.db.close(); }
  });
});


it.each(["agent", "human"])("r9 requires conversation confirmation before manual identity-held restore (%s)", async recipient => {
  const db = createAllMigrationsTestDb();
  const human = { entityId: "human-owner", class: "human", displayName: "Owner", address: "human-owner@external", connectorBindings: [], prefs: {}, subscriptions: [] } as unknown as HumanFragment;
  if (recipient === "human") vi.spyOn(humanSelection, "workflowHumanDestination").mockReturnValue(human.address);
  try {
    const rigs = new RigRepository(db), sessions = new SessionRegistry(db);
    const rig = rigs.createRig("identity-notice");
    const owner = rigs.addNode(rig.id, "owner", { runtime: "claude-code" });
    const seat = rigs.addNode(rig.id, "writer", { runtime: "claude-code" });
    if (recipient === "agent") {
      sessions.registerSession(owner.id, "owner@identity-notice");
      sessions.updateBinding(owner.id, { tmuxSession: "owner@identity-notice" });
      rigs.addEdge(rig.id, owner.id, seat.id, "delegates_to");
    }
    sessions.registerSession(seat.id, "writer@identity-notice");
    const send = vi.fn(async () => ({ ok: true, verified: true }));
    const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: recipient === "human" ? [human] : [] }), transport: { send } });
    const failure: RestoreDeliveryFailure = { sessionName: "writer@identity-notice", attemptId: "identity-hold",
      mapPath: "/maps/identity-hold/RESTORE-MAP.md", lastDelivery: { stage: "turn_boundary", at: "2026-01-01T00:00:00Z",
        ok: false, reason: "conversation_identity_unknown", failures: 2 } };
    await reportRestoreDeliveryFailure(db, queue, failure);
    const id = "qitem-compaction-restore-identity-hold";
    expect(queue.getById(id)?.body).toContain("confirm that the current conversation is the one the restore map or packet belongs to");
    // A previously opened delivery notice must gain the same warning when its evidence changes to an identity hold.
    // Queue bodies are immutable; seed the old wording as a pre-upgrade notice.
    db.prepare("UPDATE queue_items SET body = ?, summary = ? WHERE qitem_id = ?")
      .run("Earlier notice: cancel and send the saved map.", "Earlier delivery refusal", id);
    await reportRestoreDeliveryFailure(db, queue, failure);
    expect(queue.getById(id)?.summary).toContain("confirm the conversation before manual restore");
    expect(queue.listTransitions(id).at(-1)?.transitionNote).toContain("confirm that the current conversation is the one the restore map or packet belongs to");
    expect(queue.getById(id)?.body).toContain("Earlier notice: cancel and send the saved map.");
    const count = queue.listTransitions(id).length;
    await reportRestoreDeliveryFailure(db, queue, failure);
    expect(queue.listTransitions(id)).toHaveLength(count);
  } finally { db.close(); }
});
