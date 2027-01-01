import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { queueTransitionsArchiveSchema } from "../src/db/migrations/054_queue_transitions_archive.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { queueItemEvidenceRefSchema } from "../src/db/migrations/048_queue_item_evidence_ref.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { occupantGenerationStampsSchema } from "../src/db/migrations/063_occupant_generation_stamps.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import {
  QueueRepository,
  QueueRepositoryError,
  classifyNudgeFailure,
  handoffSuccessorTags,
  hasLinkedSuccessor,
  namesPlace,
  placeTagOf,
} from "../src/domain/queue-repository.js";
import { DONE_CLOSURE_REASONS } from "@openrig/work-rules/hot-potato-enforcer";
import { missionControlActionsSchema } from "../src/db/migrations/037_mission_control_actions.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { DefaultOccupantInvalidator } from "../src/domain/occupant-invalidator.js";
import type { PersistedEvent } from "../src/domain/types.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("QueueRepository", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;
  let captured: PersistedEvent[];

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, outboxEntriesSchema]);
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus);
    // W1 MF2: a nudge-intended terminal handoff now requires an attached wake-intent
    // store (production always wires one at startup) — mirror that in the harness.
    repo.attachOutbox(new OutboxHandler(db));
    captured = [];
    bus.subscribe((e) => captured.push(e));
  });

  afterEach(() => db.close());

  it("create stamps qitem_id + transition + queue.created event", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig-a",
      destinationSession: "bob@rig-b",
      body: "do the thing",
    });
    expect(item.qitemId).toMatch(/^qitem-\d{14}-[a-f0-9]{8}$/);
    expect(item.state).toBe("pending");
    expect(item.priority).toBe("routine");
    expect(captured.some((e) => e.type === "queue.created")).toBe(true);
    const transitions = repo.transitionLog.listForQitem(item.qitemId);
    expect(transitions).toHaveLength(1);
    expect(transitions[0]!.state).toBe("pending");
  });

  // 0.5.1-54 DR-1 — surface create-path failed-nudge strands. last_nudge_result is written but never
  // queried, so a create whose nudge FAILED (`failed:<msg>`) is invisible (the sender believes delivery
  // succeeded; the destination was never woken). findUndelivered surfaces exactly that class:
  // state='pending' AND last_nudge_result LIKE 'failed:%'. V1-ONLY, no false-positive mode — a delivered
  // row and a never-attempted (NULL) cold-park are both excluded; the never-attempted class stays deferred
  // behind a forward create-time intent bit (FP-dominated). DR-1 only READS (no retry, no unwind).
  it("DR-1 findUndelivered: surfaces pending failed:% strands, excludes delivered + never-attempted", async () => {
    const failed = await repo.create({ sourceSession: "a@rig", destinationSession: "b@rig", body: "failed nudge" });
    repo.recordNudgeAttempt(failed.qitemId, "failed:Session 'b@rig' not found");
    const delivered = await repo.create({ sourceSession: "a@rig", destinationSession: "b@rig", body: "delivered" });
    repo.recordNudgeAttempt(delivered.qitemId, "verified");
    // never-attempted: this harness has no transport → maybeNudge no-ops → last_nudge_result stays NULL.
    const neverAttempted = await repo.create({ sourceSession: "a@rig", destinationSession: "b@rig", body: "cold park" });
    const ids = repo.findUndelivered().map((s) => s.qitemId);
    expect(ids, "(a) the failed-nudge strand is surfaced").toContain(failed.qitemId);
    expect(ids, "(b) V1-only: a delivered row is NOT surfaced").not.toContain(delivered.qitemId);
    expect(ids, "(b) never-attempted (NULL) cold-park is NOT surfaced").not.toContain(neverAttempted.qitemId);
    // (c) the nudge-does-NOT-unwind invariant: DR-1 only READS — surfacing a strand must not mutate it.
    const after = repo.getById(failed.qitemId)!;
    expect(after.state, "(c) surfacing does not unwind/close the durable row").toBe("pending");
    expect(after.lastNudgeResult, "(c) the failure record is untouched by the read").toContain("failed:");
  });

  // 0.5.1-54 DR-1 classifier fold (PM ruling) — label a strand transient vs permanent-topology so the
  // count is actionable. permanent-topology = the destination is not resolvable on THIS daemon ("not
  // found"), route to the addressing family, NOT retry. transient = a live seat refused this attempt.
  it("DR-1 classifyNudgeFailure: three POSITIVE classes + null; an unrecognized failure is UNKNOWN, never a silent transient", () => {
    expect(classifyNudgeFailure("failed:Session 'operator-agent@kernel' not found. Check available sessions"), "not-found = unresolvable on this daemon").toBe("permanent-topology");
    expect(classifyNudgeFailure("failed:Refused: 'orch-advisor@v-openrig-build' is at an interactive prompt"), "a live seat refusing this attempt is transient").toBe("transient");
    expect(classifyNudgeFailure("failed:timeout after 5000ms"), "a timeout to a resolvable seat is transient").toBe("transient");
    // The ship-block assertion (PM ruling): an unrecognized failure text is NEITHER known class. It must
    // NOT collapse into transient (that would assert a claim the text does not support). If someone later
    // re-defaults the unmatched case to a known class, THIS fires.
    expect(classifyNudgeFailure("failed:ECONNRESET writing to socket"), "an unrecognized failure is unknown, not a silent transient").toBe("unknown");
    expect(classifyNudgeFailure("failed:"), "a bare failure with no detail is unknown, not transient").toBe("unknown");
    expect(classifyNudgeFailure("verified"), "a delivered result is not a failure").toBeNull();
    expect(classifyNudgeFailure(null), "no nudge record is not a failure").toBeNull();
  });

  it("create rejects unknown rig when validateRig denies", async () => {
    const strictRepo = new QueueRepository(db, bus, {
      validateRig: (s) => s.endsWith("@known-rig"),
    });
    await expect(
      strictRepo.create({
        sourceSession: "alice@known-rig",
        destinationSession: "bob@phantom-rig",
        body: "x",
      })
    ).rejects.toThrow(/unknown rig/);
  });

  it("claim transitions pending → in-progress and computes closure_required_at from tier", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
      tier: "fast",
    });
    const claimed = repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    expect(claimed.state).toBe("in-progress");
    expect(claimed.claimedAt).toBeTruthy();
    expect(claimed.closureRequiredAt).toBeTruthy();
    expect(captured.some((e) => e.type === "queue.claimed")).toBe(true);
  });

  describe("lastNudgeResult presents a claim over an unconfirmed wake (#165)", () => {
    const createRow = () => repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
    const storedResult = (qitemId: string) =>
      (db.prepare("SELECT last_nudge_result FROM queue_items WHERE qitem_id = ?").get(qitemId) as { last_nudge_result: string | null }).last_nudge_result;

    it("wake then claim: an unconfirmed result reads claimed, definite ones are kept, the wire result is stored", async () => {
      const results: Array<[string, string]> = [
        ["delivered-ack-pending", "claimed"],
        ["indeterminate:send timed out", "claimed"],
        ["verified", "verified"],
        ["failed:Session 'bob@rig' not found", "failed:Session 'bob@rig' not found"],
        ["retained:typing_guard", "retained:typing_guard"],
        ["gateway-owned:slack", "gateway-owned:slack"],
      ];
      for (const [recorded, expected] of results) {
        const item = await createRow();
        repo.recordNudgeAttempt(item.qitemId, recorded);
        expect(repo.getById(item.qitemId)!.lastNudgeResult).toBe(recorded);
        const claimed = repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
        expect(claimed.lastNudgeResult).toBe(expected);
        expect(claimed.lastNudgeWireResult).toBe(recorded);
        expect(storedResult(item.qitemId)).toBe(recorded);
      }
      const unnudged = await createRow();
      db.prepare("UPDATE queue_items SET last_nudge_result = NULL WHERE qitem_id = ?").run(unnudged.qitemId);
      expect(repo.claim({ qitemId: unnudged.qitemId, destinationSession: "bob@rig" }).lastNudgeResult).toBeNull();
    });

    it("claim then wake: a wake recorded on a claimed row reads claimed", async () => {
      const item = await createRow();
      repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
      repo.recordNudgeAttempt(item.qitemId, "delivered-ack-pending");
      const row = repo.getById(item.qitemId)!;
      expect(row.lastNudgeResult).toBe("claimed");
      expect(row.lastNudgeWireResult).toBe("delivered-ack-pending");
    });

    it("a re-wake after the claim is stored as sent and still presented against the claim", async () => {
      const item = await createRow();
      repo.recordNudgeAttempt(item.qitemId, "delivered-ack-pending");
      repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
      repo.recordNudgeAttempt(item.qitemId, "indeterminate:pane render unconfirmed");
      expect(storedResult(item.qitemId)).toBe("indeterminate:pane render unconfirmed");
      expect(repo.getById(item.qitemId)!.lastNudgeResult).toBe("claimed");
      repo.recordNudgeAttempt(item.qitemId, "failed:Session 'bob@rig' not found");
      expect(repo.getById(item.qitemId)!.lastNudgeResult).toBe("failed:Session 'bob@rig' not found");
    });

    it("unclaim returns the row to its wire result", async () => {
      const item = await createRow();
      repo.recordNudgeAttempt(item.qitemId, "delivered-ack-pending");
      repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
      const unclaimed = repo.unclaim(item.qitemId, "bob@rig", "handing back");
      expect(unclaimed.lastNudgeResult).toBe("delivered-ack-pending");
      expect(unclaimed.lastNudgeWireResult).toBe("delivered-ack-pending");
    });
  });

  it("claim rejects mismatched destination", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    });
    expect(() => repo.claim({ qitemId: item.qitemId, destinationSession: "carol@rig" })).toThrow(
      /destination/
    );
  });

  it("R2: update emits queue.updated event with fromState + toState + closure metadata", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    captured.length = 0;
    repo.update({
      qitemId: item.qitemId,
      actorSession: "bob@rig",
      state: "done",
      closureReason: "no-follow-on",
      transitionNote: "wrapping up",
    });
    const updateEvents = captured.filter((e) => e.type === "queue.updated");
    expect(updateEvents).toHaveLength(1);
    const evt = updateEvents[0]! as {
      qitemId: string;
      fromState: string;
      toState: string;
      closureReason: string | null;
      closureTarget: string | null;
      actorSession: string;
    };
    expect(evt.qitemId).toBe(item.qitemId);
    expect(evt.fromState).toBe("in-progress");
    expect(evt.toState).toBe("done");
    expect(evt.closureReason).toBe("no-follow-on");
    expect(evt.actorSession).toBe("bob@rig");
  });

  it("R2: update emits queue.updated for blocked transition (fromState=pending, toState=blocked)", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    });
    captured.length = 0;
    repo.update({
      qitemId: item.qitemId,
      actorSession: "bob@rig",
      state: "blocked",
      transitionNote: "blocked on dep",
    });
    const evt = captured.find((e) => e.type === "queue.updated") as { fromState: string; toState: string } | undefined;
    expect(evt).toBeDefined();
    expect(evt!.fromState).toBe("pending");
    expect(evt!.toState).toBe("blocked");
  });

  // 0.5.1-53 Atom 1b(i) — clear-on-exit. ROOT CAUSE: the update SET writes
  // `blocked_on = COALESCE(?, blocked_on)`, so exiting `blocked` (input.blockedOn=null)
  // PRESERVES the old blocker. A non-blocked row must NEVER carry a blocker — a stale
  // blocked_on is a dead-blocker strand (nothing audits it; the desk sat on one for hours).
  it("Atom 1b(i): exiting blocked CLEARS blocked_on (no stale dead-blocker)", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker" });
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    // Park it on the blocker qitem.
    repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: blocker.qitemId });
    expect(repo.getById(item.qitemId)!.blockedOn).toBe(blocker.qitemId);
    // Exit blocked (unpark). RED at base: blocked_on still reads the blocker (COALESCE preserved it).
    repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "in-progress" });
    expect(repo.getById(item.qitemId)!.blockedOn, "a non-blocked row must not carry a blocker").toBeNull();
  });

  // 0.5.1-53 Atom 1b(ii) — validate-at-park. A park on a QITEM-reference blocker must name a real,
  // LIVE blocker; a nonexistent or terminal blocker is a dead-blocker park that can never self-clear
  // (the exact 21-22 day strands). Scoped to qitem-refs ("qitem-…"): human-seat blockers (member@rig)
  // and bare gate-names ("external-gate", handled by Atom 1a) are NOT validated here.
  it("Atom 1b(ii): parking on a NONEXISTENT qitem blocker is refused loud", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    try {
      repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: "qitem-19990101000000-deadbeef" });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QueueRepositoryError);
      expect((err as QueueRepositoryError).code).toBe("blocker_not_found");
    }
  });

  it("Atom 1b(ii): parking on a TERMINAL (done) qitem blocker is refused loud", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker" });
    repo.claim({ qitemId: blocker.qitemId, destinationSession: "bob@rig" });
    repo.update({ qitemId: blocker.qitemId, actorSession: "bob@rig", state: "done", closureReason: "no-follow-on" });
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    try {
      repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: blocker.qitemId });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QueueRepositoryError);
      expect((err as QueueRepositoryError).code).toBe("blocker_not_live");
    }
  });

  // #4868 — a blocker that is neither a typed gate nor a person is looked up by its full id, whatever its prefix. A row
  // created with a custom id (`rig queue create --id fc-…`) is a real queue row, so a park on it gets the same liveness
  // check as a park on `qitem-…`; a name with no local row is still accepted, as before.
  it("#4868: parking on a TERMINAL local row with a custom id is refused, as for a qitem- id", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker", qitemId: "fc-4868-done-blocker" });
    repo.claim({ qitemId: blocker.qitemId, destinationSession: "bob@rig" });
    repo.update({ qitemId: blocker.qitemId, actorSession: "bob@rig", state: "done", closureReason: "no-follow-on" });
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    let caught: unknown;
    try {
      repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: "fc-4868-done-blocker" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(QueueRepositoryError);
    expect((caught as QueueRepositoryError).code).toBe("blocker_not_live");
    expect((caught as QueueRepositoryError).meta).toMatchObject({ rejectedBlocker: "fc-4868-done-blocker", blockerState: "done" });
    expect(repo.getById(item.qitemId)!.state, "the refused park writes nothing").toBe("pending");
  });

  it("#4868: parking on a LIVE local row with a custom id is accepted, and a custom id with no local row still is", async () => {
    await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker", qitemId: "fc-4868-live-blocker" });
    const onLive = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    repo.update({ qitemId: onLive.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: "fc-4868-live-blocker" });
    expect(repo.getById(onLive.qitemId)).toMatchObject({ state: "blocked", blockedOn: "fc-4868-live-blocker" });

    const onAbsent = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    repo.update({ qitemId: onAbsent.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: "fc-4868-not-here" });
    expect(repo.getById(onAbsent.qitemId)).toMatchObject({ state: "blocked", blockedOn: "fc-4868-not-here" });
  });

  // A caller's own id can be blank (spaces only): that row is a queue item like any other, so a park on it gets the same
  // liveness check, and only a blank name no row answers to is the blank blocker with its own advice.
  it("a row whose custom id is only spaces is a blocker like any other: a park on it closed is refused, live is kept and released by its close", async () => {
    const blankId = "   ";
    await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker", qitemId: blankId });
    expect(repo.getById(blankId)).toMatchObject({ qitemId: blankId, state: "pending" });
    // Live: the park is kept, and the blocker's close releases it, as for any local item.
    const onLive = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    repo.update({ qitemId: onLive.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: blankId });
    expect(repo.getById(onLive.qitemId)).toMatchObject({ state: "blocked", blockedOn: blankId });
    repo.claim({ qitemId: blankId, destinationSession: "bob@rig" });
    repo.update({ qitemId: blankId, actorSession: "bob@rig", state: "done", closureReason: "no-follow-on" });
    expect(repo.getById(onLive.qitemId)!.state, "released by its blocker's close").toBe("pending");
    // Closed: a new park on it is refused, as on a closed qitem- or custom id; it would never be released.
    const onClosed = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    let caught: unknown;
    try {
      repo.update({ qitemId: onClosed.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: blankId });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(QueueRepositoryError);
    expect((caught as QueueRepositoryError).code).toBe("blocker_not_live");
    expect((caught as QueueRepositoryError).meta).toMatchObject({ rejectedBlocker: blankId, blockerState: "done" });
    expect(repo.getById(onClosed.qitemId)!.state, "the refused park writes nothing").toBe("pending");
    // A blank name with no row is still the blank blocker: the park is kept (its advice is the route's).
    const onUnmatched = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    repo.update({ qitemId: onUnmatched.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: "  " });
    expect(repo.getById(onUnmatched.qitemId)).toMatchObject({ state: "blocked", blockedOn: "  " });
  });

  // 0.5.1-53 Atom 1b(iii) — propagate-completion. blocked_on PROMISES "A waits until B completes";
  // that promise never fired (the desk sat on a done blocker for hours). When B reaches a terminal
  // state, the rows blocked ON it must auto-unpark — the semantic blocked_on always owed.
  it("Atom 1b(iii): terminalizing a blocker auto-unparks the rows blocked on it", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker" });
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: blocker.qitemId });
    expect(repo.getById(item.qitemId)!.state).toBe("blocked");
    // Complete the blocker.
    repo.claim({ qitemId: blocker.qitemId, destinationSession: "bob@rig" });
    repo.update({ qitemId: blocker.qitemId, actorSession: "bob@rig", state: "done", closureReason: "no-follow-on" });
    // RED at 1b(ii): the blocked row stays blocked forever (completion never propagated).
    const after = repo.getById(item.qitemId)!;
    expect(after.state, "a row blocked on a now-terminal blocker must auto-unpark").toBe("pending");
    expect(after.blockedOn, "auto-unpark clears the (now-resolved) blocker").toBeNull();
  });

  // 0.5.1-53 Atom 1a — typed non-qitem blocker contract. A park gated on a fold/auth/external
  // condition (not a qitem, not a human seat) is a first-class blocker: `fold:<what>` etc. It is
  // compact-visible (blocked_on is carried in the compact projection), settable at the PARK moment,
  // and the ruling detail rides a transition. A well-formed typed blocker is ACCEPTED; a malformed
  // one (a bare prefix with no gate body) is refused loud so a typo cannot masquerade as a gate.
  it("Atom 1a: a well-formed typed non-qitem blocker (fold:) is accepted and legible", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "gated work" });
    repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: "fold:one-home+attestation" });
    const row = repo.getById(item.qitemId)!;
    expect(row.state).toBe("blocked");
    expect(row.blockedOn, "the typed gate is legible on the row (compact-carried)").toBe("fold:one-home+attestation");
  });

  it("Atom 1a: a malformed typed blocker (bare prefix, empty body) is refused loud", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "gated work" });
    try {
      repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: "fold:" });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QueueRepositoryError);
      expect((err as QueueRepositoryError).code).toBe("blocker_malformed");
    }
  });

  // 0.5.1-53 Atom 2a — supersession-cancel is an ADMITTED FORM. A row corrected by cancel-and-replace
  // must record that it was SUPERSEDED (reason=superseded + target=successor), not read as abandoned.
  // Today the closure-coherence whitelist admits reason/target only on done / park-record / handoff-close,
  // so state=canceled + a reason is refused (closure_fields_not_admitted) — which is exactly why a
  // superseded row is indistinguishable from an abandoned one (both closureReason=null).
  it("Atom 2a: a supersession-cancel (canceled + reason=superseded + target) is admitted and recorded", async () => {
    const successor = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "successor" });
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "original" });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    repo.update({
      qitemId: item.qitemId, actorSession: "bob@rig", state: "canceled",
      closureReason: "superseded", closureTarget: successor.qitemId,
    });
    const row = repo.getById(item.qitemId)!;
    expect(row.state).toBe("canceled");
    expect(row.closureReason, "a superseded row records it (not null = distinguishable from abandoned)").toBe("superseded");
    expect(row.closureTarget).toBe(successor.qitemId);
  });

  it.each(["qitem-missing", "qitem-replacement@far-host"])("a superseded qitem close reports unverified successor custody: %s", async (target) => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "old", nudge: false });
    const closed = repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "canceled",
      closureReason: "superseded", closureTarget: target });
    expect(closed).toMatchObject({ state: "canceled", closureReason: "superseded", closureTarget: target,
      handoffAdvisory: { status: "unverified", target, reason: "no-live-local-successor" } });
    expect(closed.handoffAdvisory?.message).toContain("supersession");
  });

  it("a superseded close tells a target absent on this host from a target on another host", async () => {
    const make = () => repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "old", nudge: false });
    const absent = await make();
    const absentClosed = repo.update({ qitemId: absent.qitemId, actorSession: "bob@rig", state: "canceled",
      closureReason: "superseded", closureTarget: "qitem-typo" });
    expect(absentClosed.handoffAdvisory?.message).toContain("this host has no row with this ID");
    expect(absentClosed.handoffAdvisory?.message).toContain("typo");
    // An ID without @host may still name a successor created on another host: point at <id>@<host>.
    expect(absentClosed.handoffAdvisory?.message).toContain("for a successor on another host, record it as <id>@<host>");
    expect(absentClosed.handoffAdvisory?.message).not.toContain("cannot be on another host");
    const foreign = await make();
    const foreignClosed = repo.update({ qitemId: foreign.qitemId, actorSession: "bob@rig", state: "canceled",
      closureReason: "superseded", closureTarget: "qitem-replacement@far-host" });
    expect(foreignClosed.handoffAdvisory?.message).toContain("another host and was not checked here");
    expect(foreignClosed.handoffAdvisory?.message).not.toContain("typo");
  });

  it("a superseded close accepts an unlinked replacement by its local ID without an advisory", async () => {
    const source = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "old", nudge: false });
    const replacement = await repo.create({ sourceSession: "other@rig", destinationSession: "next@rig", body: "replacement", nudge: false });
    expect(replacement.handedOffFrom).toBeNull();
    const closed = repo.update({ qitemId: source.qitemId, actorSession: "bob@rig", state: "canceled",
      closureReason: "superseded", closureTarget: replacement.qitemId });
    expect(closed.handoffAdvisory).toBeUndefined();
    expect(repo.getById(source.qitemId)?.handoffAdvisory).toBeUndefined();
  });

  it("an unavailable supersession advisory lookup does not fail a committed close, and says the check did not finish", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "old", nudge: false });
    const prepare = db.prepare.bind(db);
    const lookup = vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("SELECT 1 FROM queue_items")) throw new Error("lookup unavailable");
      return prepare(sql);
    });
    try {
      expect(repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "canceled",
        closureReason: "superseded", closureTarget: "qitem-replacement" })).toMatchObject({ state: "canceled" });
      const message = repo.getById(item.qitemId)?.handoffAdvisory?.message;
      expect(message).toContain("could not be completed");
      expect(message).not.toContain("typo");
    } finally { lookup.mockRestore(); }
    expect(repo.getById(item.qitemId)?.state).toBe("canceled");
  });

  it("Atom 2a: a plain cancel (no reason) stays abandoned — closureReason null", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "abandon me" });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "canceled" });
    expect(repo.getById(item.qitemId)!.closureReason, "abandoned = no supersession reason").toBeNull();
  });

  it("Atom 2a: superseded WITHOUT a successor target is refused loud (no silent no-op)", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "orig" });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    try {
      repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "canceled", closureReason: "superseded" });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QueueRepositoryError);
      expect((err as QueueRepositoryError).code).toBe("missing_closure_target");
    }
    // the loud rejection must NOT have half-applied: the row stays as it was (in-progress), not canceled.
    expect(repo.getById(item.qitemId)!.state, "a rejected close must not silently mutate the row").toBe("in-progress");
  });

  // 0.5.1-53 Atom 2b — the supersession back-link. A cancel-and-replace must NOT produce an unlinked
  // orphan pair: the successor records handedOffFrom = the original, so a reader can traverse from the
  // successor back to what it replaced (proof e). Combined with 2a's forward link (original.closureTarget
  // = successor), a supersession is fully traversable in both directions and never reads as abandonment.
  it("Atom 2b: a supersession successor records handedOffFrom = the original (both links present)", async () => {
    const original = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "original (metadata wrong)" });
    const successor = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "corrected", handedOffFrom: original.qitemId });
    expect(successor.handedOffFrom, "successor -> original back-link").toBe(original.qitemId);
    // supersede the original toward the successor (2a forward link).
    repo.claim({ qitemId: original.qitemId, destinationSession: "bob@rig" });
    repo.update({ qitemId: original.qitemId, actorSession: "bob@rig", state: "canceled", closureReason: "superseded", closureTarget: successor.qitemId });
    const orig = repo.getById(original.qitemId)!;
    expect(orig.closureReason, "superseded, not abandoned").toBe("superseded");
    expect(orig.closureTarget, "original -> successor forward link").toBe(successor.qitemId);
    expect(repo.getById(successor.qitemId)!.handedOffFrom, "successor -> original back link").toBe(original.qitemId);
  });

  it("update state=done WITHOUT closure_reason rejected with missing_closure_reason", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    try {
      repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "done" });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QueueRepositoryError);
      const e = err as QueueRepositoryError;
      expect(e.code).toBe("missing_closure_reason");
      expect((e.meta?.validReasons as readonly string[])).toEqual(DONE_CLOSURE_REASONS);
    }
  });

  it("update accepts each valid terminal closure reason", async () => {
    for (const reason of DONE_CLOSURE_REASONS) {
      const item = await repo.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: `for ${reason}`,
      });
      repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
      const requiresTarget = reason === "handed_off_to" || reason === "escalation";
      const closed = repo.update({
        qitemId: item.qitemId,
        actorSession: "bob@rig",
        state: "done",
        closureReason: reason,
        closureTarget: requiresTarget ? "downstream-target" : undefined,
      });
      expect(closed.state).toBe("done");
      expect(closed.closureReason).toBe(reason);
    }
  });

  it("handoff is transactional: closes source as handed-off + creates new qitem", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "do it",
    });
    const result = await repo.handoff({
      qitemId: item.qitemId,
      fromSession: "bob@rig",
      toSession: "carol@rig",
      transitionNote: "specialty needed",
    });
    expect(result.closed.state).toBe("handed-off");
    expect(result.closed.closureReason).toBe("handed_off_to");
    expect(result.closed.handedOffTo).toBe("carol@rig");
    expect(result.created.state).toBe("pending");
    expect(result.created.handedOffFrom).toBe(item.qitemId);
    expect(result.created.destinationSession).toBe("carol@rig");
    expect(result.created.chainOfRecord).toEqual([item.qitemId]);

    expect(captured.filter((e) => e.type === "queue.handed_off")).toHaveLength(1);
    expect(captured.filter((e) => e.type === "queue.created")).toHaveLength(2); // create + handoff-create
  });

  // The queue-handoff skill teaches this: a handoff keeps the source row's tags; one that sends tags (--tags, or --gate,
  // which sends gate:<role>) replaces the others but keeps the row's project, mission and slice, except that a level it
  // names replaces that level and the ones under it.
  describe.each([
    { verb: "handoff" as const, closedState: "handed-off" },
    { verb: "handoffAndComplete" as const, closedState: "done" },
  ])("$verb successor tags", ({ verb, closedState }) => {
    const place = ["project:p", "mission:m", "slice:s"];
    const handOn = async (sourceTags: string[], tags?: string[]) => {
      const source = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", tags: sourceTags });
      return repo[verb]({ qitemId: source.qitemId, fromSession: "bob@rig", toSession: "carol@rig", ...(tags ? { tags } : {}) });
    };

    it("copies the source's tags whole when the caller gives none", async () => {
      const sourceTags = ["needs:tests", ...place, "gate:qa"];
      expect((await handOn(sourceTags)).created.tags).toEqual(sourceTags);
    });

    it("adds a gate tag and keeps the source's project, mission and slice", async () => {
      expect((await handOn(place, ["gate:review"])).created.tags).toEqual([...place, "gate:review"]);
    });

    it("replaces the source's other tags with the caller's and keeps its project, mission and slice", async () => {
      const { created } = await handOn(["needs:tests", ...place, "gate:qa"], ["review-round:2"]);
      expect(created.tags).toEqual([...place, "review-round:2"]);
    });

    it("keeps only the place tags when the caller gives an empty list", async () => {
      expect((await handOn(["needs:tests", ...place, "gate:qa"], [])).created.tags).toEqual(place);
    });

    it("lets a named project replace the source's project, mission and slice", async () => {
      expect((await handOn(["needs:tests", ...place], ["gate:review", "project:q"])).created.tags).toEqual(["gate:review", "project:q"]);
    });

    it("lets a named mission replace the source's mission and slice and keeps its project", async () => {
      expect((await handOn(["needs:tests", ...place], ["gate:review", "mission:b"])).created.tags)
        .toEqual(["project:p", "gate:review", "mission:b"]);
    });

    it("lets a named slice replace the source's slice and keeps its project and mission", async () => {
      expect((await handOn(["needs:tests", ...place], ["slice:s2"])).created.tags).toEqual(["project:p", "mission:m", "slice:s2"]);
    });

    it("lets a named mission and slice replace the source's mission and slice by the higher level, and keeps its project", async () => {
      const tags = ["gate:review", "slice:b1", "mission:b"];
      expect((await handOn(["needs:tests", ...place], tags)).created.tags).toEqual(["project:p", ...tags]);
    });

    it("replaces a source's one real mission with a named one, whatever blank or repeated mission tags it carries; two real ones stay", async () => {
      expect((await handOn(["project:p", "mission:a", "mission:", "mission:a"], ["mission:c"])).created.tags).toEqual(["project:p", "mission:c"]);
      expect((await handOn(["project:p", "mission:a", "mission:b"], ["mission:c"])).created.tags)
        .toEqual(["project:p", "mission:a", "mission:b", "mission:c"]);
    });

    it("keeps both missions of a source filed under two, once each where each last appears, when the caller names no place", async () => {
      const twoHomes = ["project:p", "mission:build", "mission:service", "slice:s"];
      // The source's newest mission is build (its last mission tag), and so is the successor's.
      const source = [...twoHomes, "mission:build"];
      const { created } = await handOn(source, ["gate:review"]);
      expect(created.tags).toEqual(["project:p", "mission:service", "slice:s", "mission:build", "gate:review"]);
      expect(placeTagOf(created.tags!, "mission:")).toBe(placeTagOf(source, "mission:"));
      expect(placeTagOf(created.tags!, "mission:")).toBe("build");
    });

    it("keeps the source's from-host tag with a kept place, never its cross-host tag, and neither when a project is named", async () => {
      const arrived = ["cross-host", "from-host:h1", "mission:m"];
      expect((await handOn(arrived, ["gate:review"])).created.tags).toEqual(["mission:m", "from-host:h1", "gate:review"]);
      expect((await handOn(arrived, ["project:q"])).created.tags).toEqual(["project:q"]);
    });

    it("keeps both missions of a source filed under two when the caller names only a slice", async () => {
      const twoHomes = ["project:p", "mission:build", "mission:service", "slice:s"];
      const { created } = await handOn(twoHomes, ["slice:s2"]);
      expect(created.tags).toEqual(["project:p", "mission:build", "mission:service", "slice:s2"]);
      expect(placeTagOf(created.tags!, "mission:")).toBe("service");
      expect(placeTagOf(created.tags!, "slice:")).toBe("s2");
    });

    it("keeps every mission of a source filed under two when the caller names a mission, and drops the slice", async () => {
      const twoHomes = ["project:p", "mission:build", "mission:service", "slice:s"];
      // A new mission: neither home is dropped, since the tag can't say which one it replaces.
      // The named one comes last, so it's the row's mission now.
      const next = (await handOn(twoHomes, ["gate:review", "mission:next"])).created;
      expect(next.tags).toEqual(["project:p", "mission:build", "mission:service", "gate:review", "mission:next"]);
      expect(placeTagOf(next.tags!, "mission:")).toBe("next");
      // One of its own missions again: the other stays, it isn't doubled, and the named one is the row's mission.
      const again = (await handOn(twoHomes, ["mission:build"])).created;
      expect(again.tags).toEqual(["project:p", "mission:service", "mission:build"]);
      expect(placeTagOf(again.tags!, "mission:")).toBe("build");
    });

    it("keeps the lineage, the source's close toward the destination and the return route when the caller gives tags", async () => {
      // The return route needs the full schema.
      const full = createAllMigrationsTestDb();
      try {
        const fullRepo = new QueueRepository(full, new EventBus(full));
        fullRepo.attachOutbox(new OutboxHandler(full));
        const root = await fullRepo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "goal",
          tags: place, returnRoute: "alice@rig", returnRouteBasis: "caller", nudge: false });
        const first = await fullRepo[verb]({ qitemId: root.qitemId, fromSession: "bob@rig", toSession: "carol@rig",
          tags: ["gate:review"], nudge: false });
        const second = await fullRepo[verb]({ qitemId: first.created.qitemId, fromSession: "carol@rig", toSession: "dave@rig",
          tags: ["review-round:2"], nudge: false });

        expect(first.closed).toMatchObject({ qitemId: root.qitemId, state: closedState, closureReason: "handed_off_to",
          closureTarget: "carol@rig", handedOffTo: "carol@rig" });
        expect(second.closed).toMatchObject({ qitemId: first.created.qitemId, state: closedState,
          closureReason: "handed_off_to", closureTarget: "dave@rig", handedOffTo: "dave@rig" });
        expect(first.created).toMatchObject({ handedOffFrom: root.qitemId, chainOfRecord: [root.qitemId],
          returnRoute: "alice@rig", returnRouteBasis: "caller" });
        expect(second.created).toMatchObject({ handedOffFrom: first.created.qitemId,
          chainOfRecord: [root.qitemId, first.created.qitemId], returnRoute: "alice@rig", returnRouteBasis: "caller" });
      } finally {
        full.close();
      }
    });
  });

  it("composes a handoff successor's tags from the caller's and the source's place tags", () => {
    expect(handoffSuccessorTags(undefined, null)).toBeNull();
    expect(handoffSuccessorTags(null, ["x", "mission:m"])).toEqual(["x", "mission:m"]);
    expect(handoffSuccessorTags([], ["x", "mission:m", "mission:m"])).toEqual(["mission:m"]);
    expect(handoffSuccessorTags(["gate:review"], null)).toEqual(["gate:review"]);
    expect(handoffSuccessorTags(["project:q"], ["project:p", "mission:m", "slice:s"])).toEqual(["project:q"]);
    expect(handoffSuccessorTags(["mission:b", "slice:b1"], ["slice:s", "mission:m", "project:p", "project:p"]))
      .toEqual(["project:p", "mission:b", "slice:b1"]);
    expect(handoffSuccessorTags(["slice:s2"], ["mission:m"])).toEqual(["mission:m", "slice:s2"]);
    // A row in two missions keeps both when a mission is named, and the named one is its mission; a named project still
    // replaces everything.
    const named = handoffSuccessorTags(["mission:n"], ["mission:m", "mission:svc", "slice:s"])!;
    expect(named).toEqual(["mission:m", "mission:svc", "mission:n"]);
    expect(placeTagOf(named, "mission:")).toBe("n");
    expect(handoffSuccessorTags(["project:q"], ["mission:m", "mission:svc"])).toEqual(["project:q"]);
    // A repeated place tag is kept where it last appears, so the source's newest mission stays its newest.
    const repeated = handoffSuccessorTags(["gate:review"], ["mission:build", "mission:service", "mission:build"])!;
    expect(repeated).toEqual(["mission:service", "mission:build", "gate:review"]);
    expect(placeTagOf(repeated, "mission:")).toBe("build");
    // Missions are counted as missionsOfTags counts them: a bare "mission:" isn't one, and a repeated one counts once. So a
    // source in one real mission has it replaced by the named one, whatever else its mission tags say.
    expect(handoffSuccessorTags(["mission:c"], ["mission:a", "mission:"])).toEqual(["mission:c"]);
    expect(handoffSuccessorTags(["mission:c"], ["mission:a", "mission:a"])).toEqual(["mission:c"]);
    expect(handoffSuccessorTags(["mission:c"], ["mission:a", "mission:", "mission:b"])).toEqual(["mission:a", "mission:", "mission:b", "mission:c"]);
  });

  it("reads a place in tags as the scope check does: comma-separated entries split, each trimmed", () => {
    expect(namesPlace([" mission:missing "])).toBe(true);
    expect(namesPlace(["gate:review,mission:missing"])).toBe(true);
    expect(namesPlace(["gate:review, slice:s"])).toBe(true);
    expect(namesPlace(["gate:review", "needs:tests, review-round:2"])).toBe(false);
    expect(namesPlace([])).toBe(false);
    expect(namesPlace(null)).toBe(false);
  });

  it("handoff refuses on already-terminal qitem", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    repo.update({
      qitemId: item.qitemId,
      actorSession: "bob@rig",
      state: "done",
      closureReason: "no-follow-on",
    });
    await expect(
      repo.handoff({
        qitemId: item.qitemId,
        fromSession: "bob@rig",
        toSession: "carol@rig",
      })
    ).rejects.toThrow(/terminal/);
  });

  it("transitions are append-only — every state change adds a row", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    repo.unclaim(item.qitemId, "bob@rig", "lunch");
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    repo.update({
      qitemId: item.qitemId,
      actorSession: "bob@rig",
      state: "done",
      closureReason: "no-follow-on",
    });
    const transitions = repo.transitionLog.listForQitem(item.qitemId);
    expect(transitions.map((t) => t.state)).toEqual([
      "pending",
      "in-progress",
      "pending",
      "in-progress",
      "done",
    ]);
  });

  it("findOverdue surfaces in-progress qitems past closure_required_at", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
      tier: "fast",
    });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    // Slice-15 contract: findOverdue takes an OPTIONS OBJECT (the shape the
    // runtime caller routes/queue.ts uses) — the old positional timestamp is
    // not a supported API (broad-suite-residue atom 1).
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const overdue = repo.findOverdue({ now: future });
    expect(overdue.map((q) => q.qitemId)).toContain(item.qitemId);
    // scoped/bounded discriminator: a rig scope that matches nothing returns
    // empty, and limit bounds the result — the options are honored, not ignored
    expect(repo.findOverdue({ now: future, rig: "no-such-rig" })).toEqual([]);
    expect(repo.findOverdue({ now: future, limit: 1 }).length).toBeLessThanOrEqual(1);
  });

  it("routeToFallback emits qitem.fallback_routed and rewrites destination", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    });
    const rerouted = repo.routeToFallback(item.qitemId, "pod-fallback@rig", "seat-unreachable");
    expect(rerouted.destinationSession).toBe("pod-fallback@rig");
    expect(rerouted.chainOfRecord).toEqual(["fallback-from:bob@rig"]);
    expect(captured.some((e) => e.type === "qitem.fallback_routed")).toBe(true);
  });

  describe("routeToFallback with an expected state, an expected destination and a wake", () => {
    const fallbackTransitions = (qitemId: string) =>
      repo.transitionLog.listForQitem(qitemId).filter((t) => t.transitionNote?.startsWith("fallback-routed: "));
    const fallbackWakes = (qitemId: string) =>
      db.prepare("SELECT outbox_id, sender_session, destination_session, delivery_state FROM outbox_entries WHERE audit_pointer = ? AND outbox_id LIKE 'wake-intent-fallback-%'")
        .all(qitemId) as Array<{ outbox_id: string; sender_session: string; destination_session: string; delivery_state: string }>;
    const expectUnchanged = (qitemId: string, state: string, destination: string) => {
      const row = repo.getById(qitemId)!;
      expect(row.state).toBe(state);
      expect(row.destinationSession).toBe(destination);
      expect(row.chainOfRecord ?? []).toEqual([]);
      expect(row.resolution).toBeNull();
      expect(fallbackTransitions(qitemId)).toHaveLength(0);
      expect(fallbackWakes(qitemId)).toHaveLength(0);
      expect(captured.some((e) => e.type === "qitem.fallback_routed")).toBe(false);
    };

    it("A row claimed between the read and the move is refused with `fallback_state_mismatch` and left unchanged.", async () => {
      const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false });
      repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
      captured.length = 0;
      expect(() => repo.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "pending", expectDestination: "bob@rig" }))
        .toThrow(expect.objectContaining({ code: "fallback_state_mismatch", meta: { state: "in-progress", destinationSession: "bob@rig" } }));
      expectUnchanged(item.qitemId, "in-progress", "bob@rig");
    });

    it("A row rerouted elsewhere between the read and the move is refused with `fallback_destination_mismatch` and left unchanged.", async () => {
      const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false });
      repo.routeToFallback(item.qitemId, "dave@rig", "moved by someone else");
      const before = repo.getById(item.qitemId)!;
      captured.length = 0;
      expect(() => repo.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "pending", expectDestination: "bob@rig" }))
        .toThrow(expect.objectContaining({ code: "fallback_destination_mismatch", meta: { state: "pending", destinationSession: "dave@rig" } }));
      const after = repo.getById(item.qitemId)!;
      expect(after).toMatchObject({ destinationSession: "dave@rig", chainOfRecord: before.chainOfRecord, resolution: before.resolution });
      expect(fallbackTransitions(item.qitemId)).toHaveLength(1);
      expect(captured.some((e) => e.type === "qitem.fallback_routed")).toBe(false);
    });

    it("The move's expected destination matches any of the row's session addresses, as a claim does.", async () => {
      const aliasing = new QueueRepository(db, bus, { resolveSessionAddresses: (name) => (name === "bob" ? ["bob", "bob@rig"] : [name]) });
      aliasing.attachOutbox(new OutboxHandler(db));
      const item = await aliasing.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false });
      // The claim takes the short address for the same row; the move's expected destination does too.
      const second = await aliasing.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "y", nudge: false });
      expect(aliasing.claim({ qitemId: second.qitemId, destinationSession: "bob" }).state).toBe("in-progress");
      const moved = aliasing.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "pending", expectDestination: "bob" });
      expect(moved.destinationSession).toBe("carol@rig");
      expect(moved.chainOfRecord).toEqual(["fallback-from:bob@rig"]);
      // An address that is not one of the row's is still a mismatch.
      const third = await aliasing.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "z", nudge: false });
      expect(() => aliasing.routeToFallback(third.qitemId, "carol@rig", "slot free", { expectDestination: "dave" }))
        .toThrow(expect.objectContaining({ code: "fallback_destination_mismatch" }));
    });

    it("An unknown expected state is refused instead of being treated as a mismatch.", async () => {
      const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false });
      captured.length = 0;
      const refusal = (() => {
        try { repo.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "in_progress" }); } catch (err) { return err; }
        return null;
      })();
      expect(refusal).toBeInstanceOf(QueueRepositoryError);
      expect(refusal).toMatchObject({ code: "invalid_state" });
      expect((refusal as QueueRepositoryError).code).not.toBe("fallback_state_mismatch");
      expectUnchanged(item.qitemId, "pending", "bob@rig");
    });

    it("A move stages the wake `wake-intent-fallback-<transitionId>` for the new destination, and the creation wake for the old destination is not delivered.", async () => {
      // No transport yet: the create stages its wake to bob and it stays undelivered.
      const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", summary: "review the thing" });
      const createWake = `wake-intent-${item.qitemId}`;
      const stateOf = (outboxId: string) =>
        (db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id = ?").get(outboxId) as { delivery_state: string } | undefined)?.delivery_state;
      expect(stateOf(createWake)).toBeDefined();
      expect(stateOf(createWake)).not.toBe("delivered");
      const sends: Array<{ session: string; text: string }> = [];
      repo.attachTransport({ send: async (session: string, text: string) => { sends.push({ session, text }); return { ok: true, verified: true }; } });

      repo.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "pending", expectDestination: "bob@rig", wake: true });

      const [move] = fallbackTransitions(item.qitemId);
      const wakes = fallbackWakes(item.qitemId);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toMatchObject({ outbox_id: `wake-intent-fallback-${move!.transitionId}`, sender_session: "daemon@kernel", destination_session: "carol@rig" });
      await vi.waitFor(() => expect(fallbackWakes(item.qitemId)[0]!.delivery_state).toBe("delivered"));
      expect(sends.map((s) => s.session)).toEqual(["carol@rig"]);
      expect(sends[0]!.text).toContain(`Queue handoff: ${item.qitemId}`);

      // The create's wake to bob is asked to deliver now: the row is no longer bob's, so bob gets nothing.
      await repo.deliverWakeForSuccessor(item.qitemId, "bob@rig", true);
      expect(sends.map((s) => s.session)).toEqual(["carol@rig"]);
      expect(stateOf(createWake)).not.toBe("delivered");
    });

    it("A row created with the id `fallback-<N>` before a reroute at transition N: the new seat still gets this reroute's wake, under another id noted on the row, and the other row gets no nudge.", async () => {
      const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", summary: "review the thing", nudge: false });
      const nextTransition = () => (db.prepare("SELECT COALESCE(MAX(transition_id), 0) + 1 AS n FROM queue_transitions").get() as { n: number }).n;
      // The other row's create writes one transition, so the reroute after it gets the id after that.
      const n = nextTransition() + 1;
      const other = await repo.create({ qitemId: `fallback-${n}`, sourceSession: "erin@rig", destinationSession: "dave@rig", body: "y", summary: "other work" });
      expect(nextTransition()).toBe(n);
      const stateOf = (outboxId: string) =>
        (db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id = ?").get(outboxId) as { delivery_state: string } | undefined)?.delivery_state;
      const otherWake = `wake-intent-${other.qitemId}`;
      expect(otherWake).toBe(`wake-intent-fallback-${n}`);
      expect(stateOf(otherWake)).toBeDefined();
      const sends: Array<{ session: string; text: string }> = [];
      repo.attachTransport({ send: async (session: string, text: string) => { sends.push({ session, text }); return { ok: true, verified: true }; } });

      const moved = repo.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "pending", expectDestination: "bob@rig", wake: true });

      expect(moved.destinationSession).toBe("carol@rig");
      const [move] = fallbackTransitions(item.qitemId);
      expect(move!.transitionId).toBe(n);
      const wakes = fallbackWakes(item.qitemId);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toMatchObject({ outbox_id: `wake-intent-fallback-${n}:1`, sender_session: "daemon@kernel", destination_session: "carol@rig" });
      await vi.waitFor(() => expect(fallbackWakes(item.qitemId)[0]!.delivery_state).toBe("delivered"));
      expect(sends.map((s) => s.session)).toEqual(["carol@rig"]);
      expect(sends[0]!.text).toContain(`Queue handoff: ${item.qitemId}`);
      // The other row's create wake is its own, untouched by the move.
      expect(stateOf(otherWake)).not.toBe("delivered");
      expect(db.prepare("SELECT audit_pointer, destination_session FROM outbox_entries WHERE outbox_id = ?").get(otherWake))
        .toEqual({ audit_pointer: other.qitemId, destination_session: "dave@rig" });
      const notes = repo.transitionLog.listForQitem(item.qitemId).map((t) => t.transitionNote ?? "").filter((note) => note.startsWith("fallback-wake-id-taken: "));
      expect(notes).toEqual([`fallback-wake-id-taken: wake-intent-fallback-${n} already names a wake for ${other.qitemId} to dave@rig; this reroute's wake to carol@rig is wake-intent-fallback-${n}:1`]);
      // The noted id still orders as this reroute's: a later reroute back to carol replaces it.
      repo.routeToFallback(item.qitemId, "bob@rig", "back", { expectState: "pending", expectDestination: "carol@rig", wake: true });
      repo.routeToFallback(item.qitemId, "carol@rig", "again", { expectState: "pending", expectDestination: "bob@rig", wake: true });
      const replaced = (repo as unknown as { wakeReplacedByReroute(e: { outboxId: string; auditPointer: string; destinationSession: string }): boolean })
        .wakeReplacedByReroute({ outboxId: `wake-intent-fallback-${n}:1`, auditPointer: item.qitemId, destinationSession: "carol@rig" });
      expect(replaced).toBe(true);
    });

    it.each([
      { name: "`fallback-<N>:1`, with another row created as `fallback-<N>`", suffix: ":1", other: true, expectedId: ":2",
        holderNote: (other: string) => `a wake for ${other} to dave@rig` },
      { name: "`fallback-<N>`", suffix: "", other: false, expectedId: ":1", holderNote: () => "this row's create wake" },
    ])("A row created without a nudge with the id $name, rerouted with a wake at transition N back to a seat an earlier reroute woke: the new wake skips the row's own create wake id and is delivered.", async ({ suffix, other, expectedId, holderNote }) => {
      const nextTransition = () => (db.prepare("SELECT COALESCE(MAX(transition_id), 0) + 1 AS n FROM queue_transitions").get() as { n: number }).n;
      // One transition each: the row's create, the other row's create, the reroute to carol, the one back to bob.
      const n = nextTransition() + (other ? 4 : 3);
      const item = await repo.create({ qitemId: `fallback-${n}${suffix}`, sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", summary: "review the thing", nudge: false });
      const ownCreateWake = `wake-intent-${item.qitemId}`;
      const stateOf = (outboxId: string) =>
        (db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id = ?").get(outboxId) as { delivery_state: string } | undefined)?.delivery_state;
      expect(stateOf(ownCreateWake)).toBeUndefined();
      const otherRow = other
        ? await repo.create({ qitemId: `fallback-${n}`, sourceSession: "erin@rig", destinationSession: "dave@rig", body: "y", summary: "other work" })
        : undefined;
      if (otherRow) expect(stateOf(`wake-intent-fallback-${n}`)).toBeDefined();
      repo.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "pending", expectDestination: "bob@rig", wake: true });
      repo.routeToFallback(item.qitemId, "bob@rig", "back", { expectState: "pending", expectDestination: "carol@rig" });
      expect(nextTransition()).toBe(n);
      const sends: Array<{ session: string; text: string }> = [];
      repo.attachTransport({ send: async (session: string, text: string) => { sends.push({ session, text }); return { ok: true, verified: true }; } });

      repo.routeToFallback(item.qitemId, "carol@rig", "again", { expectState: "pending", expectDestination: "bob@rig", wake: true });

      expect(fallbackTransitions(item.qitemId).map((t) => t.transitionId).at(-1)).toBe(n);
      const wakeId = `wake-intent-fallback-${n}${expectedId}`;
      expect(fallbackWakes(item.qitemId).some((w) => w.outbox_id === ownCreateWake)).toBe(false);
      expect(fallbackWakes(item.qitemId).find((w) => w.outbox_id === wakeId)).toMatchObject({ sender_session: "daemon@kernel", destination_session: "carol@rig" });
      const replaced = (repo as unknown as { wakeReplacedByReroute(e: { outboxId: string; auditPointer: string; destinationSession: string }): boolean })
        .wakeReplacedByReroute({ outboxId: wakeId, auditPointer: item.qitemId, destinationSession: "carol@rig" });
      expect(replaced).toBe(false);
      await vi.waitFor(() => expect(stateOf(wakeId)).toBe("delivered"));
      expect(sends.map((s) => s.session)).toEqual(["carol@rig"]);
      expect(sends[0]!.text).toContain(`Queue handoff: ${item.qitemId}`);
      const notes = repo.transitionLog.listForQitem(item.qitemId).map((t) => t.transitionNote ?? "").filter((note) => note.startsWith("fallback-wake-id-taken: "));
      expect(notes).toEqual([`fallback-wake-id-taken: wake-intent-fallback-${n} already names ${holderNote(otherRow?.qitemId ?? "")}; this reroute's wake to carol@rig is ${wakeId}`]);
      if (otherRow) expect(stateOf(`wake-intent-fallback-${n}`)).not.toBe("delivered");
    });

    it("A row whose reroute's transition sits only in the archive, reopened, reads as rerouted, as fallbackLineStart reads it.", async () => {
      migrate(db, [queueTransitionsArchiveSchema]);
      const archivedRepo = new QueueRepository(db, bus);
      archivedRepo.attachOutbox(new OutboxHandler(db));
      const wasRerouted = (id: string) => (archivedRepo as unknown as { wasRerouted(q: string): boolean }).wasRerouted(id);
      const item = await archivedRepo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false });
      archivedRepo.routeToFallback(item.qitemId, "carol@rig", "slot free");
      expect(wasRerouted(item.qitemId)).toBe(true);
      // The retention sweep's move: the row's transitions leave the live log for the archive.
      const archive = (qitemId: string) => {
        const columns = "transition_id, qitem_id, ts, state, transition_note, actor_session, closure_reason, closure_target";
        db.prepare(`INSERT INTO queue_transitions_archive (${columns}, archived_at) SELECT ${columns}, ts FROM queue_transitions WHERE qitem_id = ?`).run(qitemId);
        db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ?").run(qitemId);
      };
      archive(item.qitemId);
      expect(wasRerouted(item.qitemId)).toBe(true);
      // A row never rerouted, archived the same way, still reads as not rerouted.
      const plain = await archivedRepo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "y", nudge: false });
      archive(plain.qitemId);
      expect(wasRerouted(plain.qitemId)).toBe(false);
    });

    it("A row rerouted back to a seat with a wake gets that reroute's wake only, not the create's or an earlier reroute's wake again.", async () => {
      // The recovery pass reads the whole outbox schema, so this case runs on a fully migrated database.
      const full = createAllMigrationsTestDb();
      try {
        const fullRepo = new QueueRepository(full, new EventBus(full));
        fullRepo.attachOutbox(new OutboxHandler(full));
        const wakesOf = (qitemId: string) =>
          (full.prepare("SELECT outbox_id, delivery_state FROM outbox_entries WHERE audit_pointer = ?").all(qitemId) as Array<{ outbox_id: string; delivery_state: string }>);
        // No transport while the row moves: every wake is staged and none is sent.
        const item = await fullRepo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
        fullRepo.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "pending", wake: true });
        fullRepo.routeToFallback(item.qitemId, "bob@rig", "back", { expectState: "pending", expectDestination: "carol@rig", wake: true });
        fullRepo.routeToFallback(item.qitemId, "carol@rig", "again", { expectState: "pending", expectDestination: "bob@rig", wake: true });
        const reroutes = fullRepo.transitionLog.listForQitem(item.qitemId).filter((t) => t.transitionNote?.startsWith("fallback-routed: "));
        expect(reroutes).toHaveLength(3);
        const latest = `wake-intent-fallback-${reroutes[2]!.transitionId}`;
        expect(wakesOf(item.qitemId).map((w) => w.outbox_id).sort()).toEqual(
          [`wake-intent-${item.qitemId}`, ...reroutes.map((t) => `wake-intent-fallback-${t.transitionId}`)].sort());
        const sends: string[] = [];
        fullRepo.attachTransport({ send: async (session: string) => { sends.push(session); return { ok: true, verified: true }; } });

        await fullRepo.drainPendingWakeIntents();

        expect(sends).toEqual(["carol@rig"]);
        expect(wakesOf(item.qitemId).filter((w) => w.delivery_state === "delivered").map((w) => w.outbox_id)).toEqual([latest]);
      } finally {
        full.close();
      }
    });

    it("A row that leaves a seat while its creation wake is still staged and comes back with a wake gets the new wake only, not the creation wake.", async () => {
      // The recovery pass reads the whole outbox schema, so this case runs on a fully migrated database.
      const full = createAllMigrationsTestDb();
      try {
        const fullRepo = new QueueRepository(full, new EventBus(full));
        fullRepo.attachOutbox(new OutboxHandler(full));
        const wakesOf = (qitemId: string) =>
          (full.prepare("SELECT outbox_id, delivery_state FROM outbox_entries WHERE audit_pointer = ?").all(qitemId) as Array<{ outbox_id: string; delivery_state: string }>);
        // No transport while the row moves: the create's wake to bob stays staged, undelivered.
        const item = await fullRepo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
        const createWake = `wake-intent-${item.qitemId}`;
        expect(wakesOf(item.qitemId).find((w) => w.outbox_id === createWake)?.delivery_state).toBe("pending");
        fullRepo.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "pending", expectDestination: "bob@rig", wake: true });
        fullRepo.routeToFallback(item.qitemId, "bob@rig", "back", { expectState: "pending", expectDestination: "carol@rig", wake: true });
        const reroutes = fullRepo.transitionLog.listForQitem(item.qitemId).filter((t) => t.transitionNote?.startsWith("fallback-routed: "));
        expect(reroutes).toHaveLength(2);
        const latest = `wake-intent-fallback-${reroutes[1]!.transitionId}`;
        const sends: string[] = [];
        fullRepo.attachTransport({ send: async (session: string) => { sends.push(session); return { ok: true, verified: true }; } });

        await fullRepo.drainPendingWakeIntents();

        // The row waits on bob again, where the create's wake is addressed; only the reroute's wake reaches bob.
        expect(sends).toEqual(["bob@rig"]);
        expect(wakesOf(item.qitemId).filter((w) => w.delivery_state === "delivered").map((w) => w.outbox_id)).toEqual([latest]);
        expect(wakesOf(item.qitemId).find((w) => w.outbox_id === createWake)?.delivery_state).not.toBe("delivered");
      } finally {
        full.close();
      }
    });

    it("An older wake that finishes after a reroute with a wake does not overwrite the row's newer wake result.", async () => {
      const full = createAllMigrationsTestDb();
      try {
        const fullRepo = new QueueRepository(full, new EventBus(full));
        fullRepo.attachOutbox(new OutboxHandler(full));
        const storedResult = (qitemId: string) =>
          (full.prepare("SELECT last_nudge_result FROM queue_items WHERE qitem_id = ?").get(qitemId) as { last_nudge_result: string | null }).last_nudge_result;
        const stateOf = (outboxId: string) =>
          (full.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id = ?").get(outboxId) as { delivery_state: string }).delivery_state;
        // bob's send hangs until the test lets it go; carol's is verified at once.
        let releaseBob: (r: { ok: boolean; verified?: boolean; error?: string }) => void = () => {};
        const sends: string[] = [];
        fullRepo.attachTransport({
          send: (session: string) => {
            sends.push(session);
            return session === "bob@rig" ? new Promise((resolve) => { releaseBob = resolve; }) : Promise.resolve({ ok: true, verified: true });
          },
        });
        const item = await fullRepo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
        await vi.waitFor(() => expect(sends).toEqual(["bob@rig"]));

        fullRepo.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "pending", expectDestination: "bob@rig", wake: true });
        const reroute = fullRepo.transitionLog.listForQitem(item.qitemId).find((t) => t.transitionNote?.startsWith("fallback-routed: "))!;
        await vi.waitFor(() => expect(stateOf(`wake-intent-fallback-${reroute.transitionId}`)).toBe("delivered"));
        const carolResult = storedResult(item.qitemId);
        expect(carolResult).toBe("verified");

        releaseBob({ ok: false, error: "send timed out" });
        await vi.waitFor(() => expect(stateOf(`wake-intent-${item.qitemId}`)).not.toBe("sending"));
        expect(storedResult(item.qitemId)).toBe(carolResult);
      } finally {
        full.close();
      }
    });

    it("A held wake for a seat the row has since left does not overwrite the later reroute's not-retained result.", async () => {
      const full = createAllMigrationsTestDb();
      try {
        const outbox = new OutboxHandler(full);
        const fullRepo = new QueueRepository(full, new EventBus(full));
        fullRepo.attachOutbox(outbox);
        // Both seats hold wakes; carol's wake is held, dave's quota is full.
        fullRepo.attachTransport({
          retentionTarget: (session: string) => ({ nodeId: `node-${session}`, session, occupant: null, pane: null }),
          send: async () => ({ ok: true, verified: true }),
        });
        const retain = outbox.retain.bind(outbox);
        vi.spyOn(outbox, "retain").mockImplementation((input, binding, ...rest) => {
          if (input.destinationSession === "dave@rig") {
            throw Object.assign(new Error("Held-message quota is full. Retire a specific held message to release active quota; no input was written."), { code: "retained_quota_full" });
          }
          return retain(input, binding, ...rest);
        });
        const item = await fullRepo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false });

        // Both moves commit before carol's wake delivery runs (it runs after the commit, on a microtask).
        fullRepo.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "pending", wake: true });
        fullRepo.routeToFallback(item.qitemId, "dave@rig", "carol busy", { expectState: "pending", expectDestination: "carol@rig", wake: true });
        await new Promise((resolve) => setTimeout(resolve, 0));

        const row = fullRepo.getById(item.qitemId)!;
        expect(row.destinationSession).toBe("dave@rig");
        expect(row.lastNudgeResult).toMatch(/^failed:wake not retained: Held-message quota is full/);
      } finally {
        full.close();
      }
    });

    it("A hook-bridge end for a wake a reroute replaced does not overwrite the row's wake result; the current wake's end does.", async () => {
      const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
      repo.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "pending", wake: true });
      const [current] = fallbackWakes(item.qitemId);
      repo.recordNudgeAttempt(item.qitemId, "verified");
      repo.recordBridgedWakeEnd(item.qitemId, { outboxId: `wake-intent-${item.qitemId}`, auditPointer: item.qitemId, kind: "not-delivered" });
      expect(repo.getById(item.qitemId)!.lastNudgeResult).toBe("verified");
      repo.recordBridgedWakeEnd(item.qitemId, { outboxId: current!.outbox_id, auditPointer: item.qitemId, kind: "not-delivered" });
      expect(repo.getById(item.qitemId)!.lastNudgeResult).toBe("failed:hook_bridge_not_delivered");
    });

    it.each([false, true])("An unpark's wake from before the row moved away and back with wakes settles as superseded instead of being delivered beside the latest reroute's wake, also after later moves without a wake (%s); a later unpark's wake is.", async (laterMoves) => {
      const full = createAllMigrationsTestDb();
      try {
        const fullRepo = new QueueRepository(full, new EventBus(full));
        fullRepo.attachOutbox(new OutboxHandler(full));
        const wakesOf = (qitemId: string) =>
          (full.prepare("SELECT outbox_id, delivery_state FROM outbox_entries WHERE audit_pointer = ?").all(qitemId) as Array<{ outbox_id: string; delivery_state: string }>);
        const unparkWakes = (qitemId: string) => wakesOf(qitemId).filter((w) => w.outbox_id.startsWith("wake-intent-blocker-"));
        const unpark = async (qitemId: string) => {
          const blocker = await fullRepo.create({ sourceSession: "alice@rig", destinationSession: "dave@rig", body: "blocker", nudge: false });
          fullRepo.update({ qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: blocker.qitemId });
          fullRepo.claim({ qitemId: blocker.qitemId, destinationSession: "dave@rig" });
          fullRepo.update({ qitemId: blocker.qitemId, actorSession: "dave@rig", state: "done", closureReason: "no-follow-on" });
          expect(fullRepo.getById(qitemId)!.state).toBe("pending");
        };
        // No transport while the row moves: the unpark's wake to bob stays staged, unsent.
        const item = await fullRepo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false });
        await unpark(item.qitemId);
        const [older] = unparkWakes(item.qitemId);
        expect(older?.delivery_state).toBe("pending");
        fullRepo.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "pending", expectDestination: "bob@rig", wake: true });
        fullRepo.routeToFallback(item.qitemId, "bob@rig", "back", { expectState: "pending", expectDestination: "carol@rig", wake: true });
        const reroutes = fullRepo.transitionLog.listForQitem(item.qitemId).filter((t) => t.transitionNote?.startsWith("fallback-routed: "));
        const latest = `wake-intent-fallback-${reroutes[1]!.transitionId}`;
        // Moves by a caller that passes no options, away and back: what the reroute with a wake replaced stays replaced.
        if (laterMoves) {
          fullRepo.routeToFallback(item.qitemId, "erin@rig", "seat-unreachable");
          fullRepo.routeToFallback(item.qitemId, "bob@rig", "seat-unreachable");
        }
        const sends: string[] = [];
        fullRepo.attachTransport({ send: async (session: string) => { sends.push(session); return { ok: true, verified: true }; } });

        await fullRepo.drainPendingWakeIntents();

        expect(sends).toEqual(["bob@rig"]);
        expect(wakesOf(item.qitemId).filter((w) => w.delivery_state === "delivered").map((w) => w.outbox_id)).toEqual([latest]);
        // The older wake settles its own entry: refused as superseded, not left pending and not sent.
        const olderEntry = full.prepare("SELECT delivery_state, tags FROM outbox_entries WHERE outbox_id = ?")
          .get(older!.outbox_id) as { delivery_state: string; tags: string | null };
        expect(olderEntry.delivery_state).toBe("failed");
        expect(JSON.parse(olderEntry.tags ?? "[]")).toContain("queue:wake-superseded");

        // A later park and unpark at bob wakes bob again: its wake comes after the reroute.
        await unpark(item.qitemId);
        await fullRepo.drainPendingWakeIntents();
        const later = unparkWakes(item.qitemId).find((w) => w.outbox_id !== older!.outbox_id);
        expect(later?.delivery_state).toBe("delivered");
        expect(sends).toEqual(["bob@rig", "bob@rig"]);
      } finally {
        full.close();
      }
    });

    it.each([false, true])("An unpark's wake still sending while the row moves away and back with wakes does not overwrite the newer wake's result, also after later moves without a wake (%s), and its own entry is settled.", async (laterMoves) => {
      const full = createAllMigrationsTestDb();
      try {
        const fullRepo = new QueueRepository(full, new EventBus(full));
        fullRepo.attachOutbox(new OutboxHandler(full));
        const storedResult = (qitemId: string) =>
          (full.prepare("SELECT last_nudge_result FROM queue_items WHERE qitem_id = ?").get(qitemId) as { last_nudge_result: string | null }).last_nudge_result;
        const stateOf = (outboxId: string) =>
          (full.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id = ?").get(outboxId) as { delivery_state: string }).delivery_state;
        // The first send to bob (the unpark's wake) hangs until the test lets it go; every other send is verified at once.
        let releaseFirst: (r: { ok: boolean; verified?: boolean; error?: string }) => void = () => {};
        const sends: string[] = [];
        fullRepo.attachTransport({
          send: (session: string) => {
            sends.push(session);
            return sends.length === 1 ? new Promise((resolve) => { releaseFirst = resolve; }) : Promise.resolve({ ok: true, verified: true });
          },
        });
        const item = await fullRepo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false });
        const blocker = await fullRepo.create({ sourceSession: "alice@rig", destinationSession: "dave@rig", body: "blocker", nudge: false });
        fullRepo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: blocker.qitemId });
        fullRepo.claim({ qitemId: blocker.qitemId, destinationSession: "dave@rig" });
        fullRepo.update({ qitemId: blocker.qitemId, actorSession: "dave@rig", state: "done", closureReason: "no-follow-on" });
        void fullRepo.drainPendingWakeIntents();
        await vi.waitFor(() => expect(sends).toEqual(["bob@rig"]));
        const unparkWake = (full.prepare("SELECT outbox_id FROM outbox_entries WHERE audit_pointer = ? AND outbox_id LIKE 'wake-intent-blocker-%'")
          .get(item.qitemId) as { outbox_id: string }).outbox_id;
        expect(stateOf(unparkWake)).toBe("sending");

        fullRepo.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "pending", expectDestination: "bob@rig", wake: true });
        fullRepo.routeToFallback(item.qitemId, "bob@rig", "back", { expectState: "pending", expectDestination: "carol@rig", wake: true });
        const reroutes = fullRepo.transitionLog.listForQitem(item.qitemId).filter((t) => t.transitionNote?.startsWith("fallback-routed: "));
        const latest = `wake-intent-fallback-${reroutes[1]!.transitionId}`;
        await vi.waitFor(() => expect(stateOf(latest)).toBe("delivered"));
        expect(storedResult(item.qitemId)).toBe("verified");
        if (laterMoves) {
          fullRepo.routeToFallback(item.qitemId, "erin@rig", "seat-unreachable");
          fullRepo.routeToFallback(item.qitemId, "bob@rig", "seat-unreachable");
        }

        releaseFirst({ ok: false, error: "send timed out" });
        await vi.waitFor(() => expect(stateOf(unparkWake)).toBe("indeterminate"));
        expect(storedResult(item.qitemId)).toBe("verified");
      } finally {
        full.close();
      }
    });

    it("An older wake that finishes after a first reroute whose wake a full quota refused does not overwrite the not-retained result.", async () => {
      const full = createAllMigrationsTestDb();
      try {
        const outbox = new OutboxHandler(full);
        const fullRepo = new QueueRepository(full, new EventBus(full));
        fullRepo.attachOutbox(outbox);
        const stateOf = (outboxId: string) =>
          (full.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id = ?").get(outboxId) as { delivery_state: string }).delivery_state;
        // bob's send hangs until the test lets it go; a wake for carol would be held there, and carol's quota is full.
        let releaseBob: (r: { ok: boolean; verified?: boolean; error?: string }) => void = () => {};
        const sends: string[] = [];
        fullRepo.attachTransport({
          retentionTarget: (session: string) => (session === "carol@rig" ? { nodeId: "node-carol", session, occupant: null, pane: null } : null),
          send: (session: string) => {
            sends.push(session);
            return new Promise((resolve) => { releaseBob = resolve; });
          },
        });
        vi.spyOn(outbox, "retain").mockImplementation(() => {
          throw Object.assign(new Error("Held-message quota is full. Retire a specific held message to release active quota; no input was written."), { code: "retained_quota_full" });
        });
        const item = await fullRepo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
        const createWake = `wake-intent-${item.qitemId}`;
        await vi.waitFor(() => expect(sends).toEqual(["bob@rig"]));

        // The first reroute with a wake: carol's quota refuses it, so no reroute wake is staged at all.
        const moved = fullRepo.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "pending", expectDestination: "bob@rig", wake: true });
        expect(moved.destinationSession).toBe("carol@rig");
        expect(full.prepare("SELECT outbox_id FROM outbox_entries WHERE audit_pointer = ? AND outbox_id LIKE 'wake-intent-fallback-%'").all(item.qitemId)).toHaveLength(0);
        const notRetained = fullRepo.getById(item.qitemId)!.lastNudgeResult;
        expect(notRetained).toMatch(/^failed:wake not retained: Held-message quota is full/);

        releaseBob({ ok: true, verified: true });
        await vi.waitFor(() => expect(stateOf(createWake)).toBe("delivered"));
        expect(fullRepo.getById(item.qitemId)!.lastNudgeResult).toBe(notRetained);
      } finally {
        full.close();
      }
    });

    it("A send for the seat a move without options took the row from does not overwrite the row's result, and its own entry is settled.", async () => {
      const full = createAllMigrationsTestDb();
      try {
        const fullRepo = new QueueRepository(full, new EventBus(full));
        fullRepo.attachOutbox(new OutboxHandler(full));
        const stateOf = (outboxId: string) =>
          (full.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id = ?").get(outboxId) as { delivery_state: string }).delivery_state;
        let releaseBob: (r: { ok: boolean; verified?: boolean; error?: string }) => void = () => {};
        const sends: string[] = [];
        fullRepo.attachTransport({
          send: (session: string) => {
            sends.push(session);
            return new Promise((resolve) => { releaseBob = resolve; });
          },
        });
        const item = await fullRepo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
        const createWake = `wake-intent-${item.qitemId}`;
        await vi.waitFor(() => expect(sends).toEqual(["bob@rig"]));

        fullRepo.routeToFallback(item.qitemId, "carol@rig", "seat-unreachable");
        const before = fullRepo.getById(item.qitemId)!.lastNudgeResult;

        releaseBob({ ok: false, error: "send timed out" });
        await vi.waitFor(() => expect(stateOf(createWake)).toBe("indeterminate"));
        expect(fullRepo.getById(item.qitemId)!.lastNudgeResult).toBe(before);
      } finally {
        full.close();
      }
    });

    it("A row moved away with a wake and back by a caller that passes no options gets its creation wake again, and not the wake for the seat it left.", async () => {
      const full = createAllMigrationsTestDb();
      try {
        const fullRepo = new QueueRepository(full, new EventBus(full));
        fullRepo.attachOutbox(new OutboxHandler(full));
        const wakesOf = (qitemId: string) =>
          (full.prepare("SELECT outbox_id, destination_session, delivery_state FROM outbox_entries WHERE audit_pointer = ?").all(qitemId) as Array<{ outbox_id: string; destination_session: string; delivery_state: string }>);
        // No transport while the row moves: the create's wake to bob stays staged, undelivered.
        const item = await fullRepo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
        const createWake = `wake-intent-${item.qitemId}`;
        expect(wakesOf(item.qitemId).find((w) => w.outbox_id === createWake)?.delivery_state).toBe("pending");
        fullRepo.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "pending", expectDestination: "bob@rig", wake: true });
        fullRepo.routeToFallback(item.qitemId, "bob@rig", "seat-unreachable");
        const reroutes = fullRepo.transitionLog.listForQitem(item.qitemId).filter((t) => t.transitionNote?.startsWith("fallback-routed: "));
        expect(reroutes).toHaveLength(2);
        const carolWake = `wake-intent-fallback-${reroutes[0]!.transitionId}`;
        // A held wake is released only while the guard finds it current: bob's creation wake is, carol's wake is not.
        const held: { guard?: (entries: ReadonlyArray<{ outboxId: string; auditPointer: string | null; destinationSession: string }>) => boolean } = {};
        const sends: string[] = [];
        fullRepo.attachTransport({
          configureGuardedWakes: (applicable) => { held.guard = applicable; },
          send: async (session: string) => { sends.push(session); return { ok: true, verified: true }; },
        });
        expect(held.guard?.([{ outboxId: createWake, auditPointer: item.qitemId, destinationSession: "bob@rig" }])).toBe(true);
        expect(held.guard?.([{ outboxId: carolWake, auditPointer: item.qitemId, destinationSession: "carol@rig" }])).toBe(false);

        await fullRepo.drainPendingWakeIntents();

        expect(sends).toEqual(["bob@rig"]);
        expect(wakesOf(item.qitemId).filter((w) => w.delivery_state === "delivered").map((w) => w.outbox_id)).toEqual([createWake]);
      } finally {
        full.close();
      }
    });

    it.each(["in-progress", "blocked", "done"] as const)("A wake on a row that is not pending is refused with `wake_not_admitted`, and nothing moves (%s).", async (state) => {
      const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false });
      if (state === "in-progress" || state === "done") repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
      if (state === "blocked") repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked" });
      if (state === "done") repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "done", closureReason: "no-follow-on" });
      expect(repo.getById(item.qitemId)!.state).toBe(state);
      captured.length = 0;
      expect(() => repo.routeToFallback(item.qitemId, "carol@rig", "slot free", { wake: true }))
        .toThrow(expect.objectContaining({ code: "wake_not_admitted" }));
      expectUnchanged(item.qitemId, state, "bob@rig");
    });

    it("A wake with no wake-intent store is refused before anything moves, and a move whose wake cannot be staged is rolled back.", async () => {
      const noStore = new QueueRepository(db, bus);
      const item = await noStore.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false });
      captured.length = 0;
      expect(() => noStore.routeToFallback(item.qitemId, "carol@rig", "slot free", { wake: true }))
        .toThrow(expect.objectContaining({ code: "wake_intent_store_unavailable" }));
      expectUnchanged(item.qitemId, "pending", "bob@rig");

      const outbox = new OutboxHandler(db);
      const failing = new QueueRepository(db, bus);
      failing.attachOutbox(outbox);
      const other = await failing.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false });
      vi.spyOn(outbox, "record").mockImplementation(() => { throw new Error("disk full"); });
      expect(() => failing.routeToFallback(other.qitemId, "carol@rig", "slot free", { wake: true })).toThrow("disk full");
      expectUnchanged(other.qitemId, "pending", "bob@rig");
    });

    it("A full held-message quota does not undo the reroute.", async () => {
      // The wake would be held at carol's seat, and that seat's held-message quota is full: unlike a wake that cannot
      // be staged at all (above), the move stands and the wake is recorded as not retained.
      const outbox = new OutboxHandler(db);
      const holding = new QueueRepository(db, bus);
      holding.attachOutbox(outbox);
      holding.attachTransport({
        retentionTarget: (session: string) => ({ nodeId: "node-carol", session, occupant: null, pane: null }),
        send: async () => ({ ok: true, verified: true }),
      });
      const item = await holding.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false });
      vi.spyOn(outbox, "retain").mockImplementation(() => {
        throw Object.assign(new Error("Held-message quota is full. Retire a specific held message to release active quota; no input was written."), { code: "retained_quota_full" });
      });
      const moved = holding.routeToFallback(item.qitemId, "carol@rig", "slot free", { expectState: "pending", wake: true });
      expect(moved.destinationSession).toBe("carol@rig");
      expect(moved.chainOfRecord).toEqual(["fallback-from:bob@rig"]);
      expect(fallbackTransitions(item.qitemId)).toHaveLength(1);
      expect(fallbackWakes(item.qitemId)).toHaveLength(0);
      expect(holding.getById(item.qitemId)!.lastNudgeResult).toMatch(/^failed:wake not retained: Held-message quota is full/);
    });

    it("A caller that passes no options moves the row as before and stages no fallback wake.", async () => {
      const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false });
      repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
      const moved = repo.routeToFallback(item.qitemId, "carol@rig", "seat-unreachable");
      expect(moved).toMatchObject({ state: "in-progress", destinationSession: "carol@rig", chainOfRecord: ["fallback-from:bob@rig"] });
      expect(fallbackWakes(item.qitemId)).toHaveLength(0);
    });
  });

  it("list filters by destination + state", async () => {
    const a = await repo.create({ sourceSession: "x@r", destinationSession: "bob@r", body: "1" });
    await repo.create({ sourceSession: "x@r", destinationSession: "carol@r", body: "2" });
    await repo.create({ sourceSession: "x@r", destinationSession: "bob@r", body: "3" });
    repo.claim({ qitemId: a.qitemId, destinationSession: "bob@r" });

    expect(repo.list({ destinationSession: "bob@r" })).toHaveLength(2);
    expect(repo.list({ destinationSession: "bob@r", state: "in-progress" })).toHaveLength(1);
    expect(repo.list({ destinationSession: "bob@r", state: ["pending", "in-progress"] })).toHaveLength(2);
  });

  it("issue2728 applies multiple exact tag filters with AND before limit", async () => {
    const older = await repo.create({
      sourceSession: "lead@r", destinationSession: "worker@r", body: "older matching row",
      tags: ["review", "publish"], nudge: false,
    });
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run("2026-01-01T00:00:00.000Z", older.qitemId);
    await repo.create({
      sourceSession: "lead@r", destinationSession: "worker@r", body: "newer row with only one tag",
      tags: ["review"], nudge: false,
    });
    const nearMatches = [
      { body: "case variant is not exact", tags: ["Review", "publish"] },
      { body: "substring is not exact", tags: ["reviewer", "publish"] },
      { body: "comma-joined tag stays literal", tags: ["review,publish"] },
    ];
    for (const item of nearMatches) {
      await repo.create({
        sourceSession: "lead@r", destinationSession: "worker@r", ...item, nudge: false,
      });
    }

    const both = repo.list({ tag: ["review", "publish"], limit: 1 });
    expect(both.map((item) => item.qitemId)).toEqual([older.qitemId]);
    expect(repo.list({ tag: ["review", "publish"], limit: 10 }).map((item) => item.qitemId)).toEqual([older.qitemId]);
    expect(repo.list({ tag: "review", limit: 10 }).map((item) => item.qitemId)).toHaveLength(2);
  });

  // ---- PL-004 Phase A revision (R1) tests ----

  describe("R1 default-nudge wiring", () => {
    it("create nudges destination by default and persists last_nudge_attempt + last_nudge_result", async () => {
      const sends: Array<{ session: string; text: string }> = [];
      const stubTransport = {
        send: async (sessionName: string, text: string) => {
          sends.push({ session: sessionName, text });
          return { ok: true, verified: true };
        },
      };
      const nudgingRepo = new QueueRepository(db, bus, { transport: stubTransport });
      const item = await nudgingRepo.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "ping me",
      });
      expect(sends).toHaveLength(1);
      expect(sends[0]!.session).toBe("bob@rig");
      expect(sends[0]!.text).toContain(item.qitemId);
      const fresh = nudgingRepo.getById(item.qitemId)!;
      expect(fresh.lastNudgeAttempt).not.toBeNull();
      expect(fresh.lastNudgeResult).toBe("verified");
    });

    it("(h) HG-5 baseline: the handoff nudge now carries a Sent: stamp + the source's gen suffix, and threads stampISO to send", async () => {
      const sends: Array<{ session: string; text: string; opts?: { verify?: boolean; stampISO?: string } }> = [];
      const stubTransport = {
        send: async (session: string, text: string, opts?: { verify?: boolean; stampISO?: string }) => {
          sends.push({ session, text, opts });
          return { ok: true, verified: true };
        },
      };
      const nudgingRepo = new QueueRepository(db, bus, {
        transport: stubTransport,
        resolveOccupantGeneration: (s) => (s === "alice@rig" ? "a1b2c3d4-e5f6-7890-abcd-ef0123456789" : null),
      });
      await nudgingRepo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "ping" });
      expect(sends).toHaveLength(1);
      const { text, opts } = sends[0]!;
      expect(text).toContain("\nSent: "); // now stamped (was absent — the deferred HG-5 change lands here)
      expect(text).toContain(" · gen a1b2c3d4"); // the source seat's generation rides g's render
      expect(opts?.stampISO).toBeDefined(); // threaded so the transport's delivered-latency flag works
    });

    it("(h) absent resolver ⇒ the nudge stamps but OMITS the gen suffix (UNKNOWN, never forged)", async () => {
      const sends: string[] = [];
      const stubTransport = {
        send: async (_s: string, text: string) => { sends.push(text); return { ok: true, verified: true }; },
      };
      const nudgingRepo = new QueueRepository(db, bus, { transport: stubTransport }); // no resolver wired
      await nudgingRepo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "ping" });
      expect(sends[0]).toContain("\nSent: ");
      expect(sends[0]).not.toContain(" · gen ");
    });

    it("create with nudge:false does NOT call transport (cold-queue opt-out)", async () => {
      const sends: Array<{ session: string; text: string }> = [];
      const stubTransport = {
        send: async (sessionName: string, text: string) => {
          sends.push({ session: sessionName, text });
          return { ok: true };
        },
      };
      const nudgingRepo = new QueueRepository(db, bus, { transport: stubTransport });
      const item = await nudgingRepo.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "cold",
        nudge: false,
      });
      expect(sends).toHaveLength(0);
      const fresh = nudgingRepo.getById(item.qitemId)!;
      expect(fresh.lastNudgeAttempt).toBeNull();
      expect(fresh.lastNudgeResult).toBeNull();
    });

    it("nudge failure is recorded as failed:<reason>; create still succeeds", async () => {
      const stubTransport = {
        send: async () => ({ ok: false, error: "tmux pane not found" }),
      };
      const nudgingRepo = new QueueRepository(db, bus, { transport: stubTransport });
      const item = await nudgingRepo.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "x",
      });
      const fresh = nudgingRepo.getById(item.qitemId)!;
      expect(fresh.lastNudgeResult).toMatch(/^failed:/);
      // Item itself created normally — nudge failures don't unwind the create.
      expect(fresh.state).toBe("pending");
    });

    // OPR.0.3.2.21.FR-4(c) — wording rename for the delivered-but-ack-expired
    // case. Prior literal "sent-unverified" read as a partial-failure even
    // when the underlying delivery was fine; "delivered-ack-pending" reads
    // as the healthy-and-expected case (codex seats mid-task commonly miss
    // the synchronous ack window).
    it("ok-but-unverified nudge records lastNudgeResult as 'delivered-ack-pending' (was 'sent-unverified')", async () => {
      const stubTransport = {
        send: async () => ({ ok: true, verified: false }),
      };
      const nudgingRepo = new QueueRepository(db, bus, { transport: stubTransport });
      const item = await nudgingRepo.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "delivered but ack window expired",
      });
      const fresh = nudgingRepo.getById(item.qitemId)!;
      expect(fresh.lastNudgeResult).toBe("delivered-ack-pending");
      // Discriminator: the old wording must NOT appear anywhere on
      // the freshly-read row (proves the literal was renamed end-to-end,
      // not just shadowed).
      expect(fresh.lastNudgeResult).not.toBe("sent-unverified");
    });

    it("handoff nudges new destination by default", async () => {
      const sends: Array<{ session: string }> = [];
      const stubTransport = {
        send: async (sessionName: string) => {
          sends.push({ session: sessionName });
          return { ok: true, verified: true };
        },
      };
      const nudgingRepo = new QueueRepository(db, bus, { transport: stubTransport });
      nudgingRepo.attachOutbox(new OutboxHandler(db)); // W1 MF2: handoff needs a wake-intent store
      const original = await nudgingRepo.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "x",
        nudge: false, // suppress create-time nudge so we count only handoff
      });
      const result = await nudgingRepo.handoff({
        qitemId: original.qitemId,
        fromSession: "bob@rig",
        toSession: "carol@rig",
      });
      expect(sends).toHaveLength(1);
      expect(sends[0]!.session).toBe("carol@rig");
      await vi.waitFor(() => expect(nudgingRepo.getById(result.created.qitemId)!.lastNudgeResult).toBe("verified"));
    });

    it("attachTransport() works after construction (post-hoc wiring path)", async () => {
      const repoNoTransport = new QueueRepository(db, bus);
      const sends: Array<{ session: string }> = [];
      const stubTransport = {
        send: async (s: string) => { sends.push({ session: s }); return { ok: true, verified: true }; },
      };
      // First create: no transport, no nudge
      await repoNoTransport.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "before",
      });
      expect(sends).toHaveLength(0);
      // Attach + create again
      repoNoTransport.attachTransport(stubTransport);
      await repoNoTransport.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "after",
      });
      expect(sends).toHaveLength(1);
    });
  });

  describe("R1 handoff-and-complete", () => {
    it.each(["local", "cross-host"] as const)("preserves a %s handoff resolution from a failed row through a later fallback", async (mode) => {
      const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false });
      const qitemId = item.qitemId;
      repo.update({ qitemId, actorSession: "bob@rig", state: "failed" });
      repo.routeToFallback(qitemId, "carol@rig", "retry");
      const resolution = "Accepted\nfallback: retry";
      const handoff = { qitemId, fromSession: "carol@rig", toSession: "dave@rig", resolution };
      if (mode === "local") {
        await repo.handoffAndComplete({ ...handoff, nudge: false });
      } else {
        repo.closeCrossHostHandoffSource({ ...handoff, terminalState: "done", closureTarget: "successor@other" });
      }
      repo.update({ qitemId, actorSession: "carol@rig", state: "pending", reopen: true, transitionNote: "retry after handoff" });
      const rerouted = repo.routeToFallback(qitemId, "bob@rig", "replacement");
      expect(rerouted.resolution).toBe(`${resolution}\nfallback: replacement`);
    });

    it("closes source as state=done with closure_reason=handed_off_to (terminal) and creates new qitem", async () => {
      const original = await repo.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "review then route",
      });
      const result = await repo.handoffAndComplete({
        qitemId: original.qitemId,
        fromSession: "bob@rig",
        toSession: "carol@rig",
        body: "carol's follow-on",
      });
      expect(result.closed.state).toBe("done"); // not "handed-off"
      expect(result.closed.closureReason).toBe("handed_off_to");
      expect(result.closed.handedOffTo).toBe("carol@rig");
      expect(result.created.state).toBe("pending");
      expect(result.created.handedOffFrom).toBe(original.qitemId);
      expect(result.created.destinationSession).toBe("carol@rig");
      expect(result.created.body).toBe("carol's follow-on");
      expect(result.created.chainOfRecord).toEqual([original.qitemId]);
    });

    it("refuses on already-terminal qitem", async () => {
      const item = await repo.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "x",
      });
      repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
      repo.update({
        qitemId: item.qitemId,
        actorSession: "bob@rig",
        state: "done",
        closureReason: "no-follow-on",
      });
      await expect(
        repo.handoffAndComplete({
          qitemId: item.qitemId,
          fromSession: "bob@rig",
          toSession: "carol@rig",
        })
      ).rejects.toThrow(/terminal/);
    });

    it("respects validateRig (rejects unknown destination rig)", async () => {
      const strictRepo = new QueueRepository(db, bus, {
        validateRig: (s) => s.endsWith("@known-rig"),
      });
      const original = await strictRepo.create({
        sourceSession: "alice@known-rig",
        destinationSession: "bob@known-rig",
        body: "x",
      });
      await expect(
        strictRepo.handoffAndComplete({
          qitemId: original.qitemId,
          fromSession: "bob@known-rig",
          toSession: "carol@phantom-rig",
        })
      ).rejects.toThrow(/unknown rig/);
    });
  });

  describe("R1 whoami", () => {
    it("returns counts + recent active qitems for the destination session", async () => {
      const a = await repo.create({ sourceSession: "x@r", destinationSession: "bob@r", body: "1" });
      await repo.create({ sourceSession: "x@r", destinationSession: "bob@r", body: "2" });
      await repo.create({ sourceSession: "x@r", destinationSession: "carol@r", body: "3" });
      repo.claim({ qitemId: a.qitemId, destinationSession: "bob@r" });
      const whoami = repo.whoami("bob@r");
      expect(whoami.session).toBe("bob@r");
      expect(whoami.asDestination.pending).toBe(1);
      expect(whoami.asDestination.inProgress).toBe(1);
      expect(whoami.asDestination.recent).toHaveLength(2);
    });

    it("recent excludes terminal-state qitems", async () => {
      const a = await repo.create({ sourceSession: "x@r", destinationSession: "bob@r", body: "1" });
      repo.claim({ qitemId: a.qitemId, destinationSession: "bob@r" });
      repo.update({ qitemId: a.qitemId, actorSession: "bob@r", state: "done", closureReason: "no-follow-on" });
      const whoami = repo.whoami("bob@r");
      expect(whoami.asDestination.pending).toBe(0);
      expect(whoami.asDestination.inProgress).toBe(0);
      expect(whoami.asDestination.recent).toHaveLength(0);
    });

    it("asSource.total counts all source-side qitems regardless of state", async () => {
      await repo.create({ sourceSession: "alice@r", destinationSession: "bob@r", body: "1" });
      await repo.create({ sourceSession: "alice@r", destinationSession: "carol@r", body: "2" });
      const item = await repo.create({ sourceSession: "alice@r", destinationSession: "dan@r", body: "3" });
      repo.claim({ qitemId: item.qitemId, destinationSession: "dan@r" });
      repo.update({ qitemId: item.qitemId, actorSession: "dan@r", state: "done", closureReason: "no-follow-on" });
      const whoami = repo.whoami("alice@r");
      expect(whoami.asSource.total).toBe(3);
    });
  });
});

describe("QueueRepository summary column (OPR.0.4.1.18)", () => {
  let db: Database.Database;
  let repo: QueueRepository;

  beforeEach(() => {
    db = createDb();
    // Includes migration 044 so the summary column exists. (The main suite
    // deliberately omits it, proving the pre-044 degrade path via the guard.)
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueItemSummarySchema]);
    repo = new QueueRepository(db, new EventBus(db));
  });

  afterEach(() => db.close());

  it("persists --summary on create and round-trips it through getById", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "agent-speak body that is long and detailed",
      summary: "Wire the dashboard version row to the real daemon version.",
      nudge: false,
    });
    expect(item.summary).toBe("Wire the dashboard version row to the real daemon version.");
    expect(repo.getById(item.qitemId)?.summary).toBe(
      "Wire the dashboard version row to the real daemon version."
    );
  });

  it("summary is null when --summary is omitted (degrade contract)", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "no summary here",
      nudge: false,
    });
    expect(item.summary).toBeNull();
    expect(repo.getById(item.qitemId)?.summary).toBeNull();
  });

  it("handoff persists the new qitem's own summary, not inherited from source", async () => {
    const src = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "source body",
      summary: "Source summary.",
      nudge: false,
    });
    const result = await repo.handoff({
      qitemId: src.qitemId,
      fromSession: "bob@rig",
      toSession: "carol@rig",
      summary: "Handoff summary for the new owner.",
      nudge: false,
    });
    expect(result.created.summary).toBe("Handoff summary for the new owner.");
    // Omitted on the next handoff → null (degrade), NOT inherited from source.
    const result2 = await repo.handoff({
      qitemId: result.created.qitemId,
      fromSession: "carol@rig",
      toSession: "dan@rig",
      nudge: false,
    });
    expect(result2.created.summary).toBeNull();
  });
});

describe("queue.* event payloads carry summary (OPR.0.4.4.19 FR-1)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;
  let captured: PersistedEvent[];

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueItemSummarySchema]);
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus);
    captured = [];
    bus.subscribe((e) => captured.push(e));
  });

  afterEach(() => db.close());

  const eventOf = (type: string) =>
    captured.find((e) => e.type === type) as Record<string, unknown> | undefined;

  it("queue.created carries the provided summary", async () => {
    await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "body",
      summary: "Approve the 0.4.4 cut",
      nudge: false,
    });
    const ev = eventOf("queue.created");
    expect(ev).toBeDefined();
    expect(ev!.summary).toBe("Approve the 0.4.4 cut");
  });

  it("every queue.* event carries summary: null when omitted — present, never absent", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "no summary",
      nudge: false,
    });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    repo.unclaim(item.qitemId, "bob@rig", "requeue");
    repo.update({
      qitemId: item.qitemId,
      actorSession: "bob@rig",
      state: "in-progress",
    });
    await repo.handoff({
      qitemId: item.qitemId,
      fromSession: "bob@rig",
      toSession: "carol@rig",
      nudge: false,
    });
    for (const type of [
      "queue.created",
      "queue.claimed",
      "queue.unclaimed",
      "queue.updated",
      "queue.handed_off",
    ]) {
      const ev = eventOf(type);
      expect(ev, `${type} emitted`).toBeDefined();
      expect("summary" in ev!, `${type} payload has summary key`).toBe(true);
      expect(ev!.summary, `${type} summary is null`).toBeNull();
    }
  });

  it("claim/unclaim/updated events carry the row's persisted summary; handed_off carries the SOURCE summary and the handoff's queue.created carries the NEW summary", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "body",
      summary: "Source summary.",
      nudge: false,
    });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    expect(eventOf("queue.claimed")!.summary).toBe("Source summary.");
    repo.unclaim(item.qitemId, "bob@rig", "requeue");
    expect(eventOf("queue.unclaimed")!.summary).toBe("Source summary.");
    repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "in-progress" });
    expect(eventOf("queue.updated")!.summary).toBe("Source summary.");
    captured.length = 0;
    await repo.handoff({
      qitemId: item.qitemId,
      fromSession: "bob@rig",
      toSession: "carol@rig",
      summary: "New owner summary.",
      nudge: false,
    });
    expect(eventOf("queue.handed_off")!.summary).toBe("Source summary.");
    expect(eventOf("queue.created")!.summary).toBe("New owner summary.");
  });

  it("legacy pre-044 schema (no summary column): events still carry summary key with null", async () => {
    const legacyDb = createDb();
    migrate(legacyDb, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema]);
    const legacyBus = new EventBus(legacyDb);
    const legacyRepo = new QueueRepository(legacyDb, legacyBus);
    const legacyCaptured: PersistedEvent[] = [];
    legacyBus.subscribe((e) => legacyCaptured.push(e));
    await legacyRepo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "legacy",
      nudge: false,
    });
    const ev = legacyCaptured.find((e) => e.type === "queue.created") as Record<string, unknown>;
    expect("summary" in ev).toBe(true);
    expect(ev.summary).toBeNull();
    legacyDb.close();
  });
});

describe("queue_items.evidence_ref column (OPR.0.4.4.19 FR-5 storage)", () => {
  let db: Database.Database;
  let repo: QueueRepository;

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueItemSummarySchema, queueItemEvidenceRefSchema]);
    repo = new QueueRepository(db, new EventBus(db));
  });

  afterEach(() => db.close());

  it("persists --evidence-ref on create and round-trips it through getById", async () => {
    const item = await repo.create({
      sourceSession: "pm@rig",
      destinationSession: "human-review@kernel",
      body: "please judge",
      summary: "Approve the 0.4.4 cut",
      evidenceRef: "missions/release-0.4.4/slices/19/PROOF.md",
      nudge: false,
    });
    expect(item.evidenceRef).toBe("missions/release-0.4.4/slices/19/PROOF.md");
    expect(repo.getById(item.qitemId)?.evidenceRef).toBe("missions/release-0.4.4/slices/19/PROOF.md");
  });

  it("evidence_ref is null when omitted (BR-1: ordinary items never require it)", async () => {
    const item = await repo.create({
      sourceSession: "a@rig",
      destinationSession: "b@rig",
      body: "ordinary agent-to-agent work",
      nudge: false,
    });
    expect(item.evidenceRef).toBeNull();
  });

  it("handoff authors its OWN evidence_ref; not inherited from source (summary semantics)", async () => {
    const src = await repo.create({
      sourceSession: "a@rig",
      destinationSession: "b@rig",
      body: "src",
      evidenceRef: "proof/source.md",
      nudge: false,
    });
    const result = await repo.handoff({
      qitemId: src.qitemId,
      fromSession: "b@rig",
      toSession: "c@rig",
      nudge: false,
    });
    expect(result.created.evidenceRef).toBeNull();
    const result2 = await repo.handoff({
      qitemId: result.created.qitemId,
      fromSession: "c@rig",
      toSession: "d@rig",
      evidenceRef: "proof/new.md",
      nudge: false,
    });
    expect(result2.created.evidenceRef).toBe("proof/new.md");
  });

  it("listAttention JSON carries evidence_ref for human-routed items (FR-5 read-path AC)", async () => {
    await repo.create({
      sourceSession: "pm@rig",
      destinationSession: "human-review@kernel",
      body: "judge me",
      summary: "s",
      evidenceRef: "proof/PROOF.md",
      nudge: false,
    });
    const attention = repo.listAttention();
    expect(attention).toHaveLength(1);
    expect(attention[0]!.evidenceRef).toBe("proof/PROOF.md");
  });

  it("legacy pre-048 schema: evidenceRef input degrades silently; reads are null", async () => {
    const legacyDb = createDb();
    migrate(legacyDb, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema]);
    const legacyRepo = new QueueRepository(legacyDb, new EventBus(legacyDb));
    const item = await legacyRepo.create({
      sourceSession: "a@rig",
      destinationSession: "b@rig",
      body: "legacy",
      evidenceRef: "proof/x.md",
      nudge: false,
    });
    expect(item.evidenceRef).toBeNull();
    legacyDb.close();
  });
});

// ── GHOST-STAGE (e/Class-B): queue_items generation stamps + release-to-pending at swap ──
describe("QueueRepository — generation stamps (Class-B)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;
  let genBySession: Map<string, string | null>;

  beforeEach(() => {
    db = createDb();
    // 063 ALTERs BOTH queue_items + watchdog_jobs (one migration), so watchdog_jobs must exist too.
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, watchdogJobsSchema, occupantGenerationStampsSchema]);
    bus = new EventBus(db);
    genBySession = new Map();
    repo = new QueueRepository(db, bus, { resolveOccupantGeneration: (s) => genBySession.get(s) ?? null });
  });
  afterEach(() => db.close());

  const col = (qitemId: string, name: string): string | null =>
    (db.prepare(`SELECT ${name} AS v FROM queue_items WHERE qitem_id = ?`).get(qitemId) as { v: string | null }).v;

  it("stamps minting_generation_uuid from the SOURCE occupant at create", async () => {
    genBySession.set("alice@rig", "gen-src");
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
    expect(col(item.qitemId, "minting_generation_uuid")).toBe("gen-src");
  });

  it("stamps claimed_by_generation_uuid from the CLAIMANT at claim, and clears it on unclaim", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
    genBySession.set("bob@rig", "gen-claimant");
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    expect(col(item.qitemId, "claimed_by_generation_uuid")).toBe("gen-claimant");
    repo.unclaim(item.qitemId, "bob@rig", "stepping away");
    expect(col(item.qitemId, "claimed_by_generation_uuid")).toBeNull();
  });

  it("RELEASES retired-gen in-progress items to pending (never drops), clears the claim, and audits", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
    genBySession.set("bob@rig", "gen-retired");
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });

    const released = repo.releaseClaimsByGeneration("gen-retired");
    expect(released).toBe(1);
    const after = repo.getById(item.qitemId)!;
    expect(after.state).toBe("pending"); // RELEASED, not dropped — the item survives
    expect(col(item.qitemId, "claimed_by_generation_uuid")).toBeNull();
    const notes = repo.transitionLog.listForQitem(item.qitemId).map((t) => t.transitionNote ?? "");
    expect(notes.some((n) => /claimant generation retired/.test(n))).toBe(true);
  });

  it("does NOT release the SUCCESSOR's own claim (same seat name, live gen) — gen-scoped, not name-scoped", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
    genBySession.set("bob@rig", "gen-live"); // the successor claims under the SAME name, a new generation
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    expect(repo.releaseClaimsByGeneration("gen-retired")).toBe(0);
    expect(repo.getById(item.qitemId)!.state).toBe("in-progress"); // untouched
  });

  it("an empty generation is a no-op (never a catch-all release)", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
    genBySession.set("bob@rig", "gen-1");
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    expect(repo.releaseClaimsByGeneration("")).toBe(0);
    expect(repo.getById(item.qitemId)!.state).toBe("in-progress");
  });

  it("a PENDING (never-claimed) item is never released — claimed_by is NULL (UNKNOWN != retired)", async () => {
    const pending = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "y" });
    genBySession.set("bob@rig", "gen-retired");
    expect(repo.releaseClaimsByGeneration("gen-retired")).toBe(0);
    expect(repo.getById(pending.qitemId)!.state).toBe("pending");
  });
});

describe("QueueRepository — resuming a parked row re-stamps the claimant generation (#3573)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;
  let writeContract: MissionControlWriteContract;
  let invalidator: DefaultOccupantInvalidator;
  let genBySession: Map<string, string | null>;

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, watchdogJobsSchema,
      occupantGenerationStampsSchema, missionControlActionsSchema, queueItemSummarySchema, queueItemEvidenceRefSchema]);
    bus = new EventBus(db);
    genBySession = new Map();
    repo = new QueueRepository(db, bus, { validateRig: () => true, resolveOccupantGeneration: (s) => genBySession.get(s) ?? null });
    writeContract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db) });
    invalidator = new DefaultOccupantInvalidator({
      enforcer: { invalidateOccupant: () => {} },
      contextUsage: { invalidateOccupantSidecar: () => {} },
      queue: repo,
    });
  });
  afterEach(() => db.close());

  const stamp = (qitemId: string): string | null =>
    (db.prepare("SELECT claimed_by_generation_uuid AS v FROM queue_items WHERE qitem_id = ?").get(qitemId) as { v: string | null }).v;
  const swap = (from: string, to: string): void => {
    genBySession.set("bob@rig", to);
    invalidator.invalidateRetiringOccupant({ retiringSessionName: "bob@rig", successorSessionName: "bob@rig", retiringGeneration: from });
  };
  const releaseNotes = (qitemId: string): string[] =>
    repo.transitionLog.listForQitem(qitemId).map((t) => t.transitionNote ?? "").filter((n) => /claimant generation retired/.test(n));

  /** Claimed by gen-1, parked on a typed gate, then inherited by gen-2 at a swap that keeps the blocked row. */
  async function parkedAndInherited(): Promise<string> {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false });
    genBySession.set("bob@rig", "gen-1");
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: "external:x" });
    swap("gen-1", "gen-2");
    expect(repo.getById(item.qitemId)!.state).toBe("blocked");
    expect(stamp(item.qitemId)).toBe("gen-1");
    return item.qitemId;
  }

  it("resolve stamps the destination's current occupant, not the resolving seat's, and the next swap releases the row", async () => {
    const qitemId = await parkedAndInherited();
    genBySession.set("carol@rig", "gen-carol");
    await writeContract.act({ verb: "resolve", qitemId, actorSession: "carol@rig", decision: "x done" });
    expect(repo.getById(qitemId)!.state).toBe("in-progress");
    expect(stamp(qitemId)).toBe("gen-2");

    swap("gen-2", "gen-3");
    expect(repo.getById(qitemId)!.state).toBe("pending");
    expect(stamp(qitemId)).toBeNull();
    expect(releaseNotes(qitemId)).toHaveLength(1);
  });

  it("an update to in-progress stamps the destination's current occupant, and the next swap releases the row", async () => {
    const qitemId = await parkedAndInherited();
    genBySession.set("carol@rig", "gen-carol");
    repo.update({ qitemId, actorSession: "carol@rig", state: "in-progress", transitionNote: "resuming" });
    expect(stamp(qitemId)).toBe("gen-2");

    swap("gen-2", "gen-3");
    expect(repo.getById(qitemId)!.state).toBe("pending");
    expect(releaseNotes(qitemId)).toHaveLength(1);
  });

  it("a runtime switch after the resume moves the row's claim to the successor generation", async () => {
    const qitemId = await parkedAndInherited();
    await writeContract.act({ verb: "resolve", qitemId, actorSession: "carol@rig", decision: "x done" });
    expect(repo.transferClaimsByGeneration("gen-2", "gen-3", "runtime switch", "bob@rig")).toBe(1);
    expect(stamp(qitemId)).toBe("gen-3");
  });

  it("an update that keeps a row in progress keeps the claim it has", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false });
    genBySession.set("bob@rig", "gen-1");
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    genBySession.set("bob@rig", "gen-2");
    repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "in-progress", transitionNote: "still on it" });
    expect(stamp(item.qitemId)).toBe("gen-1");
  });

  it("a swap still keeps a blocked row with the successor, and other updates leave the stamp as it was", async () => {
    const qitemId = await parkedAndInherited();
    expect(releaseNotes(qitemId)).toHaveLength(0);
    repo.update({ qitemId, actorSession: "bob@rig", state: "pending", transitionNote: "back to the queue" });
    expect(stamp(qitemId)).toBe("gen-1");
  });
});

describe("QueueRepository — S26 blocker-actuation unification (OPR.0.5.6.26)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;
  let captured: PersistedEvent[];

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, outboxEntriesSchema]);
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus);
    repo.attachOutbox(new OutboxHandler(db));
    captured = [];
    bus.subscribe((e) => captured.push(e));
  });

  afterEach(() => db.close());
  // ── OPR.0.5.6.26 — blocker-actuation unification. blocked_on promises "A waits until B
  // completes"; the propagate-completion block exists in EXACTLY ONE place (the update path),
  // and the handoff family writes its terminal states via direct SQL inside its own
  // transactions — so the promise never fires for ANY closure through that family
  // (per-code-path class, not per-closure-state). Three live specimens on the spec; these two
  // fixtures are the locked REDs. Each asserts STATE FIRST so the base failure is the pinned
  // reason (the blocked row stays blocked), then the full effect-set parity the update path
  // already produces (transition, wake intent, event).

  it("S26 RED 1: a result returned to the waiting owner VIA THE HANDOFF VERB auto-unparks its attached rows", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker A" });
    const parked = await repo.create({ sourceSession: "alice@rig", destinationSession: "carol@rig", body: "work B" });
    repo.update({ qitemId: parked.qitemId, actorSession: "carol@rig", state: "blocked", blockedOn: blocker.qitemId });
    expect(repo.getById(parked.qitemId)!.state).toBe("blocked");

    // Close the blocker through the handoff verb (terminal state 'handed-off', clear successor).
    await repo.handoff({ qitemId: blocker.qitemId, fromSession: "bob@rig", toSession: "carol@rig", nudge: false });
    expect(repo.getById(blocker.qitemId)!.state).toBe("handed-off");

    // PINNED RED REASON (specimen-1 shape): at base the parked row stays blocked — the
    // handoff family never consults propagate-completion.
    const after = repo.getById(parked.qitemId)!;
    expect(after.state, "a row blocked on a handed-off blocker must auto-unpark").toBe("pending");
    expect(after.blockedOn, "auto-unpark clears the resolved blocker").toBeNull();

    // Effect-set parity with the update path (identical across entry paths):
    const notes = repo.transitionLog.listForQitem(parked.qitemId).map((t) => t.transitionNote ?? "");
    expect(
      notes.some((n) => n.includes("auto-unparked") && n.includes(blocker.qitemId)),
      "the resume transition names the blocker",
    ).toBe(true);
    const wake = db
      .prepare("SELECT COUNT(*) AS c FROM outbox_entries WHERE tags LIKE ?")
      .get(`%queue:auto-unpark:blocker%`) as { c: number };
    expect(wake.c, "a wake intent is staged for the unparked row").toBeGreaterThan(0);
    expect(
      captured.some(
        (e) =>
          e.type === "queue.updated" &&
          (e as { qitemId?: string }).qitemId === parked.qitemId &&
          (e as { fromState?: string }).fromState === "blocked" &&
          (e as { toState?: string }).toState === "pending",
      ),
      "the blocked->pending event is emitted",
    ).toBe(true);
  });

  // R-2 CONFIRM-OR-REFUTE: this fixture encodes a DERIVED PREDICTION with no live specimen —
  // a 'done' closure via handoffAndComplete rides the same direct-SQL bypass. If this test
  // UNEXPECTEDLY PASSES at base, the prediction is REFUTED: correct the spec's defect
  // statement in place (dated, wrong version kept visible) and keep this test as the
  // regression floor. A base pass is a finding, never something to paper over.
  it("S26 RED 2 (confirm-or-refute): a blocker closed done VIA HANDOFF-AND-COMPLETE auto-unparks its attached rows", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker A2" });
    const parked = await repo.create({ sourceSession: "alice@rig", destinationSession: "carol@rig", body: "work B2" });
    repo.update({ qitemId: parked.qitemId, actorSession: "carol@rig", state: "blocked", blockedOn: blocker.qitemId });
    expect(repo.getById(parked.qitemId)!.state).toBe("blocked");

    // Close the blocker through handoff-and-complete (terminal state 'done', same bypass family).
    await repo.handoffAndComplete({ qitemId: blocker.qitemId, fromSession: "bob@rig", toSession: "dave@rig", nudge: false });
    expect(repo.getById(blocker.qitemId)!.state).toBe("done");

    // PINNED RED REASON (the derived prediction): at base the parked row stays blocked.
    const after = repo.getById(parked.qitemId)!;
    expect(after.state, "a row blocked on a done-via-handoff-and-complete blocker must auto-unpark").toBe("pending");
    expect(after.blockedOn, "auto-unpark clears the resolved blocker").toBeNull();

    // Effect-set parity, same assertions as RED 1:
    const notes = repo.transitionLog.listForQitem(parked.qitemId).map((t) => t.transitionNote ?? "");
    expect(
      notes.some((n) => n.includes("auto-unparked") && n.includes(blocker.qitemId)),
      "the resume transition names the blocker",
    ).toBe(true);
    expect(
      captured.some(
        (e) =>
          e.type === "queue.updated" &&
          (e as { qitemId?: string }).qitemId === parked.qitemId &&
          (e as { fromState?: string }).fromState === "blocked" &&
          (e as { toState?: string }).toState === "pending",
      ),
      "the blocked->pending event is emitted",
    ).toBe(true);
  });

  // R2 B-1 (HOLD 5496b628) — the third handoff-family path: the LIVE cross-host
  // terminal close (routes/queue.ts invokes closeCrossHostHandoffSource) commits
  // handed-off/done via direct SQL and must actuate through the one propagation
  // site like its two local siblings. Same fixture also pins the ABSORBED-REDRIVE
  // floor: an idempotent repeat (same closureTarget -> absorbed:true) must NOT
  // actuate twice — exactly one auto-unpark transition, ever.
  it("S26 RED 3: a blocker closed via the cross-host terminal close actuates its attached rows, and an absorbed redrive never double-actuates", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker A3" });
    const parked = await repo.create({ sourceSession: "alice@rig", destinationSession: "carol@rig", body: "work B3" });
    repo.update({ qitemId: parked.qitemId, actorSession: "carol@rig", state: "blocked", blockedOn: blocker.qitemId });
    expect(repo.getById(parked.qitemId)!.state).toBe("blocked");

    // Close the blocker through the cross-host terminal close (terminal state
    // 'handed-off'; host-qualified successor key rides closure_target per BR-1).
    const first = repo.closeCrossHostHandoffSource({
      qitemId: blocker.qitemId,
      fromSession: "bob@rig",
      toSession: "dave@rig",
      closureTarget: "qitem-19990101000000-cafef00d@other-host",
      terminalState: "handed-off",
    });
    expect(first.absorbed).toBe(false);
    expect(repo.getById(blocker.qitemId)!.state).toBe("handed-off");

    // PINNED RED REASON (the B-1 class): at base the parked row stays blocked —
    // this path never consults propagate-completion.
    const after = repo.getById(parked.qitemId)!;
    expect(after.state, "a row blocked on a cross-host-closed blocker must auto-unpark").toBe("pending");
    expect(after.blockedOn, "auto-unpark clears the resolved blocker").toBeNull();

    // Effect-set parity with the other entry paths:
    const unparkNotes = () =>
      repo.transitionLog
        .listForQitem(parked.qitemId)
        .filter((tr) => (tr.transitionNote ?? "").includes("auto-unparked") && (tr.transitionNote ?? "").includes(blocker.qitemId));
    expect(unparkNotes().length, "the resume transition names the blocker, once").toBe(1);
    const wake = db
      .prepare("SELECT COUNT(*) AS c FROM outbox_entries WHERE tags LIKE ?")
      .get(`%queue:auto-unpark:blocker%`) as { c: number };
    expect(wake.c, "a wake intent is staged for the unparked row").toBeGreaterThan(0);
    expect(
      captured.some(
        (e) =>
          e.type === "queue.updated" &&
          (e as { qitemId?: string }).qitemId === parked.qitemId &&
          (e as { fromState?: string }).fromState === "blocked" &&
          (e as { toState?: string }).toState === "pending",
      ),
      "the blocked->pending event is emitted",
    ).toBe(true);

    // ABSORBED-REDRIVE FLOOR: an idempotent repeat with the SAME closure target
    // absorbs and must not actuate again — one auto-unpark transition, ever.
    const redrive = repo.closeCrossHostHandoffSource({
      qitemId: blocker.qitemId,
      fromSession: "bob@rig",
      toSession: "dave@rig",
      closureTarget: "qitem-19990101000000-cafef00d@other-host",
      terminalState: "handed-off",
    });
    expect(redrive.absorbed, "the repeat is absorbed, never re-closed").toBe(true);
    expect(unparkNotes().length, "an absorbed redrive never double-actuates").toBe(1);
    expect(repo.getById(parked.qitemId)!.state, "the unparked row is untouched by the redrive").toBe("pending");
  });

  it("recordClosureOverdue with minimal schema (no transitions table) dedups one event per claim across timestamp formats and exact json_extract match", async () => {
    const minDb = createDb();
    migrate(minDb, [coreSchema, eventsSchema, queueItemsSchema, outboxEntriesSchema]);
    const minBus = new EventBus(minDb);
    const minRepo = new QueueRepository(minDb, minBus);
    minRepo.attachOutbox(new OutboxHandler(minDb));

    const events: PersistedEvent[] = [];
    minBus.subscribe((e) => events.push(e));

    // Create item directly in queue_items (without queue_transitions table)
    // with an underscore in the ID to verify exact JSON matching
    const qitemId = "qitem-test_minimal_123";
    // The events below get created_at = datetime('now'). The claim is minutes earlier on the
    // SAME UTC date, so a text comparison ('YYYY-MM-DD HH:MM:SS' >= '...T...Z') fails and only
    // julianday dedups, on any day the test runs. A fixed date would let the text form pass later.
    const realNow = Date.now();
    const utcDayStart = Date.parse(`${new Date(realNow).toISOString().slice(0, 10)}T00:00:00.000Z`);
    const claimTime1 = new Date(Math.max(utcDayStart, realNow - 5 * 60_000)).toISOString();
    const nowIso = new Date(Date.parse(claimTime1) - 60_000).toISOString();
    minDb.prepare(`
      INSERT INTO queue_items (
        qitem_id, ts_created, ts_updated, source_session, destination_session,
        state, priority, body, closure_required_at, claimed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      qitemId, nowIso, nowIso, "alice@rig-a", "bob@rig-b",
      "in-progress", "routine", "test minimal schema dedup", claimTime1, claimTime1,
    );

    // Also insert a decoy event for a similar item (x instead of _) to verify exact qitemId matching
    minDb.prepare("INSERT INTO events (type, payload) VALUES (?, ?)").run(
      "qitem.closure_overdue",
      JSON.stringify({ qitemId: "qitem-testxminimal_123" }),
    );

    // First call emits qitem.closure_overdue
    const overdueAt = new Date(realNow).toISOString();
    const ev1 = minRepo.recordClosureOverdue(qitemId, { now: overdueAt });
    expect(ev1).not.toBeNull();
    expect(ev1?.type).toBe("qitem.closure_overdue");
    expect(events.filter((e) => e.type === "qitem.closure_overdue")).toHaveLength(1);

    // Verify events table has created_at in SQLite format YYYY-MM-DD HH:MM:SS
    const eventRow = minDb.prepare("SELECT created_at FROM events WHERE type = 'qitem.closure_overdue' AND payload LIKE ?").get(`%${qitemId}%`) as { created_at: string };
    expect(eventRow.created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    // Second call for the same claim: deduplicates (returns null) despite created_at having space instead of T
    const ev2 = minRepo.recordClosureOverdue(qitemId, { now: overdueAt });
    expect(ev2).toBeNull();
    expect(events.filter((e) => e.type === "qitem.closure_overdue")).toHaveLength(1);

    // Re-claim with a new claim timestamp: new claim allows another event
    const claimTime2 = new Date(Date.now() + 1000).toISOString();
    minDb.prepare("UPDATE queue_items SET claimed_at = ? WHERE qitem_id = ?").run(claimTime2, qitemId);

    const ev3 = minRepo.recordClosureOverdue(qitemId, { now: new Date(Date.now() + 2000).toISOString() });
    expect(ev3).not.toBeNull();
    expect(ev3?.type).toBe("qitem.closure_overdue");
    expect(events.filter((e) => e.type === "qitem.closure_overdue")).toHaveLength(2);

    minDb.close();
  });
});

describe("QueueRepository.listOpenObligations: the parked query's lean read", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, outboxEntriesSchema, queueItemSummarySchema]);
    repo = new QueueRepository(db, new EventBus(db));
    repo.attachOutbox(new OutboxHandler(db));
  });
  afterEach(() => db.close());

  it("returns exactly what list() returns for the open states, newest first, with one statement", () => {
    for (let i = 0; i < 6; i++) {
      repo.create({ sourceSession: "a@r", destinationSession: i % 3 ? "b@r" : "c@r", body: `task ${i}`, priority: "routine", tier: "mode-0", summary: `s${i}` });
    }
    const ids = repo.list({ destinationSession: "b@r" }).map((r) => r.qitemId);
    repo.claim({ qitemId: ids[0]!, destinationSession: "b@r" });
    const want = repo.list({ destinationSession: "b@r", state: ["pending", "in-progress", "blocked"], limit: 500 })
      .map((r) => ({ qitemId: r.qitemId, state: r.state, summary: r.summary ?? null, blockedOn: r.blockedOn ?? null, updatedAt: r.tsUpdated }));
    const prepare = vi.spyOn(db, "prepare");
    const got = repo.listOpenObligations("b@r", 500);
    expect(got).toEqual(want);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(repo.listOpenObligations("b@r", 2)).toEqual(want.slice(0, 2));
    expect(repo.listOpenObligations("nobody@r", 500)).toEqual([]);
  });
});

describe("QueueRepository.listOpenObligations: same rows, order and limit as list() over random queue states", () => {
  it("40 seeded random histories of creates, claims, blocks, closes and notes", async () => {
    const states = new Set<string>(); const seen = new Set<string>();
    for (let seed = 1; seed <= 40; seed++) {
      const db = createDb();
      migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, outboxEntriesSchema, queueItemSummarySchema]);
      const repo = new QueueRepository(db, new EventBus(db));
      repo.attachOutbox(new OutboxHandler(db));
      let x = seed;
      const rand = (n: number) => { x = (x * 1103515245 + 12345) % 2147483648; return (x >>> 16) % n; };
      const seats = ["a@r", "b@r", "c@r", "d@r"];
      const ids: string[] = [];
      for (let step = 0; step < 60; step++) {
        const op = rand(12);
        try {
          // create is async; every other repository call is synchronous.
          if (op < 5 || ids.length === 0) {
            const item = await repo.create({ sourceSession: seats[rand(4)]!, destinationSession: seats[rand(4)]!, body: `t${step}`,
              priority: "routine", tier: "mode-0", ...(rand(3) ? { summary: `s${step}` } : {}) });
            ids.push(item.qitemId);
          } else {
            const id = ids[rand(ids.length)]!;
            const row = repo.getById(id)!;
            if (op === 5 || op >= 9) repo.claim({ qitemId: id, destinationSession: row.destinationSession });
            else if (op === 6) repo.update({ qitemId: id, actorSession: row.destinationSession, state: "blocked", transitionNote: "hold" });
            else if (op === 7) repo.update({ qitemId: id, actorSession: row.destinationSession, state: "done", closureReason: "no-follow-on", transitionNote: "done" });
            else repo.update({ qitemId: id, actorSession: row.destinationSession, transitionNote: "note" });
          }
        } catch { /* an illegal transition for this row's state: the history just skips it */ }
      }
      for (const s of ["pending", "in-progress", "blocked", "done"]) states.add(s);
      for (const r of db.prepare("SELECT DISTINCT state FROM queue_items").all() as Array<{ state: string }>) seen.add(r.state);
      for (const seat of [...seats, "nobody@r"]) {
        for (const limit of [1, 3, 500]) {
          const want = repo.list({ destinationSession: seat, state: ["pending", "in-progress", "blocked"], limit })
            .map((r) => ({ qitemId: r.qitemId, state: r.state, summary: r.summary ?? null, blockedOn: r.blockedOn ?? null, updatedAt: r.tsUpdated }));
          expect(repo.listOpenObligations(seat, limit), `seed ${seed} ${seat} limit ${limit}`).toEqual(want);
        }
      }
      db.close();
    }
    // The histories reach every state the parked read filters on, and a closed one it must drop.
    expect([...seen].sort()).toEqual([...states].sort());
  });
});

describe("hasLinkedSuccessor", () => {
  let db: Database.Database;
  let repo: QueueRepository;

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, outboxEntriesSchema]);
    repo = new QueueRepository(db, new EventBus(db));
  });

  afterEach(() => db.close());

  it("recognizes successor linked via handed_off_from", async () => {
    const source = await repo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "work" });
    const successor = await repo.create({ sourceSession: "b@r", destinationSession: "c@r", body: "next", handedOffFrom: source.qitemId });

    expect(hasLinkedSuccessor(db, source.qitemId, "c@r")).toBe(true);
    expect(hasLinkedSuccessor(db, source.qitemId, successor.qitemId)).toBe(true);
  });

  it("recognizes successor linked via chainOfRecord", async () => {
    const source = await repo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "work" });
    const successor = await repo.create({ sourceSession: "b@r", destinationSession: "c@r", body: "next", chainOfRecord: [source.qitemId] });

    expect(hasLinkedSuccessor(db, source.qitemId, "c@r")).toBe(true);
    expect(hasLinkedSuccessor(db, source.qitemId, successor.qitemId)).toBe(true);
  });

  it("excludes source row itself even if destination matches target", async () => {
    const source = await repo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "work" });
    expect(hasLinkedSuccessor(db, source.qitemId, source.qitemId)).toBe(false);
    expect(hasLinkedSuccessor(db, source.qitemId, "b@r")).toBe(false);
  });

  it("does not treat candidate with malformed chain_of_record as linked", async () => {
    const source = await repo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "work" });
    const candidate = await repo.create({ sourceSession: "b@r", destinationSession: "c@r", body: "candidate" });
    db.prepare("UPDATE queue_items SET chain_of_record = 'not-valid-json' WHERE qitem_id = ?").run(candidate.qitemId);

    expect(hasLinkedSuccessor(db, source.qitemId, "c@r")).toBe(false);
    expect(hasLinkedSuccessor(db, source.qitemId, candidate.qitemId)).toBe(false);
  });
});
