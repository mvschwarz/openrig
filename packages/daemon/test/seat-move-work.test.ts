// #4420 `rig seat move-work`, slice 1: a seat's open queue rows move to a differently named seat on this daemon (here
// in another rig). Rows keep their ids, states, claims, blockers, continuations and history; the move is one recorded
// transition. A pending row gets its wake, an in-progress row keeps its claim and the claimant's generation stamp, a
// blocked row keeps its wake (an owed one-shot timer is re-armed for the destination with the same deadline, a
// repeating wait follows the row and survives the source occupant's retirement). A moved in-progress row's reason says
// the work may be under way at the source; no wake goes for it. A dry run writes nothing; an apply commits the accepted
// member list first, so a retry with the same move id never moves new work, and a failure while moving leaves nothing moved.
// Real queue, outbox, watchdog and session repositories and the real occupant invalidator, on the full schema.
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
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
import { retuneQueueWait } from "../src/domain/queue-wait-backoff.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { DECLARED_RETIRED_REASONS, RIG_DOWN_STOP_REASON } from "../src/domain/declared-watchdogs.js";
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
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members, jobs: preview.jobs };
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
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: "daemon@kernel" });
    const skipped = await create();
    queue.update({ qitemId: skipped, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: x", wakeWatchdogId: job.jobId } as never);
    const peer = await create();
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    expect(preview.members.find((m) => m.qitemId === skipped)?.action.kind).toBe("skip");
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members, jobs: preview.jobs };
    db.exec(`CREATE TRIGGER fail_peer BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id = '${peer}'
      BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    expect(() => apply("move-strict-skip", { plan, strict: true })).toThrow("injected failure");
    db.exec("DROP TRIGGER fail_peer");
    queue.update({ qitemId: skipped, actorSession: SOURCE, state: "done", closureReason: "no-follow-on" } as never);

    const refused = apply("move-strict-skip", { plan, strict: true });
    expect(refused).toMatchObject({ ok: false, code: "plan_changed" });
    expect((refused as { drift: Array<{ qitemId?: string; jobId?: string }> }).drift).toEqual(expect.arrayContaining([{ qitemId: skipped, change: "the row is gone or no longer open" }]));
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
      const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members,
        jobs: preview.jobs };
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
      // The timer is also listed as a job that stays with its row (queue-controlled): a job that stays is no drift, so the
      // edit is reported once, as the row's.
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
      const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members,
        jobs: preview.jobs };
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

    // A row a transfer relinquished is another host's: an operator's reminder job attached to it (and to a local row, or to
    // nothing else) isn't held at the source by it.
    it.each([{ withLocalRow: true }, { withLocalRow: false }])("a reminder job attached to a transferred row moves with its local rows (local row: $withLocalRow)", async ({ withLocalRow }) => {
      const job = jobs.register({ policy: "periodic-reminder", specYaml: `policy: periodic-reminder\ntarget:\n  session: "${SOURCE}"\nmessage: look\n`,
        targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
      const gone = await create();
      const local = withLocalRow ? await create() : null;
      for (const id of [gone, ...(local ? [local] : [])]) {
        queue.update({ qitemId: id, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: x", wakeWatchdogId: job.jobId } as never);
      }
      transfer(gone);
      const preview = service.run({ source: SOURCE, destination: DEST, reason: "preview", actor: "operator@rig-a", dryRun: true });
      if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
      expect(preview.jobs.find((candidate) => candidate.jobId === job.jobId)).toMatchObject({ attachments: local ? [local] : [], action: { kind: "move" } });

      const result = apply("move-fenced-attached");

      if (!result.ok || result.dryRun) throw new Error("move refused");
      expect(result.jobOutcomes.find((o) => o.jobId === job.jobId)).toMatchObject({ outcome: "moved", targetSession: DEST });
      if (local) expect(result.outcomes.find((o) => o.qitemId === local)).toMatchObject({ outcome: "moved" });
      expect(jobs.getById(job.jobId)!.targetSession).toBe(DEST);
      expect(row(gone).destination_session).toBe(SOURCE);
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
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members, jobs: preview.jobs };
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
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members, jobs: preview.jobs };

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
  ])("plans a fired one-shot with delivery $deliveryStatus as $wake", async ({ deliveryStatus, wake }) => {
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
    // The #4420 follow-up: an alias inside the target that isn't a cycle is no reason to skip the row.
    { form: "a target mapping with an alias inside it", spec: `target:\n  session: "${SOURCE}"\n  a: &a 1\n  b: *a\nmessage: "check CI"\n`, mapping: false },
    { form: "a target mapping with an alias inside it of its own session", spec: `target:\n  session: &s "${SOURCE}"\n  copy: *s\nmessage: "check CI"\n`, mapping: false },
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

  it("moves an eligible attached watchdog job once its only live row attachment moves", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `policy: periodic-reminder\ntarget:\n  session: "${SOURCE}"\nmessage: "look"\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const lastEvaluationAt = new Date().toISOString();
    jobs.recordEvaluation(job.jobId, lastEvaluationAt, true);
    db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, audit_pointer, delivery_state, ts_dispatched)
      VALUES ('watchdog-occurrence-old', 'watchdog@system', ?, 'last reminder', ?, 'delivered', ?)`).run(SOURCE, job.jobId, lastEvaluationAt);
    const parked = await create();
    const second = await create();
    for (const qitemId of [parked, second]) {
      queue.update({ qitemId, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: x", wakeWatchdogId: job.jobId } as never);
    }

    const result = apply("move-attached");

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes.filter((o) => [parked, second].includes(o.qitemId)).map((o) => [o.qitemId, o.outcome, o.wake])).toEqual(expect.arrayContaining([
      [parked, "moved", "watchdog_follows"], [second, "moved", "watchdog_follows"],
    ]));
    expect(result.jobOutcomes).toEqual([expect.objectContaining({ jobId: job.jobId, outcome: "moved", targetSession: DEST,
      lastOccurrence: { status: "delivered", targetSession: SOURCE, occurrenceId: "old" } })]);
    expect([parked, second].map((id) => row(id).destination_session)).toEqual([DEST, DEST]);
    expect(jobs.getById(job.jobId)!).toMatchObject({ targetSession: DEST, lastEvaluationAt, lastFireAt: lastEvaluationAt });
  });

  it.each([
    { name: "after its attached watchdog job stops", repark: false },
    { name: "after re-parking on the same gate without a wake request once its attached watchdog job stops", repark: true },
  ])("moves an event-only blocked row $name", async ({ repark }) => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: look\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const parked = await create();
    queue.update({ qitemId: parked, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci",
      transitionNote: "continuation: check CI", wakeWatchdogId: job.jobId } as never);
    jobs.stop(job.jobId);
    const stopped = jobs.getByIdOrThrow(job.jobId);
    const wake = queue.getParkWakeStatus(parked);
    expect(wake).toMatchObject({ kind: "watchdog", ref: job.jobId, live: false });
    if (repark) {
      queue.update({ qitemId: parked, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci",
        transitionNote: "continuation: check CI again" } as never);
      // No wake was requested on the re-park: the old arm still names the stopped job.
      expect(queue.getParkWakeStatus(parked)).toEqual(wake);
    }
    const before = history(parked);
    const continuation = queue.transitionLog.currentParkContinuation(parked);
    expect(continuation).toBe(repark ? "check CI again" : "check CI");
    const plan = previewPlan();
    expect(plan.members.find((member) => member.qitemId === parked)).toMatchObject({
      wake: { kind: "watchdog", ref: job.jobId, live: false }, action: { kind: "move", wake: "none" },
    });
    expect(plan.jobs).toEqual([expect.objectContaining({ jobId: job.jobId, action: { kind: "skip", reason: "job is stopped" } })]);
    const jobsBefore = count("watchdog_jobs"), wakesBefore = count("queue_transition_wakes"), outboxBefore = count("outbox_entries");

    const result = apply("move-stopped-attachment", { plan, strict: true });

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes).toEqual([expect.objectContaining({ qitemId: parked, outcome: "moved", wake: "none" })]);
    expect(result.jobOutcomes).toEqual([{ jobId: job.jobId, outcome: "skipped", reason: "job is stopped" }]);
    expect(row(parked)).toMatchObject({ destination_session: DEST, state: "blocked", blocked_on: "external:ci" });
    expect(queue.transitionLog.currentParkContinuation(parked)).toBe(continuation);
    expect(history(parked).slice(0, -1)).toEqual(before);
    expect(queue.getParkWakeStatus(parked)).toEqual(wake);
    expect(jobs.getByIdOrThrow(job.jobId)).toEqual(stopped);
    expect(stopped).toMatchObject({ state: "stopped", targetSession: SOURCE });
    expect([count("watchdog_jobs"), count("queue_transition_wakes"), count("outbox_entries")]).toEqual([jobsBefore, wakesBefore, outboxBefore]);
  });

  it.each([
    { when: "the preview", accepted: false },
    { when: "the move was accepted", accepted: true },
  ])("skips a row whose non-live attached watchdog becomes live after $when even when the job stays", async ({ accepted }) => {
    // This job stays even while active, so only the row's re-read wake facts can catch the change.
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: external\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: "external:ci" });
    const parked = await create();
    queue.update({ qitemId: parked, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci",
      transitionNote: "continuation: check CI", wakeWatchdogId: job.jobId } as never);
    jobs.stop(job.jobId);
    const plan = previewPlan();
    expect(plan.members.find((member) => member.qitemId === parked)?.action).toEqual({ kind: "move", wake: "none" });
    if (accepted) {
      db.exec(`CREATE TRIGGER fail_stopped_attachment BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id = '${parked}'
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      expect(() => apply("move-resumed-attachment", { plan })).toThrow("injected failure");
      db.exec("DROP TRIGGER fail_stopped_attachment");
    }
    expect(jobs.resumeStopped(job.jobId, "operator_stopped")).toBe(true);
    expect(queue.getParkWakeStatus(parked)).toMatchObject({ kind: "watchdog", ref: job.jobId, live: true });
    if (!accepted) {
      expect(apply("move-resumed-attachment-strict", { plan, strict: true })).toMatchObject({ ok: false, code: "plan_changed",
        drift: [{ qitemId: parked, change: "wake changed" }] });
    }

    const result = apply("move-resumed-attachment", { plan });

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes).toEqual([expect.objectContaining({ qitemId: parked, outcome: "skipped", reason: expect.stringContaining("wake changed") })]);
    expect(result.jobOutcomes).toEqual([expect.objectContaining({ jobId: job.jobId, outcome: "skipped" })]);
    expect(row(parked).destination_session).toBe(SOURCE);
    expect(jobs.getByIdOrThrow(job.jobId)).toMatchObject({ state: "active", targetSession: SOURCE });
  });

  // #5094: not active is too broad a test for "this job will never wake the row again". A declared job `rig down`
  // stopped resumes at the next `rig up`, and move-work doesn't need either rig running, so moving the row while the
  // rig is down would strand that wake at the source: the row stays.
  it("keeps an event-only blocked row whose attached watchdog job rig down stopped", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: look\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const parked = await create();
    queue.update({ qitemId: parked, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci",
      transitionNote: "continuation: check CI", wakeWatchdogId: job.jobId } as never);
    jobs.stop(job.jobId, RIG_DOWN_STOP_REASON);
    const stopped = jobs.getByIdOrThrow(job.jobId);
    expect(stopped).toMatchObject({ state: "stopped", terminalReason: RIG_DOWN_STOP_REASON });
    expect(queue.getParkWakeStatus(parked)).toMatchObject({ kind: "watchdog", ref: job.jobId, live: false });
    const plan = previewPlan();
    expect(plan.members.find((member) => member.qitemId === parked)).toMatchObject({
      wake: { kind: "watchdog", ref: job.jobId, live: false },
      action: { kind: "skip", reason: expect.stringContaining("stopped by rig down") },
    });
    expect(plan.jobs).toEqual([expect.objectContaining({ jobId: job.jobId,
      action: { kind: "skip", reason: "job is stopped by rig down and resumes when its rig starts again" } })]);

    const result = apply("move-rig-down-attachment", { plan, strict: true });

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes).toEqual([expect.objectContaining({ qitemId: parked, outcome: "skipped",
      reason: expect.stringContaining("stopped by rig down") })]);
    expect(result.jobOutcomes).toEqual([{ jobId: job.jobId, outcome: "skipped",
      reason: "job is stopped by rig down and resumes when its rig starts again" }]);
    expect(row(parked)).toMatchObject({ destination_session: SOURCE, state: "blocked", blocked_on: "external:ci" });
    expect(jobs.getByIdOrThrow(job.jobId)).toEqual(stopped);
  });

  // #5094: a job retired because its rig was archived or deleted, or its member removed, is revived on a later
  // start, so its row stays where that wake will reach it too.
  it.each(DECLARED_RETIRED_REASONS)("keeps an event-only blocked row whose attached watchdog job was retired (%s)", async (reason) => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: look\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const parked = await create();
    queue.update({ qitemId: parked, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci",
      transitionNote: "continuation: check CI", wakeWatchdogId: job.jobId } as never);
    jobs.markTerminal(job.jobId, reason);
    const retired = jobs.getByIdOrThrow(job.jobId);
    expect(retired).toMatchObject({ state: "terminal", terminalReason: reason });
    expect(queue.getParkWakeStatus(parked)).toMatchObject({ kind: "watchdog", ref: job.jobId, live: false });
    const plan = previewPlan();
    expect(plan.members.find((member) => member.qitemId === parked)).toMatchObject({
      wake: { kind: "watchdog", ref: job.jobId, live: false },
      action: { kind: "skip", reason: expect.stringContaining(`retired (${reason})`) },
    });
    expect(plan.jobs).toEqual([expect.objectContaining({ jobId: job.jobId,
      action: { kind: "skip", reason: `job is retired (${reason}) and revives when its rig starts again` } })]);

    const result = apply(`move-retired-attachment-${reason.replaceAll(" ", "-")}`, { plan, strict: true });

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes).toEqual([expect.objectContaining({ qitemId: parked, outcome: "skipped",
      reason: expect.stringContaining(`retired (${reason})`) })]);
    expect(row(parked)).toMatchObject({ destination_session: SOURCE, state: "blocked", blocked_on: "external:ci" });
    expect(jobs.getByIdOrThrow(job.jobId)).toEqual(retired);
  });

  // #5094: a job that can't be found reads as unknown, not final, so the row keeps the skip it had before the
  // stopped-job move: it isn't moved on a guess about a wake that may still come back.
  it("keeps an event-only blocked row whose attached watchdog job can't be found", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: look\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const parked = await create();
    queue.update({ qitemId: parked, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci",
      transitionNote: "continuation: check CI", wakeWatchdogId: job.jobId } as never);
    db.prepare("DELETE FROM watchdog_jobs WHERE job_id = ?").run(job.jobId);
    expect(queue.getParkWakeStatus(parked)).toMatchObject({ kind: "watchdog", ref: job.jobId, live: false });
    const plan = previewPlan();
    expect(plan.members.find((member) => member.qitemId === parked)).toMatchObject({
      wake: { kind: "watchdog", ref: job.jobId, live: false }, action: { kind: "skip" },
    });
    expect(plan.jobs).toEqual([]);

    const result = apply("move-missing-attachment", { plan, strict: true });

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes).toEqual([expect.objectContaining({ qitemId: parked, outcome: "skipped" })]);
    expect(row(parked)).toMatchObject({ destination_session: SOURCE, state: "blocked", blocked_on: "external:ci" });
  });

  // #5094: a truly final end still frees the row — terminal for a reason no later start revives, as an operator's
  // stop does in the tests above.
  it("moves an event-only blocked row whose attached watchdog job is terminal for a final reason", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: look\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const parked = await create();
    queue.update({ qitemId: parked, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci",
      transitionNote: "continuation: check CI", wakeWatchdogId: job.jobId } as never);
    jobs.markTerminal(job.jobId, "superseded by a newer reminder");
    const terminal = jobs.getByIdOrThrow(job.jobId);
    expect(queue.getParkWakeStatus(parked)).toMatchObject({ kind: "watchdog", ref: job.jobId, live: false });
    const plan = previewPlan();
    expect(plan.members.find((member) => member.qitemId === parked)).toMatchObject({
      wake: { kind: "watchdog", ref: job.jobId, live: false }, action: { kind: "move", wake: "none" },
    });
    expect(plan.jobs).toEqual([expect.objectContaining({ jobId: job.jobId, action: { kind: "skip", reason: "job is terminal" } })]);

    const result = apply("move-terminal-attachment", { plan, strict: true });

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes).toEqual([expect.objectContaining({ qitemId: parked, outcome: "moved", wake: "none" })]);
    expect(result.jobOutcomes).toEqual([{ jobId: job.jobId, outcome: "skipped", reason: "job is terminal" }]);
    expect(row(parked)).toMatchObject({ destination_session: DEST, state: "blocked", blocked_on: "external:ci" });
    expect(jobs.getByIdOrThrow(job.jobId)).toEqual(terminal);
  });

  it("keeps row and watchdog outcomes distinct when their stored member ids collide, including on retry", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: collision\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const collidingRow = `watchdog:${job.jobId}`;
    await queue.create({ qitemId: collidingRow, sourceSession: SENDER, destinationSession: SOURCE, body: "row", nudge: false } as never);
    queue.update({ qitemId: collidingRow, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci",
      transitionNote: "continuation: keep all attached work", wakeWatchdogId: job.jobId } as never);

    const first = apply("move-colliding-outcomes");
    if (!first.ok || first.dryRun) throw new Error("move refused");
    const firstRowTarget = row(collidingRow).destination_session;
    const retry = apply("move-colliding-outcomes");
    if (!retry.ok || retry.dryRun) throw new Error("retry refused");

    expect({ firstRow: first.outcomes.find(outcome => outcome.qitemId === collidingRow), firstRowTarget,
      retryRow: retry.outcomes.find(outcome => outcome.qitemId === collidingRow), retryTarget: row(collidingRow).destination_session,
      job: retry.jobOutcomes.find(outcome => outcome.jobId === job.jobId)?.outcome }).toEqual({
      firstRow: expect.objectContaining({ qitemId: collidingRow, outcome: "moved" }), firstRowTarget: DEST,
      retryRow: expect.objectContaining({ qitemId: collidingRow, outcome: "moved", alreadyRecorded: true }), retryTarget: DEST,
      job: "moved",
    });
  });

  it.each([["qitem-a", "row:qitem-a"], ["row:qitem-a", "qitem-a"]] as const)(
    "a strict move of prefix-related row IDs in the order %s then %s moves both, each with its own outcome", async (firstId, secondId) => {
      for (const qitemId of [firstId, secondId]) {
        await queue.create({ qitemId, sourceSession: SENDER, destinationSession: SOURCE, body: qitemId, nudge: false } as never);
      }
      const preview = service.run({ source: SOURCE, destination: DEST, reason: "role moved", actor: "operator@rig-a", dryRun: true });
      if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
      const byId = new Map(preview.members.map(member => [member.qitemId, member]));
      const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId,
        members: [byId.get(firstId)!, byId.get(secondId)!], jobs: [] };
      const moveId = `move-prefix-fresh-${firstId.startsWith("row:") ? "prefix-first" : "plain-first"}`;

      const moved = apply(moveId, { plan, strict: true });
      if (!moved.ok || moved.dryRun) throw new Error("move refused");
      expect(moved.outcomes.map(outcome => [outcome.qitemId, outcome.outcome])).toEqual([[firstId, "moved"], [secondId, "moved"]]);
      expect([firstId, secondId].map(id => row(id).destination_session)).toEqual([DEST, DEST]);
      const retry = apply(moveId, { plan, strict: true });
      if (!retry.ok || retry.dryRun) throw new Error("retry refused");
      expect(retry.outcomes.map(outcome => [outcome.qitemId, outcome.outcome, outcome.alreadyRecorded ?? false])).toEqual([
        [firstId, "moved", true], [secondId, "moved", true],
      ]);
    });

  it.each([["qitem-a", "row:qitem-a"], ["row:qitem-a", "qitem-a"]] as const)(
    "does not share a legacy outcome between prefix-related row IDs when the accepted order is %s then %s", async (firstId, secondId) => {
      const createId = async (qitemId: string) => (await queue.create({ qitemId, sourceSession: SENDER, destinationSession: SOURCE,
        body: qitemId, nudge: false } as never)).qitemId;
      const ids = [await createId("qitem-a"), await createId("row:qitem-a")];
      const preview = service.run({ source: SOURCE, destination: DEST, reason: "role moved", actor: "operator@rig-a", dryRun: true });
      if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
      const byId = new Map(preview.members.map(member => [member.qitemId, member]));
      const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId,
        members: [byId.get(firstId)!, byId.get(secondId)!], jobs: [] };
      const moveId = `move-row-prefix-${firstId.startsWith("row:") ? "prefix-first" : "plain-first"}`;
      // The move records its accepted request and manifest; its member transaction is cut off before it commits.
      db.exec(`CREATE TRIGGER fail_prefix_rows BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id IN ('qitem-a', 'row:qitem-a')
        BEGIN SELECT RAISE(ABORT, 'interrupted member transaction'); END`);
      expect(() => apply(moveId, { plan })).toThrow("interrupted member transaction");
      db.exec("DROP TRIGGER fail_prefix_rows");
      // A build before jobs could move recorded the first row's outcome under the row's own id.
      db.prepare("UPDATE queue_items SET destination_session = ? WHERE qitem_id = ?").run(DEST, firstId);
      db.prepare(`INSERT INTO seat_move_outcomes (move_id, member_id, outcome, detail_json, recorded_at)
        VALUES (?, ?, 'moved', ?, ?)`).run(moveId, firstId, JSON.stringify({ qitemId: firstId, outcome: "moved", state: "pending" }), new Date().toISOString());

      const retry = apply(moveId, { plan });
      if (!retry.ok || retry.dryRun) throw new Error("retry refused");
      expect(retry.outcomes.map(outcome => [outcome.qitemId, outcome.outcome, outcome.alreadyRecorded ?? false])).toEqual([
        [firstId, "moved", true], [secondId, "moved", false],
      ]);
      expect(ids.map(id => row(id).destination_session)).toEqual([DEST, DEST]);
      const again = apply(moveId, { plan });
      if (!again.ok || again.dryRun) throw new Error("second retry refused");
      expect(again.outcomes.map(outcome => [outcome.qitemId, outcome.outcome, outcome.alreadyRecorded ?? false])).toEqual([
        [firstId, "moved", true], [secondId, "moved", true],
      ]);
    });

  it("moved jobs survive source retirement and dispatch to the destination; destination retirement keeps its existing registrant rule", async () => {
    const overdue = new Date(Date.now() - 120_000).toISOString();
    const thirdRegistered = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: follow role\n`,
      targetSession: SOURCE, intervalSeconds: 60, registeredBySession: SOURCE });
    const destinationRegistered = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: destination registrant\n`,
      targetSession: SOURCE, intervalSeconds: 60, registeredBySession: DEST });
    jobs.recordEvaluation(thirdRegistered.jobId, overdue, false);
    jobs.recordEvaluation(destinationRegistered.jobId, overdue, false);

    const result = apply("move-job-retirement");
    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.jobOutcomes.map((outcome) => [outcome.jobId, outcome.outcome])).toEqual(expect.arrayContaining([
      [thirdRegistered.jobId, "moved"], [destinationRegistered.jobId, "moved"],
    ]));
    swap(SOURCE);
    expect(jobs.getById(thirdRegistered.jobId)?.state).toBe("active");
    expect(jobs.getById(destinationRegistered.jobId)?.state).toBe("active");
    swap(DEST);
    expect(jobs.getById(thirdRegistered.jobId)?.state).toBe("active");
    expect(jobs.getById(destinationRegistered.jobId)?.state).toBe("stopped");

    const deliveryTargets: string[] = [];
    const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: new WatchdogHistoryLog(db), eventBus: new EventBus(db),
      deliver: async (request) => { deliveryTargets.push(request.targetSession); return { status: "ok" }; } });
    const scheduler = new WatchdogScheduler({ jobsRepo: jobs, policyEngine: engine, now: () => new Date() });
    await scheduler.runTickNow();
    expect(deliveryTargets).toContain(DEST);
    expect(deliveryTargets).not.toContain(SOURCE);
  });

  it("reports the last artifact-policy occurrence from engine history", async () => {
    const job = jobs.register({ policy: "artifact-pool-ready", specYaml: `target: { session: ${SOURCE} }\nmessage: artifact\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    new WatchdogHistoryLog(db).record({ jobId: job.jobId, evaluatedAt: new Date().toISOString(), outcome: "sent",
      deliveryTargetSession: SOURCE, deliveryStatus: "ok", deliveryMessage: "artifact ready" });

    const result = apply("move-artifact-history");
    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.jobOutcomes.find((outcome) => outcome.jobId === job.jobId)).toMatchObject({ outcome: "moved",
      lastOccurrence: { status: "delivered", targetSession: SOURCE } });
    expect(jobs.getById(job.jobId)?.targetSession).toBe(DEST);
  });

  it("uses insertion order to identify the latest outbox occurrence when dispatch timestamps tie", () => {
    const job = jobs.register({ policy: "artifact-pool-ready", specYaml: `target: { session: ${SOURCE} }\ncontext: { pools: [{ path: /tmp/artifacts }] }\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const timestamp = "2026-12-05T12:00:00.000Z";
    db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, audit_pointer, delivery_state, ts_dispatched)
      VALUES ('watchdog-occurrence-zzz-old', 'watchdog@system', ?, 'old', ?, 'delivered', ?)`).run(SOURCE, job.jobId, timestamp);
    db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, audit_pointer, delivery_state, ts_dispatched)
      VALUES ('watchdog-occurrence-aaa-new', 'watchdog@system', ?, 'new', ?, 'sending', ?)`).run(SOURCE, job.jobId, timestamp);

    const result = apply("move-artifact-tie");

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.jobOutcomes.find(outcome => outcome.jobId === job.jobId)?.lastOccurrence).toMatchObject({
      status: "indeterminate", occurrenceId: "aaa-new", targetSession: SOURCE,
    });
  });

  it("resolves YAML aliases before retargeting so an artifact pool path remains unchanged", async () => {
    const job = jobs.register({ policy: "artifact-pool-ready", specYaml: `target: &recipient ${SOURCE}\ncontext:\n  pools:\n    - path: *recipient\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });

    const result = apply("move-aliased-target");

    if (!result.ok || result.dryRun) throw new Error("move refused");
    const stored = parseYaml(jobs.getById(job.jobId)!.specYaml) as { target: string; context: { pools: Array<{ path: string }> } };
    expect(stored.target).toBe(DEST);
    expect(stored.context.pools[0]?.path).toBe(SOURCE);
  });

  // The maintainer, on the #4420 follow-up: a recipient change keeps the stored YAML's comments and formatting, and
  // every other spec value. Only the session name changes, in place.
  it.each([
    { layout: "a target mapping", target: `target:\n  # who gets it\n  session: ${SOURCE} # the source seat\n  note: keep\n` },
    { layout: "a quoted target name", target: `target: "${SOURCE}" # the source seat\n` },
    { layout: "a flow mapping", target: `target: { session: ${SOURCE}, note: keep }\n` },
    { layout: "a flow mapping with extra spaces and numbers beside it", target: `target:   {session:   ${SOURCE}, tries: 0x1F}   # odd\n` },
  ])("a moved job's spec keeps its comments, formatting and other values, as $layout; only the recipient's name changes", ({ target }) => {
    const specYaml = `# Nightly pool check.\n${target}\nmessage: "pool ready"\ncontext:\n  # The pool stays where it is.\n`
      + `  pools: &pools\n    - path: /tmp/artifacts\n  again: *pools\n`;
    const job = jobs.register({ policy: "artifact-pool-ready", specYaml, targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });

    const result = apply(`move-formatted-${target.length}`);

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.jobOutcomes.find((outcome) => outcome.jobId === job.jobId)).toMatchObject({ outcome: "moved", targetSession: DEST });
    expect(jobs.getById(job.jobId)!.specYaml).toBe(specYaml.replace(SOURCE, DEST));
  });

  // Where another field reads the old target through an alias, the document is edited: that field gets a copy of the
  // old value, and the comments stay. A spec with an alias as a key, or a target that contains itself, is written again
  // from its values. Either way the recipient is the destination and every other value stays.
  it.each([
    { form: "an anchored target mapping another field reads", keeps: ["# Pool check.", "# reads the old target"],
      spec: `# Pool check.\ntarget: &t\n  session: ${SOURCE} # the source seat\n  n: 1\nother: *t # reads the old target\nmessage: "pool ready"\n` },
    { form: "an anchored target name another field reads", keeps: ["# Pool check.", "# reads the old target"],
      spec: `# Pool check.\ntarget: &t ${SOURCE}\nother: *t # reads the old target\nmessage: "pool ready"\n` },
    { form: "a target written as an alias", keeps: ["# the home seat"],
      spec: `home: &home\n  session: ${SOURCE}\ntarget: *home # the home seat\nmessage: "pool ready"\n` },
    { form: "a block scalar session name at the end, with a comment", keeps: ["# who gets it"],
      spec: `message: "pool ready"\ntarget:\n  session: |- # who gets it\n    ${SOURCE}\n` },
    { form: "a key written as an alias", keeps: [],
      spec: `label: &k message\ntarget:\n  session: ${SOURCE}\n*k : "pool ready"\n` },
    { form: "an alias key that names target", keeps: [], aliasKey: true,
      spec: `label: &k target\n*k : { session: ${SOURCE} }\nmessage: "pool ready"\n` },
    { form: "an alias key that names session", keeps: [], aliasKey: true,
      spec: `label: &k session\ntarget:\n  *k : ${SOURCE}\nmessage: "pool ready"\n` },
    { form: "an aliased target with an alias key that names session", keeps: [], aliasKey: true,
      spec: `label: &k session\nhome: &home\n  *k : ${SOURCE}\ntarget: *home\nmessage: "pool ready"\n` },
    { form: "a target with an alias inside it", keeps: ["# kept"],
      spec: `target:\n  session: ${SOURCE}\n  a: &n 1 # kept\n  b: *n\nmessage: "pool ready"\n` },
    { form: "a target with an alias inside it of its own session", keeps: ["# who gets it"],
      spec: `target:\n  session: &s ${SOURCE} # who gets it\n  copy: *s\nmessage: "pool ready"\n` },
    { form: "a target that contains itself", keeps: [],
      spec: `target: &t\n  session: ${SOURCE}\n  loop: *t\nmessage: "pool ready"\nother: *t\n` },
    { form: "a list item that reads the old target, after a blank line and a comment", keeps: ["  - first\n\n  # reads the old target\n  - "],
      spec: `target: &t\n  session: ${SOURCE}\nothers:\n  - first\n\n  # reads the old target\n  - *t\nmessage: "pool ready"\n` },
  ] as Array<{ form: string; keeps: string[]; aliasKey?: boolean; spec: string }>)("a moved job's spec with $form names the destination and keeps every other value", ({ form, spec, keeps, aliasKey }) => {
    const job = jobs.register({ policy: "artifact-pool-ready", specYaml: `context:\n  pools: [{ path: /tmp/artifacts }]\n${spec}`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });

    const result = apply(`move-aliased-${form.replace(/\W+/g, "-")}`);

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.jobOutcomes.find((outcome) => outcome.jobId === job.jobId)).toMatchObject({ outcome: "moved", targetSession: DEST });
    const written = jobs.getById(job.jobId)!.specYaml;
    const before = parseDocument(job.specYaml).toJSON() as Record<string, unknown>;
    const after = parseDocument(written).toJSON() as Record<string, unknown>;
    const recipient = (target: unknown) => typeof target === "string" ? target : (target as { session: unknown }).session;
    const rest = (target: unknown) => typeof target === "string" ? {} : (({ session: _s, ...other }) => other)(target as Record<string, unknown>);
    expect(recipient(after.target)).toBe(DEST);
    if (typeof before.target === "object" && (before.target as { loop?: unknown }).loop === undefined) {
      expect(rest(after.target)).toEqual(rest(before.target));
    }
    const { target: _old, ...oldValues } = before;
    const { target: _new, ...newValues } = after;
    expect(Object.keys(newValues).sort()).toEqual(Object.keys(oldValues).sort());
    expect(newValues).toEqual(oldValues);
    for (const comment of keeps) expect(written).toContain(comment);
    // An alias key that names the recipient's key is written as the key it names, so the stored YAML has one such key.
    if (aliasKey) expect(written).not.toMatch(/\*k\s*:/);
  });

  // A pending receipt has no input started: a reminder's claim given back, or an artifact intent with no attempt. It reads
  // as a failed attempt, as the receipt's own recovery reads it; a pending artifact intent with an attempt stays unconfirmed.
  it.each([
    { name: "a reminder whose claim was given back", policy: "periodic-reminder", receipt: { attempts: 0, message: "m" }, status: "failed" },
    { name: "a reminder pending with no receipt body", policy: "periodic-reminder", receipt: null, status: "failed" },
    { name: "an artifact intent never attempted", policy: "artifact-pool-ready", receipt: { attempts: 0, message: "m" }, status: "failed" },
    { name: "an artifact intent with an attempt", policy: "artifact-pool-ready", receipt: { attempts: 1, message: "m" }, status: "indeterminate" },
    { name: "an artifact intent with no receipt", policy: "artifact-pool-ready", receipt: null, status: "indeterminate" },
  ])("reports a pending receipt as the receipt reads it: $name", ({ policy, receipt, status }) => {
    const specYaml = policy === "periodic-reminder" ? `target: { session: ${SOURCE} }\nmessage: owed\n`
      : `target: { session: ${SOURCE} }\ncontext: { pools: [{ path: /tmp/artifacts }] }\n`;
    const job = jobs.register({ policy, specYaml, targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, audit_pointer, delivery_state, ts_dispatched, guard_delivery)
      VALUES ('watchdog-occurrence-owed', 'watchdog@system', ?, 'owed', ?, 'pending', ?, ?)`)
      .run(SOURCE, job.jobId, new Date().toISOString(), receipt ? JSON.stringify({ watchdog: receipt }) : null);

    const result = apply(`move-pending-${policy}-${receipt?.attempts ?? "none"}`);

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.jobOutcomes.find(outcome => outcome.jobId === job.jobId)?.lastOccurrence).toEqual({
      status, targetSession: SOURCE, occurrenceId: "owed",
    });
  });

  // A later queue write an artifact policy made at a queue-only seat, untracked by a receipt, that failed with no input is
  // the last occurrence, not an earlier delivered receipt. One whose input is unconfirmed, or unknown, doesn't replace it.
  it.each([
    { phase: "not_reached", status: "failed", targetSession: DEST },
    { phase: "attempted", status: "delivered", targetSession: SOURCE },
    { phase: "written", status: "delivered", targetSession: SOURCE },
    { phase: undefined, status: "delivered", targetSession: SOURCE },
  ])("a later failed untracked artifact write with input phase $phase reports $status", ({ phase, status, targetSession }) => {
    const job = jobs.register({ policy: "artifact-pool-ready", specYaml: `target: { session: ${SOURCE} }\ncontext: { pools: [{ path: /tmp/artifacts }] }\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, audit_pointer, delivery_state, ts_dispatched)
      VALUES ('watchdog-occurrence-artifact-earlier', 'watchdog@system', ?, 'earlier artifact', ?, 'delivered', '2026-01-01T00:00:00.000Z')`).run(SOURCE, job.jobId);
    new WatchdogHistoryLog(db).record({ jobId: job.jobId, evaluatedAt: "2026-01-02T00:00:00.000Z", outcome: "failed",
      deliveryTargetSession: DEST, deliveryStatus: "failed", deliveryMessage: "later artifact",
      evaluationNotes: phase ? { deliveryInputPhase: phase } : {} });

    const result = apply(`move-artifact-later-failed-${phase}`);

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.jobOutcomes.find(outcome => outcome.jobId === job.jobId)?.lastOccurrence).toMatchObject({ status, targetSession });
  });

  it.each([false, true])("reports a newer artifact sending receipt as indeterminate even with older history (olderHistory=%s)", (olderHistory) => {
    const job = jobs.register({ policy: "artifact-pool-ready", specYaml: `target: { session: ${SOURCE} }\ncontext: { pools: [{ path: /tmp/artifacts }] }\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    if (olderHistory) new WatchdogHistoryLog(db).record({ jobId: job.jobId, evaluatedAt: "2026-01-01T00:00:00.000Z", outcome: "sent",
      deliveryTargetSession: SOURCE, deliveryStatus: "ok", deliveryMessage: "older artifact" });
    db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, audit_pointer, delivery_state, ts_dispatched)
      VALUES ('watchdog-occurrence-artifact-inflight', 'watchdog@system', ?, 'new artifact', ?, 'sending', ?)`).run(SOURCE, job.jobId, new Date().toISOString());

    const result = apply(`move-artifact-inflight-${olderHistory}`);

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.jobOutcomes.find(outcome => outcome.jobId === job.jobId)?.lastOccurrence).toMatchObject({
      status: "indeterminate", targetSession: SOURCE, occurrenceId: "artifact-inflight",
    });
  });

  it.each([
    { tracked: false, status: "delivered", occurrenceId: undefined },
    { tracked: true, status: "retained", occurrenceId: "artifact-older" },
  ])("an artifact queue row made later at a queue-only seat (tracked by a receipt: $tracked) is the last occurrence when no receipt records it", ({ tracked, status, occurrenceId }) => {
    const job = jobs.register({ policy: "artifact-pool-ready", specYaml: `target: { session: ${SOURCE} }\ncontext: { pools: [{ path: /tmp/artifacts }] }\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, audit_pointer, delivery_state, ts_dispatched)
      VALUES ('watchdog-occurrence-artifact-older', 'watchdog@system', ?, 'older artifact', ?, 'retained', '2026-01-01T00:00:00.000Z')`).run(SOURCE, job.jobId);
    new WatchdogHistoryLog(db).record({ jobId: job.jobId, evaluatedAt: "2026-01-02T00:00:00.000Z", outcome: "sent",
      deliveryTargetSession: SOURCE, deliveryStatus: "queued_as_row", deliveryMessage: "newer artifact",
      evaluationNotes: tracked ? { outboxIds: ["watchdog-occurrence-artifact-older"] } : { queuedQitemId: "qitem-watchdog-artifact-newer" } });

    const result = apply(`move-artifact-queue-only-${tracked}`);

    if (!result.ok || result.dryRun) throw new Error("move refused");
    const last = result.jobOutcomes.find(outcome => outcome.jobId === job.jobId)?.lastOccurrence;
    expect(last).toMatchObject({ status, targetSession: SOURCE });
    expect(last?.occurrenceId).toBe(occurrenceId);
  });

  // The maintainer's review of #4707, point 4: a moved job not yet due reports the scheduler's own due time; a job the
  // scheduler holds due now (a time already passed, or none) and a time that can't be shown as a date leave it out instead
  // of stopping the move. Registration refuses such an interval now; a job stored before that check can still hold one,
  // so the case writes it to the row directly. The clock is fixed, so a due time is later or earlier than now by design.
  it.each([
    { name: "a reminder scanned more often than its interval", policy: "periodic-reminder", intervalSeconds: 600, scanIntervalSeconds: 60, evaluated: true, now: "2026-12-10T09:00:30.000Z", dueAfterMs: 60_000 },
    { name: "a reminder whose due time has passed", policy: "periodic-reminder", intervalSeconds: 600, scanIntervalSeconds: 60, evaluated: true, now: "2026-12-10T10:00:00.000Z", dueAfterMs: null },
    { name: "a reminder due one millisecond from now", policy: "periodic-reminder", intervalSeconds: 600, scanIntervalSeconds: 60, evaluated: true, now: "2026-12-10T09:00:59.999Z", dueAfterMs: 60_000 },
    { name: "a reminder due at this very moment", policy: "periodic-reminder", intervalSeconds: 600, scanIntervalSeconds: 60, evaluated: true, now: "2026-12-10T09:01:00.000Z", dueAfterMs: null },
    { name: "an artifact job never evaluated, due at once", policy: "artifact-pool-ready", intervalSeconds: 600, scanIntervalSeconds: null, evaluated: false, now: "2026-12-10T09:00:30.000Z", dueAfterMs: null },
    { name: "a stored reminder whose interval runs past the last date", policy: "periodic-reminder", intervalSeconds: 600, storedIntervalSeconds: 9_000_000_000_000, scanIntervalSeconds: null, evaluated: true, now: "2026-12-10T09:00:30.000Z", dueAfterMs: null },
  ] as Array<{ name: string; policy: string; intervalSeconds: number; storedIntervalSeconds?: number; scanIntervalSeconds: number | null; evaluated: boolean; now: string; dueAfterMs: number | null }>)("a moved job reports when the scheduler next evaluates it, only while that is still ahead: $name", ({ policy, intervalSeconds, storedIntervalSeconds, scanIntervalSeconds, evaluated, now, dueAfterMs }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(now));
    onTestFinished(() => { vi.useRealTimers(); });
    const specYaml = policy === "periodic-reminder" ? `target: { session: ${SOURCE} }\nmessage: due time\n`
      : `target: { session: ${SOURCE} }\ncontext: { pools: [{ path: /tmp/artifacts }] }\n`;
    const job = jobs.register({ policy, specYaml, targetSession: SOURCE, intervalSeconds, scanIntervalSeconds, registeredBySession: SOURCE });
    if (storedIntervalSeconds !== undefined) db.prepare("UPDATE watchdog_jobs SET interval_seconds = ? WHERE job_id = ?").run(storedIntervalSeconds, job.jobId);
    const evaluatedAt = "2026-12-10T09:00:00.000Z";
    if (evaluated) jobs.recordEvaluation(job.jobId, evaluatedAt, false);
    expect(jobs.getById(job.jobId)!.lastEvaluationAt).toBe(evaluated ? evaluatedAt : null);

    const result = apply(`move-due-${policy}-${storedIntervalSeconds ?? intervalSeconds}-${scanIntervalSeconds}-${Date.parse(now)}`);

    if (!result.ok || result.dryRun) throw new Error(`move refused: ${JSON.stringify(result)}`);
    const outcome = result.jobOutcomes.find((o) => o.jobId === job.jobId)!;
    expect(outcome).toMatchObject({ outcome: "moved", targetSession: DEST });
    expect(outcome.lastOccurrence).toEqual({ status: "not_yet_due",
      ...(dueAfterMs === null ? {} : { nextDueAt: new Date(Date.parse(evaluatedAt) + dueAfterMs).toISOString() }) });
    expect(jobs.getById(job.jobId)!.targetSession).toBe(DEST);
  });

  it("rechecks fired recurring attachments at apply time and refuses to move their job when one row drifts", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: recurring\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const first = await create(), second = await create();
    for (const qitemId of [first, second]) queue.update({ qitemId, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci",
      transitionNote: "continuation: x", wakeWatchdogId: job.jobId } as never);
    queue.recordWatchdogWakeAttempt(job.jobId, "ok");

    const preview = service.run({ source: SOURCE, destination: DEST, reason: "preview", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    const plannedJob = preview.jobs.find(candidate => candidate.jobId === job.jobId);
    expect(plannedJob).toMatchObject({ action: { kind: "move" }, attachments: [first, second].sort() });
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members, jobs: preview.jobs };
    db.prepare("UPDATE queue_items SET blocked_on = 'external:changed' WHERE qitem_id = ?").run(second);

    const result = apply("move-fired-attachment-drift", { plan });

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.jobOutcomes.find(outcome => outcome.jobId === job.jobId)).toMatchObject({ outcome: "skipped" });
    expect([row(first).destination_session, row(second).destination_session, jobs.getById(job.jobId)!.targetSession]).toEqual([SOURCE, SOURCE, SOURCE]);
  });

  it("leaves a source-row attachment on its third-seat recipient instead of retargeting it", async () => {
    const third = "agent@rig-c";
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: external recipient\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SENDER });
    const parked = await create();
    queue.update({ qitemId: parked, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: x",
      wakeWatchdogId: job.jobId } as never);
    const current = jobs.getByIdOrThrow(job.jobId);
    jobs.updateInPlace(job.jobId, `target: { session: ${third} }\nmessage: external recipient\n`, current.intervalSeconds, current.lastEvaluationAt);

    const result = apply("move-third-recipient");

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.jobOutcomes.find(outcome => outcome.jobId === job.jobId)).toMatchObject({ outcome: "skipped", reason: expect.stringContaining("does not follow the source seat") });
    expect([row(parked).destination_session, jobs.getById(job.jobId)!.targetSession,
      (parseYaml(jobs.getById(job.jobId)!.specYaml) as { target: { session: string } }).target.session]).toEqual([SOURCE, SOURCE, third]);
  });

  it("treats a same-target job spec edit as plan drift, skipping the job and its attached row", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: before\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const parked = await create();
    queue.update({ qitemId: parked, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: x", wakeWatchdogId: job.jobId } as never);
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "preview", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members, jobs: preview.jobs };
    db.prepare("UPDATE watchdog_jobs SET spec_yaml = ? WHERE job_id = ?").run(`target: { session: ${SOURCE} }\nmessage: after\n`, job.jobId);

    expect(apply("move-job-strict", { plan, strict: true })).toMatchObject({ ok: false, code: "plan_changed",
      drift: expect.arrayContaining([{ jobId: job.jobId, change: "spec changed" }]) });
    const lenient = apply("move-job-lenient", { plan });
    if (!lenient.ok || lenient.dryRun) throw new Error("move refused");
    expect(lenient.jobOutcomes.find((outcome) => outcome.jobId === job.jobId)).toMatchObject({ outcome: "skipped", reason: expect.stringContaining("spec changed") });
    expect(lenient.outcomes.find((outcome) => outcome.qitemId === parked)).toMatchObject({ outcome: "skipped", reason: expect.stringContaining("detach it from this row") });
    expect([row(parked).destination_session, jobs.getById(job.jobId)!.targetSession]).toEqual([SOURCE, SOURCE]);
  });

  // A job the plan keeps at the source stays whatever its owner does to it; only a job that would now move is a change.
  const previewPlan = (): SeatMovePlan => {
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "preview", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    return { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members, jobs: preview.jobs };
  };

  it("a strict apply moves a row whose repeating wait rewrote its own spec after the preview, and reports no drift for the wait", async () => {
    const parked = await create(); park(parked, { wakeAfterSeconds: 600, wakeMaxSeconds: 3600, blockedOn: await create(SENDER) });
    const wait = (queue.getParkWakeStatus(parked) as { ref: string }).ref;
    const plan = previewPlan();
    expect(plan.jobs?.find((candidate) => candidate.jobId === wait)?.action).toMatchObject({ kind: "skip", reason: expect.stringContaining("queue-controlled repeating wait") });
    // A delivery: the wait retunes its stored spec itself.
    db.prepare("UPDATE watchdog_jobs SET spec_yaml = ? WHERE job_id = ?").run(retuneQueueWait(jobs.getById(wait)!.specYaml, 1200), wait);

    const result = apply("move-wait-strict", { plan, strict: true });

    if (!result.ok || result.dryRun) throw new Error(`move refused: ${JSON.stringify(result)}`);
    expect(result.outcomes.find((o) => o.qitemId === parked)).toMatchObject({ outcome: "moved", wake: "repeating_wait_follows" });
    expect(result.jobOutcomes.find((o) => o.jobId === wait)).toMatchObject({ outcome: "skipped" });
    expect(row(parked).destination_session).toBe(DEST);
  });

  // `differs` is the job fact the change moves in a dry run: each case changes what its name says, and the job still stays.
  it.each([
    { name: "its spec changed", differs: "specHash" as const, change: (jobId: string) => db.prepare("UPDATE watchdog_jobs SET spec_yaml = ? WHERE job_id = ?")
      .run(`target: { session: ${SOURCE} }\nmessage: other\n`, jobId) },
    // A row outside the move (an information-only row) attached to the job closes: the job's attachments change.
    { name: "its attachments changed", differs: "attachments" as const, outsideRow: true,
      change: (_jobId: string, outside?: string) => db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(outside) },
    { name: "its skip reason changed", differs: "action" as const, change: (jobId: string) => db.prepare("UPDATE watchdog_jobs SET registered_by_session = ? WHERE job_id = ?")
      .run("daemon@kernel", jobId) },
    { name: "it is gone", differs: null, change: (jobId: string) => db.prepare("DELETE FROM watchdog_jobs WHERE job_id = ?").run(jobId) },
  ])("a strict apply reports no drift for a job the plan keeps at the source when $name", async ({ change, differs, outsideRow }) => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: kept\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: "external:ci" });
    const pending = await create();
    let outside: string | undefined;
    if (outsideRow) {
      outside = (await queue.create({ qitemId: "qitem-roster-ready-2123456789abcdef0123", sourceSession: "daemon@kernel",
        destinationSession: SOURCE, body: "information only", nudge: false } as never)).qitemId;
      queue.update({ qitemId: outside, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: z", wakeWatchdogId: job.jobId } as never);
    }
    const plan = previewPlan();
    const planned = plan.jobs?.find((candidate) => candidate.jobId === job.jobId);
    expect(planned?.action).toMatchObject({ kind: "skip", reason: expect.stringContaining("external job") });
    if (outside) expect(planned?.attachments).toEqual([outside]);
    change(job.jobId, outside);
    // The change is real: the job's facts differ now (or it is gone), and it is still a job that stays.
    const nowJob = previewPlan().jobs?.find((candidate) => candidate.jobId === job.jobId);
    if (differs) {
      expect(nowJob?.[differs]).not.toEqual(planned![differs]);
      expect(nowJob?.action.kind).toBe("skip");
    } else expect(nowJob).toBeUndefined();

    const result = apply("move-kept-job-strict", { plan, strict: true });

    if (!result.ok || result.dryRun) throw new Error(`move refused: ${JSON.stringify(result)}`);
    expect(result.outcomes.find((o) => o.qitemId === pending)).toMatchObject({ outcome: "moved" });
    expect(result.jobOutcomes.find((o) => o.jobId === job.jobId)).toMatchObject({ outcome: "skipped" });
    expect(row(pending).destination_session).toBe(DEST);
  });

  it("a strict apply still refuses a job the plan keeps at the source when it would now move", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: kept\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: "external:ci" });
    const pending = await create();
    const plan = previewPlan();
    db.prepare("UPDATE watchdog_jobs SET registered_by_session = ? WHERE job_id = ?").run(SOURCE, job.jobId);

    expect(apply("move-kept-job-moves", { plan, strict: true })).toMatchObject({ ok: false, code: "plan_changed",
      drift: [{ jobId: job.jobId, change: "eligibility changed" }] });
    expect(row(pending).destination_session).toBe(SOURCE);
  });

  it("a strict apply with a plan that has no job list says so for a job it doesn't list", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: kept\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: "external:ci" });
    await create();
    const { jobs: _omitted, ...rowsOnly } = previewPlan();

    expect(apply("move-no-job-list", { plan: rowsOnly, strict: true })).toMatchObject({ ok: false, code: "plan_changed",
      drift: [{ jobId: job.jobId, change: "not in the plan (the preview had no job list)" }] });
    // A plan that lists its jobs (even none) calls a job it doesn't list new.
    const withList = previewPlan();
    const late = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: late\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: "external:ci" });
    expect(apply("move-job-list", { plan: withList, strict: true })).toMatchObject({ ok: false, code: "plan_changed",
      drift: [{ jobId: late.jobId, change: "arrived since the preview" }] });
  });

  it("a shared watchdog job stays and every attached source row is skipped with a way forward", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `policy: periodic-reminder\ntarget:\n  session: "${SOURCE}"\nmessage: shared\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const selected = await create();
    const outside = (await queue.create({ qitemId: "qitem-roster-ready-0123456789abcdef0123", sourceSession: "daemon@kernel",
      destinationSession: SOURCE, body: "information only", nudge: false } as never)).qitemId;
    queue.update({ qitemId: selected, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: x", wakeWatchdogId: job.jobId } as never);
    queue.update({ qitemId: outside, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: y", wakeWatchdogId: job.jobId } as never);
    queue.recordWatchdogWakeAttempt(job.jobId, "ok");

    const preview = service.run({ source: SOURCE, destination: DEST, reason: "preview", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    expect(preview.jobs.find((candidate) => candidate.jobId === job.jobId)?.action).toMatchObject({ kind: "skip", reason: expect.stringContaining("shared with rows outside the move") });
    expect(preview.members.find((member) => member.qitemId === selected)?.action).toMatchObject({ kind: "skip", reason: expect.stringContaining("detach it from this row") });

    const result = apply("move-shared-job");
    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.outcomes.find((outcome) => outcome.qitemId === selected)?.outcome).toBe("skipped");
    expect(result.jobOutcomes.find((outcome) => outcome.jobId === job.jobId)).toMatchObject({ outcome: "skipped", reason: expect.stringContaining("shared with rows outside the move") });
    expect([row(selected).destination_session, row(outside).destination_session, jobs.getById(job.jobId)!.targetSession]).toEqual([SOURCE, SOURCE, SOURCE]);
  });

  it("a shared conditional artifact job stays without creating a one-shot substitute or a wake", async () => {
    const job = jobs.register({ policy: "artifact-pool-ready", specYaml: `target: { session: ${SOURCE} }\ncontext: { pools: [] }\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const selected = await create();
    const outside = (await queue.create({ qitemId: "qitem-roster-ready-1123456789abcdef0123", sourceSession: "daemon@kernel",
      destinationSession: SOURCE, body: "information only", nudge: false } as never)).qitemId;
    queue.update({ qitemId: selected, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: x", wakeWatchdogId: job.jobId } as never);
    queue.update({ qitemId: outside, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: y", wakeWatchdogId: job.jobId } as never);
    queue.recordWatchdogWakeAttempt(job.jobId, "ok");
    const jobsBefore = count("watchdog_jobs"), outboxBefore = count("outbox_entries");

    const result = apply("move-shared-conditional");
    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.jobOutcomes.find((outcome) => outcome.jobId === job.jobId)).toMatchObject({ outcome: "skipped", reason: expect.stringContaining("shared with rows outside the move") });
    expect(result.outcomes.find((outcome) => outcome.qitemId === selected)).toMatchObject({ outcome: "skipped", reason: expect.stringContaining("detach it from this row") });
    expect([jobs.getById(job.jobId)!.targetSession, row(selected).destination_session]).toEqual([SOURCE, SOURCE]);
    expect(count("watchdog_jobs")).toBe(jobsBefore);
    expect(count("outbox_entries")).toBe(outboxBefore);
  });

  it("lists and leaves every non-recipient job class unchanged", async () => {
    const excluded: Array<{ policy: string; reason: string; extra?: Record<string, unknown>; registeredBySession?: string; specYaml?: string }> = [
      { policy: "context-usage-threshold", reason: "watches the seat", extra: { watchedFilePath: "/tmp/context.jsonl", thresholdBytes: 10 } },
      { policy: "workflow-keepalive", reason: "recipient is computed" },
      { policy: "periodic-reminder", reason: "daemon-managed", registeredBySession: "daemon@kernel" },
      { policy: "parked-owner-consumer", reason: "rig-derived" },
      // A continuity watch the daemon generated: registered by the daemon, with the materializer's marker and continuity mode.
      { policy: "context-usage-threshold", reason: "rig-derived", registeredBySession: "daemon@kernel", extra: { watchedFilePath: "/tmp/context.jsonl", thresholdBytes: 10 },
        specYaml: `policy: context-usage-threshold\ngenerated_by: continuity-policy-materializer\ncontinuity_mode: managed-compaction\ntarget:\n  session: ${SOURCE}\n` },
      { policy: "periodic-reminder", reason: "external target", specYaml: "target: [invalid" },
      { policy: "periodic-reminder", reason: "external job", registeredBySession: "external:ci" },
      { policy: "periodic-reminder", reason: "queue-controlled", specYaml: JSON.stringify({ policy: "periodic-reminder", target: { session: SOURCE },
        context: { queue_wait: { qitemId: "qitem-wait", blocker: null, initialSeconds: 60, maxSeconds: 600 } } }) },
    ];
    for (const [index, excludedJob] of excluded.entries()) {
      const job = jobs.register({ policy: excludedJob.policy, specYaml: excludedJob.specYaml ?? `policy: ${excludedJob.policy}\ntarget:\n  session: "${SOURCE}"\n`,
        targetSession: SOURCE, intervalSeconds: 600, registeredBySession: excludedJob.registeredBySession ?? SOURCE, ...excludedJob.extra });
      const preview = service.run({ source: SOURCE, destination: DEST, reason: "preview", actor: "operator@rig-a", dryRun: true });
      if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
      expect(preview.jobs.find((candidate) => candidate.jobId === job.jobId)?.action).toMatchObject({ kind: "skip", reason: expect.stringContaining(excludedJob.reason) });
      const result = apply(`excluded-job-${index}`);
      if (!result.ok || result.dryRun) throw new Error("move refused");
      expect(result.jobOutcomes.find((outcome) => outcome.jobId === job.jobId)).toMatchObject({ outcome: "skipped" });
      expect(jobs.getById(job.jobId)!.targetSession).toBe(SOURCE);
    }
  });

  // The maintainer's review of #4707, point 3: the materializer's marker in a reminder's text alone doesn't make it rig-owned.
  it("a reminder an operator registered whose message quotes the continuity materializer's marker moves like any other", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `policy: periodic-reminder\ntarget:\n  session: "${SOURCE}"\nmessage: "see generated_by: continuity-policy-materializer"\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    expect(job.specYaml).toContain("generated_by: continuity-policy-materializer");
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "preview", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    expect(preview.jobs.find((candidate) => candidate.jobId === job.jobId)?.action).toEqual({ kind: "move" });

    const result = apply("move-quoted-marker");

    if (!result.ok || result.dryRun) throw new Error("move refused");
    expect(result.jobOutcomes.find((outcome) => outcome.jobId === job.jobId)).toMatchObject({ outcome: "moved", targetSession: DEST });
    expect(jobs.getById(job.jobId)!.targetSession).toBe(DEST);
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

  it("an apply with a plan skips changed rows and never adds rows or watchdog jobs that arrived later", async () => {
    const steady = await create();
    const changing = await create(); park(changing);
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "p", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members, jobs: preview.jobs };
    queue.update({ qitemId: changing, actorSession: SOURCE, state: "blocked", blockedOn: "external:other", transitionNote: "continuation: y" } as never);
    const added = await create();
    const lateJob = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: new\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SENDER });

    const strict = apply("move-strict", { plan, strict: true });
    expect(strict).toMatchObject({ ok: false, code: "plan_changed" });
    const strictDrift = (strict as { drift: Array<{ qitemId?: string; jobId?: string; change: string }> }).drift;
    expect(strictDrift).toEqual(expect.arrayContaining([
      { qitemId: changing, change: "blocker changed" }, { qitemId: added, change: "arrived since the preview" },
      { jobId: lateJob.jobId, change: "arrived since the preview" },
    ]));
    expect(apply("move-swapped", { plan: { ...plan, destinationNodeId: plan.sourceNodeId } })).toMatchObject({ ok: false, code: "plan_seats_mismatch" });
    expect([steady, changing, added].map((id) => row(id).destination_session)).toEqual([SOURCE, SOURCE, SOURCE]);

    const lenient = apply("move-plan", { plan });
    if (!lenient.ok || lenient.dryRun) throw new Error("move refused");
    expect(row(steady).destination_session).toBe(DEST);
    expect(lenient.outcomes.find((o) => o.qitemId === changing)).toMatchObject({ outcome: "skipped" });
    expect(lenient.outcomes.find((o) => o.qitemId === changing)!.reason).toBe("changed since the preview: blocker changed");
    expect(lenient.notIncluded).toEqual([added]);
    expect(lenient.notIncludedJobs).toEqual([lateJob.jobId]);
    expect([changing, added].map((id) => row(id).destination_session)).toEqual([SOURCE, SOURCE]);
    expect(jobs.getById(lateJob.jobId)?.targetSession).toBe(SOURCE);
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

  it("a retry of a completed move that moved a job reads its recorded job outcome by the recorded seats after the source stops resolving", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: read back\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const pending = await create();
    const first = apply("move-done-job");
    if (!first.ok || first.dryRun) throw new Error("move refused");
    expect(first.jobOutcomes).toEqual([expect.objectContaining({ jobId: job.jobId, outcome: "moved", targetSession: DEST })]);
    nodeOf.delete(SOURCE);

    const retry = apply("move-done-job");

    expect(retry).toMatchObject({ ok: true, dryRun: false, retry: true, source: first.source, notIncludedJobs: [],
      outcomes: [{ qitemId: pending, outcome: "moved", alreadyRecorded: true }],
      jobOutcomes: [{ jobId: job.jobId, outcome: "moved", targetSession: DEST, alreadyRecorded: true }] });
    expect(jobs.getById(job.jobId)!.targetSession).toBe(DEST);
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

  it("finishes an attached row on retry when its watchdog job was already recorded as moved", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: retry attached row\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const qitemId = await create();
    queue.update({ qitemId, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: x",
      wakeWatchdogId: job.jobId } as never);
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "role moved", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId,
      members: preview.members, jobs: preview.jobs };
    const moveId = "move-job-first-retry-row";
    // The move records its accepted request and manifest; its member transaction is cut off before it commits.
    db.exec(`CREATE TRIGGER fail_attached_row BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id = '${qitemId}'
      BEGIN SELECT RAISE(ABORT, 'interrupted member transaction'); END`);
    expect(() => apply(moveId, { plan })).toThrow("interrupted member transaction");
    db.exec("DROP TRIGGER fail_attached_row");
    // An earlier attempt moved the job alone, then stopped before the row.
    expect(jobs.retargetForMove({ jobId: job.jobId, expectedTargetSession: SOURCE,
      expectedSpecHash: createHash("sha256").update(job.specYaml).digest("hex"), destinationSession: DEST })).toBe(true);
    db.prepare(`INSERT INTO seat_move_outcomes (move_id, member_id, outcome, detail_json, recorded_at)
      VALUES (?, ?, 'moved', ?, ?)`).run(moveId, `watchdog:${job.jobId}`, JSON.stringify({ jobId: job.jobId, outcome: "moved", targetSession: DEST }), new Date().toISOString());

    const retry = apply(moveId, { plan });

    if (!retry.ok || retry.dryRun) throw new Error("move refused");
    expect(retry.outcomes.find(outcome => outcome.qitemId === qitemId)).toMatchObject({ outcome: "moved" });
    expect([row(qitemId).destination_session, jobs.getById(job.jobId)!.targetSession]).toEqual([DEST, DEST]);
  });

  it("finishes the second attached row on retry when the job and the first row were already recorded as moved", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: retry two attached rows\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const [first, second] = [await create(), await create()];
    for (const qitemId of [first, second]) {
      queue.update({ qitemId, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: x",
        wakeWatchdogId: job.jobId } as never);
    }
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "role moved", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId,
      members: preview.members, jobs: preview.jobs };
    expect(plan.jobs?.find(planned => planned.jobId === job.jobId)).toMatchObject({ action: { kind: "move" } });
    const moveId = "move-job-first-row-retry-second";
    db.exec(`CREATE TRIGGER fail_attached_rows BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id IN ('${first}', '${second}')
      BEGIN SELECT RAISE(ABORT, 'interrupted member transaction'); END`);
    expect(() => apply(moveId, { plan })).toThrow("interrupted member transaction");
    db.exec("DROP TRIGGER fail_attached_rows");
    // An earlier attempt moved the job and the first row, then stopped before the second.
    expect(jobs.retargetForMove({ jobId: job.jobId, expectedTargetSession: SOURCE,
      expectedSpecHash: createHash("sha256").update(job.specYaml).digest("hex"), destinationSession: DEST })).toBe(true);
    db.prepare(`INSERT INTO seat_move_outcomes (move_id, member_id, outcome, detail_json, recorded_at)
      VALUES (?, ?, 'moved', ?, ?)`).run(moveId, `watchdog:${job.jobId}`, JSON.stringify({ jobId: job.jobId, outcome: "moved", targetSession: DEST }), new Date().toISOString());
    db.prepare("UPDATE queue_items SET destination_session = ? WHERE qitem_id = ?").run(DEST, first);
    db.prepare(`INSERT INTO seat_move_outcomes (move_id, member_id, outcome, detail_json, recorded_at)
      VALUES (?, ?, 'moved', ?, ?)`).run(moveId, `row:${first}`, JSON.stringify({ qitemId: first, outcome: "moved", state: "blocked" }), new Date().toISOString());

    const retry = apply(moveId, { plan });

    if (!retry.ok || retry.dryRun) throw new Error("move refused");
    expect(retry.outcomes.find(outcome => outcome.qitemId === second)).toMatchObject({ outcome: "moved" });
    expect([row(first).destination_session, row(second).destination_session, jobs.getById(job.jobId)!.targetSession]).toEqual([DEST, DEST, DEST]);
  });

  // The #4420 follow-up: on that retry one attached row changed since the move was accepted. The job's recorded move
  // stands, the changed row stays with its reason, and the row still eligible moves with the job.
  it("a retry keeps a job's recorded move when one remaining attached row changed, and moves the row still eligible", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: retry three attached rows\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const [first, changed, eligible] = [await create(), await create(), await create()];
    for (const qitemId of [first, changed, eligible]) {
      queue.update({ qitemId, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: x",
        wakeWatchdogId: job.jobId } as never);
    }
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "role moved", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId,
      members: preview.members, jobs: preview.jobs };
    const moveId = "move-job-first-row-one-changed";
    db.exec(`CREATE TRIGGER fail_attached_rows BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id IN ('${first}', '${changed}', '${eligible}')
      BEGIN SELECT RAISE(ABORT, 'interrupted member transaction'); END`);
    expect(() => apply(moveId, { plan })).toThrow("interrupted member transaction");
    db.exec("DROP TRIGGER fail_attached_rows");
    // An earlier attempt moved the job and the first row, then stopped; since then one row's blocker changed.
    expect(jobs.retargetForMove({ jobId: job.jobId, expectedTargetSession: SOURCE,
      expectedSpecHash: createHash("sha256").update(job.specYaml).digest("hex"), destinationSession: DEST })).toBe(true);
    db.prepare(`INSERT INTO seat_move_outcomes (move_id, member_id, outcome, detail_json, recorded_at)
      VALUES (?, ?, 'moved', ?, ?)`).run(moveId, `watchdog:${job.jobId}`, JSON.stringify({ jobId: job.jobId, outcome: "moved", targetSession: DEST }), new Date().toISOString());
    db.prepare("UPDATE queue_items SET destination_session = ? WHERE qitem_id = ?").run(DEST, first);
    db.prepare(`INSERT INTO seat_move_outcomes (move_id, member_id, outcome, detail_json, recorded_at)
      VALUES (?, ?, 'moved', ?, ?)`).run(moveId, `row:${first}`, JSON.stringify({ qitemId: first, outcome: "moved", state: "blocked" }), new Date().toISOString());
    db.prepare("UPDATE queue_items SET blocked_on = 'external:release' WHERE qitem_id = ?").run(changed);

    const retry = apply(moveId, { plan });

    if (!retry.ok || retry.dryRun) throw new Error("move refused");
    expect(retry.jobOutcomes.find(outcome => outcome.jobId === job.jobId)).toMatchObject({ outcome: "moved", alreadyRecorded: true });
    expect(retry.outcomes.find(outcome => outcome.qitemId === changed)).toMatchObject({ outcome: "skipped",
      reason: expect.stringContaining("changed since the move was accepted") });
    expect(retry.outcomes.find(outcome => outcome.qitemId === eligible)).toMatchObject({ outcome: "moved" });
    expect([row(first).destination_session, row(changed).destination_session, row(eligible).destination_session,
      jobs.getById(job.jobId)!.targetSession]).toEqual([DEST, SOURCE, DEST, DEST]);
  });

  it("a retry of a move accepted before jobs could move is the same request, with its plan or one with no jobs; its row outcomes recorded then count", async () => {
    const [first, second] = [await create(), await create()];
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "role moved", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    // A dry run from before jobs could move gave no job list.
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members };
    const moveId = "move-before-jobs";
    db.exec(`CREATE TRIGGER fail_second_row BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id = '${second}'
      BEGIN SELECT RAISE(ABORT, 'interrupted member transaction'); END`);
    expect(() => apply(moveId, { plan })).toThrow("interrupted member transaction");
    db.exec("DROP TRIGGER fail_second_row");
    // As that build recorded the move: a manifest with no job lists, and the first row's outcome under its own id.
    db.prepare("UPDATE seat_move_attempts SET manifest_json = json_remove(manifest_json, '$.jobs', '$.notIncludedJobs') WHERE move_id = ?").run(moveId);
    expect(JSON.parse((db.prepare("SELECT manifest_json FROM seat_move_attempts WHERE move_id = ?").get(moveId) as { manifest_json: string }).manifest_json))
      .not.toHaveProperty("jobs");
    queue.routeToFallback(first, DEST, "moved by the earlier attempt");
    db.prepare(`INSERT INTO seat_move_outcomes (move_id, member_id, outcome, detail_json, recorded_at)
      VALUES (?, ?, 'moved', ?, ?)`).run(moveId, first, JSON.stringify({ qitemId: first, outcome: "moved", state: "pending" }), new Date().toISOString());

    expect(apply(moveId, { reason: "changed request", plan })).toMatchObject({ ok: false, code: "move_id_reused" });
    expect(apply(moveId, { plan: { ...plan, jobs: [{ jobId: "job-x", policy: "periodic-reminder", targetSession: SOURCE, recipientSession: SOURCE,
      specHash: "x", attachments: [], action: { kind: "move" } }] } })).toMatchObject({ ok: false, code: "move_id_reused" });
    const retry = apply(moveId, { plan: { ...plan, jobs: [] } });

    if (!retry.ok || retry.dryRun) throw new Error("retry refused");
    expect(retry.retry).toBe(true);
    expect(retry.outcomes).toHaveLength(2);
    expect(retry.outcomes.find((o) => o.qitemId === first)).toMatchObject({ outcome: "moved", alreadyRecorded: true });
    expect(retry.outcomes.find((o) => o.qitemId === second)).toMatchObject({ outcome: "moved" });
    expect(retry.outcomes.find((o) => o.qitemId === second)).not.toHaveProperty("alreadyRecorded");
    expect(retry.jobOutcomes).toEqual([]);
    expect([first, second].map((id) => row(id).destination_session)).toEqual([DEST, DEST]);
    const again = apply(moveId, { plan });
    if (!again.ok || again.dryRun) throw new Error("retry refused");
    expect(again.outcomes.map((o) => [o.qitemId, o.outcome, o.alreadyRecorded]).sort()).toEqual([[first, "moved", true], [second, "moved", true]].sort());
  });

  // The maintainer's review of #4707, point 2: the earlier version skipped a row an attached watchdog job wakes, in its own
  // words. A strict move it accepted and that stopped before any row outcome was recorded is retried after the upgrade.
  it("a strict retry of an unfinished move the earlier version accepted keeps its attached-watchdog skip while the row and wake are unchanged", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: earlier skip\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: "daemon@kernel" });
    const parked = await create();
    queue.update({ qitemId: parked, actorSession: SOURCE, state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: x", wakeWatchdogId: job.jobId } as never);
    const peer = await create();
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "role moved", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    const nodes = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId };
    const moveId = "move-earlier-strict";
    db.exec(`CREATE TRIGGER fail_peer_earlier BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id = '${peer}'
      BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    expect(() => apply(moveId, { plan: { ...nodes, members: preview.members, jobs: preview.jobs }, strict: true })).toThrow("injected failure");
    db.exec("DROP TRIGGER fail_peer_earlier");
    expect(count("seat_move_outcomes")).toBe(0);
    // As the earlier version recorded it: its plan (no job list) with its own words for the skip, in the request's plan
    // digest and in the manifest's members, and no job lists in the manifest.
    const earlierReason = `attached watchdog job ${job.jobId} wakes this row; move or detach it first (moving jobs comes in a later version)`;
    const earlier: SeatMovePlan = { ...nodes, members: preview.members.map((m) => m.qitemId === parked ? { ...m, action: { kind: "skip", reason: earlierReason } } : m) };
    const recorded = earlier.members.map(({ check: _check, blockedOn: _blockedOn, ...m }) => m);
    const attempt = db.prepare("SELECT request_json, manifest_json FROM seat_move_attempts WHERE move_id = ?").get(moveId) as { request_json: string; manifest_json: string };
    const request = JSON.parse(attempt.request_json);
    request.planDigest = createHash("sha256").update(canonicalJson(recorded)).digest("hex").slice(0, 32);
    const { jobs: _jobs, notIncludedJobs: _notIncludedJobs, ...manifest } = JSON.parse(attempt.manifest_json);
    db.prepare("UPDATE seat_move_attempts SET request_json = ?, manifest_json = ? WHERE move_id = ?")
      .run(canonicalJson(request), JSON.stringify({ ...manifest, members: recorded }), moveId);

    const result = apply(moveId, { plan: earlier, strict: true });

    if (!result.ok || result.dryRun) throw new Error(`strict retry refused: ${JSON.stringify(result)}`);
    expect(result.retry).toBe(true);
    expect(result.outcomes.find((o) => o.qitemId === peer)).toMatchObject({ outcome: "moved" });
    expect(result.outcomes.find((o) => o.qitemId === parked)).toMatchObject({ outcome: "skipped" });
    expect([row(parked).destination_session, row(peer).destination_session, jobs.getById(job.jobId)!.targetSession]).toEqual([SOURCE, DEST, SOURCE]);
    // Only that version's words, for the job the row's watchdog wake names, and only while the row would still be skipped.
    const plannedEarlier = earlier.members.find((m) => m.qitemId === parked)!;
    const nowSkip = preview.members.find((m) => m.qitemId === parked)!;
    expect(nowSkip.action).toMatchObject({ kind: "skip", reason: expect.stringContaining(`attached watchdog job ${job.jobId} stays`) });
    expect(seatMoveMemberChange(plannedEarlier, nowSkip)).toBeNull();
    expect(seatMoveMemberChange(plannedEarlier, { ...nowSkip, action: { kind: "move", wake: "watchdog_follows" } })).toBe("planned action changed");
    expect(seatMoveMemberChange({ ...plannedEarlier, action: { kind: "skip", reason: earlierReason.replace(job.jobId, "job-other") } }, nowSkip)).toBe("planned action changed");
    const timerWake = { ...nowSkip.wake!, kind: "timer" };
    expect(seatMoveMemberChange({ ...plannedEarlier, wake: timerWake }, { ...nowSkip, wake: timerWake })).toBe("planned action changed");
    // A fired non-repeating wake stays non-live when its stopped job is resumed, so the wake facts read unchanged
    // while the row goes from moving on its event gate to skipping: that is still the wake changing (#5094).
    const firedWake = { ...nowSkip.wake!, phase: "fired", live: false };
    const plannedMove = { ...nowSkip, wake: firedWake, action: { kind: "move", wake: "none" } } as typeof nowSkip;
    expect(seatMoveMemberChange(plannedMove, { ...nowSkip, wake: firedWake })).toBe("wake changed");
    // The same resume when the job is eligible to move: the row now moves with its watchdog following instead of
    // skipping, and that is still the wake changing, not a planned-action change.
    expect(seatMoveMemberChange(plannedMove, { ...nowSkip, wake: firedWake, action: { kind: "move", wake: "watchdog_follows" } })).toBe("wake changed");
    expect(seatMoveMemberChange(plannedMove, plannedMove)).toBeNull();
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
  it("a plan's watchdog job that isn't as the dry run gave it is refused whole before anything is recorded; the clean plan applies", async () => {
    const job = jobs.register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: check the plan\n`,
      targetSession: SOURCE, intervalSeconds: 600, registeredBySession: SOURCE });
    const qitemId = await create();
    const preview = service.run({ source: SOURCE, destination: DEST, reason: "role moved", actor: "operator@rig-a", dryRun: true });
    if (!preview.ok || !preview.dryRun) throw new Error("not a dry run");
    const planned = preview.jobs.find((j) => j.jobId === job.jobId)!;
    expect(planned).toMatchObject({ action: { kind: "move" }, check: expect.any(String) });
    const plan: SeatMovePlan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId, members: preview.members, jobs: preview.jobs };
    const { check: _check, ...unchecked } = planned;
    const bad: unknown[][] = [[{ ...planned, targetSession: DEST }], [unchecked], [{ ...planned, attachments: "none" }], [planned, planned],
      [{ ...planned, action: { kind: "skip" } }]];
    bad.forEach((badJobs, i) => {
      expect(apply(`move-bad-job-${i}`, { plan: { ...plan, jobs: badJobs as never } })).toMatchObject({ ok: false, code: "invalid_plan" });
    });
    expect(count("seat_move_attempts")).toBe(0);
    expect([row(qitemId).destination_session, jobs.getById(job.jobId)!.targetSession]).toEqual([SOURCE, SOURCE]);

    const applied = apply("move-clean-job-plan", { plan, strict: true });

    if (!applied.ok || applied.dryRun) throw new Error("move refused");
    expect(applied.jobOutcomes).toEqual([expect.objectContaining({ jobId: job.jobId, outcome: "moved", targetSession: DEST })]);
    expect([row(qitemId).destination_session, jobs.getById(job.jobId)!.targetSession]).toEqual([DEST, DEST]);
    const manifest = JSON.parse((db.prepare("SELECT manifest_json FROM seat_move_attempts WHERE move_id = 'move-clean-job-plan'").get() as { manifest_json: string }).manifest_json);
    expect(manifest.jobs).toEqual([expect.objectContaining({ jobId: job.jobId })]);
    expect(manifest.jobs[0]).not.toHaveProperty("check");
  });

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
  let queueRepo: QueueRepository;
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
    queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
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

  it("rolls back an interrupted route apply and completes that same accepted plan on retry", async () => {
    const makeRow = async () => (await queueRepo.create({ sourceSession: "operator@rig-a", destinationSession: SOURCE,
      body: "route work", nudge: false } as never)).qitemId;
    const first = await makeRow(), second = await makeRow();
    queueRepo.claim({ qitemId: first, destinationSession: SOURCE });
    queueRepo.claim({ qitemId: second, destinationSession: SOURCE });
    const previewResponse = await post({ source: SOURCE, destination: DEST, reason: "route move", dryRun: true });
    const preview = await previewResponse.json() as { source: { nodeId: string }; destination: { nodeId: string }; members: unknown[]; jobs: unknown[] };
    const plan = { sourceNodeId: preview.source.nodeId, destinationNodeId: preview.destination.nodeId,
      members: preview.members, jobs: preview.jobs };
    db.exec(`CREATE TRIGGER fail_route_second BEFORE UPDATE OF destination_session ON queue_items WHEN OLD.qitem_id = '${second}'
      BEGIN SELECT RAISE(ABORT, 'route apply interrupted'); END`);
    const interrupted = await post({ source: SOURCE, destination: DEST, reason: "route move", moveId: "route-move-retry", strict: true, plan });
    expect(interrupted.status).toBe(500);
    db.exec("DROP TRIGGER fail_route_second");
    const unchanged = db.prepare("SELECT destination_session FROM queue_items WHERE qitem_id IN (?, ?) ORDER BY qitem_id").all(first, second) as Array<{ destination_session: string }>;
    expect(unchanged.every(row => row.destination_session === SOURCE)).toBe(true);

    const retry = await post({ source: SOURCE, destination: DEST, reason: "route move", moveId: "route-move-retry", strict: true, plan });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ ok: true, retry: true, outcomes: expect.arrayContaining([
      expect.objectContaining({ qitemId: first, outcome: "moved" }), expect.objectContaining({ qitemId: second, outcome: "moved" }),
    ]) });
  });

  it("previews a move to a stopped seat in another rig with job candidates, reports nothing to move for the same seat, and refuses an unknown seat, a missing move id and a malformed job plan", async () => {
    const job = new WatchdogJobsRepository(db).register({ policy: "periodic-reminder", specYaml: `target: { session: ${SOURCE} }\nmessage: check\n`,
      targetSession: SOURCE, intervalSeconds: 60, registeredBySession: SENDER });
    const preview = await post({ source: SOURCE, destination: DEST, dryRun: true });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ ok: true, dryRun: true, source: { session: SOURCE }, destination: { session: DEST }, members: [],
      jobs: [expect.objectContaining({ jobId: job.jobId, policy: "periodic-reminder", action: { kind: "move" } })] });
    const badPlan = await post({ source: SOURCE, destination: DEST, moveId: "bad-job-plan",
      plan: { sourceNodeId: "source", destinationNodeId: "destination", members: [], jobs: "invalid" } });
    expect(badPlan.status).toBe(400);
    expect(await badPlan.json()).toMatchObject({ ok: false, code: "invalid_plan" });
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

    // A reminder to the shared address has no claim to show whose it is: it stays, as such a row does.
    it("N8: a reminder job whose recipient is the shared address stays, listed with the reason, in preview and apply alike", async () => {
      await later({ logicalId: "p.a-b", physical: "local-pab" });
      const job = jobs.register({ policy: "periodic-reminder", specYaml: "target: { session: p-a-b@team }\nmessage: check\n",
        targetSession: "p-a-b@team", intervalSeconds: 600, registeredBySession: "lead@team" });
      const { preview, applied } = await both("move-shared-job") as unknown as {
        preview: { jobs: Array<{ jobId: string; action: { kind: string; reason?: string } }> };
        applied: { jobOutcomes: Array<{ jobId: string; outcome: string; reason?: string }> } };
      const reason = expect.stringMatching(/also derived by p\.a-b@team \(archived rig\); the job can't be shown to be this seat's/);
      expect(preview.jobs).toEqual([expect.objectContaining({ jobId: job.jobId, action: { kind: "skip", reason } })]);
      expect(applied.jobOutcomes).toEqual([expect.objectContaining({ jobId: job.jobId, outcome: "skipped", reason })]);
      expect(jobs.getById(job.jobId)).toMatchObject({ targetSession: "p-a-b@team" });
    });

    // The #4420 follow-up: the move rewrites the job's stored target too, so a stored target at the shared address keeps
    // the job here as its recipient would, though the spec names the seat's own physical name (as in N3).
    it("N8b: a reminder job whose stored target is the shared address stays, listed with the reason, in preview and apply alike", async () => {
      await later({ logicalId: "p.a-b", physical: "local-pab" }, "new-pab");
      const job = jobs.register({ policy: "periodic-reminder", specYaml: "target: { session: new-pab }\nmessage: check\n",
        targetSession: "p-a-b@team", intervalSeconds: 600, registeredBySession: "lead@team" });
      const { preview, applied } = await both("move-shared-stored-target") as unknown as {
        preview: { jobs: Array<{ jobId: string; action: { kind: string; reason?: string } }> };
        applied: { jobOutcomes: Array<{ jobId: string; outcome: string; reason?: string }> } };
      const reason = expect.stringMatching(/^stored target p-a-b@team is also derived by p\.a-b@team \(archived rig\); the job can't be shown to be this seat's$/);
      expect(preview.jobs).toEqual([expect.objectContaining({ jobId: job.jobId, action: { kind: "skip", reason } })]);
      expect(applied.jobOutcomes).toEqual([expect.objectContaining({ jobId: job.jobId, outcome: "skipped", reason })]);
      expect(jobs.getById(job.jobId)).toMatchObject({ targetSession: "p-a-b@team", specYaml: "target: { session: new-pab }\nmessage: check\n" });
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
