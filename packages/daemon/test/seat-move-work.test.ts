// #4420 `rig seat move-work`, slice 1: a seat's open queue rows move to a differently named seat on this daemon (here
// in another rig). Rows keep their ids, states, claims, blockers, continuations and history; the move is one recorded
// transition. A pending row gets its wake, an in-progress row keeps its claim and the claimant's generation stamp, a
// blocked row keeps its wake (an owed one-shot timer is re-armed for the destination with the same deadline, a
// repeating wait follows the row and survives the source occupant's retirement). A moved in-progress row's reason says
// the work may be under way at the source; no wake goes for it. A dry run writes nothing; an apply commits the accepted
// member list first, so a retry with the same move id never moves new work, and a failure while moving leaves nothing moved.
// Real queue, outbox, watchdog and session repositories and the real occupant invalidator, on the full schema.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { withWatchdogReceipts } from "../src/domain/watchdog-delivery-receipts.js";
import { DefaultOccupantInvalidator } from "../src/domain/occupant-invalidator.js";
import { SeatMoveWorkService, type SeatMovePlan, type SeatResolution } from "../src/domain/seat-move-work.js";
import { eraseQueue } from "../src/domain/queue-erasure.js";
import { OPENRIG_SENDER } from "../src/lib/pane-envelope.js";
import { Hono } from "hono";
import { createFullTestDb, mockTmuxAdapter } from "./helpers/test-app.js";
import { seatRoutes } from "../src/routes/seat.js";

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
    db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS);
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

  it("refuses an unknown seat, an apply without a move id, and a malformed plan before recording it", () => {
    expect(service.run({ source: SOURCE, destination: "nobody@rig-b", reason: "x", actor: "a", moveId: "m" })).toMatchObject({ ok: false, code: "seat_not_found" });
    expect(service.run({ source: SOURCE, destination: DEST, reason: "x", actor: "a" })).toMatchObject({ ok: false, code: "move_id_required" });
    const nodes = { sourceNodeId: nodeOf.get(SOURCE)!, destinationNodeId: nodeOf.get(DEST)! };
    const dup = { qitemId: "qitem-x", state: "pending", action: { kind: "move", wake: "pending_wake" } };
    for (const members of [[null], [{}], [{ qitemId: "qitem-x", state: "pending" }], [dup, dup]]) {
      expect(service.run({ source: SOURCE, destination: DEST, reason: "x", actor: "a", moveId: "m-bad", plan: { ...nodes, members: members as never } }))
        .toMatchObject({ ok: false, code: "invalid_plan" });
    }
    expect(count("seat_move_attempts")).toBe(0);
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
