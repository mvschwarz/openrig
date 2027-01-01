import { SessionRegistry } from "./session-registry.js";
import { resolveEscalationOwner, hasConsumedEscalationHop } from "./escalation-owner.js";
import { isTypedGateBlocker } from "@openrig/work-rules/queue-blocker";
import type Database from "better-sqlite3";
import { resolvePickupThresholdMinutes } from "./queue-pickup.js";
import { SettingsStore } from "./user-settings/settings-store.js";
import type { ArbitratedSeatState } from "./activity-taxonomy.js";
import { isoOrNull, nextDueAt, projectedNextFire } from "./watchdog-due.js";
import { isQueueOnlyDeliveryCode } from "./watchdog-history-log.js";
import type { WatchdogJob } from "./watchdog-jobs-repository.js";
import { readWithCurrentParkBoundary } from "./current-park-arm.js";
import { isRosterReadyNotice } from "./roster-ready-notice.js";
import { isNetworkInstructionsNotice } from "./network/network-instructions-notice.js";
import { genuineRelayOf } from "./return-route.js";
import { OPENRIG_SENDER } from "../lib/pane-envelope.js";
import { reusedStatement } from "../db/reused-statement.js";
import { isHumanSeatSessionRef } from "./session-name.js";
import { isOpenRigSender } from "../lib/pane-envelope.js";
import { USAGE_LIMIT_BLOCKER_TAG } from "./queue-wake-repository.js";

export type WaitingActivityReader = (session: string) => Pick<ArbitratedSeatState, "activity" | "needsInput" | "decidedBy" | "backgroundWork"> | null;

/** A blocked row's backstop when no live timer or watchdog is armed and its blocker isn't a row that can finish. */
export const NO_TIMED_BACKSTOP = "UNVERIFIED: no timed backstop";

// This module's statements are prepared once per connection and reused (`db/reused-statement.ts`).
export { reusedStatement };

function transitionTables(db: Database.Database): Set<string> {
  const rows = reusedStatement(db, "SELECT name FROM sqlite_master WHERE name IN ('queue_transitions', 'queue_transition_wakes', 'network_requests')")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

/** Compare with the immediately preceding row, including fired wakes, before excluding bookkeeping.
 * Inbox scans can also see new observations on rows whose tag lets intake fold work into them.
 * The existing (qitem_id, transition_id) index serves both newest-first reads
 * and predecessor lookups; no history-wide window is needed. A long excluded tail still has to be visited. */
function meaningfulTransitionPredicate(hasWakes: boolean, includeIntakeUpdates = false, hasNetworkRequests = false): string {
  return `(t.actor_session NOT IN ('watchdog@system', 'wake-ladder@system', 'daemon@kernel', 'daemon@system', 'system:seat-rename')
    ${hasNetworkRequests ? `OR (t.actor_session = 'daemon@kernel' AND EXISTS
      (SELECT 1 FROM network_requests n WHERE n.local_qitem_id = t.qitem_id))` : ""}
    ${includeIntakeUpdates ? `OR (t.actor_session = 'daemon@kernel'
      AND t.transition_note GLOB 'Stream observation added: *'
      AND EXISTS (SELECT 1 FROM queue_items q, json_each(q.tags) tag
        WHERE q.qitem_id = t.qitem_id AND tag.value = ?))` : ""}
    OR t.state IS NOT (SELECT p.state FROM queue_transitions p
      WHERE p.qitem_id = t.qitem_id AND p.transition_id < t.transition_id ORDER BY p.transition_id DESC LIMIT 1))
    ${hasWakes ? "AND NOT EXISTS (SELECT 1 FROM queue_transition_wakes w WHERE w.transition_id = t.transition_id AND w.phase = 'fired')" : ""}`;
}

/** A read of the existing transition log, not another progress receipt. Machine
 * actors and typed wake receipts are bookkeeping, except the connector's status changes on a network request. Historical
 * untyped author notes remain author testimony; their text is not classified.
 * Delivery bookkeeping uses the reserved daemon actors and must not reset the
 * ladder before it can join its dispatch marker to the delivery receipt. */
export function lastMeaningfulTransition(db: Database.Database, id: string): { id: number; at: string } | null {
  const tables = transitionTables(db);
  if (!tables.has("queue_transitions")) return null;
  const row = reusedStatement(db, `SELECT t.transition_id, t.ts FROM queue_transitions t
    WHERE t.qitem_id = ? AND ${meaningfulTransitionPredicate(tables.has("queue_transition_wakes"), false, tables.has("network_requests"))}
    ORDER BY t.transition_id DESC LIMIT 1`).get(id) as { transition_id: number; ts: string } | undefined;
  return row ? { id: row.transition_id, at: row.ts } : null;
}

/** When this session last read its own pending queue, as the list route records it (queue_inbox_checkins): availability,
 *  never a receipt or pickup of any row. None recorded, or a record that can't be read, is null. */
export function lastInboxCheckInAt(db: Database.Database, session: string): string | null {
  try {
    // The list route records its sender spelling, which can be a current alias of the row's destination. Use the same
    // equivalence as QueueRepository.lastInboxCheckIn; a reused physical name must not lend another occupant its grace.
    const names = [...new Set([session, ...new SessionRegistry(db).sessionAddresses(session)])];
    const row = reusedStatement(db, `SELECT MAX(checked_at) AS at FROM queue_inbox_checkins WHERE session IN (${names.map(() => "?").join(",")})`)
      .get(...names) as { at: string | null } | undefined;
    return row?.at ?? null;
  } catch { return null; }
}

/** lastMeaningfulTransition for many rows in one read: one indexed newest-first lookup per requested id.
 * Every requested id is a key of the result; an id without a meaningful transition maps to null. */
export function lastMeaningfulTransitionMany(db: Database.Database, ids: readonly string[], options?: { inboxIntakeTag: string }): Map<string, { id: number; at: string } | null> {
  const unique = [...new Set(ids)];
  const out = new Map<string, { id: number; at: string } | null>(unique.map((id) => [id, null]));
  if (unique.length === 0) return out;
  const tables = transitionTables(db);
  if (!tables.has("queue_transitions")) return out;
  const rows = reusedStatement(db, `SELECT found.qitem_id, found.transition_id, found.ts
    FROM json_each(?) requested JOIN queue_transitions found ON found.transition_id = (
      SELECT t.transition_id FROM queue_transitions t
      WHERE t.qitem_id = requested.value AND ${meaningfulTransitionPredicate(tables.has("queue_transition_wakes"), options !== undefined, tables.has("network_requests"))}
      ORDER BY t.transition_id DESC LIMIT 1
    )`).all(JSON.stringify(unique), ...(options ? [options.inboxIntakeTag] : [])) as Array<{ qitem_id: string; transition_id: number; ts: string }>;
  for (const row of rows) out.set(row.qitem_id, { id: row.transition_id, at: row.ts });
  return out;
}

/** The waiting view's statements (reused per connection) and the schema checks they depend on, each made once per
 * instance. A listing holds one for all its rows; a single read uses a fresh one. A listing reads synchronously, so its
 * schema checks can't go stale under it, and a fresh instance checks again. */
export class WaitingStatements {
  private readonly tables = new Map<string, boolean>();
  private readonly columns = new Map<string, boolean>();
  constructor(private readonly db: Database.Database) {}

  statement(sql: string): Database.Statement {
    return reusedStatement(this.db, sql);
  }

  hasTable(name: string): boolean {
    let known = this.tables.get(name);
    if (known === undefined) {
      known = this.statement("SELECT 1 FROM sqlite_master WHERE name = ?").get(name) !== undefined;
      this.tables.set(name, known);
    }
    return known;
  }

  hasColumn(table: string, column: string): boolean {
    const key = `${table}.${column}`;
    let known = this.columns.get(key);
    if (known === undefined) {
      known = this.statement("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column) !== undefined;
      this.columns.set(key, known);
    }
    return known;
  }
}

/** #5310: whether a stored row is OpenRig's own relay to a person's conversation (genuineRelayOf, on its stored tags). */
function isRelayRow(row: { qitem_id: string; source_session: string; tags: string | null }): boolean {
  if (!row.tags) return false;
  try {
    const tags: unknown = JSON.parse(row.tags);
    return Array.isArray(tags) && tags.every((tag) => typeof tag === "string")
      && genuineRelayOf({ qitemId: row.qitem_id, sourceSession: row.source_session, tags }, OPENRIG_SENDER) !== null;
  } catch { return false; }
}

/** Whether a row's stored tags (a JSON array, or null) carry every one of `wanted`. */
function hasTags(tags: string | null, wanted: string[]): boolean {
  if (!tags) return false;
  try {
    const parsed: unknown = JSON.parse(tags);
    return Array.isArray(parsed) && wanted.every(t => parsed.includes(t));
  } catch { return false; }
}

/** The queue_items columns a waiting view reads from its own row. */
export interface WaitingRow {
  qitem_id: string; source_session: string; destination_session: string; state: string; blocked_on: string | null; closure_required_at: string | null; tags: string | null;
}

/** What a listing has already read for all its rows, lent to each row's waiting view. */
export interface WaitingReads {
  /** The row in hand (a listing's own SELECT *), read in the same synchronous pass; used only when its id is the view's. */
  row?: WaitingRow;
  /** The listing's statements and schema checks, shared by all its rows. */
  statements?: WaitingStatements;
  /** lastMeaningfulTransitionMany over the listing's rows and their qitem blockers; an id it lacks is read alone. */
  meaningful?: ReadonlyMap<string, { id: number; at: string } | null>;
  /** Each destination's escalation owner, kept as the listing's rows resolve it: every row to one destination reads the
   *  same topology in the same synchronous pass. */
  escalationOwners?: Map<string, string | null>;
}

/** One row's last meaningful transition: from the listing's batch when it read this id, else read alone. */
export function meaningfulFor(db: Database.Database, id: string, reads?: WaitingReads): { id: number; at: string } | null {
  const known = reads?.meaningful;
  return known && known.has(id) ? known.get(id) ?? null : lastMeaningfulTransition(db, id);
}

/** Grace starts when a row becomes actionable again, not at its birth before a
 * long healthy park. Same-state notes and deliveries cannot move this boundary. */
export function pendingSince(db: Database.Database, id: string, statements = new WaitingStatements(db)): string | null {
  const created = () => (statements.statement("SELECT ts_created FROM queue_items WHERE qitem_id = ?").get(id) as { ts_created: string } | undefined)?.ts_created ?? null;
  if (!statements.hasTable("queue_transitions")) return created();
  const row = statements.statement(`SELECT ts, previous_state FROM (SELECT ts, state, transition_id,
    LAG(state) OVER (ORDER BY transition_id) AS previous_state FROM queue_transitions WHERE qitem_id = ?)
    WHERE state = 'pending' AND previous_state IS NOT 'pending' ORDER BY transition_id DESC LIMIT 1`)
    .get(id) as { ts: string; previous_state: string | null } | undefined;
  if (!row || row.previous_state === null) return created();
  return row.ts;
}
function unclaimedSeconds(): number {
  const value = Number(new SettingsStore().resolveOne("queue.stuck_sweep_unclaimed_age_minutes").value);
  return (Number.isFinite(value) && value > 0 ? value : 60) * 60;
}

function sweepSeconds(): number {
  try {
    const value = Number(new SettingsStore().resolveOne("queue.stuck_sweep_interval_seconds").value);
    return Number.isFinite(value) && value > 0 ? value : 300;
  } catch { return 300; }
}

/** A hub's observed wait, already projected for this network participant. Receipts contain no question text.
 *  `outside-unavailable`: the hub couldn't reach the request's outside contact just now, so nothing was sent, and the request
 *  waits under its id; `message` says so, with the hub's words. It holds only until the hub has the request. */
export interface NetworkWait {
  /** not-taken: the agent it went to was woken for it and hasn't taken it, or hasn't been heard from since it was sent (blockerState
   *  says which: "woken-not-taken" or "quiet"; since: from when). */
  kind: "requester-question" | "another-request" | "not-taken" | "outside-unavailable";
  hubQitemId: string | null;
  localQitemId: string | null;
  blockerState: string | null;
  message?: string;
  observedAt: string;
  since?: string | null;
}

/** What this daemon last read of a blocker on another host's item (`host:<hostId>/<qitemId>`). Kept in memory only, so a
 *  restart starts every such wait `unknown` / `unchecked` until the next check. `unknown` never carries a state: it says
 *  why the item's state isn't known now, and what was last seen of it. */
export interface RemoteBlockerObservation {
  status: "observed" | "unknown";
  reason?: "unreachable" | "auth-failed" | "remote-error" | "missing" | "host-unresolved" | "unchecked";
  state: string | null;
  owner: string | null;
  lastObservedState: string | null;
  observedAt: string | null;
  checkedAt: string | null;
  nextCheckAt: string | null;
}

export type RemoteBlockerView = { hostId: string; qitemId: string } & Omit<RemoteBlockerObservation, "owner">;

export interface WaitingView {
  obligation: string;
  owner: string;
  state: string;
  actionableSince: string | null;
  blocker: { ref: string; owner: string | null; state: string | null; networkWait?: NetworkWait; remote?: RemoteBlockerView } | null;
  lastMeaningfulChange: { id: number; at: string } | null;
  liveness: { subject: string; activity: string; needsInput: { count: number; reason: string | null }; confidence: "oracle" | "unknown" };
  nextBackstop: { owner: string; mechanism: string; dueAt: string | null; intervalSeconds: number | null; suspendedUntil?: string; recovery?: { qitemId: string; state: string }; note?: string;
    /** The seat's typing guard or interruption level is holding the wake: nothing was typed, and it isn't stuck. */
    held?: true };
  /** Conditional later safety net, retained when delivery/recovery owns the next action. */
  laterBackstop?: WaitingView["nextBackstop"];
  deadlineAt: string | null;
  attention?: { scope: string; revision: string; source: "last observed by wait timer" };
}

export function readWaitingView(db: Database.Database, id: string, readActivity?: WaitingActivityReader, acceptsDestination?: (destination: string) => boolean,
  reads?: WaitingReads): WaitingView | null {
  const statements = reads?.statements ?? new WaitingStatements(db);
  const held = reads?.row;
  const row = held && held.qitem_id === id ? held : statements.statement(`SELECT qitem_id, source_session, destination_session, state, blocked_on, closure_required_at, tags
    FROM queue_items WHERE qitem_id = ?`).get(id) as WaitingRow | undefined;
  if (!row) return null;
  const blocker = row.blocked_on && !isTypedGateBlocker(row.blocked_on) ? statements.statement(
    "SELECT destination_session, state FROM queue_items WHERE qitem_id = ?",
  ).get(row.blocked_on) as { destination_session: string; state: string } | undefined : undefined;
  // Only an open row's backstop names a recovery owner, so it's resolved where one is named and never for a closed row.
  const recoveryOwner = (): string | null => {
    try {
      if (hasConsumedEscalationHop(db, id)) return null;
      const known = reads?.escalationOwners;
      if (known?.has(row.destination_session)) return known.get(row.destination_session) ?? null;
      const owner = resolveEscalationOwner(db, row.destination_session, acceptsDestination).owner;
      known?.set(row.destination_session, owner);
      return owner;
    } catch { return null; /* bootstrap schema has no routing evidence */ }
  };
  const subject = row.blocked_on ? blocker?.destination_session ?? row.blocked_on : row.destination_session;
  let observed: ReturnType<WaitingActivityReader> = null;
  try { observed = readActivity?.(subject) ?? null; } catch { /* unavailable remains unknown */ }
  const meaningful = meaningfulFor(db, blocker ? row.blocked_on! : id, reads);
  const sweepInterval = sweepSeconds();
  const view: WaitingView = {
    obligation: id, owner: row.destination_session, state: row.state, actionableSince: row.state === "pending" ? pendingSince(db, id, statements) : null,
    blocker: row.blocked_on ? { ref: row.blocked_on, owner: blocker?.destination_session ?? null, state: blocker?.state ?? null } : null,
    lastMeaningfulChange: meaningful,
    liveness: { subject, activity: observed?.activity ?? "unknown", needsInput: observed?.needsInput ?? { count: 0, reason: null }, confidence: observed && observed.activity !== "unknown" ? "oracle" : "unknown" },
    nextBackstop: { owner: row.destination_session, mechanism: "queue-stuck-sweep", dueAt: row.closure_required_at, intervalSeconds: sweepInterval },
    deadlineAt: row.closure_required_at,
  };
  if (row.state === "pending" || row.state === "in-progress") {
    const base = row.state === "pending" ? view.actionableSince : meaningful?.at;
    const delay = row.state === "pending" ? unclaimedSeconds() : resolvePickupThresholdMinutes() * 60;
    view.nextBackstop.owner = recoveryOwner() ?? row.destination_session;
    view.nextBackstop.dueAt = base ? new Date(Date.parse(base) + delay * 1000).toISOString() : null;
    view.nextBackstop.mechanism = row.state === "pending" ? "queue-stuck-sweep:unclaimed" : "queue-stuck-sweep:pickup (activity checked at detection)";
    // A queue-only seat's cold watchdog reminder (#3076) waits, with no nudge, for a person or the seat's next turn; the
    // stuck sweep files no unclaimed finding for it, so none is promised here.
    if (row.state === "pending" && row.source_session === "watchdog@system" && hasTags(row.tags, ["watchdog", "queue-only"])) {
      view.nextBackstop = { owner: row.destination_session, dueAt: null, intervalSeconds: null,
        mechanism: "none (queue-only reminder row: it waits for someone to pick it up or for the agent's next ordinary turn; no timed sweep)" };
    }
    // OpenRig's roster-ready notice is information about the team, not work: the stuck sweep files no finding for it,
    // pending or claimed, so none is promised here.
    if (isRosterReadyNotice(row)) {
      view.nextBackstop = { owner: row.destination_session, dueAt: null, intervalSeconds: null,
        mechanism: "none (OpenRig's team notice: information only, with nothing to claim or do; no timed sweep)" };
    }
    // OpenRig's standing instructions for a network are information to read, too: the sweep files no finding for them.
    if (isNetworkInstructionsNotice(row)) {
      view.nextBackstop = { owner: row.destination_session, dueAt: null, intervalSeconds: null,
        mechanism: "none (OpenRig's standing instructions for a network: information to read, not work; no timed sweep)" };
    }
    // #5310: so is OpenRig's relay to a person's conversation: it's read on their next turn, and it retires once its work ends.
    if (isRelayRow(row)) {
      view.nextBackstop = { owner: row.destination_session, dueAt: null, intervalSeconds: null,
        mechanism: "none (OpenRig's relay to a person's conversation: read on their next turn, and retired once its work ends; no timed sweep)" };
    }
  }
  if (row.state === "blocked") {
    const hasTimers = statements.hasTable("queue_transition_wakes");
    // #5132: a paused timer's wake won't come at its due time, so a database that has the pause columns reads them too.
    const pauseColumns = hasTimers && statements.hasColumn("watchdog_jobs", "paused_at") ? ", j.paused_at, j.paused_until" : "";
    const timer = hasTimers ? readWithCurrentParkBoundary(boundary => statements.statement(`SELECT j.job_id, j.policy, j.last_evaluation_at, j.registered_at, j.interval_seconds, j.scan_interval_seconds, j.spec_yaml${pauseColumns}
      FROM queue_transition_wakes w JOIN watchdog_jobs j ON j.job_id = w.wake_ref
      WHERE w.qitem_id = ? AND w.phase = 'armed' AND j.state = 'active'
        AND w.transition_id = (SELECT MAX(a.transition_id) FROM queue_transition_wakes a
          WHERE a.qitem_id = w.qitem_id AND a.phase = 'armed')
        ${boundary}
      ORDER BY w.transition_id DESC LIMIT 1`).get(id), db) as { job_id: string; policy: WatchdogJob["policy"]; last_evaluation_at: string | null; registered_at: string; interval_seconds: number; scan_interval_seconds: number | null; spec_yaml: string; paused_at?: string | null; paused_until?: string | null } | undefined : undefined;
    // The scheduler's own due time: a never-evaluated reminder fires one interval after registration (#801),
    // and the wake-now marker is due now (#860).
    const timerDue = timer ? nextDueAt({ policy: timer.policy, specYaml: timer.spec_yaml, registeredAt: timer.registered_at,
      intervalSeconds: timer.interval_seconds, scanIntervalSeconds: timer.scan_interval_seconds, lastEvaluationAt: timer.last_evaluation_at }) : null;
    const liveBlocker = blocker && ["pending", "in-progress", "blocked"].includes(blocker.state);
    // A cadence stored too long for a Date (written before updates were bounded) has no due time to show: it reads as
    // unknown and says why, and the view stays readable.
    const timerDueAt = timer ? isoOrNull(timerDue ?? Date.now()) : null;
    view.nextBackstop = timer ? {
      owner: row.destination_session, intervalSeconds: timer.interval_seconds, dueAt: timerDueAt,
      mechanism: timerDueAt === null
        ? `watchdog:${timer.job_id} (due time unknown: its ${timer.scan_interval_seconds ?? timer.interval_seconds}s cadence reaches past the latest date a timer can hold)`
        : `watchdog:${timer.job_id}`,
    } :{ owner: liveBlocker ? blocker.destination_session : row.destination_session, mechanism: liveBlocker ? "blocker-transition / queue-stuck-sweep" : NO_TIMED_BACKSTOP, dueAt: null, intervalSeconds: liveBlocker ? sweepInterval : null };
    if (timer?.paused_at) {
      const until = timer.paused_until ? `paused until ${timer.paused_until}` : "paused with no end";
      view.nextBackstop = {
        owner: row.destination_session, intervalSeconds: timer.interval_seconds,
        dueAt: projectedNextFire({ policy: timer.policy, specYaml: timer.spec_yaml, registeredAt: timer.registered_at,
          intervalSeconds: timer.interval_seconds, scanIntervalSeconds: timer.scan_interval_seconds, lastEvaluationAt: timer.last_evaluation_at,
          pausedAt: timer.paused_at, pausedUntil: timer.paused_until ?? null }, Date.now()).nextDueAt,
        mechanism: `watchdog:${timer.job_id} (${until}; rig watchdog resume ${timer.job_id} turns it back on)`,
      };
    }
    if (timer) {
      let notice: { at: string; deliveryStatus: string } | undefined;
      try {
        const state = JSON.parse(timer.spec_yaml).context?.queue_wait;
        notice = state?.notice;
        if (state?.evidence?.attention?.scope && state.attentionRevision) view.attention = { scope: state.evidence.attention.scope, revision: state.attentionRevision, source: "last observed by wait timer" };
      } catch { /* operator YAML has no queue notice */ }
      // A queue-only seat's notice (#3076) was noted on the row or became a queue row: held at the seat, and the stuck
      // sweep files no unconsumed-wait finding for it. The timer stays the backstop.
      if (notice && !isQueueOnlyDeliveryCode(notice.deliveryStatus)) view.nextBackstop = { owner: recoveryOwner() ?? row.source_session, mechanism: `unconsumed wait notice; delivery=${notice.deliveryStatus}`, intervalSeconds: sweepInterval,
        dueAt: new Date(Date.parse(notice.at) + resolvePickupThresholdMinutes() * 60_000).toISOString() };
    }
  }
  if (!["pending", "in-progress", "blocked"].includes(row.state)) view.nextBackstop = { owner: row.destination_session, mechanism: "none (terminal obligation)", dueAt: null, intervalSeconds: null };
  return view;
}

/** A blocked task's direct wait on another open agent task, projected from the existing waiting view (#5289). */
export interface DependencyWaitView {
  qitemId: string;
  summary: string | null;
  continuation: string | null;
  dependency: {
    qitemId: string;
    state: "pending" | "in-progress" | "blocked";
    owner: string;
    activity: string;
    needsInput: { count: number; reason: string | null };
    confidence: "oracle" | "unknown";
  };
}

export interface DependencyWaitReadDeps {
  readWaitingView: (qitemId: string) => WaitingView | null;
  currentParkContinuation: (qitemId: string) => string | null;
  isPersonAddress?: (address: string) => boolean;
}

const OPEN_TASK_STATES = new Set<string>(["pending", "in-progress", "blocked"]);

/**
 * Read a blocked row's direct wait on another open agent task from the existing waiting view (#5289).
 * Skips waits on people (direct or via a human-owned task/question), external events, typed gates,
 * synthetic usage-limit or daemon-owned gates, network waits, self-blocks, and closed/missing blockers.
 * Does not walk a dependency graph or infer unknown activity.
 */
export function readDependencyWaitView(
  db: Database.Database,
  id: string,
  deps: DependencyWaitReadDeps,
): DependencyWaitView | null {
  const view = deps.readWaitingView(id);
  if (!view || view.state !== "blocked" || !view.blocker) return null;
  const depId = view.blocker.ref;
  const depOwner = view.blocker.owner;
  const depState = view.blocker.state;
  if (!depId || depId === id || isTypedGateBlocker(depId) || view.blocker.networkWait) return null;
  if (!depOwner || !depState || !OPEN_TASK_STATES.has(depState)) return null;
  const isPerson = deps.isPersonAddress ?? isHumanSeatSessionRef;
  if (isPerson(depId) || isPerson(depOwner) || isOpenRigSender(depOwner)) return null;

  const metaStmt = reusedStatement(
    db,
    "SELECT qitem_id, source_session, tags, summary, human_intent FROM queue_items WHERE qitem_id = ?",
  );
  type MetaRow = { qitem_id: string; source_session: string; tags: string | null; summary: string | null; human_intent: string | null };
  const depRow = metaStmt.get(depId) as MetaRow | undefined;
  if (!depRow || depRow.human_intent !== null || hasTags(depRow.tags, [USAGE_LIMIT_BLOCKER_TAG])
    || isRosterReadyNotice(depRow) || isNetworkInstructionsNotice(depRow)) {
    return null;
  }
  const waitingRow = metaStmt.get(id) as MetaRow | undefined;
  if (!waitingRow || waitingRow.human_intent !== null || hasTags(waitingRow.tags, [USAGE_LIMIT_BLOCKER_TAG])) {
    return null;
  }
  return {
    qitemId: id,
    summary: waitingRow.summary ?? null,
    continuation: deps.currentParkContinuation(id),
    dependency: {
      qitemId: depId,
      state: depState as "pending" | "in-progress" | "blocked",
      owner: depOwner,
      activity: view.liveness.activity,
      needsInput: view.liveness.needsInput,
      confidence: view.liveness.confidence,
    },
  };
}
