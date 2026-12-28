import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { canonicalJson, seatMoveJobChange, seatMoveMemberChange, type QueueRepository, type SeatMoveJobMember, type SeatMoveJobOutcome,
  type SeatMoveMember, type SeatMoveNotice, type SeatMoveOutcome } from "./queue-repository.js";
import { hasOtherSeatHistory, isStoppedSeatPredecessor, SessionAddressConflict } from "./session-registry.js";

// #4420: `rig seat move-work <source> --to <destination>` moves a seat's open queue rows, and the watchdog jobs that
// remind it and can follow it, to a differently named seat on this daemon. Both seats are named and resolved to their
// nodes; the source isn't stopped and its address isn't redirected. A dry run reads only and returns the plan: each row
// and job with its facts and what the move would do, and the rows it leaves out, with why. An apply commits twice: first
// the accepted request and its row and job lists, then the members (QueueRepository.moveSeatWorkMembers). A retry with the
// same move id works on those recorded lists only.

export interface SeatMoveSeat {
  nodeId: string;
  rigName: string;
  logicalId: string;
  canonicalSessionName: string | null;
}

export type SeatResolution = { ok: true; seat: SeatMoveSeat } | { ok: false; code: string; message: string };

export interface SeatMoveRequest {
  source: string;
  destination: string;
  reason: string;
  actor: string;
  dryRun?: boolean;
  /** Apply: the move id the caller minted, printed before sending, so a retry after a lost answer can name it. */
  moveId?: string;
  /** Apply: a dry run's plan: both seats' node ids, its members and its watchdog jobs. Only these are moved; work added
   *  since isn't. */
  plan?: SeatMovePlan;
  /** With a plan: any row or job that changed since the preview rejects the whole apply. */
  strict?: boolean;
}

export type SeatMoveResult =
  | { ok: false; code: string; message: string; drift?: SeatMoveDrift[] }
  | { ok: true; dryRun: true; source: SeatMoveSeatView; destination: SeatMoveSeatView; members: SeatMoveMember[]; jobs: SeatMoveJobMember[];
      omitted: Array<{ qitemId: string; state: string; reason: string }>; nothingToMove?: SeatMoveNothingToMove }
  | { ok: true; dryRun: false; moveId: string; retry: boolean; source: SeatMoveSeatView; destination: SeatMoveSeatView;
      outcomes: SeatMoveOutcome[]; jobOutcomes: SeatMoveJobOutcome[]; drift: SeatMoveDrift[]; notIncluded: string[]; notIncludedJobs: string[];
      omitted: Array<{ qitemId: string; state: string; reason: string }>; nothingToMove?: SeatMoveNothingToMove;
      /** The pending row made for the destination when the move carried in-progress rows. */
      notice?: SeatMoveNotice };

/** A move of a seat to itself: a no-op that lists nothing and records nothing. */
export interface SeatMoveNothingToMove { message: string }

/** `sharedAddresses`: the source's addresses (its derived address, or its physical name) that another seat, an archived
 *  or earlier one (`with`), also derives, so rows addressed to them are taken only when their claim shows they are this
 *  seat's (queue-repository planSeatMove and the member writer). */
export interface SeatMoveSeatView { nodeId: string; session: string; addresses: string[]; sharedAddresses?: Array<{ address: string; with: string[] }> }

/** A dry run's plan, as an apply takes it back: bound to both seats by node id. */
export interface SeatMovePlan { sourceNodeId: string; destinationNodeId: string; members: SeatMoveMember[]; jobs?: SeatMoveJobMember[] }

export interface SeatMoveDrift { qitemId?: string; jobId?: string; change: string }

const MOVE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export class SeatMoveWorkService {
  constructor(private readonly deps: {
    db: Database.Database;
    queueRepo: QueueRepository;
    resolveSeat: (ref: string) => SeatResolution;
    /** The session registry's admission check for a seat and its session name (SessionRegistry.assertAddressAvailable):
     *  throws SessionAddressConflict when another seat holds the name or the seat's derived address. */
    admitAddress?: (nodeId: string, sessionName: string) => void;
  }) {}

  run(request: SeatMoveRequest): SeatMoveResult {
    if (!request.dryRun && request.moveId && MOVE_ID.test(request.moveId)) {
      const planJobs: unknown = request.plan?.jobs;
      if (request.plan && (!request.plan.members.every(isWellTyped)
        || new Set(request.plan.members.map((m) => m.qitemId)).size !== request.plan.members.length
        || (planJobs !== undefined && (!Array.isArray(planJobs) || !planJobs.every(isWellTypedJob)
          || new Set(planJobs.map((job: SeatMoveJobMember) => job.jobId)).size !== planJobs.length)))) {
        return { ok: false, code: "invalid_plan", message: "every plan row and watchdog job must be one as a dry run returned it, each once; make a new dry run" };
      }
      const recovered = this.recordedResult(request);
      if (recovered) return recovered;
    }
    const source = this.seat(request.source, "source");
    if (!source.ok) return source;
    const destination = this.seat(request.destination, "destination");
    if (!destination.ok) return destination;
    const sameSeat = source.view.nodeId === destination.view.nodeId
      ? { message: `nothing to move: ${request.source} and ${request.destination} are the same seat` } : null;
    if (request.strict && !request.plan) return { ok: false, code: "strict_needs_plan", message: "--strict needs --plan <file> from a dry run" };
    if (request.dryRun && sameSeat) {
      return { ok: true, dryRun: true, source: source.view, destination: destination.view, members: [], jobs: [], omitted: [], nothingToMove: sameSeat };
    }
    if (request.dryRun) {
      const plan = this.deps.queueRepo.planSeatMove(source.view.session, source.view.addresses, sharedOf(source.view));
      return { ok: true, dryRun: true, source: source.view, destination: destination.view,
        members: plan.members.map((m) => ({ ...m, check: memberCheck(m as unknown as Record<string, unknown>) })),
        jobs: plan.jobs.map((job) => ({ ...job, check: jobCheck(job as unknown as Record<string, unknown>) })), omitted: plan.omitted };
    }
    if (!request.moveId || !MOVE_ID.test(request.moveId)) {
      return { ok: false, code: "move_id_required", message: "an apply needs a move id (letters, digits, '.', '_', ':' or '-', up to 128); the CLI mints one and prints it before sending" };
    }
    if (request.plan && (request.plan.sourceNodeId !== source.view.nodeId || request.plan.destinationNodeId !== destination.view.nodeId)) {
      return { ok: false, code: "plan_seats_mismatch", message: "the plan was made for another source or destination seat; make a new dry run" };
    }
    const planJobs = request.plan?.jobs ?? [];
    const prior = this.deps.db.prepare("SELECT request_json, manifest_json FROM seat_move_attempts WHERE move_id = ?")
      .get(request.moveId) as { request_json: string; manifest_json: string } | undefined;
    // A first apply's plan must be as its dry run gave it. A retry's plan is only compared with the one the move recorded,
    // so a plan made before members had checks still reads its move.
    if (!prior && request.plan && (!request.plan.members.every(matchesCheck) || !planJobs.every(jobMatchesCheck))) {
      return { ok: false, code: "invalid_plan", message: "every plan row and watchdog job must be unchanged from its dry run, with its check; make a new dry run" };
    }
    // A dry run from before plans carried a re-armed timer's spec digest can't show the reminder is still the one
    // previewed, so a first apply refuses it (#4479 round 3, case 3). A retry of a move already accepted with such a plan
    // keeps comparing as it did when it was accepted.
    if (!prior && request.plan && request.plan.members.some((m) => m.action.kind === "move" && m.action.wake === "rearm_one_shot" && m.action.specDigest === undefined)) {
      return { ok: false, code: "invalid_plan", message: "the plan is from a dry run that didn't record the timers it re-arms; make a new dry run" };
    }
    if (prior && !sameRequest(prior.request_json, source.view.nodeId, destination.view.nodeId, request)) {
      return { ok: false, code: "move_id_reused", message: `move ${request.moveId} was accepted for a different request; use a new move id` };
    }
    // A no-op records nothing, so a used move id names another request and is refused above.
    if (sameSeat) {
      return { ok: true, dryRun: false, moveId: request.moveId, retry: false, source: source.view, destination: destination.view,
        outcomes: [], jobOutcomes: [], drift: [], notIncluded: [], notIncludedJobs: [], omitted: [], nothingToMove: sameSeat };
    }
    if (prior) {
      const accepted = JSON.parse(prior.manifest_json) as AcceptedManifest;
      // Members a move recorded before may carry other fields; the retry reads the move's facts only. A move accepted
      // before jobs could move has no jobs.
      const moved = this.deps.queueRepo.moveSeatWorkMembers({ moveId: request.moveId, sourceSession: source.view.session, sourceAddresses: source.view.addresses,
        destinationSession: destination.view.session, reason: request.reason, members: accepted.members.map(asRecorded) as SeatMoveMember[],
        jobs: (accepted.jobs ?? []).map(recordableJob), strict: Boolean(request.strict), shared: sharedOf(source.view) });
      if ("refused" in moved) {
        return { ok: false, code: "plan_changed", message: `${moved.refused.length} accepted row(s) or job(s) changed before they moved; nothing was moved`, drift: moved.refused };
      }
      return { ok: true, dryRun: false, moveId: request.moveId, retry: true, source: source.view, destination: destination.view,
        ...moved, drift: accepted.drift, notIncluded: accepted.notIncluded, notIncludedJobs: accepted.notIncludedJobs ?? [], omitted: accepted.omitted };
    }

    const current = this.deps.queueRepo.planSeatMove(source.view.session, source.view.addresses, sharedOf(source.view));
    let members = current.members;
    let jobs = current.jobs;
    let drift: SeatMoveDrift[] = [];
    let notIncluded: string[] = [];
    let notIncludedJobs: string[] = [];
    if (request.plan) {
      const now = new Map(current.members.map((m) => [m.qitemId, m]));
      const nowJobs = new Map(current.jobs.map((job) => [job.jobId, job]));
      const planned = new Set(request.plan.members.map((m) => m.qitemId));
      const plannedJobIds = new Set(planJobs.map((job) => job.jobId));
      drift = request.plan.members.flatMap((m) => {
        const change = seatMoveMemberChange(m, now.get(m.qitemId));
        return change ? [{ qitemId: m.qitemId, change }] : [];
      });
      drift.push(...planJobs.flatMap((job) => {
        const change = seatMoveJobChange(job, nowJobs.get(job.jobId));
        return change ? [{ jobId: job.jobId, change }] : [];
      }));
      notIncluded = current.members.filter((m) => !planned.has(m.qitemId)).map((m) => m.qitemId);
      notIncludedJobs = current.jobs.filter((job) => !plannedJobIds.has(job.jobId)).map((job) => job.jobId);
      if (request.strict && (drift.length > 0 || notIncluded.length > 0 || notIncludedJobs.length > 0)) {
        const added: SeatMoveDrift[] = [
          ...notIncluded.map((qitemId) => ({ qitemId, change: "arrived since the preview" })),
          ...notIncludedJobs.map((jobId) => ({ jobId, change: request.plan!.jobs === undefined ? "not in the plan (the preview had no job list)" : "arrived since the preview" })),
        ];
        return { ok: false, code: "plan_changed", message: `${drift.length + added.length} row(s) or job(s) changed or arrived since the preview; nothing was moved`, drift: [...drift, ...added] };
      }
      const changed = new Map(drift.flatMap((d) => d.qitemId !== undefined ? [[d.qitemId, d.change] as const] : []));
      // A changed member is recorded with the row's facts now; one that is no longer the source's only with its id and
      // state and the source, never with facts the plan gave that the move can't confirm.
      members = request.plan.members.map((m) => changed.has(m.qitemId)
        ? { ...(now.get(m.qitemId) ?? { qitemId: m.qitemId, state: m.state, destinationSession: source.view.session, claimedAt: null,
          claimGeneration: null, blockedOnDigest: null, wake: null }), action: { kind: "skip" as const, reason: `changed since the preview: ${changed.get(m.qitemId)}` } }
        : now.get(m.qitemId)!);
      // A changed job likewise: with its facts now, or, when it is no longer a candidate, as its dry run gave them (the
      // check confirmed those).
      const changedJobs = new Map(drift.flatMap((d) => d.jobId !== undefined ? [[d.jobId, d.change] as const] : []));
      jobs = planJobs.map((job) => changedJobs.has(job.jobId)
        ? { ...(nowJobs.get(job.jobId) ?? job), action: { kind: "skip" as const, reason: `changed since the preview: ${changedJobs.get(job.jobId)}` } }
        : nowJobs.get(job.jobId) ?? job);
    }
    // First commit: the accepted request and its row and job lists. A retry with this move id loads them and never selects again.
    this.deps.db.prepare(
      `INSERT INTO seat_move_attempts (move_id, source_node_id, destination_node_id, request_json, manifest_json, actor_session, accepted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(request.moveId, source.view.nodeId, destination.view.nodeId, requestRecordOf(source.view.nodeId, destination.view.nodeId, request),
      JSON.stringify({ members: members.map(recordable), jobs: jobs.map(recordableJob), drift, notIncluded, notIncludedJobs, omitted: current.omitted,
        source: source.view, destination: destination.view, sourceRef: request.source, destinationRef: request.destination }),
      request.actor, new Date().toISOString());
    const moved = this.deps.queueRepo.moveSeatWorkMembers({ moveId: request.moveId, sourceSession: source.view.session, sourceAddresses: source.view.addresses,
      destinationSession: destination.view.session, reason: request.reason, members: members.map(recordable), jobs: jobs.map(recordableJob),
      strict: Boolean(request.strict), shared: sharedOf(source.view) });
    if ("refused" in moved) {
      return { ok: false, code: "plan_changed", message: `${moved.refused.length} accepted row(s) or job(s) changed before they moved; nothing was moved`, drift: moved.refused };
    }
    return { ok: true, dryRun: false, moveId: request.moveId, retry: false, source: source.view, destination: destination.view,
      ...moved, drift, notIncluded, notIncludedJobs, omitted: current.omitted };
  }

  private seat(ref: string, side: "source" | "destination"): { ok: true; view: SeatMoveSeatView } | { ok: false; code: string; message: string } {
    const resolved = this.deps.resolveSeat(ref);
    if (!resolved.ok) return { ok: false, code: resolved.code, message: `${side}: ${resolved.message}` };
    const { nodeId } = resolved.seat;
    const name = `${resolved.seat.logicalId}@${resolved.seat.rigName}`;
    // The seat's own address, as the session registry derives it: a seat that runs under another name (an adopted one)
    // also takes rows addressed to it.
    const logical = `${resolved.seat.logicalId.replaceAll(".", "-")}@${resolved.seat.rigName}`;
    let session = resolved.seat.canonicalSessionName;
    if (!session) {
      return { ok: false, code: "seat_has_no_session", message: `${side}: seat ${name} has never started, so no queue row can be addressed to it` };
    }
    // Each side is the selected seat's own work (CodeRabbit on #4479), as the session registry decides who owns an address
    // when it registers and routes: its admission check (another seat's current physical name or derived address, apart
    // from a stopped earlier generation of the same seat) and its saved-history check (another seat saved the name before).
    // An address the registry would give another seat is refused, rather than taking that seat's rows.
    const history = [session, logical].find((address) => hasOtherSeatHistory(this.deps.db, address, nodeId));
    const conflict = history ? { code: "seat_address_conflict", message: history } : this.admissionConflict(nodeId, session);
    if (conflict) {
      return { ok: false, code: conflict.code, message: `${side}: seat ${name}: ${conflict.message}; `
        + (conflict.code === "rename_committed_moves_pending" ? "nothing was moved" : "its work can't be told apart from another seat's, so nothing was moved") };
    }
    // A watchdog timer and its parked row need the '<member>@<rig>' form; an adopted seat's session name may lack it.
    if (side === "destination" && !session.includes("@")) session = logical;
    // Both of the seat's own addresses are its alone, and the registry expands a name only to the same seat.
    const addresses = [...new Set([...this.deps.queueRepo.sessionAddressesOf(session), logical])];
    // An archived or earlier seat that derives one of the source's addresses (its derived address, or a physical name the
    // source runs under; a seat that saved only its physical name, so the checks above don't see it) may own rows
    // addressed to it: the source's move takes those only by their claim.
    const shared = side === "source" ? addresses.map((address) => ({ address, with: otherSeatsDeriving(this.deps.db, address, nodeId, resolved.seat) }))
      .filter((entry) => entry.with.length > 0) : [];
    return { ok: true, view: { nodeId, session, addresses, ...(shared.length > 0 ? { sharedAddresses: shared } : {}) } };
  }

  /** A retry of a move whose every accepted row and job has its outcome recorded, answered from the records by the node ids the
   *  move recorded: a seat that no longer resolves (its rig gone, or its name now ambiguous) doesn't block reading it,
   *  when the retry names it as the move did. A side that resolves must still be the recorded seat, and the rest of the
   *  request must match; otherwise, or while any row is unfinished, the move goes on below, where both seats must
   *  resolve and pass their checks. */
  private recordedResult(request: SeatMoveRequest): SeatMoveResult | undefined {
    const prior = this.deps.db.prepare("SELECT source_node_id, destination_node_id, request_json, manifest_json FROM seat_move_attempts WHERE move_id = ?")
      .get(request.moveId) as { source_node_id: string; destination_node_id: string; request_json: string; manifest_json: string } | undefined;
    if (!prior) return undefined;
    const accepted = JSON.parse(prior.manifest_json) as AcceptedManifest;
    // A move accepted before the manifest kept both seats' views and names is read the way it was accepted.
    if (!accepted.source || !accepted.destination || accepted.sourceRef === undefined || accepted.destinationRef === undefined) return undefined;
    // A side that no longer resolves (no seat, or more than one, by that name) stands for the recorded seat only when the
    // retry names it as the move did.
    const nodeOf = (ref: string, recorded: string, recordedRef: string) => {
      const seat = this.deps.resolveSeat(ref);
      if (seat.ok) return seat.seat.nodeId;
      return (seat.code === "seat_not_found" || seat.code === "seat_ambiguous") && ref === recordedRef ? recorded : null;
    };
    const sourceNodeId = nodeOf(request.source, prior.source_node_id, accepted.sourceRef);
    const destinationNodeId = nodeOf(request.destination, prior.destination_node_id, accepted.destinationRef);
    if (sourceNodeId === null || destinationNodeId === null) return undefined;
    // The recorded request names both seats' node ids, so a side that now resolves to another seat doesn't match it.
    // A plan's own node ids aren't in it.
    if (request.plan && (request.plan.sourceNodeId !== sourceNodeId || request.plan.destinationNodeId !== destinationNodeId)) return undefined;
    if (!sameRequest(prior.request_json, sourceNodeId, destinationNodeId, request)) return undefined;
    const recorded = this.deps.queueRepo.recordedSeatMove(request.moveId!, accepted.members.map((m) => m.qitemId),
      (accepted.jobs ?? []).map((job) => job.jobId));
    if (!recorded) return undefined;
    return { ok: true, dryRun: false, moveId: request.moveId!, retry: true, source: accepted.source, destination: accepted.destination,
      ...recorded, drift: accepted.drift, notIncluded: accepted.notIncluded, notIncludedJobs: accepted.notIncludedJobs ?? [], omitted: accepted.omitted };
  }

  /** The registry's admission check for the seat under `session` (both its session name and its derived address): the
   *  conflict's message, or undefined when the registry admits it (or none is wired). */
  private admissionConflict(nodeId: string, session: string): { code: string; message: string } | undefined {
    try {
      this.deps.admitAddress?.(nodeId, session);
      return undefined;
    } catch (err) {
      if (err instanceof SessionAddressConflict) return { code: err.code === "address_conflict" ? "seat_address_conflict" : err.code, message: err.message };
      throw err;
    }
  }
}

/** The other seats that derive `address` and may own rows addressed to it: a node of an archived rig, or one that has
 *  started (any saved session). A node that never started in an active rig had nothing run under the address, and the
 *  selected seat's own earlier generation (same rig name and logical id, archived or stopped) is its own history, as the
 *  registry reads it. */
function otherSeatsDeriving(db: Database.Database, address: string, nodeId: string, seat: { rigName: string; logicalId: string }): string[] {
  const rows = db.prepare(`SELECT n.logical_id AS logicalId, r.name AS rigName, r.archived_at AS archivedAt,
      (SELECT status FROM sessions WHERE node_id = n.id ORDER BY id DESC LIMIT 1) AS latestStatus,
      EXISTS (SELECT 1 FROM sessions WHERE node_id = n.id) AS started
    FROM nodes n JOIN rigs r ON r.id = n.rig_id
    WHERE n.id <> ? AND replace(n.logical_id, '.', '-') || '@' || r.name = ?`)
    .all(nodeId, address) as Array<{ logicalId: string; rigName: string; archivedAt: string | null; latestStatus: string | null; started: number }>;
  return rows.filter((row) => (row.archivedAt !== null || row.started === 1) && !isStoppedSeatPredecessor(row, seat))
    .map((row) => `${row.logicalId}@${row.rigName}${row.archivedAt !== null ? " (archived rig)" : ""}`);
}

const sharedOf = (view: SeatMoveSeatView) => view.sharedAddresses ? { nodeId: view.nodeId, addresses: view.sharedAddresses } : undefined;

/** The accepted row and job lists and what the move reported with them. The seats' views are absent from a move accepted
 *  before they were kept, and the jobs from one accepted before jobs could move. */
interface AcceptedManifest {
  members: SeatMoveMember[];
  jobs?: SeatMoveJobMember[];
  drift: SeatMoveDrift[];
  notIncluded: string[];
  notIncludedJobs?: string[];
  omitted: Array<{ qitemId: string; state: string; reason: string }>;
  source?: SeatMoveSeatView;
  destination?: SeatMoveSeatView;
  /** The names the move was asked with. */
  sourceRef?: string;
  destinationRef?: string;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

/** A move's request as it is recorded and compared: the reason and the plan only as digests, so erasing the moved rows
 *  leaves no copy of the reason, or of any text a plan carried, in the move's records. */
function requestRecordOf(sourceNodeId: string, destinationNodeId: string, request: SeatMoveRequest): string {
  return canonicalJson({ sourceNodeId, destinationNodeId, reasonDigest: digest(request.reason), strict: Boolean(request.strict),
    planDigest: request.plan ? digest(canonicalJson(planRecord(request.plan))) : null });
}

/** A plan as a request records it: its rows, and its watchdog jobs when it has any. A plan with no jobs (from a dry run
 *  before jobs could move, or one that found none) is its rows alone, as a move accepted before jobs could move recorded
 *  it, so the same retry of that move is still the same request. */
function planRecord(plan: SeatMovePlan): unknown {
  const members = plan.members.map(recordable);
  const jobs = (plan.jobs ?? []).map(recordableJob);
  return jobs.length > 0 ? { members, jobs } : members;
}

/** Whether a recorded request is this one. A request recorded before reasons and plans were kept as digests kept its
 *  plan as written and lost its reason in migration 213, so it is compared without the reason, and both plans are read
 *  through the same fields (asRecorded): an older plan's other fields don't make the same retry another request. */
function sameRequest(stored: string, sourceNodeId: string, destinationNodeId: string, request: SeatMoveRequest): boolean {
  const prior = JSON.parse(stored) as Record<string, unknown>;
  if ("reasonDigest" in prior) return stored === requestRecordOf(sourceNodeId, destinationNodeId, request);
  const priorPlan = Array.isArray(prior.plan) ? prior.plan.map(asRecorded) : prior.plan;
  return canonicalJson({ ...prior, plan: priorPlan }) === canonicalJson({ sourceNodeId, destinationNodeId, strict: Boolean(request.strict),
    plan: request.plan ? planRecord(request.plan) : null });
}

/** A member as a move records it: its facts without the blocker text (its digest stays), so queue erasure of the row
 *  leaves no copy of that text in the move's records. */
function recordable(member: SeatMoveMember): SeatMoveMember {
  // Only the fields a dry run gives: any other text a plan carries isn't kept either.
  const { qitemId, state, destinationSession, claimedAt, claimGeneration, blockedOnDigest, wake, action } = member;
  return { qitemId, state, destinationSession, claimedAt, claimGeneration, blockedOnDigest,
    wake: wake && { kind: wake.kind, ref: wake.ref, phase: wake.phase, live: wake.live, deliveryStatus: wake.deliveryStatus },
    action: action.kind === "skip" ? { kind: "skip", reason: action.reason }
      : { kind: "move", wake: action.wake, ...(action.deadline !== undefined ? { deadline: action.deadline } : {}),
        ...(action.retireOccurrences !== undefined ? { retireOccurrences: action.retireOccurrences } : {}),
        ...(action.specDigest !== undefined ? { specDigest: action.specDigest } : {}) } };
}

/** A member a move recorded, read back as the move records members now: a record written before (by the public draft)
 *  may carry other fields a plan gave, which aren't the move's facts. A value that isn't a member is left as it is, so it
 *  still doesn't compare equal to one. */
function asRecorded(member: unknown): unknown {
  return isRecord(member) && isRecord(member.action) ? recordable(member as unknown as SeatMoveMember) : member;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The check a dry run gives each member: a digest of every fact the move reads from it, as the dry run wrote them
 *  (its nulls included). It finds a plan that was edited or lost a field, or a member no dry run gives; it isn't a
 *  signature, so it doesn't stop a caller who computes it again, who could run a real dry run instead. */
function memberCheck(member: Record<string, unknown>): string {
  const { qitemId, state, destinationSession, claimedAt, claimGeneration, blockedOnDigest, wake, action } = member;
  return digest(canonicalJson({ qitemId, state, destinationSession, claimedAt, claimGeneration, blockedOnDigest, wake, action }));
}

const MOVE_WAKES = ["pending_wake", "reconcile_note", "none", "blocker_follows", "repeating_wait_follows", "watchdog_follows", "rearm_one_shot", "one_shot_used", "one_shot_uncertain"];
const isText = (value: unknown) => typeof value === "string" && value.length > 0;
const isStringOrNull = (value: unknown) => typeof value === "string" || value === null;

/** A plan member with every field a dry run gives, each of its type, so the move can compare and record it. Checked on
 *  every apply before anything else; a member that isn't refuses the whole plan. Which values go together is the
 *  check's to say (matchesCheck). */
function isWellTyped(value: unknown): value is SeatMoveMember {
  if (!isRecord(value)) return false;
  const { qitemId, state, destinationSession, claimedAt, claimGeneration, blockedOnDigest, wake, action } = value;
  return isText(qitemId) && ["pending", "in-progress", "blocked"].includes(state as string) && isText(destinationSession)
    && isStringOrNull(claimedAt) && isStringOrNull(claimGeneration) && isStringOrNull(blockedOnDigest)
    && (wake === null || (isRecord(wake) && typeof wake.kind === "string" && typeof wake.ref === "string" && typeof wake.phase === "string"
      && typeof wake.live === "boolean" && isStringOrNull(wake.deliveryStatus)))
    && isRecord(action) && (action.kind === "skip" ? typeof action.reason === "string"
      : action.kind === "move" && MOVE_WAKES.includes(action.wake as string) && (action.deadline === undefined || typeof action.deadline === "string")
        && (action.retireOccurrences === undefined || (Array.isArray(action.retireOccurrences) && action.retireOccurrences.every((id) => typeof id === "string")))
        && (action.specDigest === undefined || typeof action.specDigest === "string"));
}

/** A plan member as its dry run gave it: its facts still give its check. Checked on a first apply before anything is
 *  recorded, so an edited or malformed plan is refused whole instead of a member being read as changed. */
function matchesCheck(member: SeatMoveMember): boolean {
  return typeof member.check === "string" && member.check === memberCheck(member as unknown as Record<string, unknown>);
}

/** A watchdog job as a move records it: the facts a dry run gives, without its check or any other field a plan carries. */
function recordableJob(job: SeatMoveJobMember): SeatMoveJobMember {
  const { jobId, policy, targetSession, recipientSession, specHash, attachments, action } = job;
  return { jobId, policy, targetSession, recipientSession, specHash, attachments: [...attachments],
    action: action.kind === "skip" ? { kind: "skip", reason: action.reason } : { kind: "move" } };
}

/** The check a dry run gives each watchdog job, as memberCheck does for a row: a digest of every fact the move reads from it. */
function jobCheck(job: Record<string, unknown>): string {
  const { jobId, policy, targetSession, recipientSession, specHash, attachments, action } = job;
  return digest(canonicalJson({ jobId, policy, targetSession, recipientSession, specHash, attachments, action }));
}

/** A plan's watchdog job with every field a dry run gives, each of its type (isWellTyped for a row). */
function isWellTypedJob(value: unknown): value is SeatMoveJobMember {
  if (!isRecord(value)) return false;
  const { jobId, policy, targetSession, recipientSession, specHash, attachments, action, check } = value;
  return isText(jobId) && typeof policy === "string" && typeof targetSession === "string" && typeof recipientSession === "string"
    && typeof specHash === "string" && Array.isArray(attachments) && attachments.every((id) => typeof id === "string")
    && (check === undefined || typeof check === "string")
    && isRecord(action) && (action.kind === "move" || (action.kind === "skip" && typeof action.reason === "string"));
}

/** A plan's watchdog job as its dry run gave it: its facts still give its check (matchesCheck for a row). */
function jobMatchesCheck(job: SeatMoveJobMember): boolean {
  return typeof job.check === "string" && job.check === jobCheck(job as unknown as Record<string, unknown>);
}
