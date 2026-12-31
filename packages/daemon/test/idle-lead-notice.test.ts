// 0.8.7 slice 05: a seat's lead hears once per sustained episode that the seat sits idle with no work. Unknown or stale is
// never idle; held work is waiting; a working seat isn't idle, row or no row; usage-limited, stopped and standby seats are
// excluded; information isn't work. One notice per episode: a daemon restart or the lead closing the notice doesn't make
// another, and a durable work or activity change starts the next. The lead may be on another host (escalates_to
// member@rig@host), reached through the queue's own create; every other escalation keeps treating that as unavailable.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { addRigEdge } from "../src/domain/rig-edge-ops.js";
import { resolveEscalationOwner } from "../src/domain/escalation-owner.js";
import { isEscalationTargetRef } from "../src/domain/escalation-target-ref.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { idleAtPromptWithNothingPending, idleWithNoWork, type SeatParkedDiagnosis } from "../src/domain/parked-query.js";
import { rosterReadyNoticeId } from "../src/domain/roster-ready-notice.js";
import { PARKED_UNCLAIMED_TAG } from "../src/domain/parked-owner-escalation.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import {
  makeIdleLeadNoticePolicy, idleLeadNoticeId, IDLE_LEAD_NOTHING_NEW, IDLE_LEAD_NO_LEAD, IDLE_LEAD_NOTICE_TAG, IDLE_LEAD_NOTICE_ID_PREFIX,
  type IdleLeadNoticeDeps, type IdleLeadNotice,
} from "../src/domain/policies/idle-lead-notice.js";
import {
  idleLeadNoticeDeps, idleLeadRigAnchor, idleLeadSeatsOf, isIdleLeadInformational, idleLeadLastActiveAt, idleLeadLastNoticeAt,
  idleLeadLastWorkChangeAt,
} from "../src/domain/idle-lead-records.js";
import type { PolicyJob } from "../src/domain/policies/types.js";

const T0 = Date.parse("2026-12-30T00:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

function diagnosis(over: { parked?: SeatParkedDiagnosis["parked"]; activity?: Partial<SeatParkedDiagnosis["activity"]>;
  items?: string[]; held?: string[]; complete?: boolean } = {}): SeatParkedDiagnosis {
  return {
    seatNodeId: "n-impl", sessionName: "impl@team", parked: over.parked ?? false, reason: "",
    activity: { value: "idle-at-prompt", needsInput: { count: 0, reason: null }, decidedBy: "hook", confidence: "oracle",
      since: at(0), backgroundWork: null, usageLimit: false, ...over.activity },
    obligations: { scope: "", openCount: over.items?.length ?? 0, heldCount: over.held?.length ?? 0, unhealthyHeldCount: 0,
      complete: over.complete ?? true, limit: 500, items: (over.items ?? []).map((qitemId) => ({ qitemId, state: "pending" as const })),
      held: (over.held ?? []).map((qitemId) => ({ qitemId, state: "blocked" as const } as never)) },
    confidence: { activity: "high", obligations: "complete" },
  };
}

const job = (target = "impl@team", context: Record<string, unknown> = {}) => ({ jobId: "job-1", policy: "idle-lead-notice", target: { session: target }, context } as unknown as PolicyJob);

/** The policy over stub records: the diagnosis, the durable times, and what was sent. */
function stub(over: Partial<IdleLeadNoticeDeps> & { diag?: SeatParkedDiagnosis; nowMin?: number } = {}) {
  const sent: IdleLeadNotice[] = [];
  const state = { lastNotice: null as string | null, lastWork: null as string | null, lastActive: null as string | null, nowMin: over.nowMin ?? 61,
    /** Each work-change read's lower bound (null: the whole history). */
    workReads: [] as Array<string | null> };
  const deps: IdleLeadNoticeDeps = {
    seatsOf: () => [{ seatNodeId: "n-impl", sessionName: "impl@team" }],
    diagnoseSeat: () => over.diag ?? diagnosis(),
    isInformational: () => false,
    // As the record reads it: with a bound, only a change later than it.
    lastWorkChangeAt: (_seat, after) => { state.workReads.push(after ?? null);
      return state.lastWork && (!after || Date.parse(state.lastWork) > Date.parse(after)) ? state.lastWork : null; },
    lastActiveAt: () => state.lastActive,
    lastNoticeAt: () => state.lastNotice,
    leadOf: () => ({ owner: "lead@desk@host-b", reason: "escalates_to routed" }),
    notify: async (notice) => { sent.push(notice); state.lastNotice = new Date(T0 + state.nowMin * 60_000).toISOString(); return { ok: true, qitemId: notice.qitemId }; },
    now: () => new Date(T0 + state.nowMin * 60_000),
    ...over,
  };
  return { policy: makeIdleLeadNoticePolicy(deps), sent, state };
}

describe("idle lead notice: what counts as idle with no work", () => {
  it("a seat idle past the threshold with an empty board: exactly one notice to its lead, then none while nothing changes", async () => {
    const s = stub();
    expect(await s.policy.evaluate(job())).toMatchObject({ action: "skip", reason: "idle_lead_noticed" });
    expect(s.sent).toEqual([expect.objectContaining({ seat: "impl@team", lead: "lead@desk@host-b", idleSince: at(0), thresholdMinutes: 60 })]);
    s.state.nowMin = 300;
    expect(await s.policy.evaluate(job())).toMatchObject({ action: "skip", reason: IDLE_LEAD_NOTHING_NEW });
    expect(s.sent).toHaveLength(1);
  });

  // A seat waiting on its person to sign in again, or on a managed compaction's restore, can sit at a prompt that looks idle:
  // it isn't idle with nothing to do, so its lead isn't told. A check that can't be read isn't evidence: the notice goes.
  it.each([
    ["signed out, waiting on its person to sign in", { seatSignedOut: () => true }],
    ["mid-compaction, its restore still owed", { compactionPending: () => true }],
  ] as const)("no notice for a seat %s", async (_what, over) => {
    const s = stub(over);
    expect((await s.policy.evaluate(job())).reason).toBe(IDLE_LEAD_NOTHING_NEW);
    expect(s.sent).toEqual([]);
  });
  it("a sign-in or compaction check that can't be read leaves the seat read as it otherwise is", async () => {
    const s = stub({ seatSignedOut: () => { throw new Error("unreadable"); }, compactionPending: () => false });
    await s.policy.evaluate(job());
    expect(s.sent).toHaveLength(1);
  });

  it("nothing before the threshold, which a job can set", async () => {
    expect((await stub({ nowMin: 59 }).policy.evaluate(job())).reason).toBe(IDLE_LEAD_NOTHING_NEW);
    const s = stub({ nowMin: 16 });
    await s.policy.evaluate(job("impl@team", { thresholdMinutes: 15 }));
    expect(s.sent).toHaveLength(1);
  });

  it.each([
    ["unknown or stale activity", diagnosis({ parked: "indeterminate", activity: { value: "unknown", confidence: "unknown" } })],
    ["held work (waiting)", diagnosis({ held: ["q-held"] })],
    ["open work", diagnosis({ parked: true, items: ["q-open"] })],
    ["working with no row", diagnosis({ activity: { value: "running" } })],
    ["input pending", diagnosis({ activity: { needsInput: { count: 1, reason: "permission" } } })],
    ["a usage limit", diagnosis({ activity: { usageLimit: true } })],
    ["background work", diagnosis({ activity: { backgroundWork: { rung: "shell", observedAt: at(0) } } })],
    ["obligations not read completely", diagnosis({ complete: false })],
  ])("no notice for %s", async (_what, diag) => {
    const s = stub({ diag });
    expect((await s.policy.evaluate(job())).reason).toBe(IDLE_LEAD_NOTHING_NEW);
    expect(s.sent).toEqual([]);
  });

  it("information isn't work: a seat whose only open row is a notice is idle", async () => {
    const s = stub({ diag: diagnosis({ parked: true, items: ["q-notice"] }), isInformational: (id) => id === "q-notice" });
    await s.policy.evaluate(job());
    expect(s.sent).toHaveLength(1);
  });

  it("the episode starts at the later of entering idle and the last work change, not an old activity time", async () => {
    const s = stub({ nowMin: 100 });
    s.state.lastWork = at(50);
    expect((await s.policy.evaluate(job())).reason).toBe(IDLE_LEAD_NOTHING_NEW);
    s.state.nowMin = 111;
    await s.policy.evaluate(job());
    expect(s.sent[0]!.idleSince).toBe(at(50));
  });
});

describe("idle lead notice: one notice per episode", () => {
  it("a daemon restart (the live idle time reset) or the lead closing the notice makes no second notice", async () => {
    const s = stub();
    await s.policy.evaluate(job());
    // After a restart the seat reads idle only since the restart, and the notice may have been closed: no durable change.
    const restarted = stub({ diag: diagnosis({ activity: { since: at(200) } }), nowMin: 400 });
    restarted.state.lastNotice = s.state.lastNotice;
    expect((await restarted.policy.evaluate(job())).reason).toBe(IDLE_LEAD_NOTHING_NEW);
    expect(restarted.sent).toEqual([]);
  });

  // A long-lived seat's whole history isn't read at every pass: a seat idle for less than the threshold needs no read, and
  // after a notice only changes since the earlier of entering idle and that notice are.
  it("reads the work history only when it can change the answer, and after a notice only since then", async () => {
    const s = stub({ nowMin: 30 });
    await s.policy.evaluate(job());
    expect(s.state.workReads).toEqual([]);
    s.state.nowMin = 61;
    await s.policy.evaluate(job());
    expect(s.sent).toHaveLength(1);
    expect(s.state.workReads).toEqual([null]);
    s.state.nowMin = 90;
    expect((await s.policy.evaluate(job())).reason).toBe(IDLE_LEAD_NOTHING_NEW);
    expect(s.state.workReads).toEqual([null, at(0)]);
    // After a restart the seat entered idle after the notice: the bound is the notice.
    const restarted = stub({ diag: diagnosis({ activity: { since: at(200) } }), nowMin: 400 });
    restarted.state.lastNotice = s.state.lastNotice;
    await restarted.policy.evaluate(job());
    expect(restarted.state.workReads).toEqual([s.state.lastNotice]);
  });

  it("a durable work change after the notice starts a new episode, with its own row id", async () => {
    const s = stub();
    await s.policy.evaluate(job());
    s.state.lastWork = at(120);
    s.state.nowMin = 150;
    expect((await s.policy.evaluate(job())).reason).toBe(IDLE_LEAD_NOTHING_NEW);
    s.state.nowMin = 181;
    await s.policy.evaluate(job());
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]!.qitemId).not.toBe(s.sent[0]!.qitemId);
    expect(s.sent[1]!.qitemId).toBe(idleLeadNoticeId("impl@team", at(120)));
  });

  it("recorded activity after the notice starts a new episode too", async () => {
    const s = stub();
    await s.policy.evaluate(job());
    s.state.lastActive = at(70);
    s.state.nowMin = 200;
    await s.policy.evaluate(job());
    expect(s.sent).toHaveLength(2);
  });

  // The seat name is unique only on its host: the same name on another host, whose notice may reach the same lead, makes its
  // own row, and a retry on one host finds its own.
  it("a notice's id names its host, so the same seat name on two hosts makes two rows", async () => {
    const onA = stub({ hostId: () => "host-a" }), onB = stub({ hostId: () => "host-b" });
    await onA.policy.evaluate(job()); await onB.policy.evaluate(job());
    expect(onA.sent[0]!.qitemId).not.toBe(onB.sent[0]!.qitemId);
    expect(onA.sent[0]!.qitemId).toBe(idleLeadNoticeId("impl@team", null, "host-a"));
  });

  it("an idle seat with no lead is told in the job's history, and nothing is sent", async () => {
    const s = stub({ leadOf: () => ({ owner: null, reason: "no escalation destination declared" }) });
    expect(await s.policy.evaluate(job())).toMatchObject({ reason: IDLE_LEAD_NO_LEAD, notes: { noLead: [{ seat: "impl@team", reason: "no escalation destination declared" }] } });
    expect(s.sent).toEqual([]);
  });
});

describe("idle lead notice: records, lead and delivery on a real database", () => {
  let db: Database.Database;
  let rigs: RigRepository;
  let queue: QueueRepository;
  let seq = 0;
  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    rigs = new RigRepository(db);
    queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    queue.attachOutbox(new OutboxHandler(db));
    setSelfHostId("host-a");
  });
  afterEach(() => { setSelfHostId(null); db.close(); });

  function seat(rigName: string, logicalId: string, session: string, status = "running") {
    const rig = rigs.listRigs().find(r => r.name === rigName) ?? rigs.createRig(rigName);
    const node = rigs.addNode(rig.id, logicalId, { runtime: "claude-code" });
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status) VALUES (?,?,?,?)").run(`session-${++seq}`, node.id, session, status);
    return { rig, node, session };
  }

  it("covers a seat, or every running seat of a rig; a stopped or standby seat isn't listed", () => {
    seat("team", "dev.impl", "dev-impl@team");
    seat("team", "dev.lead", "dev-lead@team");
    seat("team", "dev.off", "dev-off@team", "exited");
    expect(idleLeadSeatsOf(db, "dev-impl@team").map(s => s.sessionName)).toEqual(["dev-impl@team"]);
    expect(idleLeadSeatsOf(db, idleLeadRigAnchor("team")).map(s => s.sessionName).sort()).toEqual(["dev-impl@team", "dev-lead@team"]);
    expect(idleLeadSeatsOf(db, "dev-off@team")).toEqual([]);
  });

  it("reads a notice as information by its id with its sender or tag; a row that only carries the tag is work", async () => {
    const roster = rosterReadyNoticeId("rig-1", "dev-impl@team");
    await queue.create({ qitemId: roster, sourceSession: "daemon@kernel", destinationSession: "dev-impl@team", body: "roster", nudge: false });
    await queue.create({ qitemId: "qitem-parked-unclaimed-0123456789abcdef0123", sourceSession: "x@team", destinationSession: "dev-impl@team", body: "n", tags: [PARKED_UNCLAIMED_TAG], nudge: false });
    const work = await queue.create({ sourceSession: "x@team", destinationSession: "dev-impl@team", body: "work", tags: [PARKED_UNCLAIMED_TAG], nudge: false });
    expect(isIdleLeadInformational(db, roster)).toBe(true);
    expect(isIdleLeadInformational(db, "qitem-parked-unclaimed-0123456789abcdef0123")).toBe(true);
    expect(isIdleLeadInformational(db, work.qitemId)).toBe(false);
    // The last work change skips information.
    const change = idleLeadLastWorkChangeAt(db, ["dev-impl@team"]);
    expect(change).toBe((db.prepare("SELECT MAX(ts) AS ts FROM queue_transitions WHERE qitem_id = ?").get(work.qitemId) as { ts: string }).ts);
    // Any number of newer notices don't hide the latest work.
    for (let i = 0; i < 55; i++) {
      await queue.create({ qitemId: `qitem-parked-unclaimed-${String(i).padStart(24, "0")}`, sourceSession: "x@team", destinationSession: "dev-impl@team",
        body: "n", tags: [PARKED_UNCLAIMED_TAG], nudge: false });
    }
    expect(idleLeadLastWorkChangeAt(db, ["dev-impl@team"])).toBe(change);
    // Bounded: a change at or before the bound isn't read; one after it is.
    expect(idleLeadLastWorkChangeAt(db, ["dev-impl@team"], change)).toBeNull();
    expect(idleLeadLastWorkChangeAt(db, ["dev-impl@team"], new Date(Date.parse(change!) - 1).toISOString())).toBe(change);
    // A notice pulled from another host arrives under a new id; the pull's receipt keeps the sender's id, and that reads as the notice.
    const remoteId = `${IDLE_LEAD_NOTICE_ID_PREFIX}0123456789abcdef0123`;
    const pulled = await queue.create({ sourceSession: "daemon@kernel@host-b", destinationSession: "dev-impl@team", body: "notice", nudge: false,
      tags: [IDLE_LEAD_NOTICE_TAG, "idle-seat:dev-x@other@host-b", "pulled-from:entry-1", `pull-remote-id:${remoteId}`] });
    db.prepare(`INSERT INTO queue_pull_receipts (sender_entry, remote_qitem_id, local_qitem_id, digest, sender_host_id, accepted_at)
      VALUES ('entry-1', ?, ?, 'digest', 'host-b', '2026-12-30T00:00:00.000Z')`).run(remoteId, pulled.qitemId);
    expect(pulled.qitemId.startsWith(IDLE_LEAD_NOTICE_ID_PREFIX)).toBe(false);
    expect(isIdleLeadInformational(db, pulled.qitemId)).toBe(true);
    // A tag isn't the record: an ordinary row can carry a copied pull-remote-id tag (a create or a tag add keeps it), so a
    // work row tagged as a notice, with a notice's id in that tag and no pull receipt, is work, and its lead isn't idle.
    const copied = await queue.create({ sourceSession: "x@team", destinationSession: "dev-impl@team", body: "real work", nudge: false,
      tags: [IDLE_LEAD_NOTICE_TAG, `pull-remote-id:${remoteId}`] });
    expect(isIdleLeadInformational(db, copied.qitemId)).toBe(false);
    // The notice's tag alone, or a pulled row whose sender's id was something else, is work.
    const other = await queue.create({ sourceSession: "x@team", destinationSession: "dev-impl@team", body: "w", nudge: false,
      tags: [IDLE_LEAD_NOTICE_TAG, "pull-remote-id:qitem-20261230000000-aaaaaaaaaaaaaaaa"] });
    expect(isIdleLeadInformational(db, other.qitemId)).toBe(false);
  });

  // A fallback reroute moves a row to another seat in place (its destination is rewritten). It was the original seat's work
  // until then, and the reroute itself is a change to that seat's work: its history keeps that change, read from the
  // reroute's own transition. A reroute whose origin can't be read counts as work, never dropped.
  it("keeps a rerouted row in its original seat's work history, by the reroute's own record", async () => {
    const work = await queue.create({ sourceSession: "x@team", destinationSession: "dev-impl@team", body: "work", nudge: false });
    const before = idleLeadLastWorkChangeAt(db, ["dev-impl@team"]);
    expect(before).not.toBeNull();
    queue.routeToFallback(work.qitemId, "dev-other@team", "the seat can't take it");
    expect(queue.getById(work.qitemId)!.destinationSession).toBe("dev-other@team");
    const after = idleLeadLastWorkChangeAt(db, ["dev-impl@team"]);
    expect(after).not.toBeNull();
    expect(Date.parse(after!)).toBeGreaterThanOrEqual(Date.parse(before!));
    // Bounded, as a later episode reads it: the reroute is after the earlier change.
    expect(idleLeadLastWorkChangeAt(db, ["dev-impl@team"], new Date(Date.parse(before!) - 1).toISOString())).not.toBeNull();
    // The new seat has it too, as its own.
    expect(idleLeadLastWorkChangeAt(db, ["dev-other@team"])).not.toBeNull();
    // Work the seat does after the reroute is the later change, and the reroute read stops before it.
    await new Promise((r) => setTimeout(r, 5));
    const later = await queue.create({ sourceSession: "x@team", destinationSession: "dev-impl@team", body: "more work", nudge: false });
    const laterTs = (db.prepare("SELECT MAX(ts) AS ts FROM queue_transitions WHERE qitem_id = ?").get(later.qitemId) as { ts: string }).ts;
    expect(idleLeadLastWorkChangeAt(db, ["dev-impl@team"])).toBe(laterTs);
    db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ?").run(later.qitemId);
    db.prepare("DELETE FROM queue_items WHERE qitem_id = ?").run(later.qitemId);
    // A seat the reroute didn't move it from has no history from it.
    expect(idleLeadLastWorkChangeAt(db, ["dev-third@team"])).toBeNull();
    // A reroute whose origin can't be read counts as work for the seat: never dropped.
    db.prepare("UPDATE queue_transitions SET transition_note = 'fallback-routed: (unreadable)' WHERE qitem_id = ? AND actor_session = 'system:queue-fallback'").run(work.qitemId);
    expect(idleLeadLastWorkChangeAt(db, ["dev-third@team"])).not.toBeNull();
  });

  // Transitions take their time from the wall clock when appended, so a later id can carry an earlier time (a clock step
  // back). The reroute read goes by time, never id order: the seat's latest reroute is found past a later-appended, earlier-
  // stamped one for another seat, bounded or not, and an unreadable origin likewise.
  it("finds a seat's latest reroute by time, past a reroute appended after a clock step back", async () => {
    const at = (iso: string) => new Date(iso).toISOString();
    const own = await queue.create({ sourceSession: "x@team", destinationSession: "dev-impl@team", body: "own work", nudge: false });
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(at("2026-12-31T10:00:00Z"), own.qitemId);
    const movedA = await queue.create({ sourceSession: "x@team", destinationSession: "dev-impl@team", body: "a's work", nudge: false });
    queue.routeToFallback(movedA.qitemId, "dev-other@team", "a can't take it");
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(at("2026-12-31T09:00:00Z"), movedA.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND actor_session = 'system:queue-fallback'").run(at("2026-12-31T10:05:00Z"), movedA.qitemId);
    // Appended after A's reroute (a higher id) but stamped earlier: another seat's row, rerouted after the clock stepped back.
    const movedB = await queue.create({ sourceSession: "x@team", destinationSession: "dev-third@team", body: "b's work", nudge: false });
    queue.routeToFallback(movedB.qitemId, "dev-other@team", "b can't take it");
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(at("2026-12-31T09:59:00Z"), movedB.qitemId);
    expect(idleLeadLastWorkChangeAt(db, ["dev-impl@team"])).toBe(at("2026-12-31T10:05:00Z"));
    expect(idleLeadLastWorkChangeAt(db, ["dev-impl@team"], at("2026-12-31T09:30:00Z"))).toBe(at("2026-12-31T10:05:00Z"));
    // An unreadable origin on A's reroute counts as work, found the same way.
    db.prepare("UPDATE queue_transitions SET transition_note = 'fallback-routed: (unreadable)' WHERE qitem_id = ? AND actor_session = 'system:queue-fallback'").run(movedA.qitemId);
    expect(idleLeadLastWorkChangeAt(db, ["dev-impl@team"])).toBe(at("2026-12-31T10:05:00Z"));
    expect(idleLeadLastWorkChangeAt(db, ["dev-impl@team"], at("2026-12-31T09:30:00Z"))).toBe(at("2026-12-31T10:05:00Z"));
  });

  it("reads the last recorded activity and the last notice from durable records", () => {
    const { node } = seat("team", "dev.impl", "dev-impl@team");
    const event = (state: string, createdAt: string) => db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, 'agent.activity', ?, ?)")
      .run(null, node.id, JSON.stringify({ type: "agent.activity", activity: { state } }), createdAt);
    event("running", "2026-12-30 00:05:00");
    event("idle", "2026-12-30 00:06:00");
    // A whole-second time reads as that second's end (below).
    expect(idleLeadLastActiveAt(db, node.id)).toBe("2026-12-30T00:05:00.999Z");
    // So recorded activity in the same second as a notice (whose time has milliseconds) reads as after it.
    expect(Date.parse(idleLeadLastActiveAt(db, node.id)!) > Date.parse("2026-12-30T00:05:00.100Z")).toBe(true);
    db.prepare(`INSERT INTO watchdog_jobs (job_id, policy, target_session, interval_seconds, registered_by_session, registered_at, spec_yaml, state)
      VALUES ('job-1', 'idle-lead-notice', 'dev-impl@team', 60, 'x@team', ?, 'policy: idle-lead-notice', 'active')`).run(at(0));
    db.prepare(`INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason, evaluation_notes) VALUES ('h1', 'job-1', ?, 'skipped', 'idle_lead_noticed', ?)`)
      .run(at(61), JSON.stringify({ noticed: [{ seat: "dev-impl@team", lead: "l@x", qitemId: "q", idleSince: at(0) }] }));
    expect(idleLeadLastNoticeAt(db, "dev-impl@team")).toBe(at(61));
    expect(idleLeadLastNoticeAt(db, "dev-lead@team")).toBeNull();
  });

  it("escalates_to may name a seat on another host: routed only for a caller that can deliver there", () => {
    const { rig } = seat("team", "dev.impl", "dev-impl@team");
    expect(isEscalationTargetRef("lead@desk@host-b")).toBe(true);
    expect(isEscalationTargetRef("lead@external")).toBe(false);
    expect(isEscalationTargetRef("human@kernel")).toBe(false);
    expect(addRigEdge(rigs, { rigId: rig.id, from: "dev.impl", to: "lead@desk@host-b", kind: "escalates_to" })).toMatchObject({ ok: true, outcome: "added" });
    expect(resolveEscalationOwner(db, "dev-impl@team")).toMatchObject({ owner: null, outcome: "unavailable" });
    expect(resolveEscalationOwner(db, "dev-impl@team", undefined, { allowRemote: true })).toMatchObject({ owner: "lead@desk@host-b", outcome: "routed" });
  });

  it("a seat that escalates to one whose own lead is on another host isn't left unknown by the cycle check", () => {
    const { rig } = seat("team", "dev.impl", "dev-impl@team");
    seat("team", "dev.lead", "dev-lead@team");
    addRigEdge(rigs, { rigId: rig.id, from: "dev.impl", to: "dev.lead", kind: "escalates_to" });
    addRigEdge(rigs, { rigId: rig.id, from: "dev.lead", to: "boss@hq@host-b", kind: "escalates_to" });
    expect(resolveEscalationOwner(db, "dev-impl@team")).toMatchObject({ owner: "dev-lead@team", outcome: "routed" });
  });

  it("a target naming this host is the seat here", () => {
    const { rig } = seat("team", "dev.impl", "dev-impl@team");
    seat("desk", "plan.lead", "plan-lead@desk");
    addRigEdge(rigs, { rigId: rig.id, from: "dev.impl", to: "plan-lead@desk@host-a", kind: "escalates_to" });
    expect(resolveEscalationOwner(db, "dev-impl@team")).toMatchObject({ owner: "plan-lead@desk", outcome: "routed" });
  });

  const wiring = (createOnHost: (body: Record<string, unknown>) => Promise<{ status: number; body: unknown }>) =>
    idleLeadNoticeDeps(db, queue, { diagnosis: { getSeatState: () => null, listOpenObligations: () => ({ rows: [], limit: 500 }) }, createOnHost, selfHostId: () => "host-a" });
  const notice = (lead: string): IdleLeadNotice => ({ qitemId: idleLeadNoticeId("dev-impl@team", null), seat: "dev-impl@team", lead, idleSince: at(0), thresholdMinutes: 60 });

  it("a lead here gets an ordinary row from OpenRig, woken as OpenRig's notice, and read as information", async () => {
    seat("team", "dev.impl", "dev-impl@team");
    seat("desk", "plan.lead", "plan-lead@desk");
    const sent = await wiring(async () => { throw new Error("not remote"); }).notify(notice("plan-lead@desk"));
    expect(sent).toEqual({ ok: true, qitemId: notice("x").qitemId });
    const row = queue.getById(notice("x").qitemId)!;
    expect(row).toMatchObject({ destinationSession: "plan-lead@desk", sourceSession: "daemon@kernel", summary: `dev-impl@team has been idle with no work since ${at(0)}` });
    expect(row.tags).toEqual(expect.arrayContaining(["idle-lead-notice", "idle-seat:dev-impl@team"]));
    const tags = JSON.parse((db.prepare("SELECT tags FROM outbox_entries WHERE outbox_id = ?").get(`wake-intent-${row.qitemId}`) as { tags: string }).tags);
    expect(tags).toContain("queue:wake-trigger:openrig");
    expect(isIdleLeadInformational(db, row.qitemId)).toBe(true);
  });

  it("a lead on another host gets the row through the queue's create with the host named, the seat named with its host", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const sent = await wiring(async (body) => { bodies.push(body); return { status: 202, body: { qitemId: body.qitemId, staged: true, state: "awaiting-pull" } }; })
      .notify(notice("lead@desk@host-b"));
    expect(sent).toMatchObject({ ok: true });
    expect(bodies[0]).toMatchObject({ hostId: "host-b", destinationSession: "lead@desk", qitemId: notice("x").qitemId,
      summary: `dev-impl@team@host-a has been idle with no work since ${at(0)}` });
    const refused = await wiring(async () => ({ status: 502, body: { error: "remote_queue_write_failed", detail: "unreachable" } })).notify(notice("lead@desk@host-b"));
    expect(refused).toEqual({ ok: false, error: "couldn't be queued on host-b: unreachable" });
  });
});

describe("the shared idle rule", () => {
  // The shared first checks every idle reader uses; what the seat holds is each reader's own condition.
  it("idle at its prompt with nothing pending: known, idle, no input, no background work, no usage limit, read completely", () => {
    expect(idleAtPromptWithNothingPending(diagnosis())).toBe(true);
    // Held or open rows are the caller's condition, not this one's.
    expect(idleAtPromptWithNothingPending(diagnosis({ held: ["q-held"] }))).toBe(true);
    expect(idleAtPromptWithNothingPending(diagnosis({ parked: true, items: ["q-open"] }))).toBe(true);
    for (const d of [diagnosis({ parked: "indeterminate", activity: { value: "unknown", confidence: "unknown" } }), diagnosis({ activity: { value: "running" } }),
      diagnosis({ activity: { needsInput: { count: 1, reason: "permission" } } }), diagnosis({ activity: { usageLimit: true } }),
      diagnosis({ activity: { backgroundWork: { rung: "shell", observedAt: at(0) } } }), diagnosis({ complete: false })]) {
      expect(idleAtPromptWithNothingPending(d)).toBe(false);
    }
  });

  // The rule asks only for what it reads, so a consumer's own view of the diagnosis (where `complete` may be absent and
  // there's no confidence field) fits it too; an absent `complete` or confidence isn't an idle reading to trust.
  it("takes a consumer's own view of the diagnosis: only the fields it reads", () => {
    const view = { parked: false as const, activity: { value: "idle-at-prompt", needsInput: { count: 0, reason: null }, confidence: "oracle", backgroundWork: null },
      obligations: { complete: true, held: [], items: [] } };
    expect(idleAtPromptWithNothingPending(view)).toBe(true);
    expect(idleAtPromptWithNothingPending({ ...view, obligations: {} })).toBe(false);
    expect(idleAtPromptWithNothingPending({ ...view, activity: { value: "idle-at-prompt", needsInput: { count: 0 } } })).toBe(false);
  });

  it("is the diagnosis read for 'idle at its prompt with nothing to do'", () => {
    expect(idleWithNoWork(diagnosis())).toBe(true);
    expect(idleWithNoWork(diagnosis({ activity: { needsInput: { count: 0, reason: "usage limit reached" } } }))).toBe(false);
  });
});

// The engine tells an idle seat with no lead once, then stays quiet while the same seats are without a lead for the same
// reasons. A rig job's second such seat, or a new reason, is recorded again.
describe("idle lead notice: the engine records a change in which seats have no lead", () => {
  it("records the first no-lead pass, stays quiet while it repeats, and records a second seat without a lead", async () => {
    const db = cloneAllMigrationsTestDb();
    try {
      const bus = new EventBus(db), jobsRepo = new WatchdogJobsRepository(db), log = new WatchdogHistoryLog(db);
      let noLead: Array<{ seat: string; reason: string }> = [{ seat: "a@team", reason: "no escalation destination declared" }];
      const policy = { name: "idle-lead-notice", evaluate: async () => ({ action: "skip" as const, reason: IDLE_LEAD_NO_LEAD, notes: { noLead } }) };
      const engine = new WatchdogPolicyEngine({ jobsRepo, historyLog: log, eventBus: bus, deliver: async () => ({ status: "ok" }), additionalPolicies: [policy] });
      const registered = jobsRepo.register({ policy: "idle-lead-notice", specYaml: "policy: idle-lead-notice\ntarget:\n  session: idle-lead-notice@team\n",
        targetSession: "idle-lead-notice@team", intervalSeconds: 300, registeredBySession: "ops@kernel" });
      const job = jobsRepo.getByIdOrThrow(registered.jobId);
      await engine.evaluate(job);
      await engine.evaluate(job);
      expect(log.listForJob(job.jobId, 10)).toHaveLength(1);
      noLead = [...noLead, { seat: "b@team", reason: "no escalation destination declared" }];
      await engine.evaluate(job);
      expect(log.listForJob(job.jobId, 10)).toHaveLength(2);
      // The same two, listed in another order, is the same.
      noLead = [...noLead].reverse();
      await engine.evaluate(job);
      expect(log.listForJob(job.jobId, 10)).toHaveLength(2);
    } finally { db.close(); }
  });
});
