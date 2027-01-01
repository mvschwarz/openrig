// #2829 slice 1 — queue-driven seat cold start.
//
// When a queue wake cannot land because its destination seat has no live receiver,
// and that seat belongs to a RUNNING rig and has opted in (`cold_start: true` on the
// member or its pod), the daemon launches just that seat's runner through the existing
// single-seat launch path (RestoreOrchestrator.launchSingleNode — the `rig launch`
// door). That door holds the seat-delivery-guard lifecycle lease for the whole launch
// (`launchNodeTargets` → `guard.lifecycle`), so a cold start never races an in-flight
// delivery, and it applies the ordinary restore decision: a `resume_if_possible` seat
// with a usable resume token RESUMES its conversation, and an unresumable one parks as
// `awaiting-decision` instead of silently fresh-priming over it.
//
// Eligibility is deliberately narrow (maintainer terms, #2829 2026-11-11). It is keyed
// on WHO stopped the seat, not merely that it is stopped (see `classifyColdStartStop`):
//   - the seat still exists in the current rig spec and opted in — a deleted seat or
//     one that never opted in never cold-starts;
//   - its latest stop was not an intentional operator stop (`rig seat stop`, a rig-wide
//     down, a removal) — those are deliberate end states and are never auto-revived;
//   - the one revivable stop is a resource-reclaiming daemon stop: slice 2's idle reaper
//     records itself as operator `daemon:seat-reaper` with reason `idle_reap` so new work
//     CAN wake the seat again;
//   - a rolled-back launch (`superseded` row, a failed start) is refused like an
//     intentional stop — a failed start is never auto-revived (maintainer R1, 2026-11-20);
//   - the rig is up: some OTHER seat of the same rig has a live tmux session — a down rig
//     keeps today's whole-rig deferral semantics;
//   - the seat's tmux session is really gone (re-probed here, not trusted from the
//     queue's classification).
//
// Single-launch guarantee: N simultaneous arrivals for one dormant seat produce exactly
// ONE launch. Concurrent notifications for a node join one in-flight attempt (the map
// below), and the durable ledger claims the attempt window BEFORE the launch starts, so
// neither a second drain pass nor the wake-ladder's retries can launch again inside the
// window. Pickup needs no new code: once the seat is observed running, the existing
// unroutable-wake retry (#2790) re-sends the waiting rows.
import type Database from "better-sqlite3";
import { parseSessionName } from "./session-name.js";
import type { RigSpec } from "./types.js";
import type { SeatDeliveryGuard } from "./seat-delivery-guard.js";
import { isPoolAgent, readStandbyStop, type StandbyStop } from "./seat-standby.js";
import { stopBeforeStart } from "./seat-stop-before-start.js";
import { readSeatWake } from "./standby-send.js";
import { isBoundTerminalSeat } from "./terminal-seat.js";
import { physicalSessionName } from "./session-registry.js";

/** Minimum time between cold-start attempts for one seat. */
export const COLD_START_MIN_INTERVAL_MS = 60_000;
/** Consecutive-failure cap; cleared only by observed liveness or a successful launch, never by time (R6). */
export const COLD_START_MAX_CONSECUTIVE_FAILURES = 3;
export const COLD_START_EVALUATION_TTL_MS = 1_000;

/**
 * The stops the daemon itself may undo on new work. A resource-reclaiming stop is not an
 * end to the seat's work: the idle reaper (a separate slice) stops a seat as
 * `daemon:seat-reaper` with reason `idle_reap` precisely so the next queue row can wake
 * it. Every other operator — a human `rig seat stop`, `rig down`, a removal — records an
 * end state, and cold start never revives it.
 */
export const COLD_START_REVIVABLE_STOPS: ReadonlyArray<{ operator: string; reason: string }> = [
  { operator: "daemon:seat-reaper", reason: "idle_reap" },
];

/** Why a seat is stopped, from the daemon's own records. Only `dormant` and `daemon_reclaim`
 *  may be woken; `failed_start` and `intentional` are refused (the latter carries operator/reason for the log). */
export type ColdStartStopIntent =
  | { kind: "dormant" }
  | { kind: "failed_start" }
  | { kind: "daemon_reclaim"; operator: string; reason: string }
  | { kind: "intentional"; operator: string | null; reason: string | null; beforeFirstStart?: true };

/** What the single-seat launch door reported for this one seat. Structural subset of the
 *  restore orchestrator's `NarrowLaunchResult`, so this module never imports it. */
export interface ColdStartLaunchResult {
  ok: boolean;
  code?: string;
  message?: string;
  launched?: Array<{ logicalId: string; status: string; error?: string }>;
  alreadyRunning?: Array<{ logicalId: string }>;
  failedTargets?: Array<{ logicalId: string; reason: string }>;
}

/** The launch door's outcome for one seat. `resumed`/`fresh_primed`/`already_running` are the
 *  only success shapes; `awaiting_decision` means the door refused to replace an unresumable
 *  conversation with a fresh one (the maintainer's continuity term), not a launch. */
export type ColdStartLaunchOutcome =
  | { kind: "resumed" }
  | { kind: "fresh_primed" }
  | { kind: "already_running" }
  /** `started`: the seat did start, and parked on a runtime prompt (`attention_required`); without it the launch door
   *  stopped for a person's decision before launching anything. */
  | { kind: "awaiting_decision"; error: string; started?: true }
  | { kind: "failed"; error: string };

/** Does a recorded stop belong to one of the revivable daemon stops? */
function isRevivableStop(operator: string, reason: string): boolean {
  return COLD_START_REVIVABLE_STOPS.some(stop => stop.operator === operator && stop.reason === reason);
}

/**
 * Classify why a seat is not running, keyed on WHO stopped it.
 *
 * The stop path records a boolean intent on the session row (`intentionally_stopped`) and,
 * a `session.stopped` event carrying the session id, operator and reason. The
 * boolean alone cannot express the difference the maintainer asked for — the reaper and a
 * human both set it — so eligibility reads the event when the flag is set. Attribution
 * uses the existing transactional event ledger, not a reusable tmux name: a missing or
 * legacy event without this exact session id is conservative, never revivable.
 *
 * | Latest session state | Classification | May cold-start |
 * | A stop before the seat's first start (no launched session) | intentional | no |
 * | No row | dormant (never ran) | yes |
 * | Explicit stop + exact reaper/idle_reap attribution | daemon_reclaim | yes |
 * | Explicit stop + any other, legacy or absent attribution | intentional | no |
 * | Superseded, without explicit stop intent | failed_start | no (refused) |
 * | Other row, without explicit stop intent (crash/lost session) | dormant | yes |
 *
 * All yes cases still require opt-in, an unchanged seat, no live target and a live peer.
 */
export function classifyColdStartStop(db: Database.Database, nodeId: string): ColdStartStopIntent {
  // A person stopped this seat before its first start: queued work doesn't start it.
  const before = stopBeforeStart(db, nodeId);
  if (before) return { kind: "intentional", operator: before.operator, reason: before.reason, beforeFirstStart: true };
  const latest = db.prepare(`SELECT id AS sessionId, session_name AS sessionName, status, intentionally_stopped AS intentionallyStopped
    FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`)
    .get(nodeId) as { sessionId: string; sessionName: string; status: string; intentionallyStopped: number } | undefined;
  // A seat that never ran has nothing to replace: the door legitimately fresh-primes it.
  if (!latest) return { kind: "dormant" };
  // No recorded stop intent: an observed exit (crash), a detached session, or a session the
  // daemon lost. None of those is a decision to keep the seat down.
  if (latest.intentionallyStopped !== 1) {
    return { kind: latest.status === "superseded" ? "failed_start" : "dormant" };
  }

  const event = db.prepare(`SELECT payload FROM events
    WHERE node_id = ? AND type = 'session.stopped' ORDER BY seq DESC LIMIT 1`)
    .get(nodeId) as { payload: string } | undefined;
  if (event) {
    try {
      const payload: unknown = JSON.parse(event.payload);
      // Only an event for this exact session row attributes this stop. An older event cannot
      // explain a newer flag, so it stays intentional rather than reviving on stale evidence.
      if (typeof payload === "object" && payload !== null && "sessionId" in payload && payload.sessionId === latest.sessionId) {
        const operator = "operator" in payload && typeof payload.operator === "string" ? payload.operator : null;
        const reason = "reason" in payload && typeof payload.reason === "string" ? payload.reason : null;
        if (operator && reason && isRevivableStop(operator, reason)) return { kind: "daemon_reclaim", operator, reason };
        return { kind: "intentional", operator, reason };
      }
    } catch {
      /* an unparseable event explains nothing: stay conservative below */
    }
  }
  return { kind: "intentional", operator: null, reason: null };
}

/** Read the single-seat launch door's result for one seat without assuming `ok` means launched:
 *  the door also reports held/awaiting seats and already-running ones with `ok: true`. */
export function classifyColdStartLaunch(logicalId: string, result: ColdStartLaunchResult): ColdStartLaunchOutcome {
  const failed = result.failedTargets?.find(target => target.logicalId === logicalId);
  if (failed) return { kind: "failed", error: failed.reason };
  const launched = result.launched?.find(node => node.logicalId === logicalId);
  if (launched) {
    if (launched.status === "resumed" || launched.status === "rebuilt" || launched.status === "operator_recovered") return { kind: "resumed" };
    if (launched.status === "fresh-primed" || launched.status === "fresh") return { kind: "fresh_primed" };
    if (launched.status === "awaiting-decision") {
      return { kind: "awaiting_decision", error: launched.error ?? "the launch door stopped for an operator decision" };
    }
    if (launched.status === "attention_required") {
      return { kind: "awaiting_decision", error: launched.error ?? "the seat started and parked on a runtime prompt", started: true };
    }
    if (launched.status === "left_attached") return { kind: "already_running" };
    return { kind: "failed", error: launched.error ?? `launch reported status '${launched.status}'` };
  }
  if (result.alreadyRunning?.some(node => node.logicalId === logicalId)) return { kind: "already_running" };
  // Fail closed: an unreported target is not evidence that the seat came up.
  if (!result.ok) return { kind: "failed", error: result.message ?? result.code ?? "the launch door refused" };
  return { kind: "failed", error: result.message ?? "the launch door returned no outcome for this seat" };
}

/** A launch's own outcome as a wake receipt: started (resumed or primed, or started and parked on a runtime prompt)
 *  took it; a running seat, or a launch door that stopped for a person's decision before launching, launched nothing
 *  (`held` only for that refusal before any effect); a failed launch may have left something behind. */
export function coldStartLaunchReceipt(outcome: ColdStartLaunchOutcome): import("./wake-records.js").WakeReceipt {
  const fact = outcome.kind === "resumed" || outcome.kind === "fresh_primed" ? "accepted"
    : outcome.kind === "awaiting_decision" ? (outcome.started ? "accepted" : "held")
    : outcome.kind === "already_running" ? "not-delivered" : "failed-effect-unknown";
  return { reporter: "openrig-observed", fact };
}

export interface SeatColdStartDeps {
  db: Database.Database;
  /** The seat's current occupant generation as the occupant ledger has it (null when it can't say, or the seat has never
   *  run), for the wake attempt a launch records. */
  currentGeneration?: (nodeId: string) => string | null;
  deliveryGuard: Pick<SeatDeliveryGuard, "lifecycle">;
  /** The existing single-seat launch door (`rig launch`): resumes or fresh-primes per restore policy. */
  launchSingleNode: (rigId: string, logicalId: string, standby?: StandbyStop) => Promise<ColdStartLaunchResult>;
  /** Three-state tmux probe; the same adapter the queue's transport uses. Cold start may
   * proceed only on positive absence — present and transport_unavailable both refuse. */
  probeSession: (sessionName: string) => Promise<import("../adapters/tmux.js").SessionProbe>;
  /** Reads the seat's persisted rig spec (opt-in source of truth). */
  getNodeLaunchRecipe: (nodeId: string) => { rigSpec: RigSpec } | null;
  log?: (line: string) => void;
  now?: () => Date;
}

interface SeatRow {
  nodeId: string;
  rigId: string;
  rigName: string;
  logicalId: string;
  boundSession: string | null;
}

/** One cold-start attempt ledger row. */
export interface SeatColdStartLedgerRow {
  last_attempt_at: string;
  last_outcome: string;
  consecutive_failures: number;
  last_success_at: string | null;
  standby_stop_seq: number | null;
}

type RecipeReader = SeatColdStartDeps["getNodeLaunchRecipe"];

const LEDGER_REFUSALS = { interval: "an attempt was made recently", failures: "too many consecutive failed attempts" } as const;
const RIG_DOWN_REFUSAL = "no other seat of this rig is live (rig down)";
const NOT_ONE_SEAT_REFUSAL = "its address doesn't name exactly one seat of a live rig";

/** Resolve a canonical destination address to exactly one seat row of one unarchived rig. */
function resolveSeat(db: Database.Database, memberRef: string, rigName: string, destinationSession: string): SeatRow | null {
  const rows = db.prepare(`SELECT n.id AS nodeId, n.rig_id AS rigId, r.name AS rigName, r.archived_at AS archivedAt,
      n.logical_id AS logicalId, b.tmux_session AS boundSession
    FROM nodes n JOIN rigs r ON r.id = n.rig_id LEFT JOIN bindings b ON b.node_id = n.id
    WHERE r.name = ?
      AND (n.logical_id = ? OR b.tmux_session = ?
        OR (replace(n.logical_id, '.', '-') || '@' || r.name = ?))`)
    .all(rigName, memberRef, destinationSession, destinationSession) as Array<SeatRow & { archivedAt: string | null }>;
  const eligible = rows.filter(row => row.archivedAt === null);
  // Exactly one seat may own the address; ambiguity is never launched into.
  return eligible.length === 1 ? eligible[0]! : null;
}

function savedMember(getNodeLaunchRecipe: RecipeReader, seat: Pick<SeatRow, "nodeId" | "logicalId">) {
  const recipe = getNodeLaunchRecipe(seat.nodeId);
  const dot = seat.logicalId.indexOf(".");
  const podId = dot > 0 ? seat.logicalId.slice(0, dot) : seat.logicalId;
  const memberId = dot > 0 ? seat.logicalId.slice(dot + 1) : seat.logicalId;
  const pod = recipe?.rigSpec.pods.find(candidate => candidate.id === podId);
  return { pod, member: pod?.members.find(candidate => candidate.id === memberId) };
}

/** Opt-in gate: the seat must still be in its persisted rig spec with the flag set (member wins over pod default). No recipe
 *  (a pre-recipe seat, a terminal node, or a member removed from the spec) never cold-starts. Checked first and silently
 *  in eligible(): a default-off seat is not noteworthy (maintainer opt). */
function optInRefusal(getNodeLaunchRecipe: RecipeReader, seat: Pick<SeatRow, "nodeId" | "logicalId">): string | null {
  const { pod, member } = savedMember(getNodeLaunchRecipe, seat);
  if (!member) return "seat is not in the current rig spec";
  return (member.coldStart ?? pod?.coldStart) === true ? null : "no cold_start opt-in for this seat";
}

/** WHO stopped the seat decides whether new work may wake it (maintainer term 1). */
function stopRefusal(db: Database.Database, nodeId: string): string | null {
  if (readStandbyStop(db, nodeId)) return "recorded standby requires live queued work";
  const stop = classifyColdStartStop(db, nodeId);
  if (stop.kind === "intentional" && stop.beforeFirstStart) {
    return `seat was stopped before its first start${stop.operator ? ` by '${stop.operator}'` : ""}${stop.reason ? ` (${stop.reason})` : ""}; `
      + "the work waits until the seat is started explicitly";
  }
  if (stop.kind === "intentional") {
    return stop.operator
      ? `seat was stopped intentionally by '${stop.operator}'${stop.reason ? ` (${stop.reason})` : ""}`
      : "seat was stopped intentionally (no revivable daemon stop recorded)";
  }
  if (stop.kind === "failed_start") {
    return "seat's latest start failed (superseded launch); a failed start is never auto-revived";
  }
  return null;
}

/** The refusals a sleeping seat's wake makes that no retry would change. */
function sleepingSeatRefusal(db: Database.Database, getNodeLaunchRecipe: RecipeReader, seat: SeatRow): string | null {
  if (isPoolAgent(db, seat.nodeId)) return "it's a seat pool's agent, which is never woken this way";
  const isCurrent = getNodeLaunchRecipe(seat.nodeId)?.rigSpec.pods
    .some(pod => pod.members.some(member => `${pod.id}.${member.id}` === seat.logicalId));
  return isCurrent ? null : "it's no longer in its rig's spec";
}

/** The latest sessions recorded as running of the rig's other seats. */
function runningPeers(db: Database.Database, rigId: string, excludeNodeId: string): Array<{ session_name: string }> {
  return db.prepare(`SELECT DISTINCT s.session_name FROM sessions s JOIN nodes n ON n.id = s.node_id
    WHERE n.rig_id = ? AND n.id != ? AND s.status = 'running'
      AND s.id = (SELECT latest.id FROM sessions latest WHERE latest.node_id = n.id
        ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1)
    ORDER BY s.id DESC`)
    .all(rigId, excludeNodeId) as Array<{ session_name: string }>;
}

/** The ledger's decision, read only. `clearFailures`: a session newer than the last attempt answered the failure count. */
function readLedger(db: Database.Database, nodeId: string, now: Date, standbyStopSeq?: number):
  { refusal: "interval" | "failures" | "standby_attempted" | null; clearFailures: boolean } {
  const row = db.prepare("SELECT * FROM seat_cold_starts WHERE node_id = ?").get(nodeId) as SeatColdStartLedgerRow | undefined;
  if (!row) return { refusal: null, clearFailures: false };
  if (standbyStopSeq !== undefined && row.standby_stop_seq === standbyStopSeq) return { refusal: "standby_attempted", clearFailures: false };
  // R6: a failed or awaiting-decision attempt is never retried on a timer. The cap clears
  // only when the seat is observed running (eligible()'s observed_running reset, which a
  // person's manual launch also produces) or a launch succeeds — not by quiet-window expiry.
  // A (#3173 review round 3): a session created after our last attempt means somebody
  // relaunched the seat outside this ledger. Their fix must clear the cap, or the seat
  // stays cold-start-blocked for good (eligibility never observes a running seat that
  // a person launched). Times, not strings: created_at is SQLite datetime text,
  // last_attempt_at is ISO — compare through julianday().
  const clearFailures = row.consecutive_failures > 0 && (db.prepare(
    "SELECT count(*) AS count FROM sessions WHERE node_id = ? AND created_at IS NOT NULL AND julianday(created_at) > julianday(?)",
  ).get(nodeId, row.last_attempt_at) as { count: number }).count > 0;
  if (!clearFailures && row.consecutive_failures >= COLD_START_MAX_CONSECUTIVE_FAILURES) return { refusal: "failures", clearFailures };
  const tooSoon = Date.parse(row.last_attempt_at) + COLD_START_MIN_INTERVAL_MS > now.getTime();
  return { refusal: tooSoon ? "interval" : null, clearFailures };
}

/** #5069: what the seat's status says about cold start. */
export interface ColdStartStatus {
  member: boolean | null;
  pod: boolean | null;
  on: boolean;
  eligible: boolean;
  reason: string | null;
}

export interface ColdStartStatusReads {
  db: Database.Database;
  getNodeLaunchRecipe: RecipeReader;
  /** The queue's own rule for "nothing would hear work sent to this address". */
  noWakeReceiverNow: (address: string) => boolean;
  /** The typing guard holds lifecycle work for the seat. */
  lifecycleHeld: (nodeId: string) => boolean;
  /** The launch door's restore-usable snapshot check. */
  hasUsableSnapshot: (rigId: string) => boolean;
}

/** Whether queued work would start this seat, as far as the records tell. It reads only: no write, no tmux call, no launch. */
export function readColdStartStatus(reads: ColdStartStatusReads, nodeId: string): ColdStartStatus {
  const { db } = reads;
  const row = db.prepare(`SELECT n.rig_id AS rigId, r.name AS rigName, n.logical_id AS logicalId, b.tmux_session AS boundSession
    FROM nodes n JOIN rigs r ON r.id = n.rig_id LEFT JOIN bindings b ON b.node_id = n.id WHERE n.id = ?`)
    .get(nodeId) as Omit<SeatRow, "nodeId"> | undefined;
  if (!row) throw new Error(`Seat ${nodeId} is not recorded`);
  const seat: SeatRow = { nodeId, ...row };
  const { pod, member } = savedMember(reads.getNodeLaunchRecipe, seat);
  const values = { member: member?.coldStart ?? null, pod: pod?.coldStart ?? null,
    on: !!member && (member.coldStart ?? pod?.coldStart) === true };
  const reason = coldStartReason(reads, seat);
  return { ...values, eligible: reason.eligible, reason: reason.reason };
}

function coldStartReason(reads: ColdStartStatusReads, seat: SeatRow): { eligible: boolean; reason: string | null } {
  const { db, getNodeLaunchRecipe } = reads;
  const no = (reason: string) => ({ eligible: false, reason });
  const address = seat.boundSession ?? `${seat.logicalId.replace(".", "-")}@${seat.rigName}`;
  const parsed = parseSessionName(address);
  if (parsed.kind !== "canonical" || resolveSeat(db, parsed.member, parsed.rig, address)?.nodeId !== seat.nodeId) return no(NOT_ONE_SEAT_REFUSAL);
  const typing = "typing protection is on for this seat";

  // A sleeping seat: the standby wake never reads cold_start, and cold start never takes the seat.
  const standby = readStandbyStop(db, seat.nodeId);
  if (standby) {
    const refusal = sleepingSeatRefusal(db, getNodeLaunchRecipe, seat);
    if (refusal) return no(refusal);
    const wake = readSeatWake(db, seat.nodeId, standby);
    if (wake.wakeState === "waking") return no("a wake is under way for it now");
    if (wake.wakeState === "wake_failed") return no(wake.wakeReason ?? "its last wake failed");
    const ledger = readLedger(db, seat.nodeId, new Date(), standby.stopSeq).refusal;
    if (ledger === "interval" || ledger === "failures") return no(LEDGER_REFUSALS[ledger]);
    if (reads.lifecycleHeld(seat.nodeId)) return no(typing);
    return { eligible: true, reason: "asleep; queued work wakes it whatever cold_start says" };
  }

  const optIn = optInRefusal(getNodeLaunchRecipe, seat);
  if (optIn) return no(optIn);
  if (isBoundTerminalSeat(db, address) || isBoundTerminalSeat(db, physicalSessionName(db, address))) return no("a terminal seat takes no queued work");
  if (!reads.noWakeReceiverNow(address)) return no("something may still hear this seat, so there is nothing to start");
  const stop = stopRefusal(db, seat.nodeId);
  if (stop) return no(stop);
  const ledger = readLedger(db, seat.nodeId, new Date()).refusal;
  if (ledger === "interval" || ledger === "failures") return no(LEDGER_REFUSALS[ledger]);
  if (reads.lifecycleHeld(seat.nodeId)) return no(typing);
  if (runningPeers(db, seat.rigId, seat.nodeId).length === 0) return no(RIG_DOWN_REFUSAL);
  if (!reads.hasUsableSnapshot(seat.rigId)) return no(`this rig has no usable snapshot yet; take one with: rig snapshot ${seat.rigId}`);
  return { eligible: true, reason: null };
}

export class SeatColdStarter {
  private readonly inFlight = new Map<string, { standbyStopSeq?: number; pending: Promise<boolean> }>();
  private readonly evaluations = new Map<string, number>();
  private readonly drainEvaluations = new WeakMap<object, Map<string, number>>();

  private wakeGate?: import("./wake-gate.js").WakeGate;
  constructor(private readonly deps: SeatColdStartDeps) {}

  /** Each launch this starts on its own (a cold start or a standby wake) is asked of the one wake decision and recorded
   *  with how the launch ended. Recording only: the launch's own checks and ledger still decide. */
  attachWakeGate(gate: import("./wake-gate.js").WakeGate): void {
    this.wakeGate = gate;
  }

  /** Queue hook entry: a wake for `destinationSession` found no receiver. Fire-and-forget; never throws. */
  notify(destinationSession: string, drainPass?: object): void {
    try {
      const started = this.start(destinationSession, drainPass);
      if (started) started.catch(() => { /* attempt() records its own failures */ });
    } catch (err) {
      this.log(`notify failed for ${destinationSession}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  wakeStandby(destinationSession: string, workStillOwed: () => boolean): Promise<boolean> | undefined {
    const parsed = parseSessionName(destinationSession);
    if (parsed.kind !== "canonical" || !workStillOwed()) return undefined;
    const seat = resolveSeat(this.deps.db, parsed.member, parsed.rig, destinationSession);
    if (!seat) return undefined;
    const existing = this.inFlight.get(seat.nodeId);
    const standby = readStandbyStop(this.deps.db, seat.nodeId);
    if (existing?.standbyStopSeq !== undefined && (!standby || existing.standbyStopSeq === standby.stopSeq)) return existing.pending;
    if (!standby) return undefined;
    if (existing) return existing.pending.then(() => this.wakeStandby(destinationSession, workStillOwed) ?? false);
    return this.trackAttempt(seat.nodeId, () => this.resumeStandby(seat, standby, workStillOwed), standby.stopSeq);
  }

  /** Why a standby seat's wake can't start at all, read without waking it, so a sender is told rather than shown progress:
   *  the same refusals resumeStandby makes that no retry would change (a pool agent, a seat no longer in its spec, an
   *  address that isn't one seat). Null: the wake can be asked for. */
  standbyWakeRefusal(destinationSession: string): string | null {
    const parsed = parseSessionName(destinationSession);
    if (parsed.kind !== "canonical") return "its address isn't a seat this machine can start";
    const seat = resolveSeat(this.deps.db, parsed.member, parsed.rig, destinationSession);
    if (!seat) return "its address doesn't name exactly one seat of a live rig";
    return sleepingSeatRefusal(this.deps.db, this.deps.getNodeLaunchRecipe, seat);
  }

  private trackAttempt(nodeId: string, attempt: () => Promise<boolean>, standbyStopSeq?: number): Promise<boolean> {
    const pending = Promise.resolve().then(attempt).finally(() => this.inFlight.delete(nodeId));
    this.inFlight.set(nodeId, { standbyStopSeq, pending });
    return pending;
  }

  private async resumeStandby(seat: SeatRow, standby: StandbyStop, workStillOwed: () => boolean): Promise<boolean> {
    try {
      return await this.deps.deliveryGuard.lifecycle([seat.nodeId], async () => {
        const current = readStandbyStop(this.deps.db, seat.nodeId);
        if (sleepingSeatRefusal(this.deps.db, this.deps.getNodeLaunchRecipe, seat) || !workStillOwed() || current?.stopSeq !== standby.stopSeq
          || current.identity !== standby.identity || current.sessionId !== standby.sessionId
          || this.ledgerRefuses(seat.nodeId, this.currentTime(), current.stopSeq)) return false;
        return this.launchAttempt(seat, current);
      });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      this.log(`${seat.logicalId}: standby wake refused: ${error.message}`);
      return false;
    }
  }

  private log(line: string): void {
    (this.deps.log ?? ((msg: string) => console.log(msg)))(`[seat-cold-start] ${line}`);
  }

  /** Joins concurrent notifications for the same node into one launch attempt; undefined when the address is not a resolvable seat. */
  private start(destinationSession: string, drainPass?: object): Promise<boolean> | undefined {
    const parsed = parseSessionName(destinationSession);
    if (parsed.kind !== "canonical") return undefined;
    const evaluations = drainPass ? this.drainEvaluations.get(drainPass) ?? new Map<string, number>() : this.evaluations;
    if (drainPass) this.drainEvaluations.set(drainPass, evaluations);
    const now = this.currentTime().getTime();
    if (!drainPass) for (const [key, expiry] of evaluations) if (expiry <= now) evaluations.delete(key);
    const address = `${parsed.member.replace(".", "-")}@${parsed.rig}`;
    if (evaluations.has(address)) return undefined;
    evaluations.set(address, now + COLD_START_EVALUATION_TTL_MS);
    const seat = resolveSeat(this.deps.db, parsed.member, parsed.rig, destinationSession);
    if (!seat) return undefined;
    const existing = this.inFlight.get(seat.nodeId);
    if (existing) return existing.pending;
    return this.trackAttempt(seat.nodeId, async () => { await this.attempt(seat); return false; });
  }

  private currentTime(): Date {
    return (this.deps.now ?? ((): Date => new Date()))();
  }

  private async attempt(seat: SeatRow): Promise<void> {
    const now = this.currentTime();
    try {
      if (!await this.eligible(seat, now)) return;
      let launchStarted = false;
      try {
        await this.deps.deliveryGuard.lifecycle([seat.nodeId], async () => {
          launchStarted = true;
        // No await between the final eligibility read and the launch door. The door joins
        // this same lease, so a supported stop cannot commit in its launch preflight.
        const current = resolveSeat(this.deps.db, seat.logicalId, seat.rigName, seat.boundSession ?? `${seat.logicalId.replace(".", "-")}@${seat.rigName}`);
        if (!current || current.nodeId !== seat.nodeId || current.rigId !== seat.rigId
          || current.logicalId !== seat.logicalId || current.boundSession !== seat.boundSession) return;
        const refusal = this.selectionRefusal(current) ?? this.ledgerRefuses(seat.nodeId, this.currentTime());
        if (refusal) { this.log(`${seat.logicalId}: not cold-starting: ${refusal}`); return; }
        // B (#3173 review round 3): the live-peer proof ran before this lease, and we may
        // have waited behind queued sends. A `rig down` in that window must not leave a
        // reviving seat in a rig that was taken down — recheck the positive eligibility
        // here, probes included.
        if (!await this.livePeerExists(current.rigId, current.nodeId)) {
          this.log(`${seat.logicalId}: not cold-starting: ${RIG_DOWN_REFUSAL}`);
          return;
        }
        // The awaited probes took time: the final stop and identity check happens after them.
        const afterProbes = this.selectionRefusal(current)
          ?? ((resolveSeat(this.deps.db, seat.logicalId, seat.rigName, seat.boundSession ?? `${seat.logicalId.replace(".", "-")}@${seat.rigName}`)?.nodeId !== seat.nodeId)
            ? "the seat changed during the probes" : null);
        if (afterProbes) { this.log(`${seat.logicalId}: not cold-starting: ${afterProbes}`); return; }
        // Claim the attempt window BEFORE the (slow) launch. The in-memory join above covers
        // simultaneous arrivals; this row covers a second drain pass, a ladder retry, or a
        // restart mid-launch, so one dormant seat still gets exactly one launch per window.
        await this.launchAttempt(seat);
      });
      } catch (err) {
        // #3173 review: a refusal the guard raises BEFORE the launch callback runs (a draft
        // sitting in the input box, a target that changed under us) is not a failed launch.
        // It must not increment consecutive_failures — a seat that keeps refusing would
        // otherwise cap itself out and stay blocked after the refusal clears.
        const code = (err as { code?: string }).code;
        const beforeLaunch = !launchStarted;
        if (beforeLaunch && (code === "draft_aware_lifecycle" || code === "typing_guard_enabled"
          || code === "guard_target_changed" || code === "guard_target_unknown")) {
          this.record(seat.nodeId, `refused:${code}`, "refused", this.currentTime().toISOString());
          this.log(`${seat.logicalId}: not cold-starting: ${code}`);
          return;
        }
        throw err;
      }
    } catch (err) {
      this.record(seat.nodeId, "failed:exception", "failed", this.currentTime().toISOString());
      this.log(`${seat.logicalId}: attempt threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async launchAttempt(seat: SeatRow, standby?: StandbyStop): Promise<boolean> {
    // Read under the lifecycle lease, before launch can replace the recorded session.
    const policy = standby ? this.deps.db.prepare(`SELECT COALESCE(n.restore_policy, s.restore_policy, 'resume_if_possible') AS policy
      FROM nodes n LEFT JOIN sessions s ON s.node_id=n.id AND s.id=? WHERE n.id=?`).get(standby.sessionId, seat.nodeId) as { policy: string } | undefined : undefined;
    const expectsFresh = !!standby && !!policy && policy.policy !== "resume_if_possible";
    this.record(seat.nodeId, "launching", "in_flight", this.currentTime().toISOString(), standby?.stopSeq);
    const asked = this.considerLaunch(seat, standby);
    let outcome: ColdStartLaunchOutcome;
    try {
      outcome = classifyColdStartLaunch(seat.logicalId, await this.deps.launchSingleNode(seat.rigId, seat.logicalId, standby));
    } catch (error) {
      this.wakeGate?.complete(asked, { fact: "failed-effect-unknown", reporter: "openrig-observed" });
      if (!standby || !(error instanceof Error)) throw error;
      outcome = { kind: "failed", error: error.message };
    }
    this.wakeGate?.complete(asked, coldStartLaunchReceipt(outcome));
    const success = outcome.kind === "resumed" || (outcome.kind === "fresh_primed" && (!standby || expectsFresh))
      || (!standby && outcome.kind === "already_running");
    const label = "error" in outcome ? `${outcome.kind}:${outcome.error}` : outcome.kind;
    this.record(seat.nodeId, label, success ? "succeeded" : "failed", this.currentTime().toISOString());
    this.log(`${seat.logicalId}: ${standby ? "standby " : ""}${label}`);
    return success;
  }

  private considerLaunch(seat: SeatRow, standby?: StandbyStop): string | null {
    if (!this.wakeGate) return null;
    const sessionName = seat.boundSession ?? `${seat.logicalId.replace(".", "-")}@${seat.rigName}`;
    let evidenceKey = standby ? `standby:${standby.stopSeq}` : "absent";
    if (!standby) {
      try {
        const newest = this.deps.db.prepare("SELECT id FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(seat.nodeId) as { id: number | string } | undefined;
        evidenceKey = `absent:${newest?.id ?? "none"}`;
      } catch { /* the plain absence is still the evidence */ }
    }
    // The seat's identity is the one this path resolved (its node), so a seat that has never run is recorded too, with
    // the occupant the ledger names for it now (null only when it can't say or there has never been one).
    let generation: string | null = null;
    try { generation = this.deps.currentGeneration?.(seat.nodeId) ?? null; } catch { /* unknown, recorded as such */ }
    return this.wakeGate.consider({ sessionName, decider: standby ? "standby-wake" : "cold-start", kind: "relaunch",
      subject: seat.nodeId, evidenceKey, seat: { nodeId: seat.nodeId, generation, sessionName } }).attemptId;
  }

  /** Every maintainer-term gate; each refusal is a no-op (the queue keeps today's semantics). */
  private async eligible(seat: SeatRow, now: Date): Promise<boolean> {
    const refuse = (why: string): false => {
      this.log(`${seat.logicalId}: not cold-starting: ${why}`);
      return false;
    };
    // Opt-in first, silently: a default-off seat is the common case and must not log on
    // every evaluation (maintainer opt). Only opted-in seats reach the logged gates below.
    if (optInRefusal(this.deps.getNodeLaunchRecipe, seat)) return false;
    const stop = stopRefusal(this.deps.db, seat.nodeId);
    if (stop) return refuse(stop);

    // The queue said no receiver; verify — a live session means someone is there.
    const physical = seat.boundSession ?? `${seat.logicalId.replace(".", "-")}@${seat.rigName}`;
    const probe = await this.deps.probeSession(physical).catch(() => ({ state: "transport_unavailable" as const, cause: "probe threw" }));
    // R5/#3173 review: only positive absence is evidence the seat is gone. Present means
    // someone is there; a transport failure is not absence — fail closed either way.
    if (probe.state === "present") {
      this.deps.db.prepare("UPDATE seat_cold_starts SET consecutive_failures=0, last_success_at=?, last_outcome='observed_running' WHERE node_id=?")
        .run(now.toISOString(), seat.nodeId);
      return refuse("seat's tmux session is live");
    }
    if (probe.state !== "absent") {
      return refuse("seat's tmux probe could not establish absence; leaving the seat alone");
    }

    const ledger = this.ledgerRefuses(seat.nodeId, now);
    if (ledger === "interval" || ledger === "failures") return refuse(LEDGER_REFUSALS[ledger]);

    // The rig must be up: another seat of the same rig must be live in tmux. A down
    // rig keeps whole-rig restore semantics (the operator's/autoscaler's job).
    if (await this.livePeerExists(seat.rigId, seat.nodeId)) return true;
    return refuse(RIG_DOWN_REFUSAL);
  }

  /** Positive presence of another running seat of the rig, by awaited tmux probes. */
  private async livePeerExists(rigId: string, excludeNodeId: string): Promise<boolean> {
    for (const peer of runningPeers(this.deps.db, rigId, excludeNodeId)) {
      const peerProbe = await this.deps.probeSession(peer.session_name).catch(() => null);
      if (peerProbe?.state === "present") return true; /* otherwise try the next peer */
    }
    return false;
  }

  /** Combined gate for the pre-launch recheck (opt-in may have changed under the lease). */
  private selectionRefusal(seat: SeatRow): string | null {
    return optInRefusal(this.deps.getNodeLaunchRecipe, seat) ?? stopRefusal(this.deps.db, seat.nodeId);
  }

  /** Durable ledger: the attempt window opens at launch, then records the outcome.
   *  `in_flight` leaves the failure count alone: a crash mid-launch is neither a launch nor
   *  a proven failure, and the interval alone already prevents a second launch in the window. */
  private record(nodeId: string, outcome: string, state: "in_flight" | "succeeded" | "failed" | "refused", iso: string, standbyStopSeq?: number): void {
    const existing = this.deps.db.prepare("SELECT * FROM seat_cold_starts WHERE node_id = ?").get(nodeId) as SeatColdStartLedgerRow | undefined;
    const failures = state === "succeeded" ? 0
      : state === "failed" ? (existing?.consecutive_failures ?? 0) + 1
      : state === "refused" ? (existing?.consecutive_failures ?? 0)
      : (existing?.consecutive_failures ?? 0);
    const success = state === "succeeded";
    if (existing) {
      this.deps.db.prepare(`UPDATE seat_cold_starts SET last_attempt_at = ?, last_outcome = ?, consecutive_failures = ?,
        last_success_at = COALESCE(?, last_success_at), standby_stop_seq = COALESCE(?, standby_stop_seq) WHERE node_id = ?`)
        .run(iso, outcome, failures, success ? iso : null, standbyStopSeq ?? null, nodeId);
    } else {
      this.deps.db.prepare(`INSERT INTO seat_cold_starts (node_id, last_attempt_at, last_outcome, consecutive_failures,
        last_success_at, standby_stop_seq) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(nodeId, iso, outcome, failures, success ? iso : null, standbyStopSeq ?? null);
    }
  }

  /** Ledger gates: a too-recent attempt, or too many consecutive failures. Clears a count a newer session has answered. */
  ledgerRefuses(nodeId: string, now: Date, standbyStopSeq?: number): "interval" | "failures" | "standby_attempted" | null {
    const verdict = readLedger(this.deps.db, nodeId, now, standbyStopSeq);
    if (verdict.clearFailures) {
      this.deps.db.prepare("UPDATE seat_cold_starts SET consecutive_failures = 0, last_outcome = 'cleared:new_session' WHERE node_id = ?").run(nodeId);
    }
    return verdict.refusal;
  }
}
