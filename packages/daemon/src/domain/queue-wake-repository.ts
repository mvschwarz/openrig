import type Database from "better-sqlite3";
import { isQueueWait } from "./queue-wait-backoff.js";
import { deliveryReachedSeat } from "./watchdog-history-log.js";
import { isTypedGateBlocker } from "@openrig/work-rules/queue-blocker";
import { isHumanSeatSessionRef } from "./session-name.js";
import { loadHumanRegistry, resolveRegisteredHumanAddress } from "./gateway/human-registry.js";
import { hasParkWakeRetirements, localQueueWakeSource, parkWakeNotRetiredSql, readWithCurrentParkBoundary } from "./current-park-arm.js";
import { isoOrNull } from "./watchdog-due.js";

export type ParkWakeKind = "watchdog" | "timer" | "blocker";
export type ParkWakePhase = "armed" | "fired";

/** S16: identifies the one shared provider/account blocker whose own timer expiry
 *  is inherited by its dependent HELD rows. Ordinary blockers remain expiry-less. */
export const USAGE_LIMIT_BLOCKER_TAG = "usage-limit-blocker";
export const USAGE_LIMIT_POOL_TAG_PREFIX = "usage-limit-pool:";

/** One arithmetic for the S16 timer's projected due boundary. The scheduler
 *  enforces the same boundary after the attach leg seeds lastEvaluationAt to
 *  registeredAt. */
export function timerExpiresAt(registeredAt: string, intervalSeconds: number): string | undefined {
  const registeredAtMs = Date.parse(registeredAt);
  if (!Number.isFinite(registeredAtMs) || !Number.isFinite(intervalSeconds)) return undefined;
  // A cadence too long for a Date has no expiry to show (undefined), never a thrown RangeError.
  return isoOrNull(registeredAtMs + intervalSeconds * 1000) ?? undefined;
}

export interface QueueWakeRecord {
  transitionId: number;
  qitemId: string;
  phase: ParkWakePhase;
  kind: ParkWakeKind;
  ref: string;
  deliveryStatus: string | null;
  expiresAt?: string;
}

export interface ParkWakeStatus {
  /** Identity of this park, stable through fire/stop but changed by a later arm. Absent on a legacy inferred blocker. */
  armedTransitionId?: number;
  kind: ParkWakeKind;
  ref: string;
  phase: ParkWakePhase;
  live: boolean;
  deliveryStatus: string | null;
  /** The timer's existing interval, read from its watchdog job record. */
  intervalSeconds?: number;
  /** A wake fired, but the row is still HELD. The resume attempt is visible
   *  and cannot be mistaken for a healthy armed continuation. */
  unconsumed: boolean;
  /** Repeating wait notices have a separate bounded recovery owner. */
  recoveryOwner?: "queue-stuck-sweep";
  /** Absolute due time derived from canonical watchdog metadata. Present only
   *  for a timer or a dependent of the sanctioned usage-limit timer blocker. */
  expiresAt?: string;
  /** #4712: the row's `blocked_on` chain comes back to a row it already passed, so no row on it will release the
   *  next. The loop as walked from the blocker, first row repeated at the end (`Y -> X -> Y`). A blocker wake in a loop
   *  is never live; a timer or watchdog keeps its own liveness and still carries the loop. */
  blockerLoop?: string[];
  /** #4712: with `blockerLoop`, every row from the blocker through the loop, each once (the rows leading into the loop
   *  included): the dependency path whose changes renew a loop finding. */
  blockerPath?: string[];
  /** #4712: the loop check couldn't be read this time: whether the row is in a loop is unknown, not "no loop". The rest
   *  of the status (kind, liveness, delivery) is read as usual, except that a blocker wake is not live: its release
   *  depends on the chain that couldn't be read. A timer or watchdog keeps its own liveness. */
  blockerLoopUnavailable?: true;
}

interface WakeRow {
  transition_id: number;
  qitem_id: string;
  phase: string;
  wake_kind: string;
  wake_ref: string;
  delivery_status: string | null;
}

/** Persistence + live-state projection for transition-bound park wakes. */
export class QueueWakeRepository {
  private readonly available: boolean;
  private readonly localWakes: string;
  /** One lookup statement for this connection, prepared on first use: history reads call it once per transition, and
   *  compiling it each time dominated their cost. It holds no result; every call reads afresh. */
  private lookup: Database.Statement | undefined;
  /** #4712: one step of a blocker walk, prepared on first use and reused for every step. */
  private blockerStep: Database.Statement | undefined;

  constructor(private readonly db: Database.Database, private readonly isPersonAddress: (value: string) => boolean = (value) => {
    if (!value.includes("@")) return false;
    if (isHumanSeatSessionRef(value)) return true;
    const registry = loadHumanRegistry();
    return registry.ok && resolveRegisteredHumanAddress(value, registry.entities) !== null;
  }) {
    this.available = this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_transition_wakes'",
    ).get() !== undefined;
    this.localWakes = localQueueWakeSource(db);
  }

  record(input: QueueWakeRecord): void {
    if (!this.available) return;
    this.db.prepare(
      `INSERT INTO queue_transition_wakes
        (transition_id, qitem_id, phase, wake_kind, wake_ref, delivery_status)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      input.transitionId,
      input.qitemId,
      input.phase,
      input.kind,
      input.ref,
      input.deliveryStatus,
    );
  }

  getForTransition(transitionId: number): QueueWakeRecord | null {
    if (!this.available) return null;
    this.lookup ??= this.db.prepare("SELECT * FROM queue_transition_wakes WHERE transition_id = ?");
    const row = this.lookup.get(transitionId) as WakeRow | undefined;
    return row ? this.row(row) : null;
  }

  /** #1933: whether a deliberate clear retired this row's arm at `armedTransitionId` (a later retirement row). */
  retiredSince(qitemId: string, armedTransitionId: number): boolean {
    if (!hasParkWakeRetirements(this.db)) return false;
    return this.db.prepare("SELECT 1 FROM queue_park_wake_retirements WHERE qitem_id = ? AND transition_id > ? LIMIT 1")
      .get(qitemId, armedTransitionId) !== undefined;
  }

  /** #1933: whether a clear retired this row's arm of `jobId`. */
  clearedTimer(qitemId: string, jobId: string): boolean {
    if (!hasParkWakeRetirements(this.db)) return false;
    return this.db.prepare("SELECT 1 FROM queue_park_wake_retirements WHERE qitem_id = ? AND wake_ref = ? LIMIT 1")
      .get(qitemId, jobId) !== undefined;
  }

  /** This row's newest local arm, current or not. */
  latestArm(qitemId: string): QueueWakeRecord | null {
    if (!this.available) return null;
    const row = this.db.prepare(
      `SELECT * FROM ${this.localWakes} WHERE qitem_id = ? AND phase = 'armed' ORDER BY transition_id DESC LIMIT 1`,
    ).get(qitemId) as WakeRow | undefined;
    return row ? this.row(row) : null;
  }

  /** #1933: record a deliberate clear of the arm at `armedTransitionId`, on the clear's own transition. */
  recordRetirement(input: { transitionId: number; qitemId: string; armedTransitionId: number; wakeRef: string;
    jobEffect: "stopped" | "detached" | "already_ended" }): void {
    this.db.prepare(
      `INSERT INTO queue_park_wake_retirements (transition_id, qitem_id, armed_transition_id, wake_ref, job_effect)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(input.transitionId, input.qitemId, input.armedTransitionId, input.wakeRef, input.jobEffect);
  }

  getStatus(qitemId: string): ParkWakeStatus | null {
    if (!this.available) return null;
    let armed = this.db.prepare(
      `SELECT * FROM ${this.localWakes}
        WHERE qitem_id = ? AND phase = 'armed'
        ORDER BY transition_id DESC LIMIT 1`,
    ).get(qitemId) as WakeRow | undefined;
    const current = this.db.prepare("SELECT state, blocked_on FROM queue_items WHERE qitem_id = ?")
      .get(qitemId) as { state: string; blocked_on: string | null } | undefined;
    if (armed && current?.state === "blocked" && (this.db.prepare(
      "SELECT 1 FROM queue_transitions WHERE qitem_id = ? AND transition_id > ? AND state <> 'blocked' LIMIT 1",
    ).get(qitemId, armed.transition_id) || this.retiredSince(qitemId, armed.transition_id))) armed = undefined;
    if (armed?.wake_kind === "blocker" && current?.state === "blocked"
      && (armed.wake_ref !== current.blocked_on || isTypedGateBlocker(armed.wake_ref) || this.isPersonAddress(armed.wake_ref))) armed = undefined;
    if (!armed) {
      // Older parks on custom queue IDs have no wake receipt, although the
      // blocker transition still unparks them. Only an existing live row is
      // evidence of that continuation; typed gates and missing rows are not.
      if (current?.state !== "blocked" || !current.blocked_on
        || isTypedGateBlocker(current.blocked_on) || this.isPersonAddress(current.blocked_on)) return null;
      // #4712: a row parked on itself, or on a row whose chain loops, is shown with its loop: never live.
      const blockedOn = current.blocked_on;
      const { walk, unavailable } = this.loopCheck(() => this.blockerWalk(blockedOn));
      if (walk) {
        return { kind: "blocker", ref: current.blocked_on, phase: "armed", live: false, deliveryStatus: null, unconsumed: false,
          blockerLoop: walk.loop, blockerPath: walk.path };
      }
      if (current.blocked_on === qitemId || !this.isLive("blocker", current.blocked_on)) return null;
      // An open blocker whose chain couldn't be read may still loop: its release is unknown, so the hold isn't live.
      return { kind: "blocker", ref: current.blocked_on, phase: "armed", live: !unavailable, deliveryStatus: null, unconsumed: false,
        ...(unavailable ? { blockerLoopUnavailable: true as const } : {}) };
    }
    const fired = this.db.prepare(
      `SELECT * FROM ${this.localWakes}
        WHERE qitem_id = ? AND phase = 'fired' AND wake_ref = ?
          AND transition_id > ?
        ORDER BY transition_id DESC LIMIT 1`,
    ).get(qitemId, armed.wake_ref, armed.transition_id) as WakeRow | undefined;
    const state = (this.db.prepare(
      "SELECT state FROM queue_items WHERE qitem_id = ?",
    ).get(qitemId) as { state: string } | undefined)?.state;
    const kind = armed.wake_kind as ParkWakeKind;
    const expiresAt = this.wakeExpiry(qitemId, kind, armed.wake_ref);
    const repeating = this.isRepeatingTimer(armed.wake_ref);
    const intervalSeconds = kind === "timer"
      ? (this.db.prepare("SELECT interval_seconds FROM watchdog_jobs WHERE job_id = ?").get(armed.wake_ref) as { interval_seconds: number } | undefined)?.interval_seconds
      : undefined;
    // A retained attempt (held back by the typing guard) was not delivered, so it doesn't consume a one-shot wake:
    // the backstop is still live and nothing awaits the owner. The attempt stays in the history.
    const heldBack = fired?.delivery_status === "retained" && !repeating;
    // #4712: the loop comes from the row's current `blocked_on` chain whatever wakes it: a timer or watchdog still wakes
    // the owner (its liveness is its own), but the blocker it waits on will never release it. A blocker wake in a loop is
    // never live, and neither is one whose loop check couldn't be read (an unknown loop isn't a release). One walk per read.
    const loop = this.loopCheck(() => {
      const loopRef = current?.state === "blocked" && current.blocked_on && !isTypedGateBlocker(current.blocked_on)
        && !this.isPersonAddress(current.blocked_on) ? current.blocked_on : kind === "blocker" ? armed.wake_ref : null;
      return loopRef === null ? null : this.blockerWalk(loopRef);
    });
    const walk = loop.walk;
    return {
      kind,
      ref: armed.wake_ref,
      armedTransitionId: armed.transition_id,
      phase: fired ? "fired" : "armed",
      live: fired && !repeating && !heldBack ? false : kind === "blocker" && (walk || loop.unavailable) ? false : this.isLive(kind, armed.wake_ref),
      deliveryStatus: fired?.delivery_status ?? null,
      unconsumed: fired !== undefined && !heldBack && state === "blocked",
      ...(intervalSeconds !== undefined ? { intervalSeconds } : {}),
      ...(repeating ? { recoveryOwner: "queue-stuck-sweep" as const } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(walk ? { blockerLoop: walk.loop, blockerPath: walk.path } : {}),
      ...(loop.unavailable ? { blockerLoopUnavailable: true as const } : {}),
    };
  }

  /** #4712: the loop check is a read beside the wake, not part of it. When it can't be read (a person-address or row
   *  lookup fails), the wake is still reported, marked `blockerLoopUnavailable` rather than read as having no loop. */
  private loopCheck(read: () => { loop: string[]; path: string[] } | null):
    { walk: { loop: string[]; path: string[] } | null; unavailable: boolean } {
    try {
      return { walk: read(), unavailable: false };
    } catch {
      return { walk: null, unavailable: true };
    }
  }

  /** #4712: follow `blocked_on` from `ref` through rows that are themselves `blocked` on another queue row. When the walk
   *  comes back to a row it already passed, that loop never lifts: returns the loop as walked, first row repeated at the
   *  end, and the whole path from `ref` (each row once), which takes in the rows leading into the loop.
   *  A chain that reaches a row that isn't blocked, a typed gate, a person or a missing row returns null. */
  blockerWalk(ref: string): { loop: string[]; path: string[] } | null {
    this.blockerStep ??= this.db.prepare("SELECT state, blocked_on FROM queue_items WHERE qitem_id = ?");
    const path: string[] = [];
    const position = new Map<string, number>();
    let current = ref;
    for (;;) {
      const seen = position.get(current);
      if (seen !== undefined) return { loop: [...path.slice(seen), current], path };
      position.set(current, path.length);
      path.push(current);
      const row = this.blockerStep.get(current) as { state: string; blocked_on: string | null } | undefined;
      if (row?.state !== "blocked" || !row.blocked_on || isTypedGateBlocker(row.blocked_on)
        || this.isPersonAddress(row.blocked_on)) return null;
      current = row.blocked_on;
    }
  }

  /** A blocked row whose current wake is an attached, active `periodic-reminder` aimed at the row's own owner, which
   *  has fired since this park and whose latest delivery reached that owner. Its owner is being woken by that reminder
   *  on its cadence, so parked diagnosis needn't count the row as stranded. Read only from existing records; anything
   *  it can't establish (no fire yet, a failed or retained attempt, a refused or skipped latest evaluation, a stopped
   *  job, another target, a one-shot park timer, a blocker, missing history) answers false, leaving today's result. */
  servedByOwnRepeatingReminder(qitemId: string): boolean {
    if (!this.available) return false;
    const armed = this.db.prepare(
      `SELECT * FROM ${this.localWakes}
        WHERE qitem_id = ? AND phase = 'armed'
        ORDER BY transition_id DESC LIMIT 1`,
    ).get(qitemId) as WakeRow | undefined;
    if (!armed || armed.wake_kind !== "watchdog") return false;
    // That arm must belong to the current park: a row that has left `blocked` since then and was blocked again with no
    // wake of its own (a gate or a person) wrote no arm, so the earlier park's reminder isn't serving this one.
    // Note-only transitions stay `blocked`.
    const leftSince = this.db.prepare(
      `SELECT 1 FROM queue_transitions WHERE qitem_id = ? AND transition_id > ? AND state <> 'blocked' LIMIT 1`,
    ).get(qitemId, armed.transition_id);
    if (leftSince) return false;
    const job = this.db.prepare(
      `SELECT j.policy, j.spec_yaml, j.state, j.target_session, q.destination_session, q.state AS row_state
         FROM watchdog_jobs j JOIN queue_items q ON q.qitem_id = ?
        WHERE j.job_id = ?`,
    ).get(qitemId, armed.wake_ref) as
      | { policy: string; spec_yaml: string; state: string; target_session: string; destination_session: string; row_state: string }
      | undefined;
    if (!job || job.row_state !== "blocked" || job.policy !== "periodic-reminder" || job.state !== "active"
      || job.target_session !== job.destination_session || isQueueWait(job.spec_yaml)) return false;
    const fired = this.db.prepare(
      `SELECT delivery_status FROM ${this.localWakes}
        WHERE qitem_id = ? AND phase = 'fired' AND wake_ref = ? AND transition_id > ?
        ORDER BY transition_id DESC LIMIT 1`,
    ).get(qitemId, armed.wake_ref, armed.transition_id) as { delivery_status: string | null } | undefined;
    if (!deliveryReachedSeat(fired?.delivery_status)) return false;
    // A refusal never reaches the row's own records (it isn't a delivery attempt), so the job's latest evaluation
    // must itself be a delivered send. Latest = the history log's own order: evaluated_at, then history_id (a ULID).
    const hasHistory = this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watchdog_history'",
    ).get() !== undefined;
    if (!hasHistory) return false;
    // It must have reached this owner: the session the delivery went to, not only the one the job was registered for
    // (a job's spec can name another target). An unknown delivery target keeps today's result.
    const latest = this.db.prepare(
      `SELECT outcome, delivery_status, delivery_target_session FROM watchdog_history
        WHERE job_id = ? ORDER BY evaluated_at DESC, history_id DESC LIMIT 1`,
    ).get(armed.wake_ref) as { outcome: string; delivery_status: string | null; delivery_target_session: string | null } | undefined;
    return latest?.outcome === "sent" && deliveryReachedSeat(latest.delivery_status)
      && latest.delivery_target_session === job.destination_session;
  }

  findBlockedQitemsByWatchdog(jobId: string, latestArmedOnly = false): Array<{ qitemId: string; kind: "watchdog" | "timer" }> {
    if (!this.available) return [];
    const select = (boundary: string) => this.db.prepare(
      `SELECT DISTINCT w.qitem_id, w.wake_kind
         FROM ${this.localWakes} w
         JOIN queue_items q ON q.qitem_id = w.qitem_id
        WHERE w.phase = 'armed' AND w.wake_ref = ?
          AND w.wake_kind IN ('watchdog', 'timer') AND q.state = 'blocked'
          -- An operator-owned job can outlive the park that attached it.
          -- Only the latest armed continuation owns this row's wake receipt.
          AND (? = 0 OR w.transition_id = (
            SELECT MAX(a.transition_id) FROM ${this.localWakes} a
             WHERE a.qitem_id = w.qitem_id AND a.phase = 'armed'
          ))
          ${boundary}
          AND (? OR NOT EXISTS (
            SELECT 1 FROM ${this.localWakes} f
             WHERE f.qitem_id = w.qitem_id AND f.phase = 'fired'
               AND f.wake_ref = w.wake_ref AND f.transition_id > w.transition_id
               -- A retained attempt was not delivered: the one-shot binding still owns the next attempt.
               AND (f.delivery_status IS NULL OR f.delivery_status != 'retained')
          ))`,
    ).all(jobId, latestArmedOnly ? 1 : 0, this.isRepeatingTimer(jobId) ? 1 : 0);
    return (latestArmedOnly ? readWithCurrentParkBoundary(select, this.db) : select("")).map((row) => {
      const r = row as { qitem_id: string; wake_kind: "watchdog" | "timer" };
      return { qitemId: r.qitem_id, kind: r.wake_kind };
    });
  }

  /** The blocked rows of `owner` whose CURRENT park this job wakes and hasn't consumed: the latest arm, with no exit
   *  from `blocked` since (a row parked again with no wake of its own, by a gate or a person, wrote no arm). Read only
   *  by a queue-only seat's delivery (#3076), where the reminder becomes a note on these rows, never typed. An active
   *  recurring reminder attached with --wake-watchdog isn't consumed here: each occurrence notes the row while it stays
   *  parked, rather than becoming a second assignment. A generated one-shot timer still is. */
  /** Whether this watchdog job is a queue park's timer: some park armed it as its wake (as `findCurrentParkRowsByWatchdog`
   *  reads, current or past). An ordinary periodic reminder never is. */
  isParkWakeJob(jobId: string): boolean {
    if (!this.available) return false;
    return !!this.db.prepare(`SELECT 1 FROM ${this.localWakes} WHERE wake_ref = ? AND phase = 'armed' AND wake_kind IN ('watchdog', 'timer') LIMIT 1`).get(jobId);
  }

  findCurrentParkRowsByWatchdog(jobId: string, owner: string): string[] {
    if (!this.available) return [];
    return this.db.prepare(
      `SELECT DISTINCT w.qitem_id
         FROM ${this.localWakes} w
         JOIN queue_items q ON q.qitem_id = w.qitem_id
        WHERE w.phase = 'armed' AND w.wake_ref = ?
          AND w.wake_kind IN ('watchdog', 'timer') AND q.state = 'blocked' AND q.destination_session = ?
          AND w.transition_id = (
            SELECT MAX(a.transition_id) FROM ${this.localWakes} a
             WHERE a.qitem_id = w.qitem_id AND a.phase = 'armed'
          )
          AND NOT EXISTS (
            SELECT 1 FROM queue_transitions t
             WHERE t.qitem_id = w.qitem_id AND t.transition_id > w.transition_id AND t.state <> 'blocked'
          )
          ${parkWakeNotRetiredSql(this.db)}
          AND (? OR (? AND w.wake_kind = 'watchdog') OR NOT EXISTS (
            SELECT 1 FROM ${this.localWakes} f
             WHERE f.qitem_id = w.qitem_id AND f.phase = 'fired'
               AND f.wake_ref = w.wake_ref AND f.transition_id > w.transition_id
               AND (f.delivery_status IS NULL OR f.delivery_status != 'retained')
          ))`,
    ).all(jobId, owner, this.isRepeatingTimer(jobId) ? 1 : 0, this.isRecurringReminder(jobId) ? 1 : 0)
      .map((row) => (row as { qitem_id: string }).qitem_id);
  }

  /** Queue rows bound to a park-generated timer, regardless of whether that
   *  timer has fired before. Legacy daemons could leave a repeating timer live
   *  after its row closed, so delivery-time defense must consult the original
   *  armed binding rather than only the current blocked/fired projection. */
  findQitemsByGeneratedTimer(jobId: string): Array<{ qitemId: string; state: string }> {
    if (!this.available) return [];
    return this.db.prepare(
      `SELECT DISTINCT w.qitem_id, q.state
         FROM ${this.localWakes} w
         JOIN queue_items q ON q.qitem_id = w.qitem_id
        WHERE w.phase = 'armed' AND w.wake_ref = ? AND w.wake_kind = 'timer'`,
    ).all(jobId).map((row) => {
      const r = row as { qitem_id: string; state: string };
      return { qitemId: r.qitem_id, state: r.state };
    });
  }

  /** Current blocked rows whose latest, unretired park arm references this watchdog. Recurring and conditional
   *  jobs remain attached after an occurrence fires, so movement planning must not use delivery history to drop them. */
  findCurrentBlockedQitemsByAttachedWatchdog(jobId: string): Array<{ qitemId: string; state: string }> {
    if (!this.available) return [];
    return readWithCurrentParkBoundary(boundary => this.db.prepare(
      `SELECT DISTINCT w.qitem_id, q.state
         FROM ${this.localWakes} w
         JOIN queue_items q ON q.qitem_id = w.qitem_id
        WHERE w.phase = 'armed' AND w.wake_ref = ? AND w.wake_kind = 'watchdog'
          AND q.state = 'blocked'
          AND w.transition_id = (
            SELECT MAX(a.transition_id) FROM ${this.localWakes} a
             WHERE a.qitem_id = w.qitem_id AND a.phase = 'armed'
          )
          AND NOT EXISTS (
            SELECT 1 FROM queue_transitions t
             WHERE t.qitem_id = w.qitem_id AND t.transition_id > w.transition_id AND t.state <> 'blocked'
          )
          ${boundary}
          ${parkWakeNotRetiredSql(this.db)}`,
    ).all(jobId), this.db).map((row) => {
      const r = row as { qitem_id: string; state: string };
      return { qitemId: r.qitem_id, state: r.state };
    });
  }

  /** A current attachment keeps a shared generated job alive until consumed.
   *  A retained attempt never consumes it; a failed one does, except on a repeating timer, which retries. */
  findLiveQitemsByAttachedWatchdog(jobId: string): Array<{ qitemId: string; state: string }> {
    if (!this.available) return [];
    return readWithCurrentParkBoundary(boundary => this.db.prepare(
      `SELECT DISTINCT w.qitem_id, q.state
         FROM ${this.localWakes} w
         JOIN queue_items q ON q.qitem_id = w.qitem_id
        WHERE w.phase = 'armed' AND w.wake_ref = ? AND w.wake_kind = 'watchdog'
          AND q.state = 'blocked'
          AND w.transition_id = (
            SELECT MAX(a.transition_id) FROM ${this.localWakes} a
             WHERE a.qitem_id = w.qitem_id AND a.phase = 'armed'
          )
          ${boundary}
          AND NOT EXISTS (
            SELECT 1 FROM ${this.localWakes} f
             WHERE f.qitem_id = w.qitem_id AND f.phase = 'fired'
               AND f.wake_ref = w.wake_ref AND f.transition_id > w.transition_id
               -- A retained attempt never consumes an attachment; a failed one consumes it only on a one-shot timer.
               AND (f.delivery_status IS NULL OR f.delivery_status != 'retained')
               AND (? = 0 OR f.delivery_status IS NULL OR (
                 f.delivery_status != 'failed' AND f.delivery_status NOT LIKE 'failed:%'
               ))
          )`,
    ).all(jobId, this.isRepeatingTimer(jobId) ? 1 : 0), this.db).map((row) => {
      const r = row as { qitem_id: string; state: string };
      return { qitemId: r.qitem_id, state: r.state };
    });
  }

  /** The generating row retains timer lifecycle only while its current park
   *  uses this job, including an explicit reattachment to the same job. */
  findCurrentQitemsByGeneratedTimer(jobId: string): Array<{ qitemId: string; state: string }> {
    return this.findQitemsByGeneratedTimer(jobId).filter(row =>
      row.state === "blocked" && this.getStatus(row.qitemId)?.ref === jobId);
  }

  /** An ordinary one-shot park has no later cycle to replace a failed wake.
   * Repeating waits and provider-limit expiry keep their own existing lifecycle. */
  hasOwedOneShotParkWake(jobId: string): boolean {
    if (this.isRepeatingTimer(jobId)) return false;
    // A row transferred to another host isn't this host's to wake, the timer's own row included (#4479).
    if (this.findCurrentQitemsByGeneratedTimer(jobId).some(row => !this.isUsageLimitBlocker(row.qitemId) && !this.transferredAway(row.qitemId))) return true;
    // #4479: a park's timer whose generating row no longer uses it (a seat move re-armed that row's wake elsewhere) still
    // owes its occurrence to a local row attached to it that it hasn't woken yet. A job no park generated is unchanged, and
    // so is one whose park's timer was cleared (#1933: it is no longer that park's timer). A row transferred to another
    // host isn't local: it is left out, as the shared reminder's delivery leaves it out.
    const generated = this.findQitemsByGeneratedTimer(jobId);
    return generated.length > 0 && !generated.some(row => this.clearedTimer(row.qitemId, jobId))
      && this.findLiveQitemsByAttachedWatchdog(jobId).some(row => !this.isUsageLimitBlocker(row.qitemId) && !this.transferredAway(row.qitemId));
  }

  /** A job referenced by any timer wake is queue-controlled (one-shot park timer or repeating queue wait), not an
   *  operator reminder whose target may be retargeted with the seat. Historical arms count too: a fired timer's outcome
   *  is still interpreted by the row's own wake state machine. */
  hasTimerArm(jobId: string): boolean {
    return this.available && this.db.prepare(`SELECT 1 FROM ${this.localWakes} WHERE wake_kind = 'timer' AND wake_ref = ? LIMIT 1`).get(jobId) !== undefined;
  }

  /** Active park-generated timers that are still their blocked row's current wake and still target the
   *  row's owner. These wake the seat that owns the row, not a particular occupant, so a seat swap keeps
   *  them; any other job the retiring occupant registered still stops. A repeating wait counts by the row it
   *  waits on rather than by its stored target: it sends to the row's current owner, so after the row moves to
   *  another seat (#4420) its stored target still names the old one, and it must still be kept. */
  currentParkTimerIds(): string[] {
    if (!this.available) return [];
    const candidates = readWithCurrentParkBoundary(boundary => this.db.prepare(
      `SELECT DISTINCT w.wake_ref, w.wake_kind, w.qitem_id
         FROM ${this.localWakes} w
         JOIN queue_items q ON q.qitem_id = w.qitem_id
         JOIN watchdog_jobs j ON j.job_id = w.wake_ref
        WHERE w.phase = 'armed' AND (w.wake_kind = 'timer' OR (w.wake_kind = 'watchdog' AND EXISTS (
            SELECT 1 FROM ${this.localWakes} generated WHERE generated.wake_ref = w.wake_ref AND generated.wake_kind = 'timer'
          )))
          AND q.state = 'blocked' AND j.state = 'active'
          AND (j.target_session = q.destination_session
            OR (w.wake_kind = 'timer'
              AND CASE WHEN json_valid(j.spec_yaml) THEN json_extract(j.spec_yaml, '$.context.queue_wait.qitemId') END = w.qitem_id))
          AND w.transition_id = (
            SELECT MAX(a.transition_id) FROM ${this.localWakes} a
             WHERE a.qitem_id = w.qitem_id AND a.phase = 'armed'
          )
          ${boundary}`,
    ).all(), this.db) as Array<{ wake_ref: string; wake_kind: string; qitem_id: string }>;
    // A clear can leave the generating arm retired while another row still uses the job. Apply the same live
    // attachment rule as delivery (including consumed one-shots), once per shared job, rather than stopping it on swap.
    const attached = new Map<string, Set<string>>();
    return [...new Set(candidates.filter(row => {
      if (row.wake_kind === "timer") return true;
      if (!attached.has(row.wake_ref)) attached.set(row.wake_ref,
        new Set(this.findLiveQitemsByAttachedWatchdog(row.wake_ref).map(item => item.qitemId)));
      return attached.get(row.wake_ref)!.has(row.qitem_id);
    }).map(row => row.wake_ref))];
  }

  private isLive(kind: ParkWakeKind, ref: string): boolean {
    if (kind === "blocker") {
      const row = this.db.prepare("SELECT state FROM queue_items WHERE qitem_id = ?").get(ref) as
        | { state: string }
        | undefined;
      return row !== undefined && ["pending", "in-progress", "blocked"].includes(row.state);
    }
    const row = this.db.prepare("SELECT state FROM watchdog_jobs WHERE job_id = ?").get(ref) as
      | { state: string }
      | undefined;
    return row?.state === "active";
  }

  private isRepeatingTimer(ref: string): boolean {
    const row = this.db.prepare("SELECT spec_yaml FROM watchdog_jobs WHERE job_id = ? AND state = 'active'").get(ref) as { spec_yaml: string } | undefined;
    return row ? isQueueWait(row.spec_yaml) : false;
  }

  /** A scheduled duty: an active, recurring `periodic-reminder` that no park generated, that isn't a queue wait, and that no
   *  parked row is waiting on. A missed occurrence of one stays owed for its service day (watchdog-delivery-receipts.ts);
   *  park and wait timers keep their own lifecycle. */
  isScheduledDuty(jobId: string): boolean {
    if (!this.available) return false;
    return this.isRecurringReminder(jobId) && !this.isRepeatingTimer(jobId) && this.findLiveQitemsByAttachedWatchdog(jobId).length === 0;
  }

  /** An active `periodic-reminder` that no park generated (no park armed it as its timer): it repeats on its interval. */
  private isRecurringReminder(ref: string): boolean {
    return this.db.prepare(
      `SELECT 1 FROM watchdog_jobs j WHERE j.job_id = ? AND j.state = 'active' AND j.policy = 'periodic-reminder'
          AND NOT EXISTS (SELECT 1 FROM ${this.localWakes} w WHERE w.wake_ref = j.job_id AND w.wake_kind = 'timer')`,
    ).get(ref) !== undefined;
  }

  /** A row a queue transfer relinquished to another host (queue_transfer_relinquished), as QueueRepository.transferFence
   *  reads it; a database without the table has none. */
  private transferredAway(qitemId: string): boolean {
    try {
      return this.db.prepare("SELECT 1 FROM queue_transfer_relinquished WHERE qitem_id = ?").get(qitemId) !== undefined;
    } catch (err) {
      if (err instanceof Error && /no such table: queue_transfer_relinquished/.test(err.message)) return false;
      throw err;
    }
  }

  private isUsageLimitBlocker(qitemId: string): boolean {
    const row = this.db.prepare("SELECT tags FROM queue_items WHERE qitem_id = ?").get(qitemId) as
      | { tags: string | null }
      | undefined;
    if (!row?.tags) return false;
    try {
      return (JSON.parse(row.tags) as unknown[]).includes(USAGE_LIMIT_BLOCKER_TAG);
    } catch {
      return false;
    }
  }

  private wakeExpiry(qitemId: string, kind: ParkWakeKind, ref: string): string | undefined {
    if (kind === "timer" && this.isUsageLimitBlocker(qitemId)) return this.timerExpiry(ref);
    if (kind === "blocker" && this.isUsageLimitBlocker(ref)) return this.usageLimitBlockerExpiry(ref);
    return undefined;
  }

  private usageLimitBlockerExpiry(qitemId: string): string | undefined {
    const row = this.db.prepare(
      `SELECT wake_ref FROM ${this.localWakes}
        WHERE qitem_id = ? AND phase = 'armed' AND wake_kind = 'timer'
        ORDER BY transition_id DESC LIMIT 1`,
    ).get(qitemId) as { wake_ref: string } | undefined;
    return row ? this.timerExpiry(row.wake_ref) : undefined;
  }

  private timerExpiry(jobId: string): string | undefined {
    const row = this.db.prepare(
      "SELECT registered_at, interval_seconds FROM watchdog_jobs WHERE job_id = ?",
    ).get(jobId) as { registered_at: string; interval_seconds: number } | undefined;
    if (!row) return undefined;
    return timerExpiresAt(row.registered_at, row.interval_seconds);
  }

  private row(row: WakeRow): QueueWakeRecord {
    const kind = row.wake_kind as ParkWakeKind;
    const expiresAt = this.wakeExpiry(row.qitem_id, kind, row.wake_ref);
    return {
      transitionId: row.transition_id,
      qitemId: row.qitem_id,
      phase: row.phase as ParkWakePhase,
      kind,
      ref: row.wake_ref,
      deliveryStatus: row.delivery_status,
      ...(expiresAt ? { expiresAt } : {}),
    };
  }
}
