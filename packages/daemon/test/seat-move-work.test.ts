// #4420 `rig seat move-work`, slice 1: a seat's open queue rows move to a differently named seat on this daemon (here
// in another rig). Rows keep their ids, states, claims, blockers, continuations and history; the move is one recorded
// transition. A pending row gets its wake, an in-progress row keeps its claim and the claimant's generation stamp, a
// blocked row keeps its wake (an owed one-shot timer is re-armed for the destination with the same deadline, a
// repeating wait follows the row and survives the source occupant's retirement). A moved in-progress row's reason says
// the work may be under way at the source; no wake goes for it. A dry run writes nothing; an apply commits the accepted
// member list first, so a retry with the same move id never moves new work, and a failure while moving leaves nothing moved.
// Real queue, outbox, watchdog and session repositories and the real occupant invalidator, on the full schema.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { Document, parse as parseYaml, parseDocument } from "yaml";
import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, canonicalJson, defaultParkWakeMessage, seatMoveMemberChange } from "../src/domain/queue-repository.js";
import { parseWatchdogSpec, watchdogJobTarget } from "../src/domain/watchdog-policy-engine.js";
import { periodicReminderPolicy } from "../src/domain/policies/periodic-reminder.js";
import { seatMoveRequestReasonSchema } from "../src/db/migrations/213_seat_move_request_reason.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { withWatchdogReceipts } from "../src/domain/watchdog-delivery-receipts.js";
import { makeWatchdogDeliver } from "../src/domain/watchdog-delivery.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { WatchdogScheduler } from "../src/domain/watchdog-scheduler.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import type { SendResult } from "../src/domain/session-transport.js";
import { DefaultOccupantInvalidator } from "../src/domain/occupant-invalidator.js";
import { SeatMoveWorkService, type SeatMovePlan, type SeatResolution } from "../src/domain/seat-move-work.js";
import { eraseQueue } from "../src/domain/queue-erasure.js";
import { OPENRIG_SENDER } from "../src/lib/pane-envelope.js";
import { Hono } from "hono";
import { createFullTestDb, mockTmuxAdapter } from "./helpers/test-app.js";
import { seatRoutes } from "../src/routes/seat.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SOURCE = "dev-impl@rig-a";
const DEST = "ops-lead@rig-b";
const SENDER = "orch-lead@rig-a";

describe("#4420 rig seat move-work: a seat's open queue rows move to another seat on this daemon", () => {
  let db: Database.Database;
  let queue: QueueRepository;
  let jobs: WatchdogJobsRepository;
  let sessions: SessionRegistry;
  let invalidator: DefaultOccupantInvalidator;
  let service: SeatMoveWorkService;
  let events: string[];
  const nodeOf = new Map<string, string>();
  const gen = (session: string) => sessions.currentOccupantGenerationForSession(session);

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    const rigs = new RigRepository(db);
    sessions = new SessionRegistry(db);
    for (const [rigName, logicalId, session] of [["rig-a", "dev.impl", SOURCE], ["rig-b", "ops.lead", DEST], ["rig-a", "orch.lead", SENDER]] as const) {
      const rig = rigs.findRigsByName(rigName)[0] ?? rigs.createRig(rigName);
      const node = rigs.addNode(rig.id, logicalId, { runtime: "codex" });
      sessions.updateStatus(sessions.registerSession(node.id, session).id, "running");
      sessions.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: session, tmuxPane: "%1" });
      nodeOf.set(session, node.id);
    }
    const bus = new EventBus(db);
    events = [];
    bus.subscribe((event) => { events.push(event.type); });
    queue = new QueueRepository(db, bus, { validateRig: () => true, resolveOccupantGeneration: gen,
      resolveSessionAddresses: (name) => sessions.sessionAddresses(name) });
    jobs = new WatchdogJobsRepository(db, undefined, gen);
    queue.attachWatchdogJobsRepository(jobs);
    queue.attachOutbox(new OutboxHandler(db));
    invalidator = new DefaultOccupantInvalidator({
      enforcer: { invalidateOccupant() {} }, contextUsage: { invalidateOccupantSidecar() {} }, watchdog: jobs, queue, addresses: sessions,
    });
    const resolveSeat = (ref: string): SeatResolution => {
      const nodeId = nodeOf.get(ref);
      if (!nodeId) return { ok: false, code: "seat_not_found", message: `Seat "${ref}" not found` };
      const [member, rig] = ref.split("@");
      return { ok: true, seat: { nodeId, rigName: rig!, logicalId: member!, canonicalSessionName: ref } };
    };
    service = new SeatMoveWorkService({ db, queueRepo: queue, resolveSeat });
  });
  afterEach(() => db.close());

  const create = async (destination = SOURCE, source = SENDER) =>
    (await queue.create({ sourceSession: source, destinationSession: destination, body: "work", nudge: false } as never)).qitemId;
  const claim = (qitemId: string) => queue.claim({ qitemId, destinationSession: SOURCE });
  const park = (qitemId: string, wake: { wakeAfterSeconds?: number; wakeMaxSeconds?: number; blockedOn?: string } = {}) =>
    queue.update({ qitemId, actorSession: SOURCE, state: "blocked", blockedOn: wake.blockedOn ?? "external:ci",
      transitionNote: "continuation: check CI", ...(wake.wakeAfterSeconds ? { wakeAfterSeconds: wake.wakeAfterSeconds } : {}),
      ...(wake.wakeMaxSeconds ? { wakeMaxSeconds: wake.wakeMaxSeconds } : {}) } as never);
  const row = (qitemId: string) => db.prepare(
    "SELECT state, destination_session, claimed_at, claimed_by_generation_uuid, blocked_on FROM queue_items WHERE qitem_id = ?",
  ).get(qitemId) as { state: string; destination_session: string; claimed_at: string | null; claimed_by_generation_uuid: string | null; blocked_on: string | null };
  const history = (qitemId: string) => db.prepare("SELECT state, actor_session, transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id")
    .all(qitemId) as Array<{ state: string; actor_session: string; transition_note: string | null }>;
  const occurrenceState = (id: string) => (db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id = ?").get(id) as { delivery_state: string }).delivery_state;
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const apply = (moveId: string, extra: Partial<Parameters<SeatMoveWorkService["run"]>[0]> = {}) =>
    service.run({ source: SOURCE, destination: DEST, reason: "role moved", actor: "operator@rig-a", moveId, ...extra });
  const swap = (session: string) => invalidator.invalidateRetiringOccupant({ retiringSessionName: session, successorSessionName: session, retiringGeneration: gen(session)! });

  it("moves each open state with its id, state, claim, blocker, continuation and history; leaves closed rows and rows the source sent", async () => {
    const pending = await create();
    const working = await create(); claim(working);
    const claimGeneration = row(working).claimed_by_generation_uuid;
    const parked = await create(); park(parked);
    const closed = await create(); queue.update({ qitemId: closed, actorSession: SOURCE, state: "done", closureReason: "no-follow-on" } as never);
    const sentElsewhere = await create(DEST, SOURCE);
    const before = new Map([pending, working, parked].map((id) => [id, history(id)]));
    const claimedAt = row(working).claimed_at;

    const result = apply("move-1");

    expect(result.ok).toBe(true);
    if (!result.ok || result.dryRun) return;
    expect(result.outcomes.map((o) => [o.qitemId, o.outcome, o.wake])).toEqual(expect.arrayContaining([
      [pending, "moved", "pending_wake_staged"], [working, "moved", "reconcile_note"], [parked, "moved", "none"],
    ]));
    const reconcile = `in progress at ${SOURCE}: it may already be running or partly done there; read the move with`
      + ` rig queue transitions --full ${working}, the row with rig queue show ${working}, and the prior work with rig transcript ${SOURCE}`;
    for (const id of [pending, working, parked]) {
      expect(row(id).destination_session).toBe(DEST);
      const after = history(id);
      expect(after.slice(0, before.get(id)!.length)).toEqual(before.get(id));
      expect(after.slice(before.get(id)!.length)).toEqual([
        { state: row(id).state, actor_session: "system:queue-fallback",
          transition_note: `fallback-routed: ${SOURCE} → ${DEST} (move move-1: role moved${id === working ? `; ${reconcile}` : ""})` },
      ]);
    }
    expect(result.outcomes.find((o) => o.qitemId === working)?.reconcile).toBe(reconcile);
    expect(result.outcomes.filter((o) => o.reconcile).map((o) => o.qitemId)).toEqual([working]);
    expect(row(pending).state).toBe("pending");
    expect(row(working)).toMatchObject({ state: "in-progress", claimed_at: claimedAt, claimed_by_generation_uuid: claimGeneration });
    expect(claimGeneration).not.toBeNull();
    expect(row(parked)).toMatchObject({ state: "blocked", blocked_on: "external:ci" });
    expect(queue.transitionLog.currentParkContinuation(parked)).toBe("check CI");
    expect(row(closed).destination_session).toBe(SOURCE);
    expect(row(sentElsewhere).destination_session).toBe(DEST);
    expect(history(sentElsewhere).some((t) => t.actor_session === "system:queue-fallback")).toBe(false);
    // The pending row's wake and the wake of the row that lists the in-progress one: nothing is sent for the in-progress
    // or the blocked row itself.
    expect(db.prepare("SELECT audit_pointer, destination_session FROM outbox_entries").all()).toEqual([
      { audit_pointer: pending, destination_session: DEST }, { audit_pointer: result.notice!.qitemId, destination_session: DEST }]);
  });

  it("a retry does not move a row whose claim changed after the move was accepted", async () => {
    const working = await create(); claim(working);
    db.exec(`CREATE TRIGGER fail_once BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id = '${working}'
      BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    expect(() => apply("move-reclaimed")).toThrow("injected failure");
    db.exec("DROP TRIGGER fail_once");
    // The claim changes after the accept commit (as if released and taken again): its claim time is no longer the accepted one.
    db.prepare("UPDATE queue_items SET claimed_at = '2026-01-01T00:00:00.000Z' WHERE qitem_id = ?").run(working);

    const retry = apply("move-reclaimed");

    if (!retry.ok || retry.dryRun) throw new Error("retry refused");
    expect(retry.outcomes[0]).toMatchObject({ qitemId: working, outcome: "skipped" });
    expect(retry.outcomes[0]!.reason).toContain("claim changed");
    expect(row(working).destination_session).toBe(SOURCE);
  });

  it("a strict retry checks the whole accepted batch first: one changed row moves nothing", async () => {
    const first = await create();
    const second = await create(); claim(second);
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members };
    db.exec(`CREATE TRIGGER fail_strict BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id = '${second}'
      BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    expect(() => apply("move-strict-retry", { plan, strict: true })).toThrow("injected failure");
    db.exec("DROP TRIGGER fail_strict");
    db.prepare("UPDATE queue_items SET claimed_at = '2026-01-01T00:00:00.000Z' WHERE qitem_id = ?").run(second);

    expect(apply("move-strict-retry", { plan, strict: true })).toMatchObject({ ok: false, code: "plan_changed", drift: [{ qitemId: second, change: "claim changed" }] });
    expect([first, second].map((id) => row(id).destination_session)).toEqual([SOURCE, SOURCE]);
  });

  it("a strict retry also checks the rows the plan skips: one that changed moves nothing", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `policy: periodic-reminder\ntarget:\n  session: "${SOURCE}"\nmessage: "look"\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const skipped = await create();
    queue.update({ qitemId: skipped, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: x", wakeWatchdogId: job.jobId } as never);
    const peer = await create();
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    expect(preview.members.find((m) => m.qitemId === skipped)?.action.kind).toBe("skip");
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members };
    db.exec(`CREATE TRIGGER fail_peer BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id = '${peer}'
      BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    expect(() => apply("move-strict-skip", { plan, strict: true })).toThrow("injected failure");
    db.exec("DROP TRIGGER fail_peer");
    queue.update({ qitemId: skipped, actorSession: SOURCE, state: "done", closureReason: "no-follow-on" } as never);

    expect(apply("move-strict-skip", { plan, strict: true })).toMatchObject({ ok: false, code: "plan_changed", drift: [{ qitemId: skipped }] });
    expect(row(peer).destination_session).toBe(SOURCE);
  });

  // The maintainer's round 3, case 3: an owed one-shot whose reminder was edited after the preview (the job keeps its id,
  // interval and last evaluation) is a changed fact; the move doesn't re-arm the edited text.
  describe("a timer spec edited after the preview", () => {
    const parkedWithPlan = async () => {
      const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
      const ref = (queue.getParkWakeStatus(parked) as { ref: string }).ref;
      const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
      if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
      expect(preview.members[0]!.action).toMatchObject({ kind: "move", wake: "rearm_one_shot" });
      const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members };
      const before = jobs.getById(ref)!;
      db.prepare("UPDATE watchdog_jobs SET spec_yaml = ? WHERE job_id = ?")
        .run(before.specYaml.replace(/message: .*/, 'message: "edited after the preview"'), ref);
      expect(jobs.getById(ref)!.specYaml).not.toBe(before.specYaml);
      expect(jobs.getById(ref)).toMatchObject({ intervalSeconds: before.intervalSeconds, lastEvaluationAt: before.lastEvaluationAt });
      return { parked, ref, plan };
    };

    it("strict: the apply reports the changed action and moves nothing", async () => {
      const { parked, ref, plan } = await parkedWithPlan();
      const jobsBefore = count("watchdog_jobs");
      expect(apply("move-spec-edited-strict", { plan, strict: true }))
        .toMatchObject({ ok: false, code: "plan_changed", drift: [{ qitemId: parked, change: "planned action changed" }] });
      expect(row(parked).destination_session).toBe(SOURCE);
      expect(jobs.getById(ref)).toMatchObject({ state: "active", targetSession: SOURCE });
      expect(count("watchdog_jobs")).toBe(jobsBefore);
    });

    it("without strict: the row is skipped as changed, and no edited reminder is re-armed", async () => {
      const { parked, ref, plan } = await parkedWithPlan();
      const jobsBefore = count("watchdog_jobs");
      const result = apply("move-spec-edited", { plan });
      if (!result.ok || result.dryRun) throw new Error("move refused");
      expect(result.outcomes.find((o) => o.qitemId === parked)).toMatchObject({ outcome: "skipped" });
      expect(result.outcomes.find((o) => o.qitemId === parked)!.reason).toContain("planned action changed");
      expect(row(parked).destination_session).toBe(SOURCE);
      expect(jobs.getById(ref)).toMatchObject({ state: "active", targetSession: SOURCE });
      expect(count("watchdog_jobs")).toBe(jobsBefore);
    });

    it("a strict retry compares the spec the move accepted: an edit between the failed apply and the retry moves nothing", async () => {
      const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
      const ref = (queue.getParkWakeStatus(parked) as { ref: string }).ref;
      const peer = await create();
      db.exec(`CREATE TRIGGER fail_peer_spec BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id = '${peer}'
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
      if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
      const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members };
      expect(() => apply("move-spec-retry", { plan, strict: true })).toThrow("injected failure");
      db.exec("DROP TRIGGER fail_peer_spec");
      db.prepare("UPDATE watchdog_jobs SET spec_yaml = ? WHERE job_id = ?")
        .run(jobs.getById(ref)!.specYaml.replace(/message: .*/, 'message: "edited after the accept"'), ref);

      expect(apply("move-spec-retry", { plan, strict: true }))
        .toMatchObject({ ok: false, code: "plan_changed", drift: [{ qitemId: parked, change: "planned action changed" }] });
      expect([parked, peer].map((id) => row(id).destination_session)).toEqual([SOURCE, SOURCE]);
    });

    // Owner option 1 (attempt 7): a dry run from before the digest is refused on a first apply; an accepted move's retry
    // keeps the comparison it was accepted with.
    const withoutDigest = (member: SeatMovePlan["members"][number]) => {
      if (member.action.kind !== "move") return member;
      const { specDigest: _digest, ...action } = member.action;
      const { check: _check, blockedOn: _blockedOn, ...facts } = { ...member, action };
      const { qitemId, state, destinationSession, claimedAt, claimGeneration, blockedOnDigest, wake } = facts;
      return { ...facts, check: createHash("sha256").update(canonicalJson({ qitemId, state, destinationSession, claimedAt, claimGeneration, blockedOnDigest, wake, action }))
        .digest("hex").slice(0, 32) };
    };

    it.each([true, false])("a dry run from before the spec digest is refused on a first apply (strict %s): make a new dry run", async (strict) => {
      const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
      const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
      if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
      const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members.map(withoutDigest) };
      expect(apply(`move-old-preview-${strict}`, { plan, strict }))
        .toMatchObject({ ok: false, code: "invalid_plan", message: expect.stringContaining("make a new dry run") });
      expect(row(parked).destination_session).toBe(SOURCE);
      expect(count("seat_move_attempts")).toBe(0);
    });

    it("a move accepted before the spec digest: its retry keeps the comparison it was accepted with, and moves", async () => {
      const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
      const peer = await create();
      const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
      if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
      const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members };
      db.exec(`CREATE TRIGGER fail_peer_old BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id = '${peer}'
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      expect(() => apply("move-accepted-old", { plan })).toThrow("injected failure");
      db.exec("DROP TRIGGER fail_peer_old");
      // As a build before the digest recorded the accepted members.
      const stored = JSON.parse((db.prepare("SELECT manifest_json FROM seat_move_attempts WHERE move_id = 'move-accepted-old'").get() as { manifest_json: string }).manifest_json);
      stored.members = stored.members.map((m: { action: Record<string, unknown> }) => { const { specDigest: _d, ...action } = m.action; return { ...m, action }; });
      db.prepare("UPDATE seat_move_attempts SET manifest_json = ? WHERE move_id = 'move-accepted-old'").run(JSON.stringify(stored));

      const result = apply("move-accepted-old", { plan });

      if (!result.ok || result.dryRun) throw new Error("move refused");
      expect(result.outcomes.find((o) => o.qitemId === parked)).toMatchObject({ outcome: "moved", wake: "one_shot_rearmed" });
    });

    it("a move an older build accepted from a dry run without the digest: the same retry with that plan is read and moves", async () => {
      const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
      const peer = await create();
      const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
      if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
      const current: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members };
      db.exec(`CREATE TRIGGER fail_peer_legacy BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id = '${peer}'
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      expect(() => apply("move-legacy-request", { plan: current })).toThrow("injected failure");
      db.exec("DROP TRIGGER fail_peer_legacy");
      // As the older build recorded it: the plan as its dry run gave it (no digest), in the request's plan digest and in
      // the manifest's members.
      const legacy: SeatMovePlan = { ...current, members: current.members.map(withoutDigest) };
      const recorded = legacy.members.map(({ check: _check, blockedOn: _blockedOn, ...m }) => m);
      const attempt = db.prepare("SELECT request_json, manifest_json FROM seat_move_attempts WHERE move_id = 'move-legacy-request'").get() as { request_json: string; manifest_json: string };
      const request = JSON.parse(attempt.request_json);
      request.planDigest = createHash("sha256").update(canonicalJson(recorded)).digest("hex").slice(0, 32);
      const manifest = JSON.parse(attempt.manifest_json);
      manifest.members = recorded;
      db.prepare("UPDATE seat_move_attempts SET request_json = ?, manifest_json = ? WHERE move_id = 'move-legacy-request'").run(canonicalJson(request), JSON.stringify(manifest));

      const result = apply("move-legacy-request", { plan: legacy });

      if (!result.ok || result.dryRun) throw new Error("move refused");
      expect(result.retry).toBe(true);
      expect(result.outcomes.find((o) => o.qitemId === parked)).toMatchObject({ outcome: "moved", wake: "one_shot_rearmed" });
    });

    it("a plan or manifest from before the spec digest compares as before; one with it compares the digest", async () => {
      const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
      const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
      if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
      const now = preview.members[0]!;
      if (now.action.kind !== "move") throw new Error("not a move");
      expect(now.action.specDigest).toMatch(/^[0-9a-f]{32}$/);
      const { specDigest: _digest, ...older } = now.action;
      expect(seatMoveMemberChange({ ...now, action: older }, now)).toBeNull();
      expect(seatMoveMemberChange(now, now)).toBeNull();
      expect(seatMoveMemberChange({ ...now, action: { ...now.action, specDigest: "0".repeat(32) } }, now)).toBe("planned action changed");
    });
  });

  // Delivered counts too: the watchdog finalizes the occurrence before the queue records the fire, and in that gap the
  // one-shot is still armed although its wake has reached the source.
  it.each(["pending", "delivered"])("an owed one-shot whose occurrence is %s to the source skips the row, so no second wake is armed", async (deliveryState) => {
    const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
    const ref = (queue.getParkWakeStatus(parked) as { ref: string }).ref;
    db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, audit_pointer, delivery_state, ts_dispatched)
      VALUES ('watchdog-occurrence-x1', 'watchdog@system', ?, 'look', ?, ?, ?)`).run(SOURCE, ref, deliveryState, new Date().toISOString());
    const jobsBefore = count("watchdog_jobs");

    const result = apply("move-in-flight");

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes[0]).toMatchObject({ qitemId: parked, outcome: "skipped" });
    expect(result.outcomes[0]!.reason).toContain("is being delivered");
    expect(count("watchdog_jobs")).toBe(jobsBefore);
    expect(row(parked).destination_session).toBe(SOURCE);
  });

  // The receipts come from the watchdog's own delivery wrapper, so the states are the ones it writes. A proved-unsent
  // occurrence still owes the wake (the watchdog retries it under its own id), so the move retires it before it re-arms.
  it.each([
    { send: { status: "failed", sent: false, inputPhase: "not_reached" }, state: "failed", outcome: "moved", wake: "one_shot_rearmed", after: "retired" },
    { send: { status: "failed", inputPhase: "attempted" }, state: "indeterminate", outcome: "skipped", wake: undefined, after: "indeterminate" },
  ])("an owed one-shot whose earlier send ended $state is $outcome", async ({ send, state, outcome, wake, after }) => {
    const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
    const ref = (queue.getParkWakeStatus(parked) as { ref: string }).ref;
    const deliver = withWatchdogReceipts(async () => send as never, { outbox: new OutboxHandler(db), retryIntervalSeconds: 300, retryCap: 3 });
    await deliver({ targetSession: SOURCE, message: "look" }, { policy: "periodic-reminder", jobId: ref, occurrenceId: "occ-1" } as never);
    expect(occurrenceState("watchdog-occurrence-occ-1")).toBe(state);

    const result = apply(`move-${state}`);

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes[0]).toMatchObject({ qitemId: parked, outcome, ...(wake ? { wake } : {}) });
    expect(row(parked).destination_session).toBe(outcome === "moved" ? DEST : SOURCE);
    expect(occurrenceState("watchdog-occurrence-occ-1")).toBe(after);
  });

  // At a queue-only seat the watchdog marks a send the daemon stopped during as failed whether or not its row exists; a
  // row with that id can be closed, or unrelated, and a note may already be on the parked row. The receipt can't show
  // whether the wake was used, so the row stays until the watchdog settles it: no re-arm, no retirement.
  it.each([{ rowClosed: true }, { rowClosed: false }])("a one-shot whose queue-only send failed (a closed row with its id: $rowClosed) skips the row", async ({ rowClosed }) => {
    const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
    const ref = (queue.getParkWakeStatus(parked) as { ref: string }).ref;
    // The send never returns: the daemon stopped while it was out.
    const deliver = withWatchdogReceipts(() => new Promise<never>(() => {}),
      { outbox: new OutboxHandler(db), retryIntervalSeconds: 300, retryCap: 3, isQueueOnlySeat: () => true });
    const source = { policy: "periodic-reminder", jobId: ref, occurrenceId: "occ-q" } as never;
    void deliver({ targetSession: SOURCE, message: "look" }, source);
    expect(occurrenceState("watchdog-occurrence-occ-q")).toBe("sending");
    if (rowClosed) {
      const made = (await queue.create({ qitemId: "qitem-watchdog-occ-q", sourceSession: SENDER, destinationSession: SOURCE, body: "look", nudge: false } as never)).qitemId;
      queue.update({ qitemId: made, actorSession: SOURCE, state: "done", closureReason: "no-follow-on" } as never);
    }
    deliver.reconcile!(source);
    expect(occurrenceState("watchdog-occurrence-occ-q")).toBe("failed");
    const jobsBefore = count("watchdog_jobs");

    const result = apply("move-queue-only");

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes.find((o) => o.qitemId === parked)).toMatchObject({ outcome: "skipped" });
    expect(result.outcomes.find((o) => o.qitemId === parked)!.reason).toContain("queue-only");
    expect(row(parked).destination_session).toBe(SOURCE);
    expect(occurrenceState("watchdog-occurrence-occ-q")).toBe("failed");
    expect(count("watchdog_jobs") - jobsBefore).toBe(0);
  });

  it("a proved-unsent one-shot that another blocked row also waits on keeps its retry for that row; this row is re-armed", async () => {
    const owner = await create(); park(owner, { wakeAfterSeconds: 1800 });
    const ref = (queue.getParkWakeStatus(owner) as { ref: string }).ref;
    const attached = await create();
    queue.update({ qitemId: attached, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: x", wakeWatchdogId: ref } as never);
    const deliver = withWatchdogReceipts(async () => ({ status: "failed", sent: false, inputPhase: "not_reached" }) as never,
      { outbox: new OutboxHandler(db), retryIntervalSeconds: 300, retryCap: 3 });
    await deliver({ targetSession: SOURCE, message: "look" }, { policy: "periodic-reminder", jobId: ref, occurrenceId: "occ-s" } as never);
    expect(occurrenceState("watchdog-occurrence-occ-s")).toBe("failed");

    const result = apply("move-shared");

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes.find((o) => o.qitemId === owner)).toMatchObject({ outcome: "moved", wake: "one_shot_rearmed" });
    expect(result.outcomes.find((o) => o.qitemId === owner)!.retiredOccurrences).toBeUndefined();
    expect(result.outcomes.find((o) => o.qitemId === attached)).toMatchObject({ outcome: "skipped" });
    expect(occurrenceState("watchdog-occurrence-occ-s")).toBe("failed");
  });

  // The maintainer's review of #4479, case 5: the timer left at the source must not tell it to resume the moved row.
  it.each([
    { name: "the moved row's default reminder now names the one row it still wakes", attachedRows: 1, wakeMessage: undefined, layout: "message" },
    { name: "the moved row's default reminder now names both rows it still wakes", attachedRows: 2, wakeMessage: undefined, layout: "message" },
    { name: "a default reminder under context.message is overridden by a top-level message; context stays", attachedRows: 1, wakeMessage: undefined, layout: "context" },
    { name: "a context written as a YAML alias stays as written", attachedRows: 1, wakeMessage: undefined, layout: "alias" },
    { name: "a context that defines an anchor used elsewhere stays as written", attachedRows: 1, wakeMessage: undefined, layout: "anchor" },
    { name: "a top-level message with an anchor: an alias of it keeps the old text", attachedRows: 1, wakeMessage: undefined, layout: "message-anchor" },
    { name: "a top-level message tagged as null is replaced by the text", attachedRows: 1, wakeMessage: undefined, layout: "null-message" },
    { name: "a reminder's own text stays as written", attachedRows: 1, wakeMessage: "check the release branch", layout: "message" },
  ])("a shared one-shot left at the source: $name", async ({ attachedRows, wakeMessage, layout }) => {
    const owner = await create();
    queue.update({ qitemId: owner, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: x",
      wakeAfterSeconds: 1800, ...(wakeMessage ? { wakeMessage } : {}) } as never);
    const ref = (queue.getParkWakeStatus(owner) as { ref: string }).ref;
    const head = `policy: periodic-reminder\ntarget:\n  session: "${SOURCE}"\n`;
    const text = JSON.stringify(defaultParkWakeMessage(owner));
    const specs: Record<string, string> = {
      context: `${head}context:\n  message: ${text}\n`,
      alias: `${head}shared: &ctx\n  message: ${text}\n  note: keep\ncontext: *ctx\n`,
      anchor: `${head}context: &ctx\n  message: ${text}\n  note: keep\ncopy: *ctx\n`,
      "message-anchor": `${head}message: &msg ${text}\nnote: *msg\n`,
      "null-message": `${head}message: !!null null\ncontext:\n  message: ${text}\n`,
    };
    if (specs[layout]) db.prepare("UPDATE watchdog_jobs SET spec_yaml = ? WHERE job_id = ?").run(specs[layout], ref);
    // The text the job sends when due, as the real periodic-reminder policy reads it.
    const reminder = async (specYaml: string) => ((await periodicReminderPolicy.evaluate({ jobId: ref, policy: "periodic-reminder", intervalSeconds: 1800,
      activeWakeIntervalSeconds: null, scanIntervalSeconds: null, ...parseWatchdogSpec(specYaml) } as never)) as { message: string }).message;
    const attached: string[] = [];
    for (let i = 0; i < attachedRows; i++) {
      const id = await create();
      queue.update({ qitemId: id, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: y", wakeWatchdogId: ref } as never);
      attached.push(id);
    }

    const result = apply("move-shared-text");

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes.find((o) => o.qitemId === owner)).toMatchObject({ outcome: "moved", wake: "one_shot_rearmed" });
    const left = jobs.getById(ref)!;
    expect(left).toMatchObject({ state: "active", targetSession: SOURCE });
    const expected = wakeMessage ?? (attachedRows === 1 ? defaultParkWakeMessage(attached[0]!)
      : `Wake timer fired for parked qitems ${attached.join(", ")}. Resume each row's recorded continuation and update it.`);
    expect(await reminder(left.specYaml)).toBe(expected);
    // The context, and any anchor or alias in it, stays as written.
    if (layout === "context" || layout === "alias" || layout === "anchor") {
      expect(parseWatchdogSpec(left.specYaml).context).toEqual(parseWatchdogSpec(specs[layout]!).context);
    }
    if (layout === "anchor") expect(left.specYaml).toContain("context: &ctx");
    // Round 3, case 2: the new message has no inherited anchor; an alias of the old one keeps the old text.
    if (layout === "message-anchor") {
      expect(left.specYaml).not.toContain("&msg");
      expect((parseYaml(left.specYaml) as { note: string }).note).toBe(defaultParkWakeMessage(owner));
    }
    expect(await reminder(jobs.getById(result.outcomes.find((o) => o.qitemId === owner)!.rearmedJobId!)!.specYaml))
      .toBe(wakeMessage ?? defaultParkWakeMessage(owner));
  });

  // The maintainer's round 3, case 2 (round 2 case 3, source side; owner option 1): the timer left at the source for the
  // other rows gets their reminder and changes nothing else, whatever anchors and aliases its spec has.
  describe("the shared timer left at the source reads the same apart from its reminder", () => {
    const sharedSetup = async (form: (text: string) => string) => {
      const owner = await create();
      queue.update({ qitemId: owner, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: x", wakeAfterSeconds: 1800 } as never);
      const ref = (queue.getParkWakeStatus(owner) as { ref: string }).ref;
      const spec = `policy: periodic-reminder\n${form(JSON.stringify(defaultParkWakeMessage(owner)))}`;
      db.prepare("UPDATE watchdog_jobs SET spec_yaml = ? WHERE job_id = ?").run(spec, ref);
      const attached = await create();
      queue.update({ qitemId: attached, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: y", wakeWatchdogId: ref } as never);
      return { owner, ref, spec, attached };
    };
    const effectiveTarget = (job: { policy: string; targetSession: string; specYaml: string }) => watchdogJobTarget(job, parseWatchdogSpec(job.specYaml).target).session;
    const reminder = async (job: { jobId: string; policy: string; targetSession: string; specYaml: string }) => {
      const parsed = parseWatchdogSpec(job.specYaml);
      return ((await periodicReminderPolicy.evaluate({ jobId: job.jobId, policy: "periodic-reminder", intervalSeconds: 1800,
        activeWakeIntervalSeconds: null, scanIntervalSeconds: null, ...parsed, target: watchdogJobTarget(job, parsed.target) } as never)) as { message: string }).message;
    };
    const withoutMessage = (specYaml: string) => { const { message: _m, ...rest } = parseYaml(specYaml) as Record<string, unknown>; return rest; };

    it.each([
      { row: "G, a plain generated timer", form: (t: string) => `target:\n  session: "${SOURCE}"\nmessage: ${t}\n` },
      { row: "CR, a target that aliases a null message", form: (t: string) => `message: &msg null\ntarget: *msg\ncontext:\n  message: ${t}\n` },
      { row: "R12, a target mapping anchor the context uses", form: (t: string) => `target: &t\n  session: "${SOURCE}"\nmessage: ${t}\ncontext:\n  where: *t\n` },
      { row: "R14, an anchored scalar target the context uses", form: (t: string) => `target: &t "${SOURCE}"\nmessage: ${t}\ncontext:\n  at: *t\n` },
      { row: "R15, an anchored message other fields alias", form: (t: string) => `target:\n  session: "${SOURCE}"\nmessage: &msg ${t}\nnote: *msg\ncontext:\n  message: *msg\n` },
      { row: "R16, sets, timestamps, dates, binary and a recursive alias", form: (t: string) =>
        `target:\n  session: "${SOURCE}"\nmessage: ${t}\nextra:\n  set: !!set {a, b}\n  when: 2026-12-07T01:02:03Z\n  day: 2026-12-07\n  blob: !!binary aGVsbG8=\n  loop: &l [1, *l]\n` },
      { row: "R17, a key alias that names message", form: (t: string) => `target:\n  session: "${SOURCE}"\nlabel: &k message\n*k : ${t}\n` },
    ])("$row: the source keeps its target and every other value; the reminder names the row that stays", async ({ form }) => {
      const { owner, ref, spec, attached } = await sharedSetup(form);
      const before = jobs.getById(ref)!;
      expect(effectiveTarget(before)).toBe(SOURCE);

      const result = apply("move-shared-forms");

      if (!result.ok || result.dryRun) throw new Error("move refused");
      expect(result.outcomes.find((o) => o.qitemId === owner)).toMatchObject({ outcome: "moved", wake: "one_shot_rearmed" });
      const left = jobs.getById(ref)!;
      expect(left).toMatchObject({ state: "active", targetSession: SOURCE });
      expect(effectiveTarget(left)).toBe(SOURCE);
      expect(await reminder(left)).toBe(defaultParkWakeMessage(attached));
      expect(withoutMessage(left.specYaml)).toEqual(withoutMessage(spec));
    });

    it.each([
      { breaks: "the target", change: (out: string) => out.replace(`session: "${SOURCE}"`, 'session: "elsewhere@rig-z"') },
      { breaks: "the reminder text", change: (out: string, write: (doc: Document) => string) => {
        const doc = parseDocument(out); doc.set("message", "another reminder"); return write(doc);
      } },
      { breaks: "another value", change: (out: string) => `${out}note: "added by the writer"\n` },
    ])("X: a source rewrite that would change $breaks: preview and apply keep the row here, and nothing is written", async ({ change }) => {
      const { owner, ref, spec, attached } = await sharedSetup((t) => `target:\n  session: "${SOURCE}"\nmessage: ${t}\n`);
      const write = Document.prototype.toString;
      // Break the writer for the source rewrite only (the text that names the row that stays).
      const broken = vi.spyOn(Document.prototype, "toString").mockImplementation(function (this: Document, ...args: never[]) {
        const out = write.apply(this, args);
        return out.includes(`parked qitem ${attached}.`) ? change(out, (doc) => write.apply(doc, [])) : out;
      });
      try {
        const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
        if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
        expect(preview.members.find((m) => m.qitemId === owner)!.action).toMatchObject({ kind: "skip", reason: expect.stringContaining("also wakes rows that stay here") });
        const jobsBefore = count("watchdog_jobs");
        const result = apply("move-shared-broken");
        if (!result.ok || result.dryRun) throw new Error("move refused");
        expect(result.outcomes.find((o) => o.qitemId === owner)).toMatchObject({ outcome: "skipped", reason: expect.stringContaining("also wakes rows that stay here") });
        expect(jobs.getById(ref)!.specYaml).toBe(spec);
        expect(count("watchdog_jobs")).toBe(jobsBefore);
        expect(row(owner).destination_session).toBe(SOURCE);
      } finally {
        broken.mockRestore();
      }
    });
  });

  // The maintainer's round 4 (b16cfa66): the timer left at the source, driven by the real scheduler, policy engine and
  // delivery receipts on this database, with a test transport.
  describe("round 4: the shared timer left at the source, with the real scheduler and delivery receipts", () => {
    let sent: Array<{ session: string; body: string }>;
    let reachable: boolean;
    let errors: unknown[];
    let engine: WatchdogPolicyEngine;
    let scheduler: WatchdogScheduler;
    const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      sent = []; reachable = true; errors = [];
      const send = async (session: string, body: string): Promise<SendResult> => {
        if (!reachable) return { ok: false, sessionName: session, sent: false, inputPhase: "not_reached", reason: "tmux_unavailable", error: "Terminal service not yet listening" };
        sent.push({ session, body });
        return { ok: true, sessionName: session, sent: true };
      };
      engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: new WatchdogHistoryLog(db), eventBus: new EventBus(db),
        deliver: makeWatchdogDeliver({ sessionTransport: { send }, outbox: new OutboxHandler(db), now: () => new Date(), retryIntervalSeconds: 300, retryCap: 1,
          notificationCurrent: (jobId) => !queue.watchdogReminderSuperseded(jobId), resolveSharedParkReminder: (jobId) => queue.resolveSharedParkReminder(jobId) }),
        resolvePreDeliveryTerminalReason: ({ jobId }) => queue.resolveWatchdogPreDeliveryTerminalReason(jobId),
        onWakeAttempt: ({ jobId, deliveryStatus, retryAt }: { jobId: string; deliveryStatus: string; retryAt?: string }) => queue.recordWatchdogWakeAttempt(jobId, deliveryStatus, retryAt),
        // As startup wires it: a pass holds parked-row reminders and sends them at its end.
        resolveDigestEntry: ({ jobId, message }) => queue.parkReminderDigestEntry(jobId, message) });
      scheduler = new WatchdogScheduler({ jobsRepo: jobs, policyEngine: engine, onTickError: (e) => errors.push(e) });
    });
    afterEach(() => { vi.useRealTimers(); });

    // X is parked with a one-shot; the given number of rows attach to that timer and stay at the source.
    const shared = async (stays: number) => {
      const owner = await create(); park(owner, { wakeAfterSeconds: 1800 });
      const ref = (queue.getParkWakeStatus(owner) as { ref: string }).ref;
      const attached: string[] = [];
      for (let i = 0; i < stays; i++) {
        const id = await create();
        queue.update({ qitemId: id, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: y", wakeWatchdogId: ref } as never);
        attached.push(id);
      }
      return { owner, ref, attached };
    };
    const moved = (result: ReturnType<typeof apply>, owner: string) => {
      if (!result.ok || result.dryRun) throw new Error("move refused");
      expect(result.outcomes.find((o) => o.qitemId === owner)).toMatchObject({ outcome: "moved", wake: "one_shot_rearmed" });
      return result.outcomes.find((o) => o.qitemId === owner)!;
    };
    const toSource = () => sent.filter((s) => s.session === SOURCE).map((s) => s.body).join("\n");

    it("case 1: a retry that reaches the cap while nothing can be sent still owes the row that stays its source reminder", async () => {
      const { owner, ref, attached: [stays] } = await shared(1);
      moved(apply("move-r4-cap"), owner);

      reachable = false;
      later(1800); await scheduler.runTickNow();
      for (let i = 0; i < 3; i++) { later(300); await scheduler.runTickNow(); }
      // Past the cap (1), with no input sent: the source's timer is still owed to the row that stays.
      expect(jobs.getById(ref)).toMatchObject({ state: "active" });
      expect(queue.getParkWakeStatus(stays!)).toMatchObject({ phase: "armed", live: true });
      expect(sent).toEqual([]);

      reachable = true;
      later(300); await scheduler.runTickNow();
      expect(toSource()).toContain(stays);
      expect(toSource()).not.toContain(owner);
      expect(queue.getParkWakeStatus(stays!)).toMatchObject({ phase: "fired", deliveryStatus: "ok", live: false });
      expect(sent.filter((s) => s.session === DEST).map((s) => s.body).join("\n")).toContain(owner);
      expect(errors).toEqual([]);
    });

    it("case 1: a timer no park made keeps the ordinary cap for a row attached to it", async () => {
      const job = jobs.register({ policy: "periodic-reminder", specYaml: "message: Check work\n", targetSession: SOURCE, intervalSeconds: 1800, registeredBySession: "operator@rig-a" });
      const attached = await create();
      queue.update({ qitemId: attached, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: y", wakeWatchdogId: job.jobId } as never);

      reachable = false;
      later(1800); await scheduler.runTickNow();
      for (let i = 0; i < 3; i++) { later(300); await scheduler.runTickNow(); }

      expect(queue.getParkWakeStatus(attached)).toMatchObject({ phase: "fired", live: false });
      expect(errors).toEqual([]);
    });

    it("case 2: a move during a scheduler pass that already selected the source's timer: the source gets the rewritten reminder", async () => {
      // A job registered first, so the pass reaches the shared timer only after a yield.
      const first = jobs.register({ policy: "periodic-reminder", specYaml: "message: Check work\n", targetSession: SENDER, intervalSeconds: 1800, registeredBySession: "operator@rig-a" });
      later(1);
      const { owner, attached: [stays] } = await shared(1);
      later(1800);
      const evaluate = engine.evaluate.bind(engine);
      let movedDuringPass = false;
      vi.spyOn(engine, "evaluate").mockImplementation(async (job, at, pass) => {
        const out = await evaluate(job, at, pass);
        if (job.jobId === first.jobId && !movedDuringPass) { movedDuringPass = true; moved(apply("move-r4-pass"), owner); }
        return out;
      });

      await scheduler.runTickNow();

      expect(movedDuringPass).toBe(true);
      expect(toSource()).toContain(stays);
      expect(toSource()).not.toContain(owner);
      expect(errors).toEqual([]);
    });

    it("case 2: a move after the pass held the source's reminder and before it is sent: nothing goes from the old spec, and the next pass sends the rewritten one", async () => {
      const owner = await create(); park(owner, { wakeAfterSeconds: 1800 });
      const ref = (queue.getParkWakeStatus(owner) as { ref: string }).ref;
      later(1800);
      let stays = "";
      const deliverHeld = engine.deliverHeldReminders.bind(engine);
      vi.spyOn(engine, "deliverHeldReminders").mockImplementationOnce(async (pass, onError, shouldStop) => {
        // The pass evaluated X's timer while X was its only row; Y attaches and X moves before the held reminder goes.
        stays = await create();
        queue.update({ qitemId: stays, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: y", wakeWatchdogId: ref } as never);
        moved(apply("move-r4-held"), owner);
        return deliverHeld(pass, onError, shouldStop);
      });

      await scheduler.runTickNow();

      expect(toSource()).not.toContain(owner);
      expect(jobs.getById(ref)).toMatchObject({ state: "active" });
      expect(queue.getParkWakeStatus(stays)).toMatchObject({ phase: "armed", live: true });

      await scheduler.runTickNow();

      expect(toSource()).toContain(stays);
      expect(toSource()).not.toContain(owner);
      expect(queue.getParkWakeStatus(stays)).toMatchObject({ phase: "fired", deliveryStatus: "ok", live: false });
      expect(errors).toEqual([]);
    });

    const transfer = (qitemId: string) => {
      db.exec(`INSERT INTO queue_transfer_ledger (record_id, side, kind, transfer_id, archive_digest, origin_host_id,
        origin_minted_at, destination_host_id, authorization_digest, mapping_digest, actor, recorded_at)
        VALUES ('r4-rel', 'origin', 'relinquished', 'transfer', 'digest', 'origin', 'minted', 'target', 'auth', 'map', 'operator', '1')`);
      db.prepare(`INSERT INTO queue_transfer_relinquished (qitem_id, record_id, archive_digest, destination_host_id, source_state)
        VALUES (?, 'r4-rel', 'digest', 'target', 'blocked')`).run(qitemId);
    };

    it("case 3: a row transferred to another host is left out of the source's rewritten reminder", async () => {
      const { owner, ref, attached: [stays, gone] } = await shared(2);
      transfer(gone!);
      moved(apply("move-r4-fenced"), owner);
      expect(parseWatchdogSpec(jobs.getById(ref)!.specYaml).message).toBe(defaultParkWakeMessage(stays!));

      later(1800); await scheduler.runTickNow();

      expect(toSource()).toContain(stays);
      expect(toSource()).not.toContain(gone);
      expect(toSource()).not.toContain(owner);
      expect(errors).toEqual([]);
    });

    it("case 3: when only a transferred row is left on the timer, the source's failed wake is retired with the move", async () => {
      const { owner, ref, attached: [gone] } = await shared(1);
      const deliver = withWatchdogReceipts(async () => ({ status: "failed", sent: false, inputPhase: "not_reached" }) as never,
        { outbox: new OutboxHandler(db), retryIntervalSeconds: 300, retryCap: 3 });
      await deliver({ targetSession: SOURCE, message: "look" }, { policy: "periodic-reminder", jobId: ref, occurrenceId: "occ-r4" } as never);
      transfer(gone!);

      const outcome = moved(apply("move-r4-fenced-only"), owner);

      expect(outcome.retiredOccurrences).toEqual(["watchdog-occurrence-occ-r4"]);
      expect(occurrenceState("watchdog-occurrence-occ-r4")).toBe("retired");
      // Nothing local waits on the timer: the source isn't reminded of the moved row or the transferred one, and the
      // timer isn't kept owed for the transferred row past the cap.
      reachable = false;
      later(1800); await scheduler.runTickNow();
      for (let i = 0; i < 3; i++) { later(300); await scheduler.runTickNow(); }
      reachable = true;
      later(300); await scheduler.runTickNow();
      expect(toSource()).not.toContain(owner);
      expect(toSource()).not.toContain(gone);
      expect(jobs.getById(ref)!.state).not.toBe("active");
      expect(errors).toEqual([]);
    });

    // The maintainer's round 5 (4b2b024a), item 2: a row transferred to another host doesn't keep X's old timer alive.
    it("round 5: X's old timer, kept only by a transferred row, stops with the move; a local row attached later gets no reminder naming X", async () => {
      const { owner, ref, attached: [gone] } = await shared(1);
      transfer(gone!);

      moved(apply("move-r5-late"), owner);

      expect.soft(jobs.getById(ref)!.state).not.toBe("active");
      // A local row explicitly attached to X's old timer before the next pass: the timer is no longer live to attach to.
      const late = await create();
      let attachError: unknown = null;
      try {
        queue.update({ qitemId: late, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: y", wakeWatchdogId: ref } as never);
      } catch (err) {
        attachError = err;
      }
      expect.soft(attachError).toMatchObject({ code: "wake_watchdog_not_live" });
      later(1800); await scheduler.runTickNow();
      expect(toSource()).not.toContain(owner);
      expect(sent.filter((s) => s.session === DEST).map((s) => s.body).join("\n")).toContain(owner);
      expect(errors).toEqual([]);
    });

    // Item 3: the last local row on the timer is transferred while the send waits; the send fails before any input.
    it.each([
      { name: "the transport is unavailable", retryCap: 3, failure: { transportReason: "transport_unavailable" }, next: "register a replacement reminder" },
      { name: "the retries are exhausted", retryCap: 0, failure: {}, next: "retry budget exhausted" },
    ])("round 5: a transfer of the last local row during a delayed send isn't reported as still owed when $name", async ({ retryCap, failure, next }) => {
      const { owner, ref, attached: [stays] } = await shared(1);
      moved(apply("move-r5-delayed"), owner);
      const deliver = withWatchdogReceipts(async () => {
        transfer(stays!);
        return { status: "failed", sent: false, inputPhase: "not_reached", error: "not reached", ...failure } as never;
      }, { outbox: new OutboxHandler(db), retryIntervalSeconds: 300, retryCap });

      const outcome = await deliver({ targetSession: SOURCE, message: "look" }, { policy: "periodic-reminder", jobId: ref, occurrenceId: "occ-r5" } as never) as { retryAt?: string; nextAction?: string; occurrenceComplete?: boolean };

      expect(outcome.retryAt).toBeUndefined();
      expect(outcome.nextAction ?? "").not.toContain("remains owed");
      expect(outcome.nextAction).toContain(next);
      expect(outcome.occurrenceComplete).toBe(true);
    });

    // The same for the timer's own row: transferred while its send waits, it is no longer owed here either.
    it.each([
      { name: "the transport is unavailable", retryCap: 3, failure: { transportReason: "transport_unavailable" }, next: "register a replacement reminder" },
      { name: "the retries are exhausted", retryCap: 0, failure: {}, next: "retry budget exhausted" },
    ])("round 5: a transfer of the timer's own row during a delayed send isn't reported as still owed when $name", async ({ retryCap, failure, next }) => {
      const { owner, ref } = await shared(0);
      const deliver = withWatchdogReceipts(async () => {
        transfer(owner);
        return { status: "failed", sent: false, inputPhase: "not_reached", error: "not reached", ...failure } as never;
      }, { outbox: new OutboxHandler(db), retryIntervalSeconds: 300, retryCap });

      const outcome = await deliver({ targetSession: SOURCE, message: "look" }, { policy: "periodic-reminder", jobId: ref, occurrenceId: "occ-r5-own" } as never) as { retryAt?: string; nextAction?: string; occurrenceComplete?: boolean };

      expect(outcome.retryAt).toBeUndefined();
      expect(outcome.nextAction ?? "").not.toContain("remains owed");
      expect(outcome.nextAction).toContain(next);
      expect(outcome.occurrenceComplete).toBe(true);
    });
  });

  it.each([
    { qitemId: "qitem with space", printed: "'qitem with space'" },
    { qitemId: "-qitem-dash", printed: "-- -qitem-dash" },
  ])("the reconcile commands print the id $qitemId as one argument: $printed", async ({ qitemId, printed }) => {
    const working = (await queue.create({ qitemId, sourceSession: SENDER, destinationSession: SOURCE, body: "work", nudge: false } as never)).qitemId;
    claim(working);

    const result = apply("move-quoted");

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes[0]!.reconcile).toContain(`rig queue transitions --full ${printed}, the row with rig queue show ${printed},`);
  });

  it("a second move replaces the first move's resolution line and keeps earlier text; both moves' reasons stay in history", async () => {
    const working = await create(); claim(working);
    db.prepare("UPDATE queue_items SET resolution = 'note: handled by hand' WHERE qitem_id = ?").run(working);
    const first = apply("move-a");
    const back = service.run({ source: DEST, destination: SOURCE, reason: "back", actor: "operator@rig-a", moveId: "move-b" });
    if (!first.ok || first.dryRun || !back.ok || back.dryRun) throw new Error("move refused");

    const resolution = (db.prepare("SELECT resolution FROM queue_items WHERE qitem_id = ?").get(working) as { resolution: string }).resolution;
    expect(resolution.split("\n")).toEqual(["note: handled by hand", `fallback: move move-b: back; ${back.outcomes.find((o) => o.qitemId === working)!.reconcile}`]);
    expect(history(working).filter((h) => h.actor_session === "system:queue-fallback").map((h) => h.transition_note?.match(/\(move (move-[ab]):/)?.[1]))
      .toEqual(["move-a", "move-b"]);
  });

  it("a move of claimed work makes one pending row for the destination that lists each row and how to check it, with a new row's wake; its retry makes no other", async () => {
    const working = await create(); claim(working);
    const second = await create(); claim(second);
    const sent: Array<{ session: string; text: string }> = [];
    queue.attachTransport({ send: async (session: string, text: string) => {
      sent.push({ session, text }); return { ok: true, verified: true, sent: true, inputPhase: "written" };
    } } as never);

    const result = apply("move-claimed-only");
    const rowsAfterMove = count("queue_items");
    const outboxAfterMove = db.prepare("SELECT outbox_id, audit_pointer, sender_session, destination_session, tags FROM outbox_entries").all();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const retry = apply("move-claimed-only");
    await new Promise((resolve) => setTimeout(resolve, 20));

    if (!result.ok || result.dryRun || !retry.ok || retry.dryRun) throw new Error("move refused");
    const noticeId = result.notice!.qitemId;
    // The move records the row it made; a retry reads that record.
    expect(db.prepare("SELECT notice_qitem_id FROM seat_move_attempts WHERE move_id = ?").get("move-claimed-only")).toEqual({ notice_qitem_id: noticeId });
    expect(result.notice).toEqual({ qitemId: noticeId });
    const listed = result.outcomes.map((o) => o.qitemId);
    expect([...listed].sort()).toEqual([working, second].sort());
    const notice = queue.getById(noticeId)!;
    expect(notice).toMatchObject({ state: "pending", sourceSession: OPENRIG_SENDER, destinationSession: DEST, tags: ["seat-move-work"] });
    expect(notice.body).toBe(`Seat move move-claimed-only moved 2 in-progress row(s) from ${SOURCE} to you. Each keeps its claim;`
      + ` the work may already be running or partly done at ${SOURCE}. Check each one before you continue it:\n`
      + listed.map((id) => `- ${id}: in progress at ${SOURCE}: it may already be running or partly done there; read the move with`
        + ` rig queue transitions --full ${id}, the row with rig queue show ${id}, and the prior work with rig transcript ${SOURCE}`).join("\n"));
    // The wake a created pending row gets, from OpenRig; the moved rows themselves get none and stay claimed.
    expect(outboxAfterMove).toEqual([{ outbox_id: `wake-intent-${noticeId}`, audit_pointer: noticeId, sender_session: OPENRIG_SENDER,
      destination_session: DEST, tags: JSON.stringify(["queue:wake-trigger:openrig"]) }]);
    expect(sent[0]!.session).toBe(DEST);
    expect(sent[0]!.text).toContain(noticeId);
    expect([working, second].map((id) => row(id).state)).toEqual(["in-progress", "in-progress"]);
    expect(sent).toHaveLength(1);
    expect(retry.notice).toEqual({ qitemId: noticeId, alreadyRecorded: true });
    expect(count("queue_items")).toBe(rowsAfterMove);
    expect(db.prepare("SELECT outbox_id, audit_pointer, sender_session, destination_session, tags FROM outbox_entries").all()).toEqual(outboxAfterMove);
    expect(retry.outcomes.map((o) => [o.qitemId, o.reconcile])).toEqual(result.outcomes.map((o) => [o.qitemId, o.reconcile]));
    expect(retry.outcomes[0]).toMatchObject({ alreadyRecorded: true });
  });

  it("a retry after the notice row was erased returns the recorded outcomes and doesn't make the notice again", async () => {
    const working = await create(); claim(working);
    const first = apply("move-erased-notice");
    if (!first.ok || first.dryRun) throw new Error("move refused");
    const noticeId = first.notice!.qitemId;
    await eraseQueue(db, { scope: { kind: "ids", entries: [{ qitemId: noticeId, action: "delete" }] }, apply: true, nowIso: new Date().toISOString() });
    expect(queue.getById(noticeId)).toBeNull();
    const rowsBefore = count("queue_items");

    const retry = apply("move-erased-notice");

    if (!retry.ok || retry.dryRun) throw new Error("move refused");
    expect(retry.notice).toEqual({ qitemId: noticeId, alreadyRecorded: true, erased: true });
    expect(retry.outcomes).toEqual([expect.objectContaining({ qitemId: working, outcome: "moved", alreadyRecorded: true })]);
    expect(count("queue_items")).toBe(rowsBefore);
  });

  it("a runtime switch at the source after a move takes only the source's own claims to its successor; the moved claim is released at the destination", async () => {
    const moved = await create(); claim(moved);
    apply("move-then-switch");
    const local = await create(); claim(local);
    const predecessor = gen(SOURCE)!;

    // The switch's commit: its claims go to the successor generation, then the predecessor retires.
    const transferred = queue.transferClaimsByGeneration(predecessor, "gen-successor", "runtime switch", SOURCE);
    invalidator.invalidateRetiringOccupant({ retiringSessionName: SOURCE, successorSessionName: SOURCE, retiringGeneration: predecessor });

    expect(transferred).toBe(1);
    expect(row(local)).toMatchObject({ state: "in-progress", destination_session: SOURCE, claimed_by_generation_uuid: "gen-successor" });
    expect(row(moved)).toMatchObject({ state: "pending", destination_session: DEST, claimed_by_generation_uuid: null });
  });

  it("a retry reports a live notice as it is, even when an erasure marker (a staged pull's) holds the same id", async () => {
    const working = await create(); claim(working);
    const first = apply("move-marker");
    if (!first.ok || first.dryRun) throw new Error("move refused");
    const noticeId = first.notice!.qitemId;
    db.prepare("INSERT INTO queue_erased_ids (qitem_id, erased_at, reason) VALUES (?, ?, 'staged pull erased')").run(noticeId, new Date().toISOString());

    const retry = apply("move-marker");

    if (!retry.ok || retry.dryRun) throw new Error("move refused");
    expect(queue.getById(noticeId)).toMatchObject({ state: "pending" });
    expect(retry.notice).toEqual({ qitemId: noticeId, alreadyRecorded: true });
  });

  it("a retry whose in-progress rows an earlier call moved with no notice recorded (the draft before notices) makes no notice", async () => {
    const working = await create(); claim(working);
    const first = apply("move-before-notices");
    if (!first.ok || first.dryRun) throw new Error("move refused");
    // As the earlier writer left it: the member moved and recorded, no notice.
    queue.update({ qitemId: first.notice!.qitemId, actorSession: DEST, state: "done", closureReason: "no-follow-on" } as never);
    db.prepare("UPDATE seat_move_attempts SET notice_qitem_id = NULL WHERE move_id = ?").run("move-before-notices");
    const rowsBefore = count("queue_items");
    const outboxBefore = count("outbox_entries");

    const retry = apply("move-before-notices");

    if (!retry.ok || retry.dryRun) throw new Error("move refused");
    expect(retry.outcomes).toEqual([expect.objectContaining({ qitemId: working, alreadyRecorded: true })]);
    expect(retry.notice).toBeUndefined();
    expect([count("queue_items"), count("outbox_entries")]).toEqual([rowsBefore, outboxBefore]);
  });

  it("a move with no in-progress row makes no row for the destination", async () => {
    await create();
    const parked = await create(); park(parked);
    const rowsBefore = count("queue_items");

    const result = apply("move-no-claims");

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.notice).toBeUndefined();
    expect(count("queue_items")).toBe(rowsBefore);
  });

  it("a retry skips an accepted row that has since become an escalation about the source's own prompt, and moves the rest", async () => {
    const first = await create();
    const second = await create();
    db.exec(`CREATE TRIGGER fail_second BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id = '${second}'
      BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    expect(() => apply("move-left-selection")).toThrow("injected failure");
    db.exec("DROP TRIGGER fail_second");
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(["wake-escalation", `prompt-destination:${SOURCE}`]), first);

    const retry = apply("move-left-selection");

    if (!retry.ok || retry.dryRun) throw new Error("retry refused");
    expect(retry.outcomes.find((o) => o.qitemId === first)).toMatchObject({ outcome: "skipped" });
    expect(retry.outcomes.find((o) => o.qitemId === first)!.reason).toContain("no longer one of the source's open obligations");
    expect([first, second].map((id) => row(id).destination_session)).toEqual([SOURCE, DEST]);
  });

  it("a strict retry moves nothing when an accepted row was routed elsewhere before it moved", async () => {
    const first = await create();
    const second = await create();
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members };
    db.exec(`CREATE TRIGGER fail_reroute BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id = '${second}' AND NEW.destination_session = '${DEST}'
      BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    expect(() => apply("move-strict-rerouted", { plan, strict: true })).toThrow("injected failure");
    db.exec("DROP TRIGGER fail_reroute");
    queue.routeToFallback(second, SENDER, "someone else took it");

    expect(apply("move-strict-rerouted", { plan, strict: true })).toMatchObject({ ok: false, code: "plan_changed" });
    expect(row(first).destination_session).toBe(SOURCE);
  });

  it("the move's records keep no blocker text: a row blocked on another item leaves only digests in the request and manifest", async () => {
    const upstream = await create(SENDER);
    const parked = await create(); park(parked, { blockedOn: upstream });
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members };

    apply("move-blocker", { plan });

    const records = db.prepare("SELECT request_json || manifest_json AS text FROM seat_move_attempts WHERE move_id = 'move-blocker'").get() as { text: string };
    const outcomes = db.prepare("SELECT group_concat(detail_json) AS text FROM seat_move_outcomes WHERE move_id = 'move-blocker'").get() as { text: string };
    expect(row(parked).destination_session).toBe(DEST);
    expect(records.text).not.toContain(upstream);
    expect(outcomes.text).not.toContain(upstream);
  });

  // The maintainer's review of #4479, case 8.
  it("erasing the only moved row leaves no copy of the move's reason in its records; a retry still compares the reason", async () => {
    const only = await create();
    const reason = "customer Acme asked for the hand-off";
    apply("move-erase-reason", { reason });

    await eraseQueue(db, { scope: { kind: "ids", entries: [{ qitemId: only, action: "delete" }] }, apply: true, nowIso: new Date().toISOString() });

    expect(queue.getById(only)).toBeNull();
    const records = db.prepare(`SELECT group_concat(text) AS text FROM (SELECT request_json || manifest_json AS text FROM seat_move_attempts
      UNION ALL SELECT detail_json FROM seat_move_outcomes)`).get() as { text: string };
    expect(records.text).toContain(only);
    expect(records.text).not.toContain("Acme");
    expect(apply("move-erase-reason", { reason: "another reason" })).toMatchObject({ ok: false, code: "move_id_reused" });
    expect(apply("move-erase-reason", { reason })).toMatchObject({ ok: true, retry: true });
  });

  it("a plan's own text (an extra field, the preview's blocker text) isn't kept in the move's records; a plan with other members is refused on retry", async () => {
    const steady = await create();
    const parked = await create(); park(parked);
    const closed = await create();
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    queue.update({ qitemId: closed, actorSession: SOURCE, state: "done", closureReason: "no-follow-on" } as never);
    // The fields a member's check doesn't cover: an extra field, and the blocker text a preview shows; and a row closed since.
    const members = preview.members.map((m) => m.qitemId === parked ? { ...m, blockedOn: "customer Acme" } : { ...m, note: `${m.qitemId}: Acme` });
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: members as never };

    const result = apply("move-plan-text", { plan });

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes.map((o) => [o.qitemId, o.outcome]).sort()).toEqual([[closed, "skipped"], [parked, "moved"], [steady, "moved"]].sort());
    const records = db.prepare(`SELECT group_concat(text) AS text FROM (SELECT request_json || manifest_json AS text FROM seat_move_attempts
      UNION ALL SELECT detail_json FROM seat_move_outcomes)`).get() as { text: string };
    expect(records.text).not.toContain("Acme");
    expect(apply("move-plan-text", { plan: { ...plan, members: preview.members.filter((m) => m.qitemId !== closed) } }))
      .toMatchObject({ ok: false, code: "move_id_reused" });
    expect(apply("move-plan-text", { plan: { ...plan, members: preview.members } })).toMatchObject({ ok: true, retry: true });
  });

  it.each([
    { deliveryStatus: "ok", wake: "one_shot_used" },
    { deliveryStatus: null, wake: "one_shot_uncertain" },
  ])("a fired one-shot with delivery $deliveryStatus moves as $wake, and nothing replaces it", async ({ deliveryStatus, wake }) => {
    const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
    const ref = (queue.getParkWakeStatus(parked) as { ref: string }).ref;
    const lastTransition = (db.prepare("SELECT MAX(transition_id) AS id FROM queue_transitions").get() as { id: number }).id;
    db.prepare("INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref, delivery_status) VALUES (?, ?, 'fired', 'timer', ?, ?)")
      .run(lastTransition + 1000, parked, ref, deliveryStatus);

    const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });

    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    expect(preview.members.find((m) => m.qitemId === parked)!.action).toEqual({ kind: "move", wake });
  });

  it("a moved in-progress claim keeps its claimant's stamp: the destination occupant's retirement leaves it, the claimant's returns it to pending", async () => {
    const working = await create(); claim(working);
    const claimant = gen(SOURCE);
    apply("move-claim");

    swap(DEST);
    const afterDestinationRetired = row(working);
    swap(SOURCE);

    expect(afterDestinationRetired).toMatchObject({ state: "in-progress", destination_session: DEST, claimed_by_generation_uuid: claimant });
    expect(row(working)).toMatchObject({ state: "pending", destination_session: DEST, claimed_at: null, claimed_by_generation_uuid: null });
    expect(history(working).at(-1)).toEqual({ state: "pending", actor_session: "system", transition_note: "released: claimant generation retired (seat handover)" });
  });

  it("an owed one-shot timer is re-armed for the destination with the same deadline; the old one stops", async () => {
    const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
    const old = jobs.getById((queue.getParkWakeStatus(parked) as { ref: string }).ref)!;

    const result = apply("move-timer");

    if (!result.ok || result.dryRun) throw new Error("move refused");
    const outcome = result.outcomes.find((o) => o.qitemId === parked)!;
    expect(outcome).toMatchObject({ outcome: "moved", wake: "one_shot_rearmed", replacedJobId: old.jobId });
    const status = queue.getParkWakeStatus(parked) as { kind: string; ref: string; live: boolean };
    expect(status).toMatchObject({ kind: "timer", ref: outcome.rearmedJobId, live: true });
    const rearmed = jobs.getById(outcome.rearmedJobId!)!;
    expect(rearmed.targetSession).toBe(DEST);
    expect(rearmed.intervalSeconds).toBe(old.intervalSeconds);
    expect(rearmed.lastEvaluationAt).toBe(old.lastEvaluationAt);
    expect(jobs.getById(old.jobId)!.state).not.toBe("active");
  });

  // The maintainer's review of #4479, case 3: both message layouts the reminder policy reads.
  it.each([
    { layout: "a top-level message", spec: `target:\n  session: "${SOURCE}"\nmessage: "check CI for the release"\n` },
    { layout: "context.message", spec: `target:\n  session: "${SOURCE}"\ncontext:\n  message: "check CI for the release"\n` },
    { layout: "context.message, with a target anchor the context uses",
      spec: `target: &where\n  session: "${SOURCE}"\ncontext:\n  message: "check CI for the release"\n  origin: *where\n` },
  ])("a re-armed one-shot keeps its reminder text, as $layout; only its target changes", async ({ spec }) => {
    const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
    const ref = (queue.getParkWakeStatus(parked) as { ref: string }).ref;
    db.prepare("UPDATE watchdog_jobs SET spec_yaml = ? WHERE job_id = ?").run(`policy: periodic-reminder\n${spec}`, ref);

    const result = apply("move-reminder-text");

    if (!result.ok || result.dryRun) throw new Error("move refused");
    const rearmed = jobs.getById(result.outcomes.find((o) => o.qitemId === parked)!.rearmedJobId!)!;
    const due = await periodicReminderPolicy.evaluate({ jobId: rearmed.jobId, policy: rearmed.policy, intervalSeconds: rearmed.intervalSeconds,
      activeWakeIntervalSeconds: null, scanIntervalSeconds: null, ...parseWatchdogSpec(rearmed.specYaml) } as never);
    expect(due).toEqual({ action: "send", target: { session: DEST }, message: "check CI for the release" });
  });

  // The maintainer's review of #4479, case 3: the re-armed timer's target, in every form the watchdog accepts, also where
  // another field names the target through an alias. The spec is written from its resolved values: only the target
  // changes, and the reminder the policy sends keeps its text.
  it.each([
    { form: "a plain mapping", spec: `target:\n  session: "${SOURCE}"\nmessage: "check CI"\n`, mapping: true },
    { form: "a plain scalar", spec: `target: "${SOURCE}"\nmessage: "check CI"\n` },
    { form: "an anchored scalar the context uses", spec: `target: &where "${SOURCE}"\nmessage: "check CI"\ncontext:\n  origin: *where\n` },
    { form: "an anchored mapping the context uses", spec: `target: &where\n  session: "${SOURCE}"\nmessage: "check CI"\ncontext:\n  origin: *where\n`, mapping: true },
    { form: "an alias of a scalar", spec: `home: &home "${SOURCE}"\ntarget: *home\nmessage: "check CI"\n` },
    { form: "an alias of a mapping", spec: `home: &home\n  session: "${SOURCE}"\ntarget: *home\nmessage: "check CI"\n` },
    { form: "an explicit null", spec: `target: !!null null\nmessage: "check CI"\n` },
    { form: "a tagged scalar", spec: `target: !!str "${SOURCE}"\nmessage: "check CI"\n` },
    { form: "a null target the message aliases", spec: `target: &where !!null null\nmessage: *where\ncontext:\n  message: check CI\n` },
    { form: "a null target the context aliases", spec: `target: &where !!null null\nmessage: "check CI"\ncontext: *where\n` },
    { form: "a scalar target the message aliases", spec: `target: &where "${SOURCE}"\nmessage: *where\n` },
    { form: "a scalar target context.message aliases", spec: `target: &where "${SOURCE}"\ncontext:\n  message: *where\n` },
    { form: "a scalar target with typed values beside it",
      spec: `target: "${SOURCE}"\nmessage: "check CI"\ncontext:\n  tagged: !!str 123\n  quoted: "123"\n  number: 123\n  empty: null\n  word: "true"\n` },
    { form: "a context that is a set", spec: `target: "${SOURCE}"\nmessage: "check CI"\ncontext: !!set { build, test }\n` },
    { form: "a context with a timestamp, binary and a set", spec: `target:\n  session: "${SOURCE}"\nmessage: "check CI"\ncontext:\n`
      + `  at: !!timestamp 2026-12-07T05:56:00Z\n  blob: !!binary aGVsbG8=\n  steps: !!set { build, test }\n` },
    { form: "a context with a date", spec: `target: "${SOURCE}"\nmessage: "check CI"\ncontext:\n  due: 2026-12-07\n` },
    { form: "a context with a recursive alias", spec: `target: "${SOURCE}"\nmessage: "check CI"\ncontext: &loop\n  again: *loop\n` },
  ])("a re-armed one-shot's target, as $form, names the destination; every other value and the reminder stay", async ({ spec, mapping }) => {
    const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
    const ref = (queue.getParkWakeStatus(parked) as { ref: string }).ref;
    const written = `policy: periodic-reminder\n${spec}`;
    db.prepare("UPDATE watchdog_jobs SET spec_yaml = ? WHERE job_id = ?").run(written, ref);
    // What the timer sends when due, read as the watchdog reads it: its spec's target, else its stored target.
    const due = async (job: { jobId: string; policy: string; targetSession: string; intervalSeconds: number; specYaml: string }) => {
      const parsed = parseWatchdogSpec(job.specYaml);
      return periodicReminderPolicy.evaluate({ jobId: job.jobId, policy: job.policy, intervalSeconds: job.intervalSeconds,
        activeWakeIntervalSeconds: null, scanIntervalSeconds: null, ...parsed, target: watchdogJobTarget(job, parsed.target) } as never);
    };
    const before = await due(jobs.getById(ref)!) as { target: { session: string }; message: string };

    const result = apply("move-target-form");

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes.find((o) => o.qitemId === parked)).toMatchObject({ outcome: "moved", wake: "one_shot_rearmed" });
    expect(row(parked).destination_session).toBe(DEST);
    const rearmed = jobs.getById(result.outcomes.find((o) => o.qitemId === parked)!.rearmedJobId!)!;
    expect(rearmed.targetSession).toBe(DEST);
    expect(await due(rearmed)).toEqual({ action: "send", target: { session: DEST }, message: before.message });
    // Parsed again as the watchdog parses it, the rewritten spec is the original but for its target: the same keys and
    // values, each of the same type (a date stays a date, a set a set, bytes bytes).
    const { target: _oldTarget, ...oldRest } = parseYaml(written) as Record<string, unknown>;
    const { target: _newTarget, ...newRest } = parseYaml(rearmed.specYaml) as Record<string, unknown>;
    expect(newRest).toStrictEqual(oldRest);
    expect(Object.keys(newRest)).toEqual(Object.keys(oldRest));
    // A target written as a mapping stays one.
    if (mapping) expect((parseYaml(rearmed.specYaml) as { target: unknown }).target).toEqual({ session: DEST });
  });

  // Specs the move can't re-arm without changing what the watchdog reads (round 2 reviews of ffe00070): the dry run and
  // the apply skip the row with the reason, and the row, its history and its timer stay as they were.
  it.each([
    { form: "an alias key that names target again", spec: `key: &tk target\ntarget: "${SOURCE}"\n*tk : "${SOURCE}"\nmessage: "check CI"\n` },
    { form: "an alias key that names session again", spec: `key: &sk session\ntarget:\n  session: "${SOURCE}"\n  *sk : "${SOURCE}"\nmessage: "check CI"\n` },
    { form: "a target that contains itself, used by context", spec: `target: &t\n  session: "${SOURCE}"\n  loop: *t\nmessage: "check CI"\ncontext:\n  where: *t\n` },
  ])("a timer whose spec has $form isn't re-armed: the row is skipped and stays, with its timer", async ({ spec }) => {
    const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
    const ref = (queue.getParkWakeStatus(parked) as { ref: string }).ref;
    const written = `policy: periodic-reminder\n${spec}`;
    db.prepare("UPDATE watchdog_jobs SET spec_yaml = ? WHERE job_id = ?").run(written, ref);
    const jobsBefore = count("watchdog_jobs");
    const transitionsBefore = history(parked).length;

    const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
    const result = apply("move-unsafe-spec");

    if (!preview.ok || !preview.dryRun || !result.ok || result.dryRun) throw new Error("move refused");
    expect(preview.members.find((m) => m.qitemId === parked)!.action).toMatchObject({ kind: "skip" });
    expect(result.outcomes.find((o) => o.qitemId === parked)).toMatchObject({ outcome: "skipped" });
    expect(row(parked).destination_session).toBe(SOURCE);
    expect(history(parked).length).toBe(transitionsBefore);
    expect(count("watchdog_jobs")).toBe(jobsBefore);
    expect(jobs.getById(ref)).toMatchObject({ state: "active", specYaml: written });
  });

  it.each([
    { when: "for any seat: the dry run already plans a skip", breaks: (text: string) => text.replace("Wake timer fired", "Wake timer moved"),
      planned: "skip", reason: "can't be set again for another seat" },
    { when: "only for the destination: the check before the write skips it",
      breaks: (text: string) => text.includes(DEST) ? text.replace("Wake timer fired", "Wake timer moved") : text,
      planned: "rearm", reason: `can't be set again for ${DEST}` },
    { when: "leaving the target unchanged: the dry run already plans a skip",
      breaks: (text: string) => text.replaceAll(DEST, SOURCE).replaceAll("seat-move-check@openrig", SOURCE),
      planned: "skip", reason: "can't be set again for another seat" },
    { when: "turning a timestamp into its text (same JSON, another type): the dry run already plans a skip",
      context: "context:\n  at: !!timestamp 2026-12-07T05:56:00Z\n",
      breaks: (text: string) => text.replace(/!!timestamp \S+/, '"2026-12-07T05:56:00.000Z"'),
      planned: "skip", reason: "can't be set again for another seat" },
  ])("a writer that would change a re-armed spec beyond its target is caught $when; the row stays and no timer is written", async ({ breaks, planned, reason, context }) => {
    const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
    const ref = (queue.getParkWakeStatus(parked) as { ref: string }).ref;
    if (context) db.prepare("UPDATE watchdog_jobs SET spec_yaml = spec_yaml || ? WHERE job_id = ?").run(context, ref);
    const spec = jobs.getById(ref)!.specYaml;
    const jobsBefore = count("watchdog_jobs");
    const transitionsBefore = history(parked).length;
    // Break the writer for this test: the YAML it writes gets another reminder text.
    const write = Document.prototype.toString;
    const broken = vi.spyOn(Document.prototype, "toString").mockImplementation(function (this: Document, ...args: never[]) {
      return breaks(write.apply(this, args));
    });
    try {
      const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
      const result = apply("move-broken-writer");

      if (!preview.ok || !preview.dryRun || !result.ok || result.dryRun) throw new Error("move refused");
      expect(preview.members.find((m) => m.qitemId === parked)!.action)
        .toMatchObject(planned === "rearm" ? { kind: "move", wake: "rearm_one_shot" } : { kind: "skip" });
      expect(result.outcomes.find((o) => o.qitemId === parked)).toMatchObject({ outcome: "skipped" });
      expect(result.outcomes.find((o) => o.qitemId === parked)!.reason).toContain(reason);
    } finally {
      broken.mockRestore();
    }
    expect(row(parked).destination_session).toBe(SOURCE);
    expect(history(parked).length).toBe(transitionsBefore);
    expect(count("watchdog_jobs")).toBe(jobsBefore);
    expect(jobs.getById(ref)).toMatchObject({ state: "active", specYaml: spec });
  });

  it("a fired one-shot whose delivery was held back is still owed, so the row is skipped while the held wake is outstanding", async () => {
    const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
    const ref = (queue.getParkWakeStatus(parked) as { ref: string }).ref;
    const lastTransition = (db.prepare("SELECT MAX(transition_id) AS id FROM queue_transitions").get() as { id: number }).id;
    db.prepare("INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref, delivery_status) VALUES (?, ?, 'fired', 'timer', ?, 'retained')")
      .run(lastTransition + 1000, parked, ref);

    const result = apply("move-held");

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes.find((o) => o.qitemId === parked)).toMatchObject({ outcome: "skipped" });
    expect(result.outcomes.find((o) => o.qitemId === parked)!.reason).toContain("held back");
    expect(row(parked).destination_session).toBe(SOURCE);
  });

  it("a repeating wait follows the row and survives the source occupant's retirement after the move", async () => {
    const parked = await create(); park(parked, { wakeAfterSeconds: 600, wakeMaxSeconds: 3600, blockedOn: await create(SENDER) });
    const wait = (queue.getParkWakeStatus(parked) as { ref: string }).ref;

    const result = apply("move-wait");
    swap(SOURCE);

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes.find((o) => o.qitemId === parked)).toMatchObject({ outcome: "moved", wake: "repeating_wait_follows" });
    expect(jobs.getById(wait)!.state).toBe("active");
    expect(queue.getParkWakeStatus(parked)).toMatchObject({ ref: wait, live: true });
  });

  it("a row whose wake is an attached watchdog job is skipped with the reason (jobs move in a later version)", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `policy: periodic-reminder\ntarget:\n  session: "${SOURCE}"\nmessage: "look"\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const parked = await create();
    queue.update({ qitemId: parked, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: x", wakeWatchdogId: job.jobId } as never);

    const result = apply("move-attached");

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes.find((o) => o.qitemId === parked)).toMatchObject({ outcome: "skipped" });
    expect(row(parked).destination_session).toBe(SOURCE);
    expect(jobs.getById(job.jobId)!.targetSession).toBe(SOURCE);
  });

  it("a dry run lists each row with its facts and plan and writes nothing", async () => {
    const pending = await create();
    const working = await create(); claim(working);
    const counts = () => ["queue_transitions", "outbox_entries", "seat_move_attempts", "seat_move_outcomes", "watchdog_jobs"].map(count);
    const before = counts();

    const result = service.run({ source: SOURCE, destination: DEST, reason: "preview", actor: "operator@rig-a", dryRun: true });

    expect(counts()).toEqual(before);
    if (!result.ok || !result.dryRun) throw new Error("not a dry run");
    expect(result.members.map((m) => [m.qitemId, m.state, m.action])).toEqual(expect.arrayContaining([
      [pending, "pending", { kind: "move", wake: "pending_wake" }],
      [working, "in-progress", { kind: "move", wake: "reconcile_note" }],
    ]));
    expect(row(pending).destination_session).toBe(SOURCE);
  });

  it("an apply with a plan skips a row that changed since the preview, never adds new work, and --strict moves nothing", async () => {
    const steady = await create();
    const changing = await create(); park(changing);
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members };
    queue.update({ qitemId: changing, actorSession: SOURCE, state: "blocked", blockedOn: "external:other", transitionNote: "continuation: y" } as never);
    const added = await create();

    const strict = apply("move-strict", { plan, strict: true });
    expect(strict).toMatchObject({ ok: false, code: "plan_changed" });
    expect((strict as { drift: Array<{ qitemId: string }> }).drift.map((d) => d.qitemId).sort()).toEqual([changing, added].sort());
    expect(apply("move-swapped", { plan: { ...plan, destinationNodeId: plan.sourceNodeId } })).toMatchObject({ ok: false, code: "plan_seats_mismatch" });
    expect([steady, changing, added].map((id) => row(id).destination_session)).toEqual([SOURCE, SOURCE, SOURCE]);

    const lenient = apply("move-plan", { plan });
    if (!lenient.ok || lenient.dryRun) throw new Error("move refused");
    expect(row(steady).destination_session).toBe(DEST);
    expect(lenient.outcomes.find((o) => o.qitemId === changing)).toMatchObject({ outcome: "skipped" });
    expect(lenient.outcomes.find((o) => o.qitemId === changing)!.reason).toBe("changed since the preview: blocker changed");
    expect(lenient.notIncluded).toEqual([added]);
    expect([changing, added].map((id) => row(id).destination_session)).toEqual([SOURCE, SOURCE]);
  });

  it("a failure while moving leaves nothing moved and no wake staged; the retry finishes the accepted rows and never moves new work", async () => {
    const first = await create();
    const second = await create();
    db.exec(`CREATE TRIGGER fail_second_move BEFORE UPDATE OF destination_session ON queue_items
      WHEN OLD.qitem_id = '${second}' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    const eventsBefore = events.length;

    expect(() => apply("move-fail")).toThrow("injected failure");

    expect([first, second].map((id) => row(id).destination_session)).toEqual([SOURCE, SOURCE]);
    expect(events.length).toBe(eventsBefore);
    expect(count("outbox_entries")).toBe(0);
    expect(count("seat_move_outcomes")).toBe(0);
    expect(count("seat_move_attempts")).toBe(1);

    db.exec("DROP TRIGGER fail_second_move");
    const lateArrival = await create();
    const retry = apply("move-fail");

    if (!retry.ok || retry.dryRun) throw new Error("retry refused");
    expect(retry.retry).toBe(true);
    expect([first, second].map((id) => row(id).destination_session)).toEqual([DEST, DEST]);
    expect(row(lateArrival).destination_session).toBe(SOURCE);
  });

  it("a retry after a lost answer reports the recorded outcomes, moves nothing twice and leaves new work; a different request is refused", async () => {
    const first = await create();
    apply("move-lost");
    queue.routeToFallback(first, SOURCE, "sent back");
    const lateArrival = await create();
    const transitionsBefore = history(first).length;

    const retry = apply("move-lost");

    if (!retry.ok || retry.dryRun) throw new Error("retry refused");
    expect(retry.outcomes).toEqual([expect.objectContaining({ qitemId: first, outcome: "moved", alreadyRecorded: true })]);
    expect(history(first).length).toBe(transitionsBefore);
    expect(row(first).destination_session).toBe(SOURCE);
    expect(row(lateArrival).destination_session).toBe(SOURCE);
    expect(count("outbox_entries")).toBe(1); // the first move's pending wake
    expect(apply("move-lost", { reason: "another reason" })).toMatchObject({ ok: false, code: "move_id_reused" });
  });

  // The maintainer's review of #4479, case 6.
  it("a retry of a completed move reads its recorded result by the recorded seats after the source stops resolving", async () => {
    const pending = await create();
    const working = await create(); claim(working);
    const first = apply("move-done");
    if (!first.ok || first.dryRun) throw new Error("move refused");
    nodeOf.delete(SOURCE);

    const retry = apply("move-done");

    expect(retry).toMatchObject({ ok: true, dryRun: false, moveId: "move-done", retry: true, source: first.source, destination: first.destination,
      notice: { qitemId: first.notice!.qitemId, alreadyRecorded: true } });
    if (!retry.ok || retry.dryRun) throw new Error("retry refused");
    expect(retry.outcomes.map((o) => [o.qitemId, o.outcome, o.alreadyRecorded]).sort())
      .toEqual([[pending, "moved", true], [working, "moved", true]].sort());
    expect(apply("move-done", { reason: "another reason" })).toMatchObject({ ok: false, code: "seat_not_found" });
    // Another name that doesn't resolve isn't taken for the recorded seat: an unknown one, an empty one, or the two names swapped.
    for (const [source, destination] of [["gone@rig-a", DEST], ["", ""], [DEST, SOURCE]]) {
      expect(service.run({ source, destination, reason: "role moved", actor: "operator@rig-a", moveId: "move-done" })).toMatchObject({ ok: false });
    }
    // Nor is the recorded name, when its resolution fails for a reason other than no seat or more than one.
    const failing = new SeatMoveWorkService({ db, queueRepo: queue, resolveSeat: (ref) => ref === SOURCE
      ? { ok: false, code: "seat_inventory_unavailable", message: "the seat inventory can't be read" }
      : { ok: true, seat: { nodeId: nodeOf.get(DEST)!, rigName: "rig-b", logicalId: "ops.lead", canonicalSessionName: DEST } } });
    expect(failing.run({ source: SOURCE, destination: DEST, reason: "role moved", actor: "operator@rig-a", moveId: "move-done" }))
      .toMatchObject({ ok: false, code: "seat_inventory_unavailable" });
    // A name that now matches more than one seat reads the same way.
    const ambiguous = new SeatMoveWorkService({ db, queueRepo: queue, resolveSeat: (ref) => ref === SOURCE
      ? { ok: false, code: "seat_ambiguous", message: `"${ref}" matches more than one seat` }
      : { ok: true, seat: { nodeId: nodeOf.get(DEST)!, rigName: "rig-b", logicalId: "ops.lead", canonicalSessionName: DEST } } });
    expect(ambiguous.run({ source: SOURCE, destination: DEST, reason: "role moved", actor: "operator@rig-a", moveId: "move-done" }))
      .toMatchObject({ ok: true, retry: true, notice: { qitemId: first.notice!.qitemId, alreadyRecorded: true } });
  });

  it("a retry with a plan made before members had checks reads its move, finished or not; a first apply with it is refused", async () => {
    const first = await create();
    const second = await create();
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members };
    const unchecked: SeatMovePlan = { ...plan, members: preview.members.map(({ check: _check, ...m }) => m) };
    expect(apply("move-unchecked", { plan: unchecked })).toMatchObject({ ok: false, code: "invalid_plan" });
    db.exec(`CREATE TRIGGER fail_second_move BEFORE UPDATE OF destination_session ON queue_items
      WHEN OLD.qitem_id = '${second}' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    expect(() => apply("move-older-plan", { plan })).toThrow("injected failure");
    db.exec("DROP TRIGGER fail_second_move");

    const finished = apply("move-older-plan", { plan: unchecked });
    const read = apply("move-older-plan", { plan: unchecked });

    expect(finished).toMatchObject({ ok: true, retry: true });
    expect([first, second].map((id) => row(id).destination_session)).toEqual([DEST, DEST]);
    expect(read).toMatchObject({ ok: true, retry: true });
    if (!read.ok || read.dryRun) throw new Error("retry refused");
    expect(read.outcomes.every((o) => o.alreadyRecorded)).toBe(true);
  });

  it("a retry of a completed move by a name that now resolves to another seat is refused, not read as the recorded move", async () => {
    await create();
    apply("move-renamed");
    const otherSeat = new SeatMoveWorkService({ db, queueRepo: queue, resolveSeat: (ref) => ref === SOURCE
      ? { ok: true, seat: { nodeId: nodeOf.get(SENDER)!, rigName: "rig-a", logicalId: "orch.lead", canonicalSessionName: SENDER } }
      : { ok: true, seat: { nodeId: nodeOf.get(DEST)!, rigName: "rig-b", logicalId: "ops.lead", canonicalSessionName: DEST } } });

    expect(otherSeat.run({ source: SOURCE, destination: DEST, reason: "role moved", actor: "operator@rig-a", moveId: "move-renamed" }))
      .toMatchObject({ ok: false, code: "move_id_reused" });
  });

  it("a retry of an unfinished move still needs both seats to resolve; once they do, it finishes the accepted rows", async () => {
    const first = await create();
    const second = await create();
    db.exec(`CREATE TRIGGER fail_second_move BEFORE UPDATE OF destination_session ON queue_items
      WHEN OLD.qitem_id = '${second}' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    expect(() => apply("move-unfinished")).toThrow("injected failure");
    db.exec("DROP TRIGGER fail_second_move");
    const sourceNode = nodeOf.get(SOURCE)!;
    nodeOf.delete(SOURCE);

    expect(apply("move-unfinished")).toMatchObject({ ok: false, code: "seat_not_found" });

    nodeOf.set(SOURCE, sourceNode);
    expect(apply("move-unfinished")).toMatchObject({ ok: true, retry: true });
    expect([first, second].map((id) => row(id).destination_session)).toEqual([DEST, DEST]);
  });

  it("a move of a seat to itself reports nothing to move, in a dry run and an apply, and changes and records nothing", async () => {
    const pending = await create();
    const working = await create(); claim(working);
    const counts = () => ["queue_transitions", "outbox_entries", "seat_move_attempts", "seat_move_outcomes", "watchdog_jobs", "queue_items"].map(count);
    const before = counts();
    const rowsBefore = [pending, working].map(row);
    const nothing = { message: `nothing to move: ${SOURCE} and ${SOURCE} are the same seat` };

    const preview = service.run({ source: SOURCE, destination: SOURCE, reason: "x", actor: "a", dryRun: true });
    const applied = service.run({ source: SOURCE, destination: SOURCE, reason: "x", actor: "a", moveId: "m-self" });

    expect(preview).toMatchObject({ ok: true, dryRun: true, members: [], omitted: [], nothingToMove: nothing });
    expect(applied).toMatchObject({ ok: true, dryRun: false, moveId: "m-self", retry: false, outcomes: [], drift: [], notIncluded: [], omitted: [], nothingToMove: nothing });
    expect(counts()).toEqual(before);
    expect([pending, working].map(row)).toEqual(rowsBefore);
  });

  it("a move of a seat to itself keeps the apply checks: another move's id is refused as reused, and a plan made for other seats as mismatched", async () => {
    await create();
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members };
    apply("move-real");

    expect(service.run({ source: SOURCE, destination: SOURCE, reason: "x", actor: "a", moveId: "move-real" }))
      .toMatchObject({ ok: false, code: "move_id_reused" });
    expect(service.run({ source: SOURCE, destination: SOURCE, reason: "x", actor: "a", moveId: "move-self-plan", plan, strict: true }))
      .toMatchObject({ ok: false, code: "plan_seats_mismatch" });
  });

  it("refuses an unknown seat, an apply without a move id, and a malformed plan before recording it", async () => {
    expect(service.run({ source: SOURCE, destination: "nobody@rig-b", reason: "x", actor: "a", moveId: "m" })).toMatchObject({ ok: false, code: "seat_not_found" });
    expect(service.run({ source: SOURCE, destination: DEST, reason: "x", actor: "a" })).toMatchObject({ ok: false, code: "move_id_required" });
    const nodes = { sourceNodeId: nodeOf.get(SOURCE)!, destinationNodeId: nodeOf.get(DEST)! };
    await create();
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    // A member as the dry run gave it, twice.
    const dup = preview.members[0]!;
    for (const members of [[null], [{}], [{ qitemId: "qitem-x", state: "pending" }], [dup, dup]]) {
      expect(service.run({ source: SOURCE, destination: DEST, reason: "x", actor: "a", moveId: "m-bad", plan: { ...nodes, members: members as never } }))
        .toMatchObject({ ok: false, code: "invalid_plan" });
    }
    expect(count("seat_move_attempts")).toBe(0);
  });

  // The maintainer's review of #4479, case 7.
  it("a plan member that isn't as the dry run gave it is refused whole before anything is recorded; a clean preview, nulls included, applies", async () => {
    const pending = await create();
    const parked = await create(); park(parked, { wakeAfterSeconds: 1800 });
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    const nodes = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId };
    const timed = preview.members.find((m) => m.qitemId === parked)!;
    const plain = preview.members.find((m) => m.qitemId === pending)!;
    expect(plain).toMatchObject({ claimedAt: null, claimGeneration: null, blockedOnDigest: null, wake: null, check: expect.any(String) });
    const without = (field: string) => { const { [field]: _dropped, ...rest } = plain as unknown as Record<string, unknown>; return rest; };
    expect(timed.action).toMatchObject({ kind: "move", wake: "rearm_one_shot", deadline: expect.any(String) });
    const deadline = (timed.action as { deadline: string }).deadline;
    const broken: Array<[string, unknown]> = [
      // The maintainer's case: a member without claimedAt; and each other fact, and the check itself.
      ...["claimedAt", "destinationSession", "claimGeneration", "blockedOnDigest", "wake", "action", "check"].map((field) => [`no ${field}`, without(field)] as [string, unknown]),
      ["another member's check", { ...plain, check: timed.check }],
      // Pairs no dry run gives (QA1 and Astra on 3ff2cdcf).
      ["a skip with a timer deadline", { ...timed, action: { kind: "skip", reason: "held", deadline } }],
      ["a used one-shot whose delivery failed", { ...timed, wake: { ...timed.wake, phase: "fired", deliveryStatus: "failed" }, action: { kind: "move", wake: "one_shot_used" } }],
      ["a used one-shot with no delivery status", { ...timed, wake: { ...timed.wake, phase: "fired" }, action: { kind: "move", wake: "one_shot_used" } }],
      ["a skip with no wake", { ...timed, wake: null, action: { kind: "skip", reason: "attached watchdog job wakes this row" } }],
      // Earlier rounds' shapes.
      ["a re-arm with no wake", { ...timed, wake: null }],
      ["a re-arm from a blocker wake", { ...timed, wake: { ...timed.wake, kind: "blocker" } }],
      ["a re-arm with no deadline", { ...timed, action: { kind: "move", wake: "rearm_one_shot" } }],
      ["a deadline that isn't a time", { ...timed, action: { ...timed.action, deadline: "tomorrow" } }],
      ["an unknown wake phase", { ...timed, wake: { ...timed.wake, phase: "sleeping" } }],
      ["a pending row with a wake", { ...plain, wake: timed.wake }],
      // Values a dry run could give, edited by hand.
      ["another deadline", { ...timed, action: { ...timed.action, deadline: new Date(Date.parse(deadline) + 86_400_000).toISOString() } }],
      ["a claim time", { ...plain, claimedAt: new Date().toISOString() }],
      ["another destination", { ...plain, destinationSession: DEST }],
    ];
    for (const [name, member] of broken) {
      // With the other row's member as the dry run gave it, so only the edited member can refuse the plan.
      const other = (member as { qitemId: string }).qitemId === pending ? timed : plain;
      expect({ name, result: apply("move-broken", { plan: { ...nodes, members: [other, member] as never } }) })
        .toMatchObject({ name, result: { ok: false, code: "invalid_plan" } });
    }
    // A caller who computes the check again for a member no dry run gives: the type check still refuses it.
    const recheck = (m: Record<string, unknown>) => {
      const { qitemId, state, destinationSession, claimedAt, claimGeneration, blockedOnDigest, wake, action } = m;
      return { ...m, check: createHash("sha256").update(canonicalJson({ qitemId, state, destinationSession, claimedAt, claimGeneration,
        blockedOnDigest, wake, action })).digest("hex").slice(0, 32) };
    };
    for (const [name, member] of [["no action", { ...plain, action: null }], ["an action that isn't an object", { ...plain, action: "move" }],
      ["an unknown state", { ...plain, state: "parked" }], ["a wake that isn't an object", { ...timed, wake: "timer" }],
      ["a move action with no wake", { ...timed, action: { kind: "move" } }]] as Array<[string, Record<string, unknown>]>) {
      const forged = recheck(member);
      const other = forged.qitemId === pending ? timed : plain;
      expect({ name, result: apply("move-forged", { plan: { ...nodes, members: [other, forged] as never } }) })
        .toMatchObject({ name, result: { ok: false, code: "invalid_plan" } });
    }
    expect(count("seat_move_attempts")).toBe(0);
    expect([pending, parked].map((id) => row(id).destination_session)).toEqual([SOURCE, SOURCE]);
    // A field the move doesn't read, and the preview's blocker text, aren't part of the check.
    const annotated = preview.members.map((m) => ({ ...m, note: "checked by hand", blockedOn: "external:elsewhere" }));

    const whole = apply("move-whole", { plan: { ...nodes, members: annotated as never } });

    if (!whole.ok || whole.dryRun) throw new Error("move refused");
    expect(whole.outcomes.map((o) => o.outcome)).toEqual(["moved", "moved"]);
    expect(seatMoveMemberChange(timed, { ...timed, wake: { ...timed.wake!, kind: "blocker" } })).toBe("wake changed");
    // The completed move's retry, with its plan bound to other seats, isn't read as the recorded move.
    expect(apply("move-whole", { plan: { sourceNodeId: nodes.destinationNodeId, destinationNodeId: nodes.sourceNodeId, members: annotated as never } }))
      .toMatchObject({ ok: false, code: "plan_seats_mismatch" });
  });
});

describe("#4420 upgrade from the public draft: a database that ran its migration 210 gets the notice column", () => {
  // Migration 210 as the draft (31d2e1a8) shipped it. The migrator keys on the name, so this text must stay the file's.
  const DRAFT_210_SQL = `
    CREATE TABLE IF NOT EXISTS seat_move_attempts (
      move_id TEXT PRIMARY KEY,
      source_node_id TEXT NOT NULL,
      destination_node_id TEXT NOT NULL,
      request_json TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      actor_session TEXT NOT NULL,
      accepted_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS seat_move_outcomes (
      move_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('moved', 'skipped')),
      detail_json TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (move_id, member_id)
    );
  `;

  it("migrates with no drift, and a move of claimed work then records its notice", async () => {
    const db = new Database(":memory:");
    const draft = ALL_MIGRATIONS.filter((m) => m.name < "211").map((m) => m.name === "210_seat_move_attempts.sql" ? { ...m, sql: DRAFT_210_SQL } : m);
    migrate(db, draft);
    const drifts: unknown[] = [];

    migrate(db, ALL_MIGRATIONS, (drift) => drifts.push(drift));

    expect(drifts).toEqual([]);
    const rigs = new RigRepository(db);
    const sessions = new SessionRegistry(db);
    const nodeOf = new Map<string, string>();
    for (const [rigName, logicalId, session] of [["rig-a", "dev.impl", SOURCE], ["rig-b", "ops.lead", DEST]] as const) {
      const rig = rigs.findRigsByName(rigName)[0] ?? rigs.createRig(rigName);
      const node = rigs.addNode(rig.id, logicalId, { runtime: "codex" });
      sessions.updateStatus(sessions.registerSession(node.id, session).id, "running");
      nodeOf.set(session, node.id);
    }
    const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true,
      resolveOccupantGeneration: (session) => sessions.currentOccupantGenerationForSession(session) });
    queue.attachOutbox(new OutboxHandler(db));
    const service = new SeatMoveWorkService({ db, queueRepo: queue, resolveSeat: (ref) =>
      ({ ok: true, seat: { nodeId: nodeOf.get(ref)!, rigName: ref.split("@")[1]!, logicalId: ref.split("@")[0]!, canonicalSessionName: ref } }) });
    const working = (await queue.create({ sourceSession: SENDER, destinationSession: SOURCE, body: "work", nudge: false } as never)).qitemId;
    queue.claim({ qitemId: working, destinationSession: SOURCE });

    const result = service.run({ source: SOURCE, destination: DEST, reason: "upgrade", actor: "operator@rig-a", moveId: "move-upgraded" });

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes).toEqual([expect.objectContaining({ qitemId: working, outcome: "moved" })]);
    expect(queue.getById(result.notice!.qitemId)).toMatchObject({ state: "pending", destinationSession: DEST });
    db.close();
  });

  // The maintainer's review of #4479, case 8: a move recorded before reasons were kept as digests.
  it("migration 213 removes a recorded reason from earlier moves' requests; a retry still reads each, one with a plan the public draft recorded", async () => {
    const db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS.filter((m) => m.name !== seatMoveRequestReasonSchema.name));
    const rigs = new RigRepository(db);
    const sessions = new SessionRegistry(db);
    const nodeOf = new Map<string, string>();
    for (const [rigName, logicalId, session] of [["rig-a", "dev.impl", SOURCE], ["rig-b", "ops.lead", DEST]] as const) {
      const rig = rigs.findRigsByName(rigName)[0] ?? rigs.createRig(rigName);
      const node = rigs.addNode(rig.id, logicalId, { runtime: "codex" });
      sessions.updateStatus(sessions.registerSession(node.id, session).id, "running");
      nodeOf.set(session, node.id);
    }
    const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const service = new SeatMoveWorkService({ db, queueRepo: queue, resolveSeat: (ref) =>
      ({ ok: true, seat: { nodeId: nodeOf.get(ref)!, rigName: ref.split("@")[1]!, logicalId: ref.split("@")[0]!, canonicalSessionName: ref } }) });
    const moved = (await queue.create({ sourceSession: SENDER, destinationSession: SOURCE, body: "work", nudge: false } as never)).qitemId;
    const reason = "customer Acme asked for the hand-off";
    service.run({ source: SOURCE, destination: DEST, reason, actor: "operator@rig-a", moveId: "move-earlier" });
    // The request as the earlier version recorded it: the reason and the plan as written, no digests.
    const rest = { sourceNodeId: nodeOf.get(SOURCE)!, destinationNodeId: nodeOf.get(DEST)!, strict: false, plan: null };
    db.prepare("UPDATE seat_move_attempts SET request_json = ? WHERE move_id = 'move-earlier'").run(canonicalJson({ ...rest, reason }));
    // A move with a plan, recorded as the public draft (60053da5) recorded it: the plan's members as written without their
    // blocker text, no checks, and a manifest without the seats' views and names.
    const planned = (await queue.create({ sourceSession: SENDER, destinationSession: SOURCE, body: "work", nudge: false } as never)).qitemId;
    const preview = service.run({ source: SOURCE, destination: DEST, reason, actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    const draftMembers = preview.members.map(({ check: _check, blockedOn: _blockedOn, ...m }) => m);
    const draftPlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: draftMembers as never };
    expect(service.run({ source: SOURCE, destination: DEST, reason, actor: "operator@rig-a", moveId: "move-draft-plan",
      plan: { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members } })).toMatchObject({ ok: true });
    const draftRest = { sourceNodeId: nodeOf.get(SOURCE)!, destinationNodeId: nodeOf.get(DEST)!, strict: false, plan: draftMembers };
    const manifest = JSON.parse((db.prepare("SELECT manifest_json FROM seat_move_attempts WHERE move_id = 'move-draft-plan'").get() as { manifest_json: string }).manifest_json);
    for (const key of ["source", "destination", "sourceRef", "destinationRef"]) delete manifest[key];
    db.prepare("UPDATE seat_move_attempts SET request_json = ?, manifest_json = ? WHERE move_id = 'move-draft-plan'")
      .run(canonicalJson({ ...draftRest, reason }), JSON.stringify(manifest));
    const drifts: unknown[] = [];

    migrate(db, ALL_MIGRATIONS, (drift) => drifts.push(drift));

    expect(drifts).toEqual([]);
    const request = (id: string) => (db.prepare("SELECT request_json FROM seat_move_attempts WHERE move_id = ?").get(id) as { request_json: string }).request_json;
    expect(request("move-earlier") + request("move-draft-plan")).not.toContain("Acme");
    expect(JSON.parse(request("move-earlier"))).toEqual(rest);
    expect(JSON.parse(request("move-draft-plan"))).toEqual(draftRest);
    const retry = service.run({ source: SOURCE, destination: DEST, reason, actor: "operator@rig-a", moveId: "move-earlier" });
    expect(retry).toMatchObject({ ok: true, retry: true, outcomes: [expect.objectContaining({ qitemId: moved, alreadyRecorded: true })] });
    const draftRetry = service.run({ source: SOURCE, destination: DEST, reason, actor: "operator@rig-a", moveId: "move-draft-plan", plan: draftPlan });
    expect(draftRetry).toMatchObject({ ok: true, retry: true, outcomes: [expect.objectContaining({ qitemId: planned, alreadyRecorded: true })] });
    db.close();
  });

  // The maintainer's round 3, case 4: the public draft kept a plan member's other fields (a note, say) in the request and
  // the manifest. After migration 213, the same retry with the same plan file is the same request, and it moves the row.
  it("a plan the public draft recorded with an annotation: the same retry is the same request and moves the accepted row", async () => {
    const db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS.filter((m) => m.name !== seatMoveRequestReasonSchema.name));
    const rigs = new RigRepository(db);
    const sessions = new SessionRegistry(db);
    const nodeOf = new Map<string, string>();
    for (const [rigName, logicalId, session] of [["rig-a", "dev.impl", SOURCE], ["rig-b", "ops.lead", DEST]] as const) {
      const rig = rigs.findRigsByName(rigName)[0] ?? rigs.createRig(rigName);
      const node = rigs.addNode(rig.id, logicalId, { runtime: "codex" });
      sessions.updateStatus(sessions.registerSession(node.id, session).id, "running");
      nodeOf.set(session, node.id);
    }
    const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const service = new SeatMoveWorkService({ db, queueRepo: queue, resolveSeat: (ref) =>
      ({ ok: true, seat: { nodeId: nodeOf.get(ref)!, rigName: ref.split("@")[1]!, logicalId: ref.split("@")[0]!, canonicalSessionName: ref } }) });
    const planned = (await queue.create({ sourceSession: SENDER, destinationSession: SOURCE, body: "work", nudge: false } as never)).qitemId;
    const reason = "role moved";
    const preview = service.run({ source: SOURCE, destination: DEST, reason, actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    // The plan file a person annotated, and the request and manifest the draft recorded from it: accepted, not yet moved.
    const annotated = preview.members.map(({ check: _check, blockedOn: _blockedOn, ...m }) => ({ ...m, note: "reviewed" }));
    const sourceNodeId = nodeOf.get(SOURCE)!;
    const destinationNodeId = nodeOf.get(DEST)!;
    db.prepare(`INSERT INTO seat_move_attempts (move_id, source_node_id, destination_node_id, request_json, manifest_json, actor_session, accepted_at)
      VALUES ('move-annotated', ?, ?, ?, ?, 'operator@rig-a', ?)`).run(sourceNodeId, destinationNodeId,
      canonicalJson({ sourceNodeId, destinationNodeId, strict: false, plan: annotated, reason }),
      JSON.stringify({ members: annotated, drift: [], notIncluded: [], omitted: [] }), new Date().toISOString());

    migrate(db, ALL_MIGRATIONS);

    const plan = { sourceNodeId, destinationNodeId, members: annotated as never };
    expect(service.run({ source: SOURCE, destination: DEST, reason, actor: "operator@rig-a", moveId: "move-annotated", plan }))
      .toMatchObject({ ok: true, retry: true, outcomes: [expect.objectContaining({ qitemId: planned, outcome: "moved" })] });
    expect(queue.getById(planned)?.destinationSession).toBe(DEST);
    // Another plan is still another request.
    expect(service.run({ source: SOURCE, destination: DEST, reason, actor: "operator@rig-a", moveId: "move-annotated", plan: { ...plan, members: [] } }))
      .toMatchObject({ ok: false, code: "move_id_reused" });
    db.close();
  });
});

describe("#4420 POST /api/seat/move-work: seats resolve through the seat inventory", () => {
  let db: Database.Database;
  let app: Hono;
  beforeEach(() => {
    db = createFullTestDb();
    const rigs = new RigRepository(db);
    const registry = new SessionRegistry(db);
    for (const [rigName, logicalId, session] of [["rig-a", "dev.impl", SOURCE], ["rig-b", "ops.lead", DEST]] as const) {
      const rig = rigs.findRigsByName(rigName)[0] ?? rigs.createRig(rigName);
      const node = rigs.addNode(rig.id, logicalId, { runtime: "codex" });
      registry.updateStatus(registry.registerSession(node.id, session).id, "stopped");
    }
    rigs.addNode(rigs.findRigsByName("rig-b")[0]!.id, "ops.unstarted", { runtime: "codex" });
    const bus = new EventBus(db);
    const queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
    app = new Hono();
    app.use("*", async (c, next) => {
      const set = c.set.bind(c) as (key: string, value: unknown) => void;
      set("rigRepo", rigs); set("sessionRegistry", registry); set("eventBus", bus); set("queueRepo", queueRepo);
      set("tmuxAdapter", mockTmuxAdapter());
      await next();
    });
    app.route("/api/seat", seatRoutes);
  });
  afterEach(() => db.close());
  const post = (body: Record<string, unknown>) => app.request("/api/seat/move-work", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operator: "operator@rig-a", ...body }),
  });

  it("previews a move to a stopped seat in another rig, reports nothing to move for the same seat, and refuses an unknown seat and a missing move id", async () => {
    const preview = await post({ source: SOURCE, destination: DEST, dryRun: true });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ ok: true, dryRun: true, source: { session: SOURCE }, destination: { session: DEST }, members: [] });
    const unknown = await post({ source: SOURCE, destination: "nobody@rig-b", dryRun: true });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ ok: false, code: "seat_not_found" });
    const same = await post({ source: SOURCE, destination: SOURCE, dryRun: true });
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({ ok: true, dryRun: true, members: [], nothingToMove: { message: `nothing to move: ${SOURCE} and ${SOURCE} are the same seat` } });
    expect(await (await post({ source: SOURCE, destination: DEST })).json()).toMatchObject({ ok: false, code: "move_id_required" });
    const unstarted = await post({ source: SOURCE, destination: "ops.unstarted@rig-b", dryRun: true });
    expect(unstarted.status).toBe(200);
    expect(await unstarted.json()).toMatchObject({ ok: true, destination: { session: "ops-unstarted@rig-b" } });
  });
});

// CodeRabbit on #4479: each side of a move is the selected seat's own work. Through the real route, seat inventory and
// session registry, with the queue expanding addresses as the daemon wires it.
describe("#4420 POST /api/seat/move-work: each side's queue addresses belong to the selected seat", () => {
  let db: Database.Database;
  let app: Hono;
  let rigs: RigRepository;
  let registry: SessionRegistry;
  let queueRepo: QueueRepository;
  let jobs: WatchdogJobsRepository;
  // A session name without '@' is an adopted (claimed) seat's raw tmux name.
  const seat = (rigName: string, logicalId: string, session?: string, status = "running") => {
    const rig = rigs.findRigsByName(rigName)[0] ?? rigs.createRig(rigName);
    const node = rigs.addNode(rig.id, logicalId, { runtime: "codex" });
    if (session) {
      const registered = session.includes("@") ? registry.registerSession(node.id, session) : registry.registerClaimedSession(node.id, session, "adopt");
      registry.updateStatus(registered.id, status);
      registry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: session, tmuxPane: "%1" });
    }
    return node.id;
  };
  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    rigs = new RigRepository(db);
    registry = new SessionRegistry(db);
    const bus = new EventBus(db);
    queueRepo = new QueueRepository(db, bus, { validateRig: () => true, resolveSessionAddresses: (name) => registry.sessionAddresses(name),
      resolveOccupantGeneration: (session) => registry.currentOccupantGenerationForSession(session) });
    jobs = new WatchdogJobsRepository(db);
    queueRepo.attachWatchdogJobsRepository(jobs);
    queueRepo.attachOutbox(new OutboxHandler(db));
    app = new Hono();
    app.use("*", async (c, next) => {
      const set = c.set.bind(c) as (key: string, value: unknown) => void;
      set("rigRepo", rigs); set("sessionRegistry", registry); set("eventBus", bus); set("queueRepo", queueRepo);
      set("tmuxAdapter", mockTmuxAdapter());
      await next();
    });
    app.route("/api/seat", seatRoutes);
  });
  afterEach(() => db.close());
  const post = (body: Record<string, unknown>) => app.request("/api/seat/move-work", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operator: "operator@team", ...body }),
  });
  const work = async (destination: string) =>
    (await queueRepo.create({ sourceSession: "lead@team", destinationSession: destination, body: "work", nudge: false } as never)).qitemId;

  it("an unstarted seat whose derived address a live seat holds is refused on both sides; the live seat's work stays", async () => {
    seat("team", "p.a-b", "p-a-b@team");
    seat("team", "p-a.b");
    seat("rig-b", "ops.lead", "ops-lead@rig-b");
    const live = await work("p-a-b@team");
    for (const body of [{ source: "p-a.b", destination: "ops-lead@rig-b", dryRun: true }, { source: "p-a.b", destination: "ops-lead@rig-b", moveId: "move-p1-source" },
      { source: "ops-lead@rig-b", destination: "p-a.b", moveId: "move-p1-destination" }]) {
      const res = await post(body);
      expect({ status: res.status, body: await res.json() }).toMatchObject({ status: 409, body: { ok: false, code: "seat_address_conflict" } });
    }
    // The running seat holds the address, as the registry decides: its own move lists its row.
    const own = (await (await post({ source: "p.a-b", destination: "ops-lead@rig-b", dryRun: true })).json()) as { ok: boolean; members: Array<{ qitemId: string }> };
    expect(own).toMatchObject({ ok: true });
    expect(own.members.map((m) => m.qitemId)).toEqual([live]);
    expect(queueRepo.getById(live)).toMatchObject({ destinationSession: "p-a-b@team", state: "pending" });
    // An unstarted seat with its own derived address is still a destination.
    seat("team", "q.c");
    expect(await (await post({ source: "ops-lead@rig-b", destination: "q.c", dryRun: true })).json()).toMatchObject({ ok: true, destination: { session: "q-c@team" } });
  });

  it("an address that another seat saved earlier is refused: its older rows stay with that seat", async () => {
    // `old.seat` ran as q-c@team before it was registered under a new name; `q.c` hasn't started and derives q-c@team.
    const earlier = seat("team", "old.seat", "q-c@team", "exited");
    registry.updateStatus(registry.registerSession(earlier, "old-seat@team").id, "running");
    seat("team", "q.c");
    seat("rig-b", "ops.lead", "ops-lead@rig-b");
    const older = await work("q-c@team");
    for (const body of [{ source: "q.c@team", destination: "ops-lead@rig-b", dryRun: true }, { source: "ops-lead@rig-b", destination: "q.c@team", dryRun: true }]) {
      const res = await post(body);
      expect({ status: res.status, body: await res.json() }).toMatchObject({ status: 409, body: { ok: false, code: "seat_address_conflict" } });
    }
    expect(queueRepo.getById(older)?.destinationSession).toBe("q-c@team");
  });

  it("a seat of an archived rig generation keeps its rows: a new rig's seat with the same derived address is refused", async () => {
    const old = seat("team", "p.a-b", "p-a-b@team", "exited");
    const older = await work("p-a-b@team");
    rigs.archiveRig(rigs.getNode(old)!.rigId);
    rigs.addNode(rigs.createRig("team").id, "p-a.b", { runtime: "codex" });
    seat("rig-b", "ops.lead", "ops-lead@rig-b");
    for (const body of [{ source: "p-a.b@team", destination: "ops-lead@rig-b", dryRun: true }, { source: "ops-lead@rig-b", destination: "p-a.b@team", dryRun: true }]) {
      const res = await post(body);
      expect({ status: res.status, body: await res.json() }).toMatchObject({ status: 409, body: { ok: false, code: "seat_address_conflict" } });
    }
    expect(queueRepo.getById(older)?.destinationSession).toBe("p-a-b@team");
  });

  // The maintainer's round 3, case 1 (L9): an archived seat that saved only its physical name derives the same address as a
  // later seat. Rows at that address are taken only by a claim that names the later seat; the rest are left out, with
  // the reason, in the preview and the apply alike.
  describe("an archived or earlier seat that derives the same address", () => {
    type Moved = { ok: boolean; members?: Array<{ qitemId: string }>; omitted: Array<{ qitemId: string; reason: string }>; outcomes?: Array<{ qitemId: string; outcome: string }> };
    const tenure = (nodeId: string, generation: string) => db.prepare(
      `INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind)
       VALUES (?, ?, (SELECT COALESCE(MAX(generation_ordinal), 0) + 1 FROM occupant_tenures WHERE node_id = ?), ?, 'boot')`).run(`t-${generation}`, nodeId, nodeId, generation);
    const claimedBy = (qitemId: string, generation: string) => db.prepare(
      "UPDATE queue_items SET state = 'in-progress', claimed_at = '2026-12-07T00:00:00.000Z', claimed_by_generation_uuid = ? WHERE qitem_id = ?").run(generation, qitemId);
    // `earlier`: the archived node, with its logical id and saved physical name (none: it never started).
    const later = async (earlier: { logicalId: string; physical?: string }, laterSession = "p-a-b@team") => {
      const oldRig = rigs.createRig("team");
      const old = rigs.addNode(oldRig.id, earlier.logicalId, { runtime: "codex" });
      if (earlier.physical) registry.updateStatus(registry.registerClaimedSession(old.id, earlier.physical, "adopt").id, "exited");
      const oldRow = await work("p-a-b@team");
      rigs.archiveRig(oldRig.id);
      const node = rigs.addNode(rigs.createRig("team").id, "p-a.b", { runtime: "codex" });
      const registered = laterSession.includes("@") ? registry.registerSession(node.id, laterSession) : registry.registerClaimedSession(node.id, laterSession, "adopt");
      registry.updateStatus(registered.id, "running");
      seat("rig-b", "ops.lead", "ops-lead@rig-b");
      return { old: old.id, node: node.id, oldRow };
    };
    const both = async (moveId: string) => {
      const preview = (await (await post({ source: "p-a.b@team", destination: "ops-lead@rig-b", dryRun: true })).json()) as Moved;
      const applied = (await (await post({ source: "p-a.b@team", destination: "ops-lead@rig-b", moveId })).json()) as Moved;
      return { preview, applied };
    };

    it("N1: the archived adopted seat's row at the shared address is left out with the reason, in preview and apply alike", async () => {
      const { oldRow } = await later({ logicalId: "p.a-b", physical: "local-pab" });
      const { preview, applied } = await both("move-l9");
      for (const out of [preview, applied]) {
        expect(out.ok).toBe(true);
        expect(out.omitted).toEqual([expect.objectContaining({ qitemId: oldRow, reason: expect.stringContaining("p.a-b@team (archived rig) also derives") })]);
      }
      expect(preview.members).toEqual([]);
      expect(applied.outcomes).toEqual([]);
      expect(queueRepo.getById(oldRow)).toMatchObject({ destinationSession: "p-a-b@team", state: "pending" });
    });

    // QA1 at e27413fb: a move accepted under the earlier selection (by address alone), unfinished; its retry must not take
    // the archived seat's row: the member writer holds the same gate, read at write time.
    it.each([false, true])("N6: a retry of an unfinished move accepted before the gate keeps the archived seat's row (strict %s)", async (strict) => {
      const { oldRow } = await later({ logicalId: "p.a-b", physical: "local-pab" });
      const move = { source: "p-a.b@team", destination: "ops-lead@rig-b", moveId: `move-accepted-before-${strict}`, strict };
      // The earlier head: planned and written by address alone.
      const plan = queueRepo.planSeatMove.bind(queueRepo);
      const write = queueRepo.moveSeatWorkMembers.bind(queueRepo);
      const planner = vi.spyOn(queueRepo, "planSeatMove").mockImplementation((session, addresses) => plan(session, addresses));
      const writer = vi.spyOn(queueRepo, "moveSeatWorkMembers").mockImplementation((input) => write({ ...input, shared: undefined }));
      const before = (await (await post({ source: move.source, destination: move.destination, dryRun: true })).json()) as {
        source: { nodeId: string }; destination: { nodeId: string }; members: Array<{ qitemId: string }> };
      expect(before.members.map((m) => m.qitemId)).toEqual([oldRow]);
      const request = { ...move, ...(strict ? { plan: { sourceNodeId: before.source.nodeId, destinationNodeId: before.destination.nodeId, members: before.members } } : {}) };
      db.exec(`CREATE TRIGGER interrupt_accepted BEFORE UPDATE OF destination_session ON queue_items BEGIN SELECT RAISE(ABORT, 'interrupted after accept'); END`);
      try {
        expect((await post(request)).status).toBe(500);
        expect(db.prepare("SELECT 1 FROM seat_move_attempts WHERE move_id = ?").get(move.moveId)).toBeDefined();
      } finally {
        planner.mockRestore();
        writer.mockRestore();
        db.exec("DROP TRIGGER interrupt_accepted");
      }

      const retried = (await (await post(request)).json()) as Moved & { code?: string; drift?: Array<{ qitemId: string; change: string }> };

      if (strict) {
        expect(retried).toMatchObject({ ok: false, code: "plan_changed", drift: [{ qitemId: oldRow, change: expect.stringContaining("p.a-b@team (archived rig) also derives") }] });
      } else {
        expect(retried.outcomes).toEqual([expect.objectContaining({ qitemId: oldRow, outcome: "skipped", reason: expect.stringContaining("p.a-b@team (archived rig) also derives") })]);
      }
      expect(queueRepo.getById(oldRow)).toMatchObject({ destinationSession: "p-a-b@team", state: "pending" });
    });

    // Neon at e27413fb: the collision can come through a physical name too. An active seat that runs under the physical
    // name p-a-b@team (which the archived seat derives) doesn't take the archived seat's row there.
    it("N7: a source whose physical name an archived seat derives leaves that seat's row out, in preview and apply alike", async () => {
      const oldRig = rigs.createRig("team");
      const old = rigs.addNode(oldRig.id, "p.a-b", { runtime: "codex" });
      registry.updateStatus(registry.registerClaimedSession(old.id, "local-pab", "adopt").id, "exited");
      const oldRow = await work("p-a-b@team");
      rigs.archiveRig(oldRig.id);
      const worker = rigs.addNode(rigs.createRig("other").id, "worker", { runtime: "codex" });
      registry.updateStatus(registry.registerClaimedSession(worker.id, "p-a-b@team", "adopt").id, "running");
      registry.updateBinding(worker.id, { attachmentType: "tmux", tmuxSession: "p-a-b@team", tmuxPane: "%1" });
      seat("rig-b", "ops.lead", "ops-lead@rig-b");
      const own = await work("worker@other");
      const preview = (await (await post({ source: "worker@other", destination: "ops-lead@rig-b", dryRun: true })).json()) as Moved;
      const applied = (await (await post({ source: "worker@other", destination: "ops-lead@rig-b", moveId: "move-physical-collision" })).json()) as Moved;
      expect(preview.ok).toBe(true);
      expect(preview.members!.map((m) => m.qitemId)).toEqual([own]);
      for (const out of [preview, applied]) {
        expect(out.omitted).toEqual([expect.objectContaining({ qitemId: oldRow, reason: expect.stringContaining("p.a-b@team (archived rig) also derives") })]);
      }
      expect(applied.outcomes).toEqual([expect.objectContaining({ qitemId: own, outcome: "moved" })]);
      expect(queueRepo.getById(oldRow)).toMatchObject({ destinationSession: "p-a-b@team", state: "pending" });
    });

    it("N2: a row claimed by the later seat's own generation moves; one claimed by the archived seat's is left out", async () => {
      const { old, node, oldRow } = await later({ logicalId: "p.a-b", physical: "local-pab" });
      tenure(old, "gen-old"); tenure(node, "gen-new");
      claimedBy(oldRow, "gen-old");
      const mine = await work("p-a-b@team");
      claimedBy(mine, "gen-new");
      const { preview, applied } = await both("move-l9-claims");
      expect(preview.members!.map((m) => m.qitemId)).toEqual([mine]);
      expect(preview.omitted.map((o) => o.qitemId)).toEqual([oldRow]);
      expect(applied.outcomes).toEqual([expect.objectContaining({ qitemId: mine, outcome: "moved" })]);
      expect(applied.omitted.map((o) => o.qitemId)).toEqual([oldRow]);
      expect(queueRepo.getById(mine)?.destinationSession).toBe("ops-lead@rig-b");
      expect(queueRepo.getById(oldRow)?.destinationSession).toBe("p-a-b@team");
    });

    it("N3: a later seat adopted under its own physical name: rows there move; rows at the shared address are left out", async () => {
      const { oldRow } = await later({ logicalId: "p.a-b", physical: "local-pab" }, "new-pab");
      const own = await work("new-pab");
      const { preview, applied } = await both("move-l9-adopted");
      expect(preview.members!.map((m) => m.qitemId)).toEqual([own]);
      expect(preview.omitted.map((o) => o.qitemId)).toEqual([oldRow]);
      expect(applied.outcomes).toEqual([expect.objectContaining({ qitemId: own, outcome: "moved" })]);
      expect(queueRepo.getById(oldRow)?.destinationSession).toBe("p-a-b@team");
    });

    it("N4: the seat's own archived generation (same rig name and logical id) is its own history: its row moves", async () => {
      const { oldRow } = await later({ logicalId: "p-a.b", physical: "local-pab" });
      const { preview, applied } = await both("move-own-history");
      expect(preview.members!.map((m) => m.qitemId)).toEqual([oldRow]);
      expect(preview.omitted).toEqual([]);
      expect(applied.outcomes).toEqual([expect.objectContaining({ qitemId: oldRow, outcome: "moved" })]);
    });

    it("N5: an archived seat that never started still counts: its row at the shared address is left out", async () => {
      const { oldRow } = await later({ logicalId: "p.a-b" });
      const { preview, applied } = await both("move-l9-unstarted");
      expect(preview.omitted.map((o) => o.qitemId)).toEqual([oldRow]);
      expect(applied.omitted.map((o) => o.qitemId)).toEqual([oldRow]);
      expect(queueRepo.getById(oldRow)?.destinationSession).toBe("p-a-b@team");
    });
  });

  it("a running successor of a stopped seat is a destination, with an owed timer: the predecessor is the seat's own history", async () => {
    // The stopped predecessor's rig generation is still active; the successor runs adopted under its own physical name.
    seat("rig-b", "ops.lead", "ops-lead@rig-b", "exited");
    const successor = rigs.addNode(rigs.createRig("rig-b").id, "ops.lead", { runtime: "codex" });
    registry.updateStatus(registry.registerClaimedSession(successor.id, "ops-lead-adopted", "adopt").id, "running");
    registry.updateBinding(successor.id, { attachmentType: "tmux", tmuxSession: "ops-lead-adopted", tmuxPane: "%1" });
    seat("rig-a", "dev.impl", "dev-impl@rig-a");
    const parked = await work("dev-impl@rig-a");
    queueRepo.update({ qitemId: parked, actorSession: "dev-impl@rig-a", state: "blocked", blockedOn: "external:ci",
      transitionNote: "continuation: check CI", wakeAfterSeconds: 1800 } as never);
    const res = await post({ source: "dev-impl@rig-a", destination: "ops-lead-adopted", moveId: "move-successor" });
    expect({ status: res.status, body: await res.json() }).toMatchObject({ status: 200, body: { ok: true, destination: { session: "ops-lead@rig-b" } } });
    expect(queueRepo.getById(parked)?.destinationSession).toBe("ops-lead@rig-b");
  });

  it("an adopted seat keeps its derived address against a seat that hasn't started: all its rows move, and the other is refused", async () => {
    seat("rig-a", "team.captain", "local-captain");
    // A seat that hasn't started, whose derived address is the running adopted seat's.
    seat("rig-a", "team-captain");
    seat("rig-b", "ops.lead", "ops-lead@rig-b");
    const raw = await work("local-captain");
    const logical = await work("team-captain@rig-a");
    // The seat that hasn't started can't take that work (it has no session of its own).
    expect(await (await post({ source: "team-captain@rig-a", destination: "ops-lead@rig-b", dryRun: true })).json()).toMatchObject({ ok: false });
    const res = await post({ source: "team.captain@rig-a", destination: "ops-lead@rig-b", moveId: "move-adopted-shared" });
    expect({ status: res.status, body: await res.json() }).toMatchObject({ status: 200, body: { ok: true } });
    expect([queueRepo.getById(raw)?.destinationSession, queueRepo.getById(logical)?.destinationSession]).toEqual(["ops-lead@rig-b", "ops-lead@rig-b"]);
  });

  it("a seat bound to a physical name with no session saved yet holds it: a seat that derives that name is refused", async () => {
    // `bound.seat` is bound to q-c@team and has registered no session; `q.c` hasn't started and derives q-c@team.
    const bound = seat("team", "bound.seat");
    registry.updateBinding(bound, { attachmentType: "tmux", tmuxSession: "q-c@team", tmuxPane: "%1" });
    seat("team", "q.c");
    seat("rig-b", "ops.lead", "ops-lead@rig-b");
    const res = await post({ source: "q.c@team", destination: "ops-lead@rig-b", dryRun: true });
    expect({ status: res.status, body: await res.json() }).toMatchObject({ status: 409, body: { ok: false, code: "seat_address_conflict" } });
  });

  it("an adopted seat whose physical name another seat used earlier is refused: that seat's row stays", async () => {
    // `old.seat` once ran as local-pab; `p.a-b` now runs adopted under that name.
    const earlier = seat("rig-a", "old.seat", "local-pab", "exited");
    registry.updateStatus(registry.registerSession(earlier, "old-seat@rig-a").id, "running");
    seat("rig-a", "p.a-b", "local-pab");
    seat("rig-b", "ops.lead", "ops-lead@rig-b");
    const older = await work("local-pab");
    const res = await post({ source: "p.a-b@rig-a", destination: "ops-lead@rig-b", dryRun: true });
    expect({ status: res.status, body: await res.json() }).toMatchObject({ status: 409, body: { ok: false, code: "seat_address_conflict" } });
    expect(queueRepo.getById(older)?.destinationSession).toBe("local-pab");
  });

  it("an adopted seat that has exited: its work addressed to its logical address moves with it", async () => {
    seat("rig-a", "team.captain", "local-captain", "exited");
    seat("rig-b", "ops.lead", "ops-lead@rig-b");
    const raw = await work("local-captain");
    const logical = await work("team-captain@rig-a");
    const preview = (await (await post({ source: "team.captain@rig-a", destination: "ops-lead@rig-b", dryRun: true })).json()) as { members: Array<{ qitemId: string }> };
    expect(preview.members.map((m) => m.qitemId).sort()).toEqual([raw, logical].sort());
    const applied = (await (await post({ source: "team.captain@rig-a", destination: "ops-lead@rig-b", moveId: "move-stopped-adopted" })).json()) as { ok: boolean };
    expect(applied).toMatchObject({ ok: true });
    expect(queueRepo.getById(logical)?.destinationSession).toBe("ops-lead@rig-b");
    expect(queueRepo.getById(raw)?.destinationSession).toBe("ops-lead@rig-b");
  });

  it("an owed one-shot timer moves to an adopted destination under the seat's own logical address", async () => {
    seat("rig-a", "dev.impl", "dev-impl@rig-a");
    seat("rig-b", "team.captain", "local-captain");
    const parked = await work("dev-impl@rig-a");
    queueRepo.update({ qitemId: parked, actorSession: "dev-impl@rig-a", state: "blocked", blockedOn: "external:ci",
      transitionNote: "continuation: check CI", wakeAfterSeconds: 1800 } as never);
    const res = await post({ source: "dev-impl@rig-a", destination: "team.captain@rig-b", moveId: "move-adopted-timer" });
    const out = (await res.json()) as { ok: boolean; destination: { session: string }; outcomes: Array<{ qitemId: string; wake: string; rearmedJobId?: string }> };
    expect({ status: res.status, out }).toMatchObject({ status: 200, out: { ok: true, destination: { session: "team-captain@rig-b" } } });
    const moved = out.outcomes.find((o) => o.qitemId === parked)!;
    expect(moved.wake).toBe("one_shot_rearmed");
    expect(jobs.getById(moved.rearmedJobId!)!.targetSession).toBe("team-captain@rig-b");
    expect(queueRepo.getById(parked)?.destinationSession).toBe("team-captain@rig-b");
  });

  it("refuses a dryRun or strict that isn't true or false, before anything runs", async () => {
    seat("rig-a", "dev.impl", "dev-impl@rig-a");
    seat("rig-b", "ops.lead", "ops-lead@rig-b");
    const row = await work("dev-impl@rig-a");
    for (const body of [{ dryRun: "true", moveId: "move-bad-dryrun" }, { strict: "true", moveId: "move-bad-strict" }]) {
      const res = await post({ source: "dev-impl@rig-a", destination: "ops-lead@rig-b", ...body });
      expect({ status: res.status, body: await res.json() }).toMatchObject({ status: 400, body: { ok: false, code: "invalid_request" } });
    }
    expect(queueRepo.getById(row)?.destinationSession).toBe("dev-impl@rig-a");
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_move_attempts").get()).toEqual({ n: 0 });
  });
});
