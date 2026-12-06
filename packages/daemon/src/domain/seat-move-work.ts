import type Database from "better-sqlite3";
import { canonicalJson, seatMoveMemberChange, type QueueRepository, type SeatMoveMember, type SeatMoveNotice, type SeatMoveOutcome } from "./queue-repository.js";

// #4420: `rig seat move-work <source> --to <destination>` moves a seat's open queue rows to a differently named seat on
// this daemon. Both seats are named and resolved to their nodes; the source isn't stopped and its address isn't
// redirected. A dry run reads only and returns the plan: each row with its facts and what the move would do, and the
// rows it leaves out, with why. An apply commits twice: first the accepted request and its member list, then the
// members (QueueRepository.moveSeatWorkMembers). A retry with the same move id works on that recorded list only.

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
  /** Apply: a dry run's plan: both seats' node ids and its members. Only these members are moved; work added since isn't. */
  plan?: SeatMovePlan;
  /** With a plan: any member that changed since the preview rejects the whole apply. */
  strict?: boolean;
}

export type SeatMoveResult =
  | { ok: false; code: string; message: string; drift?: SeatMoveDrift[] }
  | { ok: true; dryRun: true; source: SeatMoveSeatView; destination: SeatMoveSeatView; members: SeatMoveMember[];
      omitted: Array<{ qitemId: string; state: string; reason: string }>; nothingToMove?: SeatMoveNothingToMove }
  | { ok: true; dryRun: false; moveId: string; retry: boolean; source: SeatMoveSeatView; destination: SeatMoveSeatView;
      outcomes: SeatMoveOutcome[]; drift: SeatMoveDrift[]; notIncluded: string[];
      omitted: Array<{ qitemId: string; state: string; reason: string }>; nothingToMove?: SeatMoveNothingToMove;
      /** The pending row made for the destination when the move carried in-progress rows. */
      notice?: SeatMoveNotice };

/** A move of a seat to itself: a no-op that lists nothing and records nothing. */
export interface SeatMoveNothingToMove { message: string }

export interface SeatMoveSeatView { nodeId: string; session: string; addresses: string[] }

/** A dry run's plan, as an apply takes it back: bound to both seats by node id. */
export interface SeatMovePlan { sourceNodeId: string; destinationNodeId: string; members: SeatMoveMember[] }

export interface SeatMoveDrift { qitemId: string; change: string }

const MOVE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export class SeatMoveWorkService {
  constructor(private readonly deps: {
    db: Database.Database;
    queueRepo: QueueRepository;
    resolveSeat: (ref: string) => SeatResolution;
  }) {}

  run(request: SeatMoveRequest): SeatMoveResult {
    const source = this.seat(request.source, "source");
    if (!source.ok) return source;
    const destination = this.seat(request.destination, "destination");
    if (!destination.ok) return destination;
    const sameSeat = source.view.nodeId === destination.view.nodeId
      ? { message: `nothing to move: ${request.source} and ${request.destination} are the same seat` } : null;
    if (request.strict && !request.plan) return { ok: false, code: "strict_needs_plan", message: "--strict needs --plan <file> from a dry run" };
    if (request.dryRun && sameSeat) {
      return { ok: true, dryRun: true, source: source.view, destination: destination.view, members: [], omitted: [], nothingToMove: sameSeat };
    }
    if (request.dryRun) {
      const plan = this.deps.queueRepo.planSeatMove(source.view.session);
      return { ok: true, dryRun: true, source: source.view, destination: destination.view, members: plan.members, omitted: plan.omitted };
    }
    if (!request.moveId || !MOVE_ID.test(request.moveId)) {
      return { ok: false, code: "move_id_required", message: "an apply needs a move id (letters, digits, '.', '_', ':' or '-', up to 128); the CLI mints one and prints it before sending" };
    }
    if (request.plan && (!request.plan.members.every(isPlanMember)
      || new Set(request.plan.members.map((m) => m.qitemId)).size !== request.plan.members.length)) {
      return { ok: false, code: "invalid_plan", message: "every plan member must be one row from a dry run (qitemId, state and action), each once; make a new dry run" };
    }
    if (request.plan && (request.plan.sourceNodeId !== source.view.nodeId || request.plan.destinationNodeId !== destination.view.nodeId)) {
      return { ok: false, code: "plan_seats_mismatch", message: "the plan was made for another source or destination seat; make a new dry run" };
    }
    const requestRecord = canonicalJson({ sourceNodeId: source.view.nodeId, destinationNodeId: destination.view.nodeId,
      reason: request.reason, strict: Boolean(request.strict), plan: request.plan ? request.plan.members.map(recordable) : null });
    const prior = this.deps.db.prepare("SELECT request_json, manifest_json FROM seat_move_attempts WHERE move_id = ?")
      .get(request.moveId) as { request_json: string; manifest_json: string } | undefined;
    if (prior && prior.request_json !== requestRecord) {
      return { ok: false, code: "move_id_reused", message: `move ${request.moveId} was accepted for a different request; use a new move id` };
    }
    // A no-op records nothing, so a used move id names another request and is refused above.
    if (sameSeat) {
      return { ok: true, dryRun: false, moveId: request.moveId, retry: false, source: source.view, destination: destination.view,
        outcomes: [], drift: [], notIncluded: [], omitted: [], nothingToMove: sameSeat };
    }
    if (prior) {
      const accepted = JSON.parse(prior.manifest_json) as { members: SeatMoveMember[]; drift: SeatMoveDrift[]; notIncluded: string[]; omitted: Array<{ qitemId: string; state: string; reason: string }> };
      const moved = this.deps.queueRepo.moveSeatWorkMembers({ moveId: request.moveId, sourceSession: source.view.session,
        destinationSession: destination.view.session, reason: request.reason, members: accepted.members, strict: Boolean(request.strict) });
      if ("refused" in moved) {
        return { ok: false, code: "plan_changed", message: `${moved.refused.length} accepted row(s) changed before they moved; nothing was moved`, drift: moved.refused };
      }
      return { ok: true, dryRun: false, moveId: request.moveId, retry: true, source: source.view, destination: destination.view,
        ...moved, drift: accepted.drift, notIncluded: accepted.notIncluded, omitted: accepted.omitted };
    }

    const current = this.deps.queueRepo.planSeatMove(source.view.session);
    let members = current.members;
    let drift: SeatMoveDrift[] = [];
    let notIncluded: string[] = [];
    if (request.plan) {
      const now = new Map(current.members.map((m) => [m.qitemId, m]));
      const planned = new Set(request.plan.members.map((m) => m.qitemId));
      drift = request.plan.members.flatMap((m) => {
        const change = seatMoveMemberChange(m, now.get(m.qitemId));
        return change ? [{ qitemId: m.qitemId, change }] : [];
      });
      notIncluded = current.members.filter((m) => !planned.has(m.qitemId)).map((m) => m.qitemId);
      if (request.strict && (drift.length > 0 || notIncluded.length > 0)) {
        const added = notIncluded.map((qitemId) => ({ qitemId, change: "arrived since the preview" }));
        return { ok: false, code: "plan_changed", message: `${drift.length + added.length} row(s) changed or arrived since the preview; nothing was moved`, drift: [...drift, ...added] };
      }
      const changed = new Map(drift.map((d) => [d.qitemId, d.change]));
      members = request.plan.members.map((m) => changed.has(m.qitemId)
        ? { ...m, action: { kind: "skip" as const, reason: `changed since the preview: ${changed.get(m.qitemId)}` } }
        : now.get(m.qitemId)!);
    }
    // First commit: the accepted request and member list. A retry with this move id loads it and never selects again.
    this.deps.db.prepare(
      `INSERT INTO seat_move_attempts (move_id, source_node_id, destination_node_id, request_json, manifest_json, actor_session, accepted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(request.moveId, source.view.nodeId, destination.view.nodeId, requestRecord,
      JSON.stringify({ members: members.map(recordable), drift, notIncluded, omitted: current.omitted }), request.actor, new Date().toISOString());
    const moved = this.deps.queueRepo.moveSeatWorkMembers({ moveId: request.moveId, sourceSession: source.view.session,
      destinationSession: destination.view.session, reason: request.reason, members: members.map(recordable), strict: Boolean(request.strict) });
    if ("refused" in moved) {
      return { ok: false, code: "plan_changed", message: `${moved.refused.length} accepted row(s) changed before they moved; nothing was moved`, drift: moved.refused };
    }
    return { ok: true, dryRun: false, moveId: request.moveId, retry: false, source: source.view, destination: destination.view,
      ...moved, drift, notIncluded, omitted: current.omitted };
  }

  private seat(ref: string, side: "source" | "destination"): { ok: true; view: SeatMoveSeatView } | { ok: false; code: string; message: string } {
    const resolved = this.deps.resolveSeat(ref);
    if (!resolved.ok) return { ok: false, code: resolved.code, message: `${side}: ${resolved.message}` };
    const session = resolved.seat.canonicalSessionName;
    if (!session) {
      return { ok: false, code: "seat_has_no_session", message: `${side}: seat ${resolved.seat.logicalId}@${resolved.seat.rigName} has never started, so no queue row can be addressed to it` };
    }
    return { ok: true, view: { nodeId: resolved.seat.nodeId, session, addresses: this.deps.queueRepo.sessionAddressesOf(session) } };
  }
}

/** A member as a move records it: its facts without the blocker text (its digest stays), so queue erasure of the row
 *  leaves no copy of that text in the move's records. */
function recordable(member: SeatMoveMember): SeatMoveMember {
  const { blockedOn: _blockedOn, ...rest } = member;
  return rest;
}

/** A plan member as a dry run returns it: checked before anything is recorded, so a malformed plan is refused whole. */
function isPlanMember(value: unknown): value is SeatMoveMember {
  if (typeof value !== "object" || value === null) return false;
  const m = value as Record<string, unknown>;
  const action = m.action as Record<string, unknown> | null | undefined;
  return typeof m.qitemId === "string" && m.qitemId.length > 0 && ["pending", "in-progress", "blocked"].includes(m.state as string)
    && typeof action === "object" && action !== null && (action.kind === "move" || action.kind === "skip");
}
