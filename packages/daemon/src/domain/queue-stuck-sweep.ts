import { wakingNormally } from "./standby-send.js";
import { currentParkedOwnerNoInputFailure } from "./policies/parked-owner-consumer.js";
import { resolveEscalationOwner, ESCALATION_HOP_TAG, hasConsumedEscalationHop } from "./escalation-owner.js";
import { BACKLOG_FOLDED_TAG, createRecoveryLookup, findQueueRecovery, freshRecoveryId, isUntouchedGeneratedTitle, recoveryTag } from "./queue-recovery.js";
export { BACKLOG_FOLDED_TAG };
import { quietHoldCustody } from "./quiet-hold-custody.js";
import { queueWaitNotice } from "./queue-wait-backoff.js";
import { isQueueOnlyDeliveryCode } from "./watchdog-history-log.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "./seat-delivery-guard.js";
import { lastMeaningfulTransition, pendingSince } from "./queue-waiting.js";
import { resolvePickupThresholdMinutes } from "./queue-pickup.js";
import { reconcilePendingTurnFailureNoticesForSeats } from "./turn-failure-notice.js";
// S02 (OPR.0.5.5.2) — STANDING STUCK SWEEP. `queue overdue` and `queue undelivered` are the
// two halves of "is anything silently stuck" — and they were verbs someone had to remember to
// run. This module makes the sweep a standing daemon loop's body: both halves swept on a
// config-keyed cadence, findings routed as durable rows to the owning seats, quiet sweeps
// cheap (one observable heartbeat, never a row), failures loud (named on the status surface).
//
// The verbs themselves are UNCHANGED — findOverdue/findUndelivered become this loop's
// library. Selection is by DESTINATION + obligation shape across ALL states, never by tag
// (the 0.5.3 custody-sweep lesson: tag sweeps miss founding rows; terminal states are read,
// not skipped). Sweep-finding rows self-exclude by their own stamp tag — exclusion, not
// selection.
//
// S01 seam (spec Amendment A1, cross-cited in both specs): the undelivered half SKIPS rows
// carrying a LIVE S01 wake-retry ladder — S01 records its ladder on the row's transitions
// exactly so this filter is derivable — and remains the net for what S01 excludes: the
// laddered-then-exhausted handback (exactly one finding, never double-reported) and
// created-with-destination obligations (S01's baton filter excludes them; the unclaimed
// net below sweeps them). S01 imports the marker vocabulary from HERE so the two slices
// share one contract instead of two guesses. S03 owns park/wake honesty: state=blocked rows
// legitimately wait; only an undelivered human notice is a delivery finding.

import { resolveOperatorSeat, resolveRecoveryAgentSeat, resolveSessionNodeId } from "./queue-owner.js";
import { nodeExecutorStoppedReason } from "./node-inventory.js";
import { isBoundTerminalSeat } from "./terminal-seat.js";
import { queueCreatorAddress as creatorAddress, unattributedSessionAddress } from "./seat-address-identity.js";
import { retireUnclaimedReminder, unclaimedReminderRecipient } from "./parked-owner-escalation.js";
import { LISTENING_GRACE_MS } from "./queue-inbox-wait.js";
import type Database from "better-sqlite3";
import { createLinkedSuccessorLookup, deriveCrossHostSuccessorId, hasLinkedSuccessor, isHandoffKeptState, isTerminalState, matchesRecordedHandoffTarget, QueueRepositoryError, type InboxCheckIn, type QueueItem, type QueueRepository } from "./queue-repository.js";
import { recordsNoWakeRoute } from "./gateway/destination-resolver.js";
import { stalledPickupFinding } from "./queue-pickup.js";
import { isRosterReadyNotice } from "./roster-ready-notice.js";
import { isNetworkInstructionsNotice } from "./network/network-instructions-notice.js";
import { genuineRelayOf, RELAY_TAG } from "./return-route.js";
import { retireEndedRelay } from "./relay-retirement.js";
import { OPENRIG_SENDER } from "../lib/pane-envelope.js";
import { SettingsStore } from "./user-settings/settings-store.js";
import { allRegistryEntries, loadHostRegistry, resolvePullReceiver } from "./hosts/hosts-registry-reader.js";
import { getSelfHostId } from "./hosts/fanout-contract.js";
import { stagedPullGroups } from "./queue-pull.js";
import { describeCheckIn, readWakeOutcome, type MemberCheckIn } from "./connection-contract.js";
import { isHumanSeatSessionRef, parseSessionName } from "./session-name.js";
import { workflowHumanDestination, type WorkflowHumanDestination } from "./workflow-human-destination.js";
import type { SeatEvidence } from "./seat-evidence.js";

export const STUCK_SWEEP_INTERVAL_KEY = "queue.stuck_sweep_interval_seconds";
export const DEFAULT_STUCK_SWEEP_INTERVAL_SECONDS = 300;
export const STUCK_SWEEP_UNCLAIMED_AGE_KEY = "queue.stuck_sweep_unclaimed_age_minutes";
export const DEFAULT_STUCK_SWEEP_UNCLAIMED_AGE_MINUTES = 60;
export const STUCK_SWEEP_MAX_ROWS_PER_PASS_KEY = "queue.stuck_sweep_max_rows_per_pass";
export const DEFAULT_STUCK_SWEEP_MAX_ROWS_PER_PASS = 200;
export const STUCK_SWEEP_CUSTODY_WINDOW_HOURS = 24;

/** Keep the prior pass's deferred order and retain custody rows beyond the collection window. */
const deferredCandidatesByDb = new WeakMap<Database.Database, Map<string, Candidate["kind"]>>();

interface UnreportedGroup {
  source: string;
  destination: string;
  fingerprint: string;
  checkedAt: number;
  rows: Map<string, Candidate>;
}
// Only a fully classified no-recipient group is remembered. A new repository or daemon starts fresh.
const unreportedGroupsByRepo = new WeakMap<QueueRepository, Map<string, UnreportedGroup>>();

/** Stamp tag on every routed finding row: the sweep's self-exclusion mark. */
export const STUCK_SWEEP_FINDING_TAG = "stuck-sweep-finding";

/** How a confirmed-missing seat's finding names the rule that chose its recovery seat, in the order tried. */
const RECOVERY_SEAT_RULES = [
  "the operator agent (agents.operator_session)",
  "the operator seat (workspace.operator_seat_name)",
  "the row's creator",
] as const;

/** How an unroutable destination's finding names the rule that chose its recipient, in the order tried. */
const NO_WAKE_ROUTE_RULES = [
  "the operator seat (workspace.operator_seat_name), a person",
  "the row's creator",
  "the operator agent (agents.operator_session)",
] as const;

/** How a failed wake's finding at a seat with no declared route names the rule that chose its recipient, in the order tried. */
const FAILED_WAKE_ROUTE_RULES = [
  "the row's creator",
  "the operator agent (agents.operator_session)",
] as const;

// S01 ladder marker vocabulary (the seam contract). S01 writes these transition-note
// prefixes; the sweep derives "live ladder" from the latest marker. An attempt/rung is
// LIVE, an exhausted marker hands the row back, and a later attempt starts a live cycle
// again.
export const LADDER_ATTEMPT_PREFIX = "wake-attempt:";
export const LADDER_RUNG_PREFIX = "escalation-rung:";
export const LADDER_EXHAUSTED_PREFIX = "ladder-exhausted:";

/** Suppression floor: even at the ladder's default cadence, a marker suppresses for half
 *  an hour. */
export const LADDER_SUPPRESSION_MINIMUM_MINUTES = 30;

/** The ladder's own retry cadence, read from the setting the ladder itself uses
 *  (queue.wake_retry_interval_seconds, default 300s). Read by key here rather than
 *  imported: queue-wake-ladder imports this module for the marker prefixes, so an import
 *  back would close a cycle. A test pins the key to the ladder's own. */
const WAKE_RETRY_INTERVAL_SETTING_KEY = "queue.wake_retry_interval_seconds";
const DEFAULT_WAKE_RETRY_INTERVAL_SECONDS = 300;

/** How long a ladder marker suppresses re-reporting: half an hour, or two of the owning
 *  ladder's own retry intervals, whichever is longer. A working ladder must not lose its
 *  marker between its own attempts, or the sweep would report an item the ladder still
 *  owns. #1419. Also the answer window before an owner-first claim finding moves to its escalation recipient. */
export function resolveLadderSuppressionMinutes(): number {
  let intervalSeconds = DEFAULT_WAKE_RETRY_INTERVAL_SECONDS;
  try {
    const v = new SettingsStore().resolveOne(WAKE_RETRY_INTERVAL_SETTING_KEY as never).value;
    const n = typeof v === "number" ? v : Number(v);
    if (Number.isFinite(n) && n > 0) intervalSeconds = n;
  } catch { /* a settings error must never shorten the bound */ }
  return Math.max(LADDER_SUPPRESSION_MINIMUM_MINUTES, (2 * intervalSeconds) / 60);
}

export type StuckFindingKind =
  | "parked-owner-no-input"
  | "unconsumed-wait"
  | "overdue-claim"
  | "stalled-after-claim"
  | "undelivered-wake"
  | "undelivered-human-notice"
  | "unclaimed-obligation"
  | "dangling-closure"
  /** One standing notice for an agent seat's unclaimed rows when their findings would go back to that seat (#2430), and
   *  for a hosted member's that polls for its work (no wake trigger). */
  | "unclaimed-backlog"
  /** #514: one create-once notice per (source, unreachable destination) for unclaimed work that main would leave on that destination. */
  | "unroutable-notice"
  /** #3269: one notice per (source seat, pull receiver) while rows staged for that receiver wait past the unclaimed age. */
  | "pull-wait"
  /** #3269: rows staged for a receiver this host's registry no longer names as receiving by pull: nothing will collect them. */
  | "pull-receiver-missing"
  /** #4712: a held row that waits on a blocker loop without being in it: nothing will ever resume it. The rows in the
   *  loop are their owners' unhealthy held rows (parked-owner); this finding is for the row outside it. */
  | "blocker-loop";

/** Idempotency key: one open finding row per (stuck row, finding kind). */
export function findingDedupTag(kind: StuckFindingKind, qitemId: string): string {
  return `stuck-sweep:${kind}:${qitemId}`;
}

/** A finding's title, written for the person whose work list shows it; an agent reads it too, so it names the item. Code
 *  reads the kind from the dedup tag and the body's first line (`STUCK SWEEP FINDING (<kind>)`), never from this. */
export function findingTitle(kind: StuckFindingKind, rowId: string, ageMinutes: number): string {
  const minutes = `${ageMinutes} ${ageMinutes === 1 ? "minute" : "minutes"}`;
  switch (kind) {
    case "unclaimed-obligation": return `Checked on ${rowId}: nobody has picked it up in ${minutes}`;
    case "stalled-after-claim": return `Checked on ${rowId}: it stalled after it was picked up (${minutes})`;
    case "overdue-claim": return `Checked on ${rowId}: it was picked up and is past its close-by time (${minutes})`;
    case "parked-owner-no-input": return `Checked on ${rowId}: its parked owner couldn't be reminded (${minutes})`;
    case "unconsumed-wait": return `Checked on ${rowId}: its owner hasn't answered the wait notice (${minutes})`;
    case "undelivered-wake": return `Checked on ${rowId}: its owner couldn't be woken (${minutes})`;
    // One title for every delivery outcome, which can change while the finding stays open; the body names the failure.
    case "undelivered-human-notice": return `Checked on ${rowId}: notification to its person is unconfirmed (${minutes})`;
    case "dangling-closure": return `Checked on ${rowId}: it was closed onto a successor that isn't here (${minutes})`;
    case "unclaimed-backlog": return `Checked on ${rowId}: nobody has picked it up in ${minutes}`;
    case "unroutable-notice": return `Unreachable destination ${rowId}: unclaimed work waiting`;
    case "pull-wait": return `Waiting for pull ${rowId}: staged work not yet pulled (${minutes})`;
    case "pull-receiver-missing": return `No pull receiver ${rowId}: staged work nothing will collect (${minutes})`;
    case "blocker-loop": return `Checked on ${rowId}: it waits on a blocker loop and won't resume (${minutes})`;
  }
}

/** The sweep's own session: the sender of a finding that comes back to the person whose row it's about. */
const STUCK_SWEEP_SESSION = "stuck-sweep@system";

/** A person's notice that their row waits for a seat that couldn't be woken: it names that seat. It keeps the
 *  `Checked on <row>: ` start, so the sweep still reads it as a title it wrote. */
function personNoticeTitle(rowId: string, seat: string, ageMinutes: number): string {
  return `Checked on ${rowId}: it's waiting for ${seat}, which couldn't be woken (${ageMinutes} ${ageMinutes === 1 ? "minute" : "minutes"})`;
}

/** #514: create-once unreachable notice prefix and separator, distinct from #2988 `=>` keys. */
export const UNROUTABLE_NOTICE_PREFIX = "stuck-sweep:unroutable-notice:";
export const UNROUTABLE_NOTICE_SEPARATOR = "~>";

/** Idempotency key of a #514 create-once notice, deduplicated per (source, destination) while open. */
export function unroutableNoticeTag(source: string, destination: string): string {
  return `${UNROUTABLE_NOTICE_PREFIX}${source}${UNROUTABLE_NOTICE_SEPARATOR}${destination}`;
}

export interface UnroutableNoticeMatch {
  qitemId: string;
  state: string;
  destinationSession: string;
  tsUpdated: string;
}

const OPEN_UNROUTABLE_NOTICE_STATES = ["pending", "in-progress", "blocked"] as const;

/** Look up the latest #514 unroutable-notice row for `(source, destination)` by
 *  `STUCK_SWEEP_FINDING_TAG` plus `unroutableNoticeTag(source, destination)` alone.
 *  Defaults to open rows (`pending`, `in-progress`, `blocked`); pass `states` to
 *  inspect closed notices (for example `["done", "canceled"]`) or another state set. */
export function findUnroutableNotice(
  db: Database.Database,
  source: string,
  destination: string,
  options?: { states?: readonly string[] },
): UnroutableNoticeMatch | null {
  const states = options?.states ?? OPEN_UNROUTABLE_NOTICE_STATES;
  if (states.length === 0) return null;
  const tag = unroutableNoticeTag(source, destination);
  const placeholders = states.map(() => "?").join(", ");
  const row = db.prepare(
    // Unary + on state prevents SQLite from choosing idx_queue_items_state over the smaller partial idx_queue_items_recovery_tags.
    `SELECT qitem_id, state, destination_session, ts_updated
       FROM queue_items
      WHERE +state IN (${placeholders})
        AND (tags LIKE '%"stuck-sweep:%')
        AND json_valid(tags)
        AND EXISTS (SELECT 1 FROM json_each(tags) j WHERE typeof(j.value) = 'text' AND j.value = ?)
        AND EXISTS (SELECT 1 FROM json_each(tags) j WHERE typeof(j.value) = 'text' AND j.value = ?)
      ORDER BY +CASE WHEN state IN ('pending', 'in-progress', 'blocked') THEN 0 ELSE 1 END,
               ts_updated DESC, ts_created DESC, qitem_id DESC
      LIMIT 1`,
  ).get(...states, STUCK_SWEEP_FINDING_TAG, tag) as
    | { qitem_id: string; state: string; destination_session: string; ts_updated: string }
    | undefined;
  return row
    ? { qitemId: row.qitem_id, state: row.state, destinationSession: row.destination_session, tsUpdated: row.ts_updated }
    : null;
}

// A closed notice whose latest close was the sweep's own resolution (done, no-follow-on): the condition went away, so
// it isn't a person's dismissal and doesn't silence the same work coming back.
function closedBySweepResolution(db: Database.Database, qitemId: string, state: string): boolean {
  if (state !== "done") return false;
  const close = latestClose(db, qitemId);
  return close?.actor_session === STUCK_SWEEP_SESSION && close?.closure_reason === "no-follow-on";
}

function latestClose(db: Database.Database, qitemId: string, states: readonly string[] = ["done", "canceled"]): { actor_session: string; closure_reason: string | null } | undefined {
  return db.prepare(
    `SELECT actor_session, closure_reason FROM (
       SELECT transition_id, state, actor_session, closure_reason,
              LAG(state) OVER (ORDER BY transition_id) AS previous_state
         FROM (
           SELECT transition_id, state, actor_session, closure_reason FROM queue_transitions WHERE qitem_id = ?
           UNION ALL
           SELECT transition_id, state, actor_session, closure_reason FROM queue_transitions_archive WHERE qitem_id = ?
         )
     ) WHERE state IN (${states.map(() => "?").join(", ")})
         AND (state IS NOT previous_state OR closure_reason IS NOT NULL)
       ORDER BY transition_id DESC LIMIT 1`,
  ).get(qitemId, qitemId, ...states) as { actor_session: string; closure_reason: string | null } | undefined;
}

function unroutableNoticeEvidenceRef(destination: string): string {
  return `rig queue list --destination ${destination} --state pending`;
}

const UNROUTABLE_NOTICE_COUNT_NOTE = "stuck-sweep count: ";

function unroutableNoticeText(source: string, destination: string, count: number): { summary: string; body: string; countLine: string } {
  const countLabel = `${count} unclaimed ${count === 1 ? "row" : "rows"}`;
  const countLine = `count: ${countLabel} from ${source} to ${destination}`;
  return {
    countLine,
    summary: `Unreachable destination ${destination}: ${countLabel} from ${source}`,
    body:
      `STUCK SWEEP FINDING (unroutable-notice)\n` +
      `destination: ${destination}\n` +
      `source: ${source}\n` +
      `${countLine}\n` +
      `list: ${unroutableNoticeEvidenceRef(destination)}`,
  };
}

function parseUnroutableNoticeTags(rawTags: string | null): { source: string; dest: string } | null {
  if (!rawTags) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawTags);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const strings = parsed.filter((t): t is string => typeof t === "string");
  if (!strings.includes(STUCK_SWEEP_FINDING_TAG)) return null;
  const noticeTags = strings.filter((t) => t.startsWith(UNROUTABLE_NOTICE_PREFIX));
  if (noticeTags.length !== 1) return null;
  const key = noticeTags[0]!.slice(UNROUTABLE_NOTICE_PREFIX.length);
  const sepAt = key.indexOf(UNROUTABLE_NOTICE_SEPARATOR);
  if (sepAt <= 0) return null;
  const source = key.slice(0, sepAt);
  const dest = key.slice(sepAt + UNROUTABLE_NOTICE_SEPARATOR.length);
  if (!source || !dest) return null;
  return { source, dest };
}

/** A standing notice's title: whose work, and how many items nobody has picked up. */
function backlogTitle(whose: string, count: number): string {
  return `Checked on ${whose}: ${count} ${count === 1 ? "item" : "items"} nobody has picked up`;
}

/** The kind a finding row presents: its body's first line, else (a row written before the titles changed) its title. */
function findingKindOf(row: QueueItem): string | undefined {
  return row.body.match(/^STUCK SWEEP FINDING \(([a-z-]+)\)/)?.[1] ?? row.summary?.match(/^Stuck sweep: ([a-z-]+) on /)?.[1];
}

/** Recognize current and legacy generated titles; transition history decides whether they are still ours. */
function sweepTitled(summary: string, rowId: string): boolean {
  return summary.startsWith(`Checked on ${rowId}: `) || summary.match(/^Stuck sweep: [a-z-]+ on (\S+) /)?.[1] === rowId;
}

/** Idempotency key of a seat's standing unclaimed-backlog notice: one open notice per seat. */
export function unclaimedBacklogTag(seat: string): string {
  return `stuck-sweep:unclaimed-backlog:${seat}`;
}

/** How many of a seat's unclaimed rows its standing notice lists by id; the rest are counted. */
export const UNCLAIMED_BACKLOG_LISTED_ROWS = 20;

/** #2988: the key of a notice sent to a seat's delegation parent is `<child seat>=><parent>`; a seat's own notice is keyed
 *  by the seat alone. */
const PARENT_BACKLOG_SEPARATOR = "=>";
/** Review of #3049: a polling member's notice the sweep filed to the one creator of every row it listed carries this
 *  prefix followed by that creator. Only this mark establishes that the notice shows that creator's rows alone; an old
 *  recipient the sweep doesn't recognize proves nothing (the operator setting may have changed). It names the creator
 *  rather than trusting the notice's destination: a queue handoff copies the tags to a successor elsewhere, and a
 *  fallback changes the destination in place. */
const BACKLOG_TO_CREATOR_PREFIX = "stuck-sweep-backlog-to-creator:";
const creatorMark = (creator: string): string => `${BACKLOG_TO_CREATOR_PREFIX}${creator}`;
/** The creator a notice's stored tags name in its mark, or null: no mark, more than one, or tags that don't read as a JSON
 *  array name none. */
function markedCreator(tags: string | null): string | null {
  try {
    const parsed: unknown = JSON.parse(tags ?? "[]");
    if (!Array.isArray(parsed)) return null;
    const marks = parsed.filter((t): t is string => typeof t === "string" && t.startsWith(BACKLOG_TO_CREATOR_PREFIX)
      && t.length > BACKLOG_TO_CREATOR_PREFIX.length);
    return marks.length === 1 ? marks[0]!.slice(BACKLOG_TO_CREATOR_PREFIX.length) : null;
  } catch {
    return null;
  }
}
/** Idempotency key of the standing unclaimed-backlog notice a delegation parent gets for one child seat's rows: one open
 *  notice per (parent, child). */
export function parentBacklogTag(parent: string, child: string): string {
  return unclaimedBacklogTag(`${child}${PARENT_BACKLOG_SEPARATOR}${parent}`);
}
/** The seat a notice's key stands for and, for a notice sent to its delegation parent, that parent. */
function backlogKeyParts(key: string): { seat: string; parent: string | null } {
  const at = key.indexOf(PARENT_BACKLOG_SEPARATOR);
  return at < 0 ? { seat: key, parent: null } : { seat: key.slice(0, at), parent: key.slice(at + PARENT_BACKLOG_SEPARATOR.length) };
}

type StuckSweepOutcome = "clean" | "findings" | "partial" | "failed";

export interface StuckSweepStatusSnapshot {
  lastSweepAt: string | null;
  lastOutcome: StuckSweepOutcome | null;
  lastError: string | null;
  consecutiveFailures: number;
  /** Findings newly created (routed to a seat) since the daemon started. An open finding a later pass finds again
   *  is not routed again, so it is not counted again (#2939). */
  findingsRouted: number;
  /** Finding rows still open after the last pass that finished (found again, suppressed or newly created): a gauge,
   *  replaced every pass, never accumulated. A pass that throws keeps the previous value. */
  findingsOpen: number;
  /** Findings left without a route in the last completed pass, not a cumulative error count. */
  findingsUndelivered: number;
  /** Candidates deferred beyond the pass row cap in the last completed pass (`0` when uncapped). */
  candidatesDeferred: number;
  /** Start of the pass in flight, or null between passes: a pass that never ends shows here, not only as a stale
   *  lastSweepAt. */
  runningSince: string | null;
  /** Scheduler ticks skipped because a pass was still running; reset when the next pass starts. */
  skippedTicks: number;
}

export interface StuckSweepStatus {
  record(outcome: StuckSweepOutcome, detail?: { error?: string; created?: number; open?: number; undelivered?: number; deferred?: number }): void;
  /** The scheduler's one-pass-at-a-time state, mirrored for /healthz. */
  pass(state: { runningSince: string | null; skippedTicks: number }): void;
  snapshot(): StuckSweepStatusSnapshot;
}

/** The loop's observable heartbeat — surfaced on /healthz so a quiet sweep is cheap but
 *  never invisible, and a failing sweep is loud without needing a row. */
export function createStuckSweepStatus(): StuckSweepStatus {
  const state: StuckSweepStatusSnapshot = {
    lastSweepAt: null,
    lastOutcome: null,
    lastError: null,
    consecutiveFailures: 0,
    findingsRouted: 0,
    findingsOpen: 0,
    findingsUndelivered: 0,
    candidatesDeferred: 0,
    runningSince: null,
    skippedTicks: 0,
  };
  return {
    record(outcome, detail) {
      state.lastSweepAt = new Date().toISOString();
      state.lastOutcome = outcome;
      state.lastError = outcome === "failed" ? (detail?.error ?? "unknown error") : null;
      state.consecutiveFailures = outcome === "failed" ? state.consecutiveFailures + 1 : 0;
      if (detail?.created) state.findingsRouted += detail.created;
      if (detail?.open !== undefined) state.findingsOpen = detail.open;
      if (detail?.undelivered !== undefined) state.findingsUndelivered = detail.undelivered;
      if (detail?.deferred !== undefined) state.candidatesDeferred = detail.deferred;
    },
    pass(pass) {
      state.runningSince = pass.runningSince;
      state.skippedTicks = pass.skippedTicks;
    },
    snapshot() {
      return { ...state };
    },
  };
}

/** Cadence, fresh-read with fail-open defaults (the queue-pickup precedent: a config flip
 *  applies to the next tick, and a settings error never silences the sweep). */
export function resolveStuckSweepIntervalSeconds(): number {
  try {
    const v = new SettingsStore().resolveOne(STUCK_SWEEP_INTERVAL_KEY as never).value;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_STUCK_SWEEP_INTERVAL_SECONDS;
  } catch {
    return DEFAULT_STUCK_SWEEP_INTERVAL_SECONDS;
  }
}

export function resolveStuckSweepUnclaimedAgeMinutes(): number {
  try {
    const v = new SettingsStore().resolveOne(STUCK_SWEEP_UNCLAIMED_AGE_KEY as never).value;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_STUCK_SWEEP_UNCLAIMED_AGE_MINUTES;
  } catch {
    return DEFAULT_STUCK_SWEEP_UNCLAIMED_AGE_MINUTES;
  }
}

export function resolveStuckSweepMaxRowsPerPass(): number {
  try {
    const v = new SettingsStore().resolveOne(STUCK_SWEEP_MAX_ROWS_PER_PASS_KEY as never).value;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isInteger(n) && n >= 0 ? n : DEFAULT_STUCK_SWEEP_MAX_ROWS_PER_PASS;
  } catch {
    return DEFAULT_STUCK_SWEEP_MAX_ROWS_PER_PASS;
  }
}

export interface StuckSweepDeps {
  db: Database.Database;
  queueRepo: QueueRepository;
  status?: StuckSweepStatus;
  /** Route resolution for obligations nobody holds: the destination seat's orchestrator
   *  (delegates_to parentage). null = no orchestrator known → the finding stays with the
   *  destination, unless that session is confirmed missing (below): S01's ladder covers
   *  handed-off batons only, so a finding addressed to a dead seat would reach nobody.
   *  Injectable for tests; default derives from topology. */
  resolveOrchestrator?: (session: string) => string | null;
  /** Legacy missing-session override. The default also consumes an applicable pane_exited fact:
   *  such an executor's finding uses the same live recovery floor when one is available.
   *  Injectable for tests; default reads the seat identity verdicts. */
  sessionConfirmedMissing?: (session: string) => boolean;
  /** The seat's agent is signed out of its provider (provider_auth_error, nothing newer since): a finding handed to it can
   *  only fail at once, so it goes where a missing seat's does, saying so. Absent, or unreadable, counts as signed in. */
  seatSignedOut?: (session: string) => boolean;
  /** The agent a confirmed-missing session's finding goes to first. Injectable for tests;
   *  default reads agents.operator_session. */
  resolveRecoveryAgentSeat?: () => string | null;
  /** The registered person a finding goes to when nobody in a seat's own line can take it (workflowHumanDestination, as a
   *  compaction recovery notice's fallback uses). Injectable for tests; default reads the workspace's person. */
  resolvePerson?: WorkflowHumanDestination;
  /** Where that finding goes next, before the stuck row's creator: the wake ladder's own
   *  floor. Injectable for tests; default reads workspace.operator_seat_name. */
  resolveOperatorSeat?: () => string | null;
  unclaimedAgeMinutes?: number;
  custodyWindowHours?: number;
  /** #3635: maximum deduplicated candidates handled in one pass (oldest evidence first); 0 disables the cap. */
  maxRowsPerPass?: number;
  now?: Date;
  log?: (line: string) => void;
  /** Is this host id (or observed self-id) present in the operator's hosts registry?
   *  One of TWO conjunct conditions for the proof-at-write disposition — the other is
   *  that the successor id recomputes through `deriveCrossHostSuccessorId` from the
   *  row's own fields, because the cross-host close (routes/queue.ts) creates the
   *  successor on that host FIRST and records the derived `<id>@<host>` only after that
   *  create succeeded, while the generic update path can store any string. Registry
   *  membership alone never suppresses. Injectable for tests; default reads the local
   *  hosts.yaml once per sweep pass, and an unavailable registry degrades honestly to
   *  verification-required (more indeterminate findings, never a false verdict). */
  isRegisteredHost?: (hostId: string) => boolean;
  /** How long a ladder marker suppresses re-reporting, in minutes. Default: half an hour,
   *  or two of the owning ladder's own retry intervals, whichever is longer. Injectable for
   *  tests; the default reads the ladder's existing setting. */
  ladderSuppressionMinutes?: number;
  /** The seat's typing guard is at queue-only (#3076). Injectable for tests; default reads the seat's stored guard. */
  isQueueOnlySeat?: (session: string) => boolean;
  /** #3269: does this registry entry id still receive queue rows by pull? null when the registry can't be read (no
   *  verdict). Injectable for tests; default reads the local hosts.yaml once per sweep pass. */
  isPullReceiver?: (receiver: string) => boolean | null;
  /** #4345: does the registry still have an entry with this id, whatever its queue_delivery? It decides whether the
   *  pull-receiver-missing notice says to edit the entry or add it back. null when the registry can't be read (the notice
   *  then names both). Injectable for tests; default reads the local hosts.yaml once per sweep pass, with isPullReceiver. */
  hasHostEntry?: (receiver: string) => boolean | null;
  /** #331: what's already known about the seat a finding names (its held messages and latest context sample), read when
   *  the finding is written; null for a destination that isn't a seat. Absent, a finding names none of it. */
  seatEvidence?: (session: string) => SeatEvidence | null;
}

export interface StuckSweepFindingAction {
  kind: StuckFindingKind;
  /** The stuck row; for an unclaimed-backlog notice, the seat it stands for; for unroutable-notice, source~>destination or row id when unreported. */
  qitemId: string;
  findingQitemId: string;
  action: "created" | "refreshed" | "closed" | "unreported";
  /** For `unreported`, the original unreachable destination the sweep could not route to. */
  destination?: string;
}

export interface StuckSweepResult {
  outcome: StuckSweepOutcome;
  findings: StuckSweepFindingAction[];
  /** Number of deduplicated candidates deferred beyond `queue.stuck_sweep_max_rows_per_pass` in this pass. */
  deferredCount?: number;
  error?: string;
}

export { resolveSessionNodeId, defaultResolveOrchestrator, resolveOperatorSeat } from "./queue-owner.js";

interface TransitionNoteRow {
  transition_note: string | null;
}

/** The latest ladder marker is authoritative: a retry after exhaustion makes the
 *  ladder live again. Unrelated transitions do not change the latest marker. */
/** Durable custody-verification disposition: a transition note on the CLOSED source row,
 *  written by whoever performed the registered-host read (never by this detector),
 *  `custody-verified: <exact-target> <free-form how/where>`. Prefix-anchored parse; per note,
 *  the first whitespace-delimited word after the prefix that names one of the row's targets
 *  (itself or a comma member, matched exactly) is what that note verifies, so prose naming the
 *  successor later still verifies it while a later mention of another target doesn't (#2841).
 *  Read from the ACTIVE table AND the retention archive: the daily archiver MOVES every
 *  transition of an aged terminal qitem into `queue_transitions_archive` (the exact class
 *  custody rows belong to) while the row itself keeps participating in this sweep, so an
 *  active-only read would forget the disposition after the retention window and re-mint
 *  the very finding the verifier already answered. The archive is never deleted, so the
 *  union is the complete audit history. */
export const CUSTODY_VERIFIED_PREFIX = "custody-verified:";

/** `sinceLastReopen` reads only the notes of the row's current closure: those since it was last reopened (a transition to
 *  an open state right after a closed one). A note that verified an earlier close then doesn't verify a later close toward
 *  the same target. The cross-host close's own note, written in its transaction just before the close, counts. */
function custodyVerifiedTargets(db: Database.Database, qitemId: string, targets: readonly string[], { sinceLastReopen = false } = {}): Set<string> {
  const notes = sinceLastReopen ? custodyNotesSinceLastReopen(db, qitemId) : db
    .prepare(
      `SELECT transition_note FROM queue_transitions WHERE qitem_id = ? AND transition_note LIKE ?
       UNION ALL
       SELECT transition_note FROM queue_transitions_archive WHERE qitem_id = ? AND transition_note LIKE ?`,
    )
    .all(qitemId, `${CUSTODY_VERIFIED_PREFIX}%`, qitemId, `${CUSTODY_VERIFIED_PREFIX}%`) as TransitionNoteRow[];
  const verified = new Set<string>();
  for (const { transition_note: note } of notes) {
    if (!note) continue;
    for (const token of note.slice(CUSTODY_VERIFIED_PREFIX.length).trim().split(/\s+/)) {
      const named = [token, ...token.split(",").map((t) => t.trim())]
        .filter(Boolean)
        .map((t) => targets.includes(t) ? t : t.replace(/[.,;:)]$/, ""));
      if (!named.some((t) => targets.includes(t))) continue;
      for (const t of named) verified.add(t);
      break;
    }
  }
  return verified;
}

/** A row's history since it was last reopened (a transition to an open state right after a closed one), from history in
 *  transition order: the current closure's part, for a row that's closed now. Shared by the retirement's custody read and the
 *  cross-host close that writes the custody note (routes/queue.ts), so both take the same closure as current. */
export function sinceLastReopen<T extends { state: string }>(rows: readonly T[]): T[] {
  const closed = (state: string) => isTerminalState(state) || isHandoffKeptState(state);
  let from = 0;
  for (let i = 1; i < rows.length; i++) if (!closed(rows[i]!.state) && closed(rows[i - 1]!.state)) from = i;
  return rows.slice(from);
}

/** The row's custody notes since its last reopen, from the active and archived history in order (the LIKE above matches
 *  the prefix in any ASCII case, and so does this). */
function custodyNotesSinceLastReopen(db: Database.Database, qitemId: string): TransitionNoteRow[] {
  const rows = db
    .prepare(
      `SELECT transition_id, state, transition_note FROM queue_transitions WHERE qitem_id = ?
       UNION ALL
       SELECT transition_id, state, transition_note FROM queue_transitions_archive WHERE qitem_id = ?
       ORDER BY transition_id`,
    )
    .all(qitemId, qitemId) as Array<TransitionNoteRow & { state: string }>;
  return sinceLastReopen(rows).filter((row) => row.transition_note?.toLowerCase().startsWith(CUSTODY_VERIFIED_PREFIX));
}

/** Default registry view for the proof-at-write arm: the operator's hosts.yaml, read
 *  lazily once per sweep pass. Registry unavailable → NO host is registered → every
 *  host-qualified target stays verification-required (honest degradation, logged once). */
function defaultIsRegisteredHost(log: (line: string) => void): (hostId: string) => boolean {
  let known: Set<string> | null | undefined;
  return (hostId: string) => {
    if (known === undefined) {
      const loaded = loadHostRegistry();
      if (loaded.ok) {
        known = new Set<string>();
        for (const host of loaded.registry.hosts) {
          known.add(host.id);
          if (host.hostId) known.add(host.hostId);
        }
      } else {
        known = null;
        log(`[stuck-sweep] host registry unavailable — host-qualified custody targets stay verification-required (${loaded.error})`);
      }
    }
    return known !== null && known.has(hostId);
  };
}

/** #3269: the registry view for staged pull rows, read once per pass. An unreadable registry gives no verdict, so a
 *  receiver is never reported missing on a read failure. #4345: the same read also says whether an entry with that id is
 *  still there (without queue_delivery: pull), which the pull-receiver-missing notice needs to name the right command. */
function defaultPullRegistryView(log: (line: string) => void): {
  isPullReceiver: (receiver: string) => boolean | null;
  hasHostEntry: (receiver: string) => boolean | null;
} {
  let loaded: ReturnType<typeof loadHostRegistry> | undefined;
  let logged = false;
  const read = () => {
    loaded ??= loadHostRegistry();
    if (!loaded.ok) {
      if (!logged) log(`[stuck-sweep] host registry unavailable — staged pull rows keep waiting unreported (${loaded.error})`);
      logged = true;
      return null;
    }
    return loaded.registry;
  };
  return {
    isPullReceiver: (receiver: string) => {
      const registry = read();
      return registry === null ? null : resolvePullReceiver(registry, receiver)?.id === receiver;
    },
    hasHostEntry: (receiver: string) => {
      const registry = read();
      return registry === null ? null : allRegistryEntries(registry).some((e) => e.id === receiver);
    },
  };
}

/** The local seat that staged a pull row: its source carries this host's id from the forward stamp. */
function stagedPullSeat(source: string): string {
  const parts = source.split("@");
  const self = getSelfHostId();
  return parts.length === 3 && self !== null && parts[2] === self ? `${parts[0]}@${parts[1]}` : source;
}

/** Staged rows still waiting, grouped by the identity a notice uses: (the local seat, receiver). A seat's stamped and bare
 *  source forms are one group, so one notice holds their whole count. */
function stagedPullNoticeGroups(db: Database.Database): Map<string, { seat: string; receiver: string; count: number; oldestStagedAt: string; newestStagedAt: string }> {
  const groups = new Map<string, { seat: string; receiver: string; count: number; oldestStagedAt: string; newestStagedAt: string }>();
  for (const group of stagedPullGroups(db)) {
    const seat = stagedPullSeat(group.sourceSession);
    const key = `${seat}~>${group.receiver}`;
    const known = groups.get(key);
    if (!known) {
      groups.set(key, { seat, receiver: group.receiver, count: group.count, oldestStagedAt: group.oldestStagedAt, newestStagedAt: group.newestStagedAt });
      continue;
    }
    known.count += group.count;
    if (group.oldestStagedAt < known.oldestStagedAt) known.oldestStagedAt = group.oldestStagedAt;
    if (group.newestStagedAt > known.newestStagedAt) known.newestStagedAt = group.newestStagedAt;
  }
  return groups;
}

/** entryExists: the registry still has an entry with the receiver's id (null when that isn't known). Only the
 *  pull-receiver-missing notice reads it, to give the command that works: `host add` refuses an id that exists. */
function pullNoticeText(kind: "pull-wait" | "pull-receiver-missing", seat: string, receiver: string, count: number, since: string, entryExists: boolean | null = null): { summary: string; body: string } {
  const rows = `${count} staged ${count === 1 ? "row" : "rows"}`;
  return kind === "pull-wait"
    ? {
        summary: `Waiting for pull by ${receiver}: ${rows} from ${seat} since ${since}`,
        body: `STUCK SWEEP FINDING (pull-wait)\nreceiver: ${receiver}\nsource: ${seat}\ncount: ${rows}, oldest staged ${since}\n` +
          `These rows wait here until ${receiver} runs 'rig queue pull' and accepts them. This host can't tell a pull that hasn't ` +
          `run yet from one that runs and refuses these rows: a refusal and its reason show only in ${receiver}'s 'rig queue pull' ` +
          `report. If it should have pulled by now, check that report, that its scheduler runs the pull, and that it can reach this host over SSH.\n` +
          `list: rig queue staged --for ${receiver}`,
      }
    : {
        summary: `No pull receiver ${receiver}: ${rows} from ${seat} that nothing will collect`,
        body: `STUCK SWEEP FINDING (pull-receiver-missing)\nreceiver: ${receiver}\nsource: ${seat}\ncount: ${rows}, oldest staged ${since}\n` +
          `This host's registry no longer has an entry '${receiver}' with queue_delivery: pull, so no receiver will list these rows. ` +
          `If ${receiver} is the home this machine dials, the link doesn't collect them: unless it pulls from this machine over ssh ` +
          `(with the entry restored), nothing does, and pairing with it doesn't send them either. Once this machine is paired with ` +
          `it (rig host dial-home --help says how), send them with rig queue staged --push --for ${receiver}: each goes with its own ` +
          `id, so one whose sender this machine proved isn't made twice, even if a pull already took it; for one without a proven ` +
          `sender, the push's report says to check ${receiver} first. Don't send their work again as new creates: each can still ` +
          `arrive (a pull that listed it can still accept it, and restoring pull delivery lists it again), and a new create would ` +
          `make it twice. Otherwise, ${lowerFirst(pullRestoreAdvice(receiver, entryExists))} or send the work again to another ` +
          `destination.\n` +
          `list: rig queue staged --state all`,
      };
}

const lowerFirst = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1);

/** The command that brings a pull receiver back: `host edit` while its entry exists, `host add` once it was removed. */
function pullRestoreAdvice(receiver: string, entryExists: boolean | null): string {
  const edit = `rig host edit ${receiver} --queue-delivery pull`;
  const add = `rig host add --id ${receiver} --queue-delivery pull`;
  if (entryExists === true) return `The entry still exists without it: set it again (${edit})`;
  if (entryExists === false) return `Restore the entry (${add})`;
  return `Set it again if the entry still exists (${edit}), or restore the entry if it was removed (${add})`;
}

/** Custody verification for a human destination belongs to its closing agent.
 *  Use the closing transition, including archived history; later same-state notes
 *  and delivery receipts do not transfer responsibility. A newer cancellation
 *  without closure metadata still supersedes an older closing actor. */
/** OpenRig's own machinery (the daemon, or a `@system` actor such as this sweep): it creates and closes rows, but it isn't
 *  a seat that can act on a finding. */
function isMachinerySession(session: string): boolean {
  return session === "daemon@kernel" || session.endsWith("@system");
}

function custodyFindingRoute(db: Database.Database, queueRepo: QueueRepository, row: QueueItem): string {
  // Unknown identity cannot establish a new owner. The caller retains this row's
  // established destination if the registry needed for classification is unavailable.
  if (!queueRepo.isHumanDestination(row.destinationSession)) return row.destinationSession;
  const closure = db.prepare(
    `SELECT actor_session FROM (
       SELECT transition_id, state, actor_session, closure_reason,
              LAG(state) OVER (ORDER BY transition_id) AS previous_state
         FROM (
           SELECT transition_id, state, actor_session, closure_reason FROM queue_transitions WHERE qitem_id = ?
           UNION ALL
           SELECT transition_id, state, actor_session, closure_reason FROM queue_transitions_archive WHERE qitem_id = ?
         )
     ) WHERE state IN ('done', 'canceled', 'handed-off')
         AND (state IS NOT previous_state OR closure_reason IS NOT NULL)
       ORDER BY transition_id DESC LIMIT 1`,
  ).get(row.qitemId, row.qitemId) as { actor_session: string } | undefined;
  for (const recorded of [closure?.actor_session, row.sourceSession]) {
    const session = recorded === row.sourceSession ? creatorAddress(db, row) : unattributedSessionAddress(db, recorded ?? null);
    if (!session || isMachinerySession(session)) continue;
    if (!queueRepo.isHumanDestination(session) && queueRepo.acceptsDestination(session)) {
      return session;
    }
  }
  // No admitted agent is attributable: retain the established durable destination
  // rather than inventing a seat or failing the sweep on an unknown actor's rig.
  return row.destinationSession;
}

/** The newest ladder marker owns the window; exhaustion ends it even if an older marker is still fresh. */
function ladderMarkerAt(db: Database.Database, qitemId: string): number | null {
  const notes = db
    .prepare("SELECT ts, transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id DESC")
    .all(qitemId) as Array<{ ts: string | null; transition_note: string | null }>;
  for (const { ts, transition_note: note } of notes) {
    if (!note) continue;
    if (note.startsWith(LADDER_EXHAUSTED_PREFIX)) return null;
    if (note.startsWith(LADDER_ATTEMPT_PREFIX) || note.startsWith(LADDER_RUNG_PREFIX)) return Date.parse(ts ?? "");
  }
  return null;
}

function hasLiveLadder(db: Database.Database, qitemId: string, now: Date | undefined, suppressionMinutes: number): boolean {
  const tsMs = ladderMarkerAt(db, qitemId);
  if (tsMs === null) return false;
  // Freshness bounds suppression (#1419): missing, unparsable or future times fail open for reporting.
  // A dispatcher may write the marker after the pass starts. Judge it at the read; an injected clock stays exact.
  const nowMs = now?.getTime() ?? Date.now();
  return !Number.isNaN(tsMs) && tsMs <= nowMs && nowMs - tsMs <= suppressionMinutes * 60_000;
}


function minutesSince(iso: string | null | undefined, now: Date): number {
  if (!iso) return 0;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return 0;
  return Math.max(0, Math.round((now.getTime() - then) / 60_000));
}

/** Whole minutes, floored as the pickup evidence counts them (queue-pickup.ts). */
function wholeMinutesSince(iso: string, now: Date): number {
  const then = Date.parse(iso);
  return Number.isNaN(then) ? 0 : Math.max(0, Math.floor((now.getTime() - then) / 60_000));
}

function lastTransitionLine(db: Database.Database, qitemId: string): string {
  const row = db
    .prepare(
      `SELECT ts, transition_note FROM queue_transitions
        WHERE qitem_id = ? AND actor_session NOT IN ('watchdog@system', 'wake-ladder@system', 'daemon@kernel', 'daemon@system', 'system:seat-rename')
        ORDER BY transition_id DESC LIMIT 1`,
    )
    .get(qitemId) as { ts: string; transition_note: string | null } | undefined;
  if (row) return `${row.transition_note ?? "(no note)"} at ${row.ts}`;
  const anyRow = db
    .prepare("SELECT ts, transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id DESC LIMIT 1")
    .get(qitemId) as { ts: string; transition_note: string | null } | undefined;
  return anyRow ? `${anyRow.transition_note ?? "(no note)"} at ${anyRow.ts}` : "(no transitions)";
}

interface Candidate {
  kind: StuckFindingKind;
  row: QueueItem;
  route: string;
  ageMinutes: number;
  /** Per-kind evidence watermark. A closed finding suppresses only evidence at
   *  or below this timestamp; newer evidence earns one new finding. */
  evidenceAt: string;
  why: string;
  verificationTargets?: string[];
  /** unconsumed-wait only: the watchdog job whose notice found it (its rule is keyed by the job). */
  jobId?: string;
  /** Set when its own route was the destination and that destination can't hear its finding (routeAroundNoWake). */
  noWake?: boolean;
  /** Set when routeAroundFailedWake sent the finding to the row's creator: a live agent seat only couldn't take a wake. */
  failedWakeToCreator?: boolean;
  /** undelivered-wake only: the wake is OpenRig's own paste standing in the seat's input with its Enter withheld. */
  withheldPaste?: boolean;
}

function isFindingRow(item: QueueItem): boolean {
  return (item.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG);
}

function isRosterNotice(item: QueueItem): boolean {
  return isRosterReadyNotice({ qitem_id: item.qitemId, source_session: item.sourceSession });
}

function isNetworkNotice(item: QueueItem): boolean {
  return isNetworkInstructionsNotice({ qitem_id: item.qitemId, source_session: item.sourceSession });
}

/** #5310: OpenRig's relay to a person's conversation, telling it that work it handed over is stuck at a seat. The
 *  conversation reads it on the person's next turn; the stuck work itself keeps its own findings. */
function isRelayNotice(item: QueueItem): boolean {
  return genuineRelayOf(item, OPENRIG_SENDER) !== null;
}

/** Rows no finding is filed about: the sweep's own findings, which self-exclude by their stamp tag, and OpenRig's own
 *  notices that are information, not work: the roster-ready notice, about the team; a network's standing instructions,
 *  given when a seat joins a network and again when its guidance changes; and a relay to a person's conversation about
 *  work it handed over. Any already-owed wake keeps its recovery path. */
function isSweepExempt(item: QueueItem): boolean {
  return isFindingRow(item) || isRosterNotice(item) || isNetworkNotice(item) || isRelayNotice(item);
}

/** Without OWNER history a receipt has no recipient/episode key. A simple
 * legacy park is still identifiable, but a later state write or an earlier
 * notice/reroute makes that binding unknown. Even a same-state append may be
 * a re-park whose recipient could not be classified during a registry outage. */
function legacyHumanRecipientRetained(deps: StuckSweepDeps, row: QueueItem): boolean {
  const history = deps.queueRepo.transitionLog.listForQitem(row.qitemId);
  const isReceipt = (note: string | null) => note?.startsWith("slack-owner-notification-posted ")
    || note?.startsWith("slack-owner-notification-transport-failed ");
  const isReroute = (note: string | null) => note?.startsWith("fallback-routed:");
  if (row.state !== "blocked") {
    return !history.some((transition) => transition.state === "blocked" || isReroute(transition.transitionNote));
  }
  const firstPark = history.findIndex((transition) => transition.state === "blocked");
  if (firstPark < 0 || history.slice(0, firstPark).some((transition) =>
    isReceipt(transition.transitionNote) || isReroute(transition.transitionNote))) return false;
  // Receipts and asking-agent reroutes preserve blockedOn. Other appends do
  // not record whether it changed, so they cannot prove the original park.
  return history.slice(firstPark + 1).every((transition) => transition.state === "blocked"
    && (isReceipt(transition.transitionNote) || isReroute(transition.transitionNote)));
}

/** Falling out of a reporting query is not proof of delivery or pickup. Read the
 * source's receipts and dispositions before closing an existing finding; an
 * unavailable source or an unconfirmed send supplies no resolution evidence. */
function deliveryResolutionEvidence(
  deps: StuckSweepDeps,
  kind: "undelivered-wake" | "undelivered-human-notice" | "unclaimed-obligation",
  qitemId: string,
  now: Date,
): string | null {
  const row = deps.queueRepo.getById(qitemId, { waiting: false });
  if (!row) return null;
  if (["done", "failed", "denied", "canceled", "handed-off"].includes(row.state)) {
    return `source closed (${row.state})`;
  }
  if (isRosterNotice(row)) return "source is OpenRig's roster-ready notice: information about the team, not work";
  if (isNetworkNotice(row)) return "source is OpenRig's standing instructions for a network: information to read, not work";
  if (isRelayNotice(row)) return "source is OpenRig's relay to a person's conversation: read on their next turn, not work";
  // An agent's claim/park resolves its failed wake or unclaimed work, not the
  // separate notification owed to a person while that agent is waiting on them.
  if (kind !== "undelivered-human-notice") {
    if (deps.queueRepo.isLocalHumanDecisionWithoutGateway(row)) return "local kernel decision remains on the attention feed; no gateway wake is configured";
    if (row.claimedAt) return `source claimed at ${row.claimedAt}`;
    if (row.state === "blocked") return "source parked";
    if (kind === "undelivered-wake") {
      const wake = readWakeOutcome(row.lastNudgeResult);
      if (wake?.fact === "accepted" && wake.renderVerified) return "source wake verified";
      if (wake?.fact === "accepted" && wake.route === "hosted-trigger") return "source wake accepted by its hosted trigger";
    }
  }
  if (deps.queueRepo.humanNotificationPostedThisEpisode(qitemId)) return "current human ask posted";
  if (kind === "undelivered-human-notice") {
    const notification = deps.queueRepo.transitionLog.latestOwnerNotificationForQitem(qitemId);
    // Park and resolution notices have their own current ledger; a row-scoped
    // legacy receipt cannot establish delivery of an unrelated agent wake/ask.
    if (notification && (row.state === "blocked" || notification.ownerNotificationKind === "human-decision-resolved")
      && deps.queueRepo.deliveryOutcomeFor(qitemId)?.outcome === "posted") {
      return "current human notification posted";
    }
    // Pre-OWNER notices have no episode to match. Their existing row-scoped
    // ledger can resolve that human notice, but never an unrelated agent wake.
    if (!notification && deps.queueRepo.deliveryOutcomeFor(qitemId)?.outcome === "posted") {
      const recipient = row.state === "blocked" ? row.blockedOn : row.destinationSession;
      const recipientRetained = legacyHumanRecipientRetained(deps, row);
      try {
        if (recipientRetained && recipient && deps.queueRepo.isHumanDestination(recipient)) return "legacy human notification posted";
      } catch { /* An unreadable registry does not establish the recipient. */ }
    }
  }
  if (row.state === "pending" && deps.queueRepo.humanAskWithoutAlert(qitemId)) return "current human ask placed on Steering without an alert";
  const quiet = quietHoldCustody(deps.db, qitemId, now);
  if (quiet && !quiet.unreadable && (quiet.state === "held" || quiet.state === "released")) {
    return `source held by quiet-release job for window ${quiet.windowId}`;
  }
  if (row.state === "pending" && !quiet && deps.queueRepo.humanAskFeedOnly(qitemId)) {
    return "current human ask is on Steering and in the Feed for a person with no connector binding";
  }
  if (kind === "unclaimed-obligation" && !quiet && deps.queueRepo.isRegisteredHumanUpdate(row) && !deps.queueRepo.deliveryOutcomeFor(qitemId)) {
    return "informational update to a registered human requires no claim";
  }
  // A temporary hold resolves a failed wake, but unclaimed work still needs its existing standing finding.
  if (kind === "undelivered-wake" && row.lastNudgeResult === "retained:typing_guard") {
    return "source wake held by the seat typing guard";
  }
  return null;
}

function latestIso(...values: Array<string | null | undefined>): string {
  let latest: { iso: string; time: number } | undefined;
  for (const iso of values) {
    if (!iso) continue;
    const time = Date.parse(iso);
    if (!Number.isNaN(time) && (!latest || time > latest.time)) latest = { iso, time };
  }
  return latest?.iso ?? new Date(0).toISOString();
}

function evidenceIsNewer(evidenceAt: string, closedAt: string): boolean {
  const evidence = Date.parse(evidenceAt);
  const closed = Date.parse(closedAt);
  return !Number.isNaN(evidence) && !Number.isNaN(closed) && evidence > closed;
}

export function verificationCommand(target: string): string {
  if (target.startsWith("qitem-")) {
    const successorId = target.split("@", 1)[0] ?? target;
    return `OPENRIG_URL=<registered-host> rig queue show ${successorId}`;
  }
  if (target === "(unspecified)") {
    return "OPENRIG_URL=<registered-host> rig queue list";
  }
  return `OPENRIG_URL=<registered-host> rig queue list --destination ${target}`;
}

/** The finding's headline says where custody was not checked, so its owner can act from the list. */
export function custodyHeadline(rowId: string, targets: string[], ageMinutes: number): string {
  const hosts = [...new Set(targets.flatMap((target) =>
    target.startsWith("qitem-") && target.includes("@") ? [target.slice(target.indexOf("@") + 1)] : []))];
  return hosts.length
    ? `Custody not checked on host ${hosts.join(", ")} for ${rowId} (${ageMinutes} min)`
    : `Custody not checked: no successor of ${rowId} in this store (${ageMinutes} min)`;
}

/** #331: what's already known about the seat a finding names, as it stood when the finding was written. These are
 *  observations for the reader to weigh, never a cause: an unread value is unknown, and a context percentage says whether
 *  it's used or remaining and when it was sampled, since a bare figure can't show a full context. Empty when nothing is
 *  read for findings or the destination isn't a seat. */
function seatEvidenceLines(session: string, read: StuckSweepDeps["seatEvidence"], now: Date): string {
  if (!read) return "";
  let evidence: SeatEvidence | null;
  try { evidence = read(session); } catch { evidence = { heldMessages: null, context: null }; }
  if (!evidence) return "";
  const held = evidence.heldMessages === null ? "unknown (couldn't be read)"
    : evidence.heldMessages === 0 ? "none" : `${evidence.heldMessages} (rig seat held-messages ${session})`;
  const c = evidence.context;
  const percent = (value: number) => `${Math.round(value * 10) / 10}%`;
  const parts = c && c.availability === "known"
    ? [c.usedPercentage !== null ? `${percent(c.usedPercentage)} used` : null, c.remainingPercentage !== null ? `${percent(c.remainingPercentage)} remaining` : null]
      .filter((part): part is string => part !== null)
    : [];
  const context = parts.length === 0 || !c ? `unknown${c?.reason ? ` (${c.reason})` : ""}`
    : `${parts.join(", ")}, ${c.sampledAt ? `sampled ${c.sampledAt}` : "sample time unknown"}${c.source ? ` from ${c.source}` : ""}${c.fresh ? "" : ", not fresh"}`;
  return `seat ${session} as known at ${now.toISOString()} (observations, not a diagnosis):\n` +
    `- messages held for it: ${held}\n` +
    `- context: ${context}\n`;
}

/** #331: the two kinds about a claim, whose finding goes to the row's owner first: it holds the work's context and is the
 *  only one that can say whether the work is moving. */
function ownerFirstKind(kind: StuckFindingKind): boolean {
  return kind === "stalled-after-claim" || kind === "overdue-claim";
}

/** Claim findings ask for progress on the task itself; claiming the alert is not progress on that task. */
function claimGuidance(c: { kind: StuckFindingKind; route: string; row: { qitemId: string; destinationSession: string } },
  parent: string | null, boundMinutes: number, hopUsed: boolean): string {
  if (!ownerFirstKind(c.kind)) return "";
  const row = c.row.qitemId;
  const action = `If you're still working on ${row}, one note on that row answers this alert. ` +
    `Otherwise park, hand off or close ${row} itself. Claiming or closing this finding alone does not answer the task.\n` +
    `A note restarts the ${boundMinutes} min answer window; it does not change closure_required_at. ` +
    `This finding closes when the task is no longer stalled or overdue.\n`;
  if (c.route !== c.row.destinationSession) return `${c.row.destinationSession} could not act or left the task unanswered. ` +
    `Help it resume, or take the appropriate action on ${row}.\n` + action;
  return `You hold ${row}, so this comes to you first. ` + action +
    (parent
      ? `If the task stays unanswered for ${boundMinutes} min, this finding moves once to ${parent} (or the existing recovery contact if that seat is missing).\n`
      : hopUsed ? `This task has already used its one escalates_to delivery, so that route is not used again.\n`
        : `No other escalation recipient is available for ${c.row.destinationSession}, so this finding stays with you.\n`);
}

function evidenceBody(db: Database.Database, c: Candidate, personNotice = false, seatEvidence = "", guidance = ""): string {
  if (c.verificationTargets?.length) {
    const checks = c.verificationTargets
      .map((target) => `- ${target}\n  ${verificationCommand(target)}\n` +
        `  rig queue update ${c.row.qitemId} --note "custody-verified: ${target} <how verified>"`)
      .join("\n");
    return (
      `STUCK SWEEP FINDING (successor-verification-required)\n` +
      `row: ${c.row.qitemId}\n` +
      `destination: ${c.row.destinationSession} (source ${c.row.sourceSession}, state ${c.row.state})\n` +
      `age: ${c.ageMinutes} min\n` +
      `last transition: ${lastTransitionLine(db, c.row.qitemId)}\n` +
      `why: ${c.why}\n` +
      `verification targets (indeterminate until checked on the registered host), each with its check and its note:\n${checks}\n` +
      `After a registered-host read confirms a target, record its note on the closed row so the sweep stops asking. ` +
      `The note starts with "custody-verified:"; its first word that names one of these targets exactly is what it verifies. ` +
      `Name several in one comma-list word (a,b), or write one note each.\n` +
      `Do not rewrite historical custody from this local observation; the note is the separate record of the verification.\n` +
      `This is a diagnostic about ${c.row.qitemId}, not a second assignment: the checks and notes above settle it, and closing this finding alone doesn't.`
    );
  }
  return (
    `STUCK SWEEP FINDING (${c.kind})\n` +
    `row: ${c.row.qitemId}\n` +
    `destination: ${c.row.destinationSession} (source ${c.row.sourceSession}, state ${c.row.state})\n` +
    `age: ${c.ageMinutes} min\n` +
    `last transition: ${lastTransitionLine(db, c.row.qitemId)}\n` +
    `why: ${c.why}\n` +
    seatEvidence +
    guidance +
    (personNotice
      ? `This is a notice from OpenRig, not a task for you: ${c.row.qitemId} is waiting for ${c.row.destinationSession}, which couldn't ` +
        `be woken (why, above). It reaches ${c.row.destinationSession} only when a wake lands there, and the sweep closes this notice ` +
        `itself once ${c.row.qitemId} is no longer stuck.`
      : `This is a diagnostic about ${c.row.qitemId}, not a second assignment. Read ${c.row.qitemId} and act on it: pick it up, resume, route or park it, as fits; ` +
        `the sweep closes this finding itself once ${c.row.qitemId} is no longer stuck. Closing this finding alone doesn't complete ${c.row.qitemId}.`)
  );
}

/** One row a seat's standing notice stands for: its id, when it became actionable, who sent it, and its subject. */
interface BacklogRow { qitemId: string; since: string; from: string; creator: string | null; summary?: string | null }

/** The last line of a standing notice's body: every row it stands for, so the sweep knows what it covered. */
const BACKLOG_ROWS_PREFIX = "Every row this notice stands for: ";

/** A standing notice's row lines: oldest first, the first ones by id, the rest counted. */
function backlogListing(rows: BacklogRow[]): { sorted: BacklogRow[]; listed: string[]; count: string } {
  const sorted = [...rows].sort((a, b) => a.since.localeCompare(b.since) || a.qitemId.localeCompare(b.qitemId));
  const listed = sorted.slice(0, UNCLAIMED_BACKLOG_LISTED_ROWS).map((r) => {
    const about = r.summary ? `: ${r.summary.replace(/\s+/g, " ").trim().slice(0, 120)}` : "";
    return `- ${r.qitemId}, unclaimed since ${r.since}, from ${r.from}${about}`;
  });
  if (sorted.length > listed.length) listed.push(`- and ${sorted.length - listed.length} more`);
  return { sorted, listed, count: `${rows.length} ${rows.length === 1 ? "row" : "rows"}` };
}

/** A seat's standing unclaimed-backlog notice: its rows by id, how to list them, and how to send their findings to a seat
 *  that watches this one. Built only from the rows' fixed facts, so a pass rewrites it only when the rows change. */
function unclaimedBacklogText(seat: string, rows: BacklogRow[], thresholdMinutes: number,
  node: { rig: string; logicalId: string } | null): { summary: string; body: string } {
  const { sorted, listed, count } = backlogListing(rows);
  const edge = node ? `rig edge add ${node.rig} ${node.logicalId} <watching seat> --kind escalates_to` : "an escalates_to edge from this seat";
  return {
    summary: backlogTitle(`${seat}'s work`, rows.length),
    body:
      `STUCK SWEEP FINDING (unclaimed-backlog)\n` +
      `seat: ${seat}\n` +
      `unclaimed: ${count} (the threshold is ${thresholdMinutes} min)\n` +
      `${listed.join("\n")}\n` +
      `why: nobody has claimed these rows, and this seat has no delegation parent and no escalates_to route, so this one ` +
      `notice stands for them instead of a finding per row. It follows the rows as they come and go.\n` +
      `List them: rig queue list --destination ${seat} --state pending\n` +
      `To send these findings to a seat that watches this one, one finding per row: ${edge}\n` +
      `The sweep closes this notice itself once every row it stands for is claimed, parked or closed.\n` +
      `${BACKLOG_ROWS_PREFIX}${JSON.stringify(sorted.map((r) => r.qitemId))}`,
  };
}

/** #2988: the standing notice a delegation parent gets for one child seat's unclaimed rows. It tells the parent about the
 *  child's backlog; it claims, moves and completes none of it. Built from the rows' fixed facts, as the seat's own notice
 *  is, so a pass rewrites it only when the rows change. */
function parentBacklogText(child: string, parent: string, rows: BacklogRow[], thresholdMinutes: number, routedHere: boolean): { summary: string; body: string } {
  const { sorted, listed, count } = backlogListing(rows);
  return {
    summary: backlogTitle(`${child}'s work, for its delegation parent ${parent}`, rows.length),
    body:
      `STUCK SWEEP FINDING (unclaimed-backlog)\n` +
      `parent: ${parent}\n` +
      `child seat: ${child}\n` +
      `unclaimed: ${count} (the threshold is ${thresholdMinutes} min)\n` +
      `${listed.join("\n")}\n` +
      `why: this is the backlog of ${child}, a seat ${parent} delegates to. Nobody has claimed these rows there, so ` +
      `one notice tracks them instead of a finding per row. Its recipient checks the backlog on behalf of ${parent}. It follows the rows as they come and ` +
      `go, and is rewritten in place without a new wake. This notice doesn't claim, move or complete any of them: they ` +
      `stay with ${child} until someone claims, reroutes or closes them.\n` +
      (routedHere ? "" : `note: ${child}'s rows no longer go to ${parent}. This notice keeps standing for them until the sweep ` +
        `finds them stuck again and they go where ${child}'s rows go now.\n`) +
      `List them: rig queue list --destination ${child} --state pending\n` +
      `The sweep closes this notice itself once every row it stands for is claimed, parked or closed, or no longer goes ` +
      `to ${parent}.\n` +
      `${BACKLOG_ROWS_PREFIX}${JSON.stringify(sorted.map((r) => r.qitemId))}`,
  };
}

/** A polling hosted member's standing notice: whether it's checking in (its own inbox reads), the rows it hasn't claimed,
 *  and what to do. Its work's age runs from each row's own time, which a check-in never resets. Built from the rows' fixed
 *  facts and the member's check-in state, never a current check-in's exact time, so a pass rewrites it only when the rows
 *  or that state change. */
function polledBacklogText(member: string, rows: BacklogRow[], thresholdMinutes: number, checkIn: MemberCheckIn,
  now: Date): { summary: string; body: string } {
  const { sorted, listed, count } = backlogListing(rows);
  // The member's shared check-in status, in the same words `rig roster` uses (`describeCheckIn`). Only the words follow
  // it; when this notice is filed doesn't. Where that line would carry the time of a check-in that keeps moving (checking
  // in, on request, unknown), the notice says instead whether the member read its inbox within the threshold, so a
  // check-in rewrites the notice only when it changes that, never its time alone. An overdue or never-seen member's line
  // is fixed until it checks in, so it keeps its evidence.
  const at = checkIn.lastCheckInAt;
  const lately = at !== null && now.getTime() - Date.parse(at) <= thresholdMinutes * 60_000;
  const recency = at === null ? "" : lately ? `; it read its own inbox within the last ${thresholdMinutes} min` : `; no check-in since ${at}`;
  const recent = checkIn.status === "checking-in" || ((checkIn.status === "on-request" || checkIn.status === "unknown") && lately);
  const checkIns = ((): string => {
    switch (checkIn.status) {
      case "checking-in": return `checking in: its last check-in is within twice its expected ${checkIn.expectedMinutes} min`;
      case "on-request": return `on request: it checks its queue when a person asks it${recency}`;
      case "unknown": return `unknown (${checkIn.reason ?? "its check-in status couldn't be read"})${recency}`;
      case "check-in-overdue":
      case "no-check-in-yet":
      case "disconnected":
        return describeCheckIn(checkIn);
    }
  })();
  const why = recent
    ? "it's reading its own inbox, but this work is still unclaimed. Check whether it can do this work, or route it to another seat"
    : checkIn.status === "check-in-overdue"
      ? "nobody has claimed these rows, and it hasn't checked in as often as its setup expects. Ask its owner to check its schedule or a pending approval, or route the work to another seat"
      : checkIn.status === "unknown" && at === null
        ? "nobody has claimed these rows, and whether it's reading its queue isn't known. Ask its owner, or route the work to another seat"
        : "nobody has claimed these rows, and no read of its own inbox has been observed in that time. Ask its owner to check it's running, or route the work to another seat";
  return {
    summary: backlogTitle(`${member}'s work`, rows.length),
    body:
      `STUCK SWEEP FINDING (unclaimed-backlog)\n` +
      `member: ${member} (a hosted member with no wake trigger: it picks up work when it reads its own queue)\n` +
      `check-ins: ${checkIns}\n` +
      `unclaimed: ${count} (the threshold is ${thresholdMinutes} min)\n` +
      `${listed.join("\n")}\n` +
      `why: ${why}. This one notice stands for these rows instead of a finding per row, and follows them as they come and go.\n` +
      `List them: rig queue list --destination ${member} --state pending\n` +
      `The sweep closes this notice itself once every row it stands for is claimed, parked or closed.\n` +
      `${BACKLOG_ROWS_PREFIX}${JSON.stringify(sorted.map((r) => r.qitemId))}`,
  };
}

/** The standing notice for a person's own conversation at the address OpenRig issued it (#3964). OpenRig doesn't see the
 *  conversation's reads, so it says only what OpenRig knows: nobody has claimed these rows. Built from the rows' fixed facts. */
/** `attached`: a seat joined with `rig attach` as an external CLI, which reads its queue from the outside program it runs in.
 *  `named`: a conversation under the name its person gave it, which named itself as its work's return route. */
function conversationBacklogText(address: string, rows: BacklogRow[], thresholdMinutes: number, kind: "conversation" | "attached" | "named",
  checkIn: InboxCheckIn, now: Date): { summary: string; body: string } {
  const { sorted, listed, count } = backlogListing(rows);
  const attached = kind === "attached";
  // Its reads of its own queue (a wait, or a list of its inbox). As the polled notice does, it says whether one fell within
  // the threshold rather than its time, so a read rewrites the notice only when it changes that. It isn't labelled
  // "listening", which a create's receipt uses for a read within the last 2 minutes. Reading its queue is not reading these
  // rows: only a claim shows it picked one up.
  const queueReads = checkIn.state === "unknown" ? "unknown (the record of its queue reads is unavailable)"
    : checkIn.state === "never" ? "no read of its own queue is recorded here"
      : now.getTime() - Date.parse(checkIn.at) <= thresholdMinutes * 60_000
        ? `it read its own queue within the last ${thresholdMinutes} min` : `no read of its own queue since ${checkIn.at}`;
  return {
    summary: backlogTitle(`${address}'s work`, rows.length),
    body:
      `STUCK SWEEP FINDING (unclaimed-backlog)\n` +
      (attached
        ? `seat: ${address} (a seat attached from an outside program with rig attach: no wake is sent to it, and it picks up ` +
          `work when that program reads its own queue)\n`
        : kind === "named"
        ? `conversation: ${address} (a conversation that named itself as its work's return route, not a seat: no wake is sent ` +
          `to it, and it picks up work when it reads its own queue)\n`
        : `conversation: ${address} (an address OpenRig issued to a person's own conversation, not a seat: no wake is sent to it, ` +
          `and it picks up work when it reads its own queue)\n`) +
      `queue reads: ${queueReads}\n` +
      `unclaimed: ${count} (the threshold is ${thresholdMinutes} min)\n` +
      `${listed.join("\n")}\n` +
      `why: nobody has claimed these rows, and OpenRig can't tell whether ${attached ? "that program" : "the conversation"} has read them: only a claim shows ` +
      `it picked one up. ${attached ? "Ask whoever runs that program to check it" : "Ask its person to check that conversation"}, or route the work to another seat. This one notice ` +
      `stands for these rows instead of a finding per row, and follows them as they come and go.\n` +
      `List them: rig queue list --destination ${address} --state pending\n` +
      `The sweep closes this notice itself once every row it stands for is claimed, parked or closed.\n` +
      `${BACKLOG_ROWS_PREFIX}${JSON.stringify(sorted.map((r) => r.qitemId))}`,
  };
}

/** The rows a standing notice's body says it stands for, or null when the line is missing or unreadable: unknown, which is
 *  never read as "none". */
function backlogRowsOf(body: string): Set<string> | null {
  const line = body.split("\n").reverse().find((l) => l.startsWith(BACKLOG_ROWS_PREFIX));
  if (!line) return null;
  try {
    const ids = JSON.parse(line.slice(BACKLOG_ROWS_PREFIX.length)) as unknown;
    return Array.isArray(ids) ? new Set(ids.filter((id): id is string => typeof id === "string")) : null;
  } catch {
    return null;
  }
}

/** What a pass hands the status: the findings it created (the routed total grows only by these), and the finding
 *  rows still open after it. Open is read from the queue, not from the pass's actions: a finding kept open without an
 *  action (a live ladder suppresses its reporting, a grace holds it) is still open. */
function findingCounts(db: Database.Database, findings: StuckSweepFindingAction[]): { created: number; open: number } {
  const open = db.prepare(`SELECT COUNT(*) AS n FROM queue_items WHERE state IN ('pending', 'in-progress', 'blocked')
    AND tags LIKE ?`).get(`%"${STUCK_SWEEP_FINDING_TAG}"%`) as { n: number };
  return { created: findings.filter((f) => f.action === "created").length, open: open.n };
}

/**
 * One sweep pass. Instance-wide (no rig scope — the loop is the net for every rig the
 * daemon carries). Never throws: a sweep that cannot run reports outcome=failed loudly
 * on the status surface and the log, because a silent skip is exactly the class this
 * slice exists to kill.
 */
/** Rows a sweep pass handles between two yields of the event loop. A pass over a large queue used to hold the loop
 *  for its whole length (seconds on a queue of tens of thousands of rows, with healthz and every request waiting);
 *  every this many rows it now lets timers and requests run. */
export const STUCK_SWEEP_YIELD_EVERY_ROWS = 50;
/** ...or after this many milliseconds of work since the last yield, whichever comes first: a stretch of slow rows (or
 *  of awaited writes that resolve by microtasks alone) holds the loop no longer than this. The clock restarts after the
 *  yield, so the time others run during it does not count against the next stretch. */
export const STUCK_SWEEP_YIELD_AFTER_MS = 50;

/** The daemon's reading of a seat's queue-only level: an unknown seat or an unreadable guard is not queue-only. */
function defaultIsQueueOnlySeat(db: Database.Database): (session: string) => boolean {
  let guard: SeatDeliveryGuard | null = null;
  return (session) => {
    try {
      guard ??= new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
      const target = guard.maybeTarget(session);
      return !!target && guard.queueOnly(target.nodeId);
    } catch { return false; }
  };
}

export async function runStuckSweep(deps: StuckSweepDeps): Promise<StuckSweepResult> {
  const run = async (): Promise<StuckSweepResult> => {
  const log = deps.log ?? ((line: string) => console.error(line));
  const status = deps.status;
  const rawMaxRowsPerPass = deps.maxRowsPerPass ?? resolveStuckSweepMaxRowsPerPass();
  const maxRowsPerPass = Number.isInteger(rawMaxRowsPerPass) && rawMaxRowsPerPass >= 0
    ? rawMaxRowsPerPass
    : DEFAULT_STUCK_SWEEP_MAX_ROWS_PER_PASS;
  try {
    const now = deps.now ?? new Date();
    // One recovery index and one linked-successor read per stretch of the pass, instead of one json_each scan per
    // candidate and per custody row. Each is a snapshot that is only valid while no other code runs, so both are
    // dropped (and rebuilt on the next lookup) after every yield and every awaited write.
    const recoveries = createRecoveryLookup(deps.db);
    const isQueueOnlySeat = deps.isQueueOnlySeat ?? defaultIsQueueOnlySeat(deps.db);
    let successors: ReturnType<typeof createLinkedSuccessorLookup> | null = null;
    // Every yield and every awaited write lets other code run: indexes read before it are dropped, and `othersRan`
    // tells a list read before it that its rows need a fresh read.
    let othersRan = 0;
    /** Each seat's agent-seat reading (agentSeatNode, below), dropped with the indexes: another writer can declare a
     *  seat's delegation parent while the pass yields or awaits a write. */
    const agentSeats = new Map<string, { logicalId: string; rig: string } | null>();
    /** #2988: each seat's one declared delegation parent (parentNow, below), dropped with agentSeats. */
    const parentsNow = new Map<string, string | null>();
    /** Whether a destination polls for its work (pollsForWork, below), dropped on every yield or awaited write. */
    const pollingMembers = new Map<string, boolean>();
    /** Configured operator recovery seats (routeAroundMissing, below), dropped on every yield or awaited write. */
    let recoverySeats: Array<string | null> | undefined;
    const othersMayHaveRun = (): void => {
      othersRan++;
      recoveries.invalidate();
      successors?.invalidate();
      agentSeats.clear();
      parentsNow.clear();
      pollingMembers.clear();
      recoverySeats = undefined;
    };
    // A successor index whose build took at least half of a stretch that yielded by elapsed time is not rebuilt for
    // the rest of the pass: the yield drops it, the next stretch would pay the build again and end the same way after a
    // few rows, so the rows would pay about one build each instead of one per STUCK_SWEEP_YIELD_EVERY_ROWS. Those rows
    // ask their own narrow query (hasLinkedSuccessor), which costs less than a rebuilt index.
    let successorsPerRow = false;
    // A synchronous read with both indexes lent to what it calls deep inside (a getById's waiting view and handoff
    // advisory ask the same questions per row). Never spans an await: the lend ends when fn returns.
    const indexed = <T>(fn: () => T): T => recoveries.run(() => (successors && !successorsPerRow ? successors.run(fn) : fn()));
    // `if (dueToYield()) await yieldLoop();` and never a bare await per row: even an await that does not yield lets
    // queued microtasks (other requests' continuations) run and write between two rows the snapshot still covers.
    let rowsSinceYield = 0;
    let lastYieldAt = performance.now();
    const dueToYield = (): boolean =>
      ++rowsSinceYield >= STUCK_SWEEP_YIELD_EVERY_ROWS || performance.now() - lastYieldAt >= STUCK_SWEEP_YIELD_AFTER_MS;
    const yieldLoop = async (): Promise<void> => {
      const stretchMs = performance.now() - lastYieldAt;
      successorsPerRow ||= successors !== null && stretchMs >= STUCK_SWEEP_YIELD_AFTER_MS && 2 * successors.builtMs() >= stretchMs;
      rowsSinceYield = 0;
      await new Promise<void>((resolve) => setImmediate(resolve));
      lastYieldAt = performance.now();
      othersMayHaveRun();
    };
    // Retire informational reminders before collecting backlog, using their recorded source ids.
    const parkedNotices = deps.db.prepare(
      "SELECT qitem_id FROM queue_items WHERE qitem_id GLOB 'qitem-parked-unclaimed-*' AND state IN ('pending', 'in-progress', 'blocked')",
    ).all() as Array<{ qitem_id: string }>;
    for (const notice of parkedNotices) {
      if (dueToYield()) await yieldLoop();
      try { retireUnclaimedReminder(deps.queueRepo, notice.qitem_id); }
      catch (error) { deps.log?.(`Parked-owner reminder ${notice.qitem_id} kept: source reconciliation failed: ${String(error)}`); }
    }
    // #5310: and OpenRig's relays to a person's conversation whose work has ended, by the escalation each one records. The
    // note on a held relay is a same-state daemon note: bookkeeping, not the holder's response, so its park and wake stand.
    const openRelays = deps.db.prepare(`SELECT qitem_id FROM queue_items WHERE state IN ('pending', 'in-progress', 'blocked')
      AND json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)`).all(RELAY_TAG) as Array<{ qitem_id: string }>;
    for (const relay of openRelays) {
      if (dueToYield()) await yieldLoop();
      try {
        retireEndedRelay(deps.queueRepo, relay.qitem_id, "daemon@system",
          (workId, target) => custodyVerifiedTargets(deps.db, workId, [target], { sinceLastReopen: true }).has(target));
      }
      catch (error) { deps.log?.(`Relay ${relay.qitem_id} kept: its work couldn't be reconciled: ${String(error)}`); }
    }
    const suppressionMinutes = deps.ladderSuppressionMinutes ?? resolveLadderSuppressionMinutes();
    /** The dedup tags of the candidates the LADDER suppressed in this pass, and only those:
     *  a row the ladder alone would have stopped. A finding for such a row stays open,
     *  because the marker only ever stopped the re-report — it never resolved anything.
     *  Other delivery/pickup findings still need source evidence before closure. */
    const suppressedTags = new Set<string>();
    const ageMinutes = deps.unclaimedAgeMinutes ?? resolveStuckSweepUnclaimedAgeMinutes();
    const routeNotes = new Map<string, string>();
    const routed = new Set<string>();
    /** #2988: the row's route was its seat's one declared delegation parent (resolveEscalationOwner outcome "parent"). */
    const delegationParent = new Map<string, string>();
    const resolveOrch = (session: string, row: QueueItem, record = true): string | null => {
      if (hasConsumedEscalationHop(deps.db, row.qitemId)) {
        if (record) routeNotes.set(row.qitemId, "escalates_to one-hop delivery already used; existing fallback retained");
        return null;
      }
      if (deps.resolveOrchestrator) return deps.resolveOrchestrator(session);
      const route = resolveEscalationOwner(deps.db, session, target => deps.queueRepo.acceptsDestination(target));
      if (!record) return route.owner;
      if (route.outcome !== "none" && route.outcome !== "parent") routeNotes.set(row.qitemId, route.reason);
      if (route.outcome === "routed") routed.add(row.qitemId);
      if (route.outcome === "parent" && route.owner) delegationParent.set(row.qitemId, route.owner);
      else delegationParent.delete(row.qitemId);
      return route.owner;
    };
    const guidanceFor = (c: Candidate): string => {
      if (!ownerFirstKind(c.kind)) return "";
      if (c.route !== c.row.destinationSession) return claimGuidance(c, null, suppressionMinutes, false);
      const parent = resolveOrch(c.row.destinationSession, c.row, false);
      return claimGuidance(c, parent === c.row.destinationSession ? null : parent, suppressionMinutes,
        hasConsumedEscalationHop(deps.db, c.row.qitemId));
    };
    const isRegisteredHost = deps.isRegisteredHost ?? defaultIsRegisteredHost(log);
    const candidates: Candidate[] = [];
    const deliveryHeld = (row: QueueItem): boolean => deps.queueRepo.deliveryDrains.holds(row.destinationSession);
    const nowIso = now.toISOString();
    // SQLite's LIKE ignores ASCII case; the per-row rules below match the queries they stand in for.
    const startsWithCI = (value: string | null | undefined, prefix: string): boolean => (value ?? "").toLowerCase().startsWith(prefix);

    // Each kind's rule for ONE row, applied to the row as it is now. The loops below enumerate the rows; the same
    // rules run again on a fresh read right before a finding is created (stillStuck), because a pass that yields
    // cannot trust what it read before the yield: a claim, a delivered wake, a moved deadline, a note or a new
    // successor may have landed since.

    // Half 1 — claimed-never-closed. The claimant holds the obligation; the finding
    // routes to them.
    const overdueCandidate = (row: QueueItem): Candidate | null => {
      if (isSweepExempt(row) || deps.queueRepo.claimedWorkWaitsOnPerson(row)) return null;
      return {
        kind: "overdue-claim",
        row,
        route: row.destinationSession,
        ageMinutes: minutesSince(row.closureRequiredAt ?? row.claimedAt, now),
        evidenceAt: latestIso(lastMeaningfulTransition(deps.db, row.qitemId)?.at, row.closureRequiredAt, row.claimedAt),
        why: "claimed and past closure_required_at with no closure",
      };
    };

    // S04 seam — a claimed row with no later motion past the pickup threshold. The
    // pickup module remains the ONE derivation rule; this only enumerates and routes.
    const stalledCandidate = (qitemId: string): Candidate | null => {
      const row = indexed(() => deps.queueRepo.getById(qitemId, { waiting: false }));
      if (!row || isSweepExempt(row)) return null;
      if ((row.state !== "pending" && row.state !== "in-progress") || !row.claimedAt) return null;
      if (deps.queueRepo.claimedWorkWaitsOnPerson(row)) return null;
      const stalled = stalledPickupFinding(row);
      if (!stalled) return null;
      // Keep this null arm for the 0.5.7 mechanized-pull turn-end hook that knows the in-flight row;
      // it is the first honest row-scoped writer, and wiring reopens only in that slice.
      const evidenceAt = latestIso(lastMeaningfulTransition(deps.db, row.qitemId)?.at, row.lastHeartbeat, row.claimedAt);
      // #331: the claimant first (S04's contract). An owner waiting on a person can't act on a finding, so its parent
      // route takes it at once; a missing owner's goes the same way (routeAroundMissing).
      return {
        kind: stalled.kind,
        row,
        route: row.pickup?.state === "needs-input" ? resolveOrch(stalled.target, row) ?? stalled.target : stalled.target,
        // The stall's own age: from the anchor the pickup decision uses, floored as its "why" counts, so a claim
        // parked and resumed doesn't count its parked time and the headline matches the why to the minute.
        ageMinutes: wholeMinutesSince(evidenceAt, now),
        evidenceAt,
        why: stalled.evidence,
      };
    };

    // The timer delivered one transition-specific notice (or recorded a failed
    // attempt). This existing sweep owns its bounded recovery, not another full
    // packet or a parked-owner replay. A real owner response ends the occurrence.
    const waitCandidate = (jobId: string): Candidate | null => {
      const job = deps.db.prepare("SELECT spec_yaml FROM watchdog_jobs WHERE job_id = ? AND state = 'active' AND policy = 'periodic-reminder'")
        .get(jobId) as { spec_yaml: string } | undefined;
      const notice = job ? queueWaitNotice(job.spec_yaml) : null;
      if (!notice || now.getTime() - Date.parse(notice.at) <= resolvePickupThresholdMinutes() * 60_000) return null;
      const binding = deps.db.prepare("SELECT qitem_id FROM queue_transition_wakes WHERE wake_ref = ? AND phase = 'armed' ORDER BY transition_id DESC LIMIT 1").get(jobId) as { qitem_id: string } | undefined;
      const row = binding ? indexed(() => deps.queueRepo.getById(binding.qitem_id, { waiting: false })) : null;
      if (!row || row.state !== "blocked" || deps.queueRepo.getParkWakeStatus(row.qitemId)?.ref !== jobId) return null;
      const response = lastMeaningfulTransition(deps.db, row.qitemId);
      if (response && Date.parse(response.at) > Date.parse(notice.at)) return null;
      // A queue-only seat's wait notice (#3076) was noted on the row or became a queue row, with no nudge: held and
      // readable at the seat, for a person or its next turn, not stuck. A finding would be a poller compensating.
      if (isQueueOnlyDeliveryCode(notice.deliveryStatus)) return null;
      const ownerActivity = deps.queueRepo.ownerActivity(row.destinationSession);
      if (ownerActivity?.activity === "working" && !ownerActivity.needsInput.count && notice.deliveryStatus === "ok") return null;
      const route = resolveOrch(row.destinationSession, row) ?? creatorAddress(deps.db, row) ?? row.destinationSession;
      return { kind: "unconsumed-wait", row, route,
        ageMinutes: minutesSince(notice.at, now), evidenceAt: notice.at, jobId,
        why: `wait notice delivery=${notice.deliveryStatus}; no later owner response; activity=${ownerActivity?.activity ?? "unknown"}; inspect exact blocker ${row.blockedOn}` };
    };

    // The parked policy stops repeating a positively no-input failure. Unhealthy blocked rows
    // have no retry ladder: the same sweep/recovery route owns their actionable disposition.
    const parkedCandidate = (qitemId: string): Candidate | null => {
      const row = indexed(() => deps.queueRepo.getById(qitemId, { waiting: false }));
      if (!row || isSweepExempt(row)) return null;
      if (row.state !== "blocked" || !startsWithCI(row.lastNudgeResult, "failed:")) return null;
      const wake = deps.queueRepo.getParkWakeStatus(qitemId);
      if ((wake?.live === true && (!wake.unconsumed || wake.recoveryOwner === "queue-stuck-sweep"))
        || deps.queueRepo.parkWakeServedByOwnReminder(qitemId)) return null;
      const transitions = deps.queueRepo.listTransitions(qitemId);
      const failure = currentParkedOwnerNoInputFailure(transitions);
      if (!failure) return null;
      // A queue-only agent seat (#3076) holds OpenRig's reminders on purpose, as the parked policy skips it: an earlier
      // refusal there is no input to fix, from the switch on, before that policy runs again.
      if (isQueueOnlySeat(row.destinationSession) && !isBoundTerminalSeat(deps.db, row.destinationSession)) return null;
      // Another seat's incidental note is not the owner's response. This kind follows
      // the parked policy's owner-or-state-change rule, leaving other sweep kinds alone.
      if (transitions.some((t, i) => t.transitionId > (failure.transitionId ?? Number.POSITIVE_INFINITY)
        && (t.actorSession === row.destinationSession || t.state !== transitions[i - 1]?.state))) return null;
      const route = resolveOrch(row.destinationSession, row) ?? creatorAddress(deps.db, row) ?? row.destinationSession;
      return { kind: "parked-owner-no-input", row, route,
        ageMinutes: minutesSince(failure.ts, now), evidenceAt: failure.ts,
        why: `Automated parked-owner reminder refused before input (${failure.code}); repeated input stopped. Inspect the retained quota/guard or route terminal work to an agent. Original blocker remains ${row.blockedOn}` };
    };

    // #4712: a blocked row that waits on a loop of rows blocked on each other, without being in it. No row in the loop
    // releases another, so this row never resumes. The evidence is the latest change on this row or on any row of its
    // whole dependency path (from its blocker, through the rows leading into the loop, round the loop), so a loop that
    // clears and forms again downstream of an unchanged row, or through an intermediate row re-parked back into it, is
    // newer evidence. A row whose own timer or watchdog is still live has a backstop that wakes its owner: not reported.
    // Same age floor as an unconsumed wait, so a loop that one of its owners breaks at once is not reported; the floor
    // gates only a first report: an open finding stays while the loop does (a note on a row doesn't lift it).
    const loopCandidate = (qitemId: string, initialReport = true): Candidate | null => {
      const row = indexed(() => deps.queueRepo.getById(qitemId, { waiting: false }));
      if (!row || isSweepExempt(row) || row.state !== "blocked") return null;
      const wake = deps.queueRepo.getParkWakeStatus(qitemId);
      const loop = wake?.blockerLoop;
      // A loop check that couldn't be read is no evidence either way: it never makes a first report, and it never resolves
      // an open finding (the loop may still be there), so the recheck of an open one keeps it.
      const unknownLoop = !loop && wake?.blockerLoopUnavailable === true;
      if (!wake || wake.live || (!loop && !(unknownLoop && !initialReport)) || loop?.includes(row.qitemId)) return null;
      // An active repeating reminder of its own that last reached the owner still wakes it, as parked diagnosis counts
      // it; a spent one-shot timer doesn't, so that row stays reportable.
      if (deps.queueRepo.parkWakeServedByOwnReminder(qitemId)) return null;
      const route = resolveOrch(row.destinationSession, row) ?? creatorAddress(deps.db, row) ?? row.destinationSession;
      if (!loop) {
        const evidenceAt = latestIso(lastMeaningfulTransition(deps.db, row.qitemId)?.at, row.tsUpdated);
        return { kind: "blocker-loop", row, route,
          ageMinutes: wholeMinutesSince(evidenceAt, now), evidenceAt,
          why: `blocked on ${row.blockedOn}; the blocker-loop check couldn't be read, so the finding stays open until it can.` };
      }
      // A one-shot timer that has since fired took away this row's backstop: its fire is evidence too, so a finding
      // closed while that timer was live is renewed once it has fired.
      const spentTimerAt = wake.kind === "timer" && wake.phase === "fired" && !wake.recoveryOwner
        ? (deps.db.prepare(
          `SELECT t.ts FROM queue_transition_wakes w JOIN queue_transitions t ON t.transition_id = w.transition_id
            WHERE w.qitem_id = ? AND w.phase = 'fired' AND w.wake_ref = ? AND w.transition_id > ?
            ORDER BY w.transition_id DESC LIMIT 1`,
        ).get(qitemId, wake.ref, wake.armedTransitionId ?? 0) as { ts: string } | undefined)?.ts
        : undefined;
      const evidenceAt = latestIso(lastMeaningfulTransition(deps.db, row.qitemId)?.at, row.tsUpdated, spentTimerAt,
        ...(wake.blockerPath ?? loop).map((id) => lastMeaningfulTransition(deps.db, id)?.at));
      if (initialReport && now.getTime() - Date.parse(evidenceAt) <= resolvePickupThresholdMinutes() * 60_000) return null;
      return { kind: "blocker-loop", row, route,
        ageMinutes: wholeMinutesSince(evidenceAt, now), evidenceAt,
        why: `blocked on ${row.blockedOn}, which leads into a blocker loop (${loop.join(" -> ")}): no row in the loop releases ` +
          `the next, so ${row.qitemId} never resumes. Close or re-park one row in the loop, or re-park ${row.qitemId} on other work.` };
    };

    // Half 2 — sender-believed-delivered-never-woken. Nobody holds it (the wake failed),
    // so it routes to the destination's orchestrator when one is derivable. Rows with a
    // live S01 ladder are S01's territory; an exhausted ladder is the handback and lands
    // here exactly once (the dedup tag keeps it to one finding).
    // A wake recorded unroutable because the seat's pane wasn't bound yet (#2151). Once its binding exists, deliver the
    // row's own wake intent instead of reporting it: the intent is claimed and settled, so a startup drain doesn't send it
    // again, and one already in flight or settled isn't sent twice. The next tick reads the new result, so a failed send
    // is reported then. A row with a live retry ladder is left to the ladder.
    // The rule is shared with the reachable-seat retry; a live retry ladder is this sweep's own check.
    const wakeToRetry = (row: QueueItem): boolean => deps.queueRepo.unroutableWakeRetryable(row, now)
      && !hasLiveLadder(deps.db, row.qitemId, deps.now, suppressionMinutes);
    const isHumanNotice = (row: QueueItem): boolean => row.deliveryOutcome === "never-posted" || row.deliveryOutcome === "transport-failed";
    // A hosted member with no wake trigger picks up its work by reading the queue: nothing can push work to it, by design.
    // So does a person's own conversation at the address OpenRig issued it (#3964), through the openrig plugin's hooks or
    // its own check, and a seat joined with `rig attach` as an external CLI, through the outside program it runs in. So does
    // a conversation under the name its person gave it (`rig mcp serve --front-door` with
    // OPENRIG_SESSION_NAME), which handed its work over naming itself as the return route; a stopped seat that once did so
    // is still a stopped seat. Their rows' unroutable wakes aren't failed deliveries, so they get no finding each; work left
    // unclaimed past the unclaimed age is listed in one standing notice per address instead. Refreshed after every yield or
    // awaited write.
    function pollsForWork(session: string): boolean {
      let polls = pollingMembers.get(session);
      if (polls === undefined) {
        const reads = deps.queueRepo.isHostedMember(session) || deps.queueRepo.isIssuedConversation(session)
          || deps.queueRepo.isExternalCliSeat(session);
        const selfRouted = !reads && deps.queueRepo.isSelfRoutedConversation(session);
        const destination = reads || selfRouted ? deps.queueRepo.classifyDestinationOf(session) : null;
        polls = destination?.class === "unroutable" && (reads || destination.stopped !== true);
        pollingMembers.set(session, polls);
      }
      return polls;
    }
    const polledRow = (row: QueueItem): boolean => recordsNoWakeRoute(row.lastNudgeResult) && pollsForWork(row.destinationSession);
    const listeningNow = (session: string): boolean => {
      const checkIn = deps.queueRepo.lastInboxCheckIn(session);
      return checkIn.state === "seen" && now.getTime() - Date.parse(checkIn.at) <= LISTENING_GRACE_MS;
    };
    /** `row` comes from findUndelivered (it carries the delivery verdict). Call it after any wake retry the row needs. */
    const undeliveredCandidate = (row: QueueItem, recordSuppression: boolean): Candidate | null => {
      if (isSweepExempt(row)) return null;
      const humanNotice = isHumanNotice(row);
      // A claim supersedes a retained failed wake, including on a row returned to
      // pending. Its pickup finding must not be replaced by that historical failure;
      // a separate human notification still needs its own delivery evidence.
      if (!humanNotice && row.claimedAt) return null;
      if (!humanNotice && deps.queueRepo.isLocalHumanDecisionWithoutGateway(row)) return null;
      if (!humanNotice && polledRow(row)) return null;
      // A seat that's listening can hear its work though no wake reaches it: it read its own queue within the listening
      // grace (an open `rig queue wait` or MCP wait records that, as a list of its inbox does). So its failed wake isn't a
      // delivery problem, and no couldn't-wake finding goes to a seat that's waiting for work. One that stops listening is
      // checked again on a later pass.
      if (!humanNotice && listeningNow(row.destinationSession)) return null;
      // A seat the reaper put to sleep that's waking inside its wake window, or that woke after this row's wake
      // attempt, is a normal wake, not an owner that couldn't be woken. A failed or overrun wake is still reported.
      if (!humanNotice && wakingNormally(deps.db, row, now)) return null;
      const notification = humanNotice ? deps.queueRepo.transitionLog.latestOwnerNotificationForQitem(row.qitemId) : null;
      const resolutionNotice = notification?.ownerNotificationKind === "human-decision-resolved";
      // Match the notification source in slack/queue-access.ts, not the agent wake's escalator.
      const noticeOwner = row.state === "blocked" || resolutionNotice ? row.destinationSession : creatorAddress(deps.db, row);
      const noticeRecipient = resolutionNotice ? notification.actorSession : row.state === "blocked" ? row.blockedOn : row.destinationSession;
      // Slack answered 2xx but its body couldn't be read (slack-delivery's POSSIBLY_POSTED_CLASS): it may be in Slack.
      const possiblyPosted = humanNotice && /\bclass=possibly-posted\b/.test(row.deliveryFailureDetail ?? "");
      const stopped = !humanNotice && recordsNoWakeRoute(row.lastNudgeResult)
        ? deps.queueRepo.classifyDestinationOf(row.destinationSession) : null;
      const waitingForStop = stopped?.class === "unroutable" && stopped.stopped;
      // A wake whose paste OpenRig left in the seat's input with its Enter withheld, past the bounded follow-up: the
      // finding names it with its ids and what the input last showed, never its text.
      const withheld = !humanNotice && deps.queueRepo.withheldWakeStuck?.(row, now.getTime())
        ? deps.queueRepo.withheldPasteFinding(row.destinationSession)?.text ?? null : null;
      const failure = possiblyPosted
        ? `human notice may have posted to ${noticeRecipient}: Slack answered but its reply couldn't be read (${row.deliveryFailureDetail}); the gateway checks Slack for its marker before any resend`
        : humanNotice
        ? `human notice ${row.deliveryOutcome} to ${noticeRecipient}: ${row.deliveryFailureDetail}`
        : waitingForStop ? `work is waiting for a stopped seat; ${stopped.teaching.replace(/\.$/, "")}`
        : `wake failed (${row.lastNudgeResult ?? "failed"})`;
      // Quiet hours: a held, turned-back or released ask belongs to its window's release job, so a failed wake, or a post
      // not yet made, isn't "nothing retried it". A release whose post failed is a failed delivery, and a hold with no
      // live release job is orphaned: both stay findings, with their own reason.
      const quiet = quietHoldCustody(deps.db, row.qitemId, now);
      if (quiet && (quiet.state === "held" || quiet.state === "released")) return null;
      // The ladder check runs LAST, so only a row the ladder ALONE would have stopped counts
      // as ladder-suppressed (#1419). Agent wake retries do not own the separate notice to a
      // person: a human notice is never the ladder's to suppress.
      if (!humanNotice && hasLiveLadder(deps.db, row.qitemId, deps.now, suppressionMinutes)) {
        if (recordSuppression) suppressedTags.add(findingDedupTag("undelivered-wake", row.qitemId));
        return null;
      }
      const route = (humanNotice ? noticeOwner : null) ?? resolveOrch(row.destinationSession, row) ?? row.destinationSession;
      if (route === null) return null;
      return {
        kind: humanNotice ? "undelivered-human-notice" : "undelivered-wake",
        row,
        route,
        ageMinutes: minutesSince(row.tsCreated, now),
        evidenceAt: latestIso(row.tsUpdated, row.lastNudgeAttempt),
        why: quiet?.state === "orphaned"
          ? `held for quiet hours (window ${quiet.windowId}), but no release job is live for that window: nothing will release it (${failure})`
          : quiet?.state === "release-failed"
            ? `released after quiet hours; its post failed (${quiet.failure}); the release stays queued for redelivery`
            : humanNotice
              ? `${failure}; check human-notification delivery rather than retrying the agent wake`
              : withheld ? `wake pasted, Enter withheld (${withheld})`
              : waitingForStop ? failure : `${failure} and nothing retried it`,
        ...(withheld ? { withheldPaste: true } : {}),
      };
    };
    const undeliveredNow = (qitemId: string): QueueItem | undefined => indexed(() => deps.queueRepo.findUndelivered({ qitemId, waiting: false }))[0];

    // The A1 net — created-with-destination rows carrying real obligations, unclaimed past
    // the config-keyed age. Parks (state=blocked) legitimately wait and never appear here;
    // failed-nudge rows already surfaced in half 2, except at a listening seat; laddered rows are S01's.
    const cutoff = new Date(now.getTime() - ageMinutes * 60_000).toISOString();
    const unclaimedCandidate = (qitemId: string, recordSuppression: boolean): Candidate | null => {
      const row = indexed(() => deps.queueRepo.getById(qitemId, { waiting: false }));
      if (!row || isSweepExempt(row)) return null;
      // The query's own predicate, on the row as it is now. A failed wake is the couldn't-wake finding's, except at a seat
      // that's listening, which gets none (undeliveredCandidate): listening isn't a pickup, so that row stays in this net.
      // So is a wake whose paste stands in the seat's input with its Enter withheld, past the bounded follow-up: its
      // finding names the paste and goes around the seat, which this net's would not.
      if (row.state !== "pending" || row.claimedAt || !row.destinationSession || row.tsCreated > cutoff) return null;
      if ((startsWithCI(row.lastNudgeResult, "failed:") || !!deps.queueRepo.withheldWakeStuck?.(row, now.getTime()))
        && (isHumanNotice(row) || polledRow(row) || !listeningNow(row.destinationSession))) return null;
      if (deps.queueRepo.isLocalHumanDecisionWithoutGateway(row)) return null;
      const actionableAt = pendingSince(deps.db, row.qitemId) ?? row.tsCreated;
      if (actionableAt > cutoff) return null;
      // #514 — an ask already posted to its registered human in the current delivery episode waits on
      // that human; it is not stuck, and a finding would post the human again. Unposted, failed,
      // legacy and non-human rows keep this net.
      if (deps.queueRepo.humanNotificationPostedThisEpisode(row.qitemId)) return null;
      // An ask placed on Steering without an alert waits on its person there by design; a finding would alert them.
      if (deps.queueRepo.humanAskWithoutAlert(row.qitemId)) return null;
      // Quiet hours: a held ask whose window's release job is live waits on that job, and one already released waits on
      // its post; neither is stuck. A release whose post failed is reported once, by the undelivered-wake loop above. A
      // hold with no live release job is stuck: nothing will ever release it.
      const quiet = quietHoldCustody(deps.db, row.qitemId, now);
      if (quiet && quiet.state !== "orphaned") return null;
      // An ask to a person with no connector binding is on Steering and in the Feed, the only places they're asked, at any
      // level: nothing can be posted to them, so it waits on them there by design and a finding would ask them again. An
      // orphaned quiet-hours hold stays a finding.
      if (!quiet && deps.queueRepo.humanAskFeedOnly(row.qitemId)) return null;
      // An explicit informational update to a currently registered human is for reading, not an obligation to claim,
      // unless its quiet-hours hold has been orphaned before release.
      if (!quiet && deps.queueRepo.isRegisteredHumanUpdate(row)) return null;
      // The seat's typing guard or interruption level held its wake on purpose: it's held and readable at the seat, not
      // stuck. (A handed-off baton's one held notice is the wake ladder's.)
      if (row.lastNudgeResult === "retained:typing_guard") return null;
      // A queue-only seat's cold watchdog reminder (#3076) waits, with no nudge, for a person or the seat's next turn:
      // held and readable at the seat, not stuck. A finding would be a poller compensating for the level.
      if (row.sourceSession === "watchdog@system" && row.tags?.includes("watchdog") && row.tags.includes("queue-only")) return null;
      // The ladder check runs LAST here too: a row the ladder alone would have stopped is
      // ladder-suppressed, and its finding stays open (#1419).
      if (hasLiveLadder(deps.db, row.qitemId, deps.now, suppressionMinutes)) {
        if (recordSuppression) suppressedTags.add(findingDedupTag("unclaimed-obligation", row.qitemId));
        return null;
      }
      return {
        kind: "unclaimed-obligation",
        row,
        route: resolveOrch(row.destinationSession, row) ?? row.destinationSession,
        ageMinutes: minutesSince(actionableAt, now),
        evidenceAt: actionableAt,
        why: quiet?.state === "orphaned"
          ? `held for quiet hours (window ${quiet.windowId}) for ${minutesSince(actionableAt, now)} min, but no release job is live for that window: nothing will release it`
          : `actionable with a destination and unclaimed for ${minutesSince(actionableAt, now)} min (threshold ${ageMinutes})${
            unreadableOwner(row.destinationSession) ? "; owner activity unknown (can't read the seat)" : ""}`,
      };
    };

    /** The seat's activity can't be read (no reading, or one that reads unknown): said in the finding, so an unreadable
     *  seat isn't taken for one ignoring its work. The stalled finding says the same (`queue-pickup.ts`). A person has no
     *  seat to read, so their row never says so; nor does a row whose destination can't be classified, since it may be a
     *  person's. A classification fault never stops the sweep. */
    function unreadableOwner(session: string): boolean {
      try {
        if (deps.queueRepo.isHumanDestination(session)) return false;
      } catch {
        return false;
      }
      const activity = deps.queueRepo.ownerActivity(session)?.activity;
      return !activity || activity === "unknown";
    }

    // The custody class — a terminal row whose closure names one or more successor
    // qitems or seat-address targets (closure_reason = 'handed_off_to'). A local miss is
    // never proof of absence: the successor may live in another registered host's database.
    // Comma fan-out is checked member-by-member and only unresolved members are reported.
    // Three dispositions satisfy a member without a local hit / check:
    // (1) proof-at-write — a REGISTERED host qualifier whose successor id RECOMPUTES
    // from this row's own (qitem_id, handed_off_to, host) through the same deterministic
    // derivation the cross-host close uses. The close path records that key only AFTER
    // its forwarded successor-create succeeded, and the generic update path (which
    // accepts arbitrary closure targets) cannot accidentally synthesize the sha256-derived
    // id — registered-host SYNTAX alone is never trusted;
    // (2) linked local successor for seat targets — a row in the local store whose
    // destination matches the target seat and carries this source row's lineage (either
    // handed_off_from or chain_of_record); and
    // (3) a durable `custody-verified:` transition note written on the source row by
    // whoever performed the registered-host read (read from active + archived transitions).
    // Historical source rows are never mutated by this detector — the disposition note is the
    // verifier's act, not ours.
    // Internal handoffs record handed_off_to. A generic reclose can retain an old
    // owner, so skip only recorded handoffs whose current target still matches (#341).
    // Closures outside the recent 24-hour window without open findings are skipped so upgrading
    // a real queue history does not raise a flood of historical findings.
    /** `recheck`: read live without the lent indexes, and don't log the registry fallback a second time. */
    const custodyCandidate = (qitemId: string, hasSuccessor: (source: string, target: string) => boolean, recheck = false): Candidate | null => {
      // A recheck reads live, without the lent indexes: one row's own queries cost less than a rebuilt successor index.
      const row = recheck ? deps.queueRepo.getById(qitemId, { waiting: false }) : indexed(() => deps.queueRepo.getById(qitemId, { waiting: false }));
      if (!row || isSweepExempt(row)) return null;
      // The query's own predicate, on the row as it is now.
      const closed = row.state === "done" || row.state === "canceled"
        || (row.state === "handed-off" && (row.handedOffTo == null || (row.closureTarget ?? null) !== row.handedOffTo));
      if (!closed || !(startsWithCI(row.closureTarget, "qitem-") || row.closureReason === "handed_off_to")) return null;
      // Local recorded targets were filtered in SQL; remote keys use the same
      // derivation as the cross-host close, without reading successor history.
      if (row.state === "handed-off" && matchesRecordedHandoffTarget(row.qitemId, row.handedOffTo, row.closureTarget)) return null;
      const targets = (row.closureTarget ?? row.handedOffTo ?? "")
        .split(",")
        .map((target) => target.trim())
        .filter(Boolean);
      if (targets.length === 0 && row.closureReason === "handed_off_to") {
        targets.push("(unspecified)");
      }
      const verified = custodyVerifiedTargets(deps.db, row.qitemId, targets);
      const verificationTargets = targets.filter((target) => {
        if (verified.has(target)) return false;
        if (target.startsWith("qitem-")) {
          const at = target.indexOf("@");
          if (at !== -1) {
            const hostId = target.slice(at + 1);
            const successorId = target.slice(0, at);
            return !(
              isRegisteredHost(hostId) &&
              row.handedOffTo !== null &&
              successorId === deriveCrossHostSuccessorId(row.qitemId, row.handedOffTo, hostId)
            );
          }
          if (target === row.qitemId) return true;
          return !indexed(() => deps.queueRepo.getById(target, { waiting: false }));
        }
        try {
          return !hasSuccessor(row.qitemId, target);
        } catch {
          return true;
        }
      });
      if (verificationTargets.length === 0) return null;
      let route = row.destinationSession;
      try {
        route = custodyFindingRoute(deps.db, deps.queueRepo, row);
      } catch (err) {
        if (!(err instanceof QueueRepositoryError) || err.code !== "human_registry_unavailable") throw err;
        // The registry may not exist before the first human is registered. Losing
        // owner refinement must not stop unrelated findings or their resolution.
        if (!recheck) log(`[stuck-sweep] keeping custody route for ${row.qitemId} at ${row.destinationSession}: ${err.message}`);
      }
      return {
        kind: "dangling-closure",
        row,
        route,
        ageMinutes: minutesSince(row.tsUpdated, now),
        evidenceAt: latestIso(row.tsUpdated),
        why: `closed (${row.closureReason ?? "?"}) with successor custody that this local store cannot fully verify`,
        verificationTargets,
      };
    };

    const armedJobOf = (qitemId: string): string | undefined => (deps.db.prepare(
      "SELECT wake_ref FROM queue_transition_wakes WHERE qitem_id = ? AND phase = 'armed' ORDER BY transition_id DESC LIMIT 1",
    ).get(qitemId) as { wake_ref: string } | undefined)?.wake_ref;
    /** A kind's rule, again, on the row as it is now (read live, without the lent indexes): the candidate it makes now,
     *  with its current route, reason and targets, or null when it no longer holds. */
    const candidateNow = (kind: StuckFindingKind, id: string, jobId?: string, keepingOpen = false): Candidate | null => {
      switch (kind) {
        case "overdue-claim": {
          const row = deps.queueRepo.findOverdue({ now: nowIso, qitemId: id, waiting: false })[0];
          return row ? overdueCandidate(row) : null;
        }
        case "stalled-after-claim": return stalledCandidate(id);
        case "unconsumed-wait": {
          const job = jobId ?? armedJobOf(id);
          const c = job ? waitCandidate(job) : null;
          return c?.row.qitemId === id ? c : null;
        }
        case "parked-owner-no-input": return parkedCandidate(id);
        case "blocker-loop": return loopCandidate(id, !keepingOpen);
        case "undelivered-wake":
        case "undelivered-human-notice": {
          const row = undeliveredNow(id);
          // the wake retry already ran in this pass; a row that still needs it now was not woken by it
          const c = row ? undeliveredCandidate(row, false) : null;
          return c?.kind === kind ? c : null;
        }
        case "unclaimed-obligation": return unclaimedCandidate(id, false);
        case "dangling-closure": return custodyCandidate(id, (source, target) => hasLinkedSuccessor(deps.db, source, target), true);
        default: return null;
      }
    };
    const freshCandidate = (kind: StuckFindingKind, id: string, jobId?: string): Candidate | null => {
      const candidate = candidateNow(kind, id, jobId);
      return candidate && !deliveryHeld(candidate.row) ? candidate : null;
    };
    /** Whether a kind's rule still holds now, leaving the routing notes (routeNotes, routed) as they were. With
     *  includeDrained (the resolution's recheck of an open finding), a blocker loop holds past its first-report age floor. */
    const ruleHolds = (kind: StuckFindingKind, id: string, jobId?: string, includeDrained = true): boolean => {
      const notes = new Map(routeNotes);
      const wasRouted = new Set(routed);
      try {
        return !!(includeDrained ? candidateNow(kind, id, jobId, true) : freshCandidate(kind, id, jobId));
      } finally {
        routeNotes.clear();
        for (const [k, v] of notes) routeNotes.set(k, v);
        routed.clear();
        for (const k of wasRouted) routed.add(k);
      }
    };
    const stillStuck = (c: Candidate): boolean => ruleHolds(c.kind, c.row.qitemId, c.jobId, false);
    /** The kinds the resolution closes on "no longer detected" alone (the others need source evidence). */
    const resolvedByRule = new Set<string>(["overdue-claim", "stalled-after-claim", "unconsumed-wait", "parked-owner-no-input", "dangling-closure", "blocker-loop"]);

    // Reuse the closure loop's row revisions and routing fingerprint for an already unreported group.
    // Check once per group per uninterrupted stretch, then discard the reading after any yield/write.
    type PendingCloseMeta = {
      qitem_id: string;
      ts_created: string;
      human_intent: string | null;
      ts_updated: string;
      last_nudge_result: string | null;
      tags: string | null;
      max_tid: number;
    };
    function queryPendingMeta(source: string, dest: string): PendingCloseMeta[] {
      return deps.db.prepare(
      `SELECT qitem_id, ts_created, ts_updated, last_nudge_result, tags, human_intent,
              COALESCE((SELECT MAX(t.transition_id) FROM queue_transitions t WHERE t.qitem_id = queue_items.qitem_id), 0) AS max_tid
         FROM queue_items
        WHERE destination_session = ? AND source_session = ? AND state = 'pending' AND claimed_at IS NULL
          AND NOT (json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)) ORDER BY qitem_id`,
      ).all(dest, source, STUCK_SWEEP_FINDING_TAG) as PendingCloseMeta[];
    }
    function pairEnvKey(source: string, dest: string, strict = false): string {
      if (strict) {
        if (!deps.queueRepo.routingInputsReadable()) throw new Error("routing registry unreadable");
        // The normal routing readers deliberately fall back on a settings error. That is not a cacheable absence.
        const settings = new SettingsStore();
        if (!deps.resolveRecoveryAgentSeat) settings.resolveOne("agents.operator_session" as never);
        if (!deps.resolveOperatorSeat) settings.resolveOne("workspace.operator_seat_name" as never);
        if (deps.unclaimedAgeMinutes === undefined) settings.resolveOne(STUCK_SWEEP_UNCLAIMED_AGE_KEY as never);
        if (deps.ladderSuppressionMinutes === undefined) settings.resolveOne(WAKE_RETRY_INTERVAL_SETTING_KEY as never);
      }
      const recAgent = (deps.resolveRecoveryAgentSeat ?? resolveRecoveryAgentSeat)() ?? "";
      const opSeat = (deps.resolveOperatorSeat ?? resolveOperatorSeat)() ?? "";
      const seatSummary = (seat: string): unknown => {
        if (!seat) return null;
        if (!strict) return `${seat}:${sessionMissing(seat)}:${classOf(seat)}:${isBoundTerminalSeat(deps.db, seat)}`;
        const checkIn = deps.queueRepo.lastInboxCheckIn(seat);
        if (strict && checkIn.state === "unknown") throw new Error("inbox reading unavailable");
        return [seat, sessionMissing(seat), deps.queueRepo.classifyDestinationOf(seat),
          isBoundTerminalSeat(deps.db, seat), deps.queueRepo.acceptsDestination(seat),
          deps.queueRepo.isHumanDestination(seat), deps.seatSignedOut?.(seat) ?? false,
          deps.db.prepare("SELECT id, status FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1").get(seat),
          checkIn, deps.queueRepo.deliveryDrains.holds(seat)];
      };
      const orch = deps.resolveOrchestrator
        ? (deps.resolveOrchestrator(dest) ?? "")
        : JSON.stringify(resolveEscalationOwner(deps.db, dest, (target) => deps.queueRepo.acceptsDestination(target)));
      const agent = agentSeatNode(dest);
      return JSON.stringify([
        classOf(dest),
        sessionMissing(dest),
        stoppedReason(dest),
        sessionStoppedOrMissing(dest),
        isHumanTarget(dest),
        pollsForWork(dest),
        isBoundTerminalSeat(deps.db, dest),
        orch,
        strict ? seatSummary(deps.resolveOrchestrator ? deps.resolveOrchestrator(dest) ?? ""
          : resolveEscalationOwner(deps.db, dest, target => deps.queueRepo.acceptsDestination(target)).owner ?? "") : null,
        strict ? listeningNow(dest) : null,
        agent ? `${agent.rig}:${agent.logicalId}` : "",
        seatSummary(dest),
        seatSummary(source),
        seatSummary(recAgent),
        // The person fallback (personFor) a group with no live recovery seat is routed by: who, and whether this queue takes
        // them. A group cached while the person couldn't be resolved is reconsidered once they can be.
        (() => {
          try {
            const person = workflowHumanDestination(deps.resolvePerson);
            return [person, deps.queueRepo.acceptsDestination(person)];
          } catch (error) { return ["unresolved", error instanceof Error ? error.message : String(error)]; }
        })(),
        seatSummary(opSeat),
      ]);
    }

    const rememberedGroups = unreportedGroupsByRepo.get(deps.queueRepo) ?? new Map<string, UnreportedGroup>();
    const nextGroups = new Map<string, UnreportedGroup>();
    const rememberedById = new Map<string, UnreportedGroup>();
    for (const group of rememberedGroups.values()) for (const id of group.rows.keys()) rememberedById.set(id, group);
    const checkedGroups = new Map<UnreportedGroup, { stretch: number; unchanged: boolean }>();
    const groupKeyOf = (source: string, destination: string): string => `${source}${UNROUTABLE_NOTICE_SEPARATOR}${destination}`;
    const unreportedFingerprint = (source: string, destination: string): string | null => {
      try {
        const environment = pairEnvKey(source, destination, true);
        const rows = queryPendingMeta(source, destination);
        if (rows.some(row => recoveries.find(row.qitem_id))) return null;
        return JSON.stringify([ageMinutes, suppressionMinutes, environment, rows,
          findUnroutableNotice(deps.db, source, destination),
          findUnroutableNotice(deps.db, source, destination, { states: ["done", "canceled"] })]);
      } catch { return null; } // Unknown means reconsider, never keep an earlier absence as current truth.
    };
    const unchangedUnroutable = (id: string): Candidate | null => {
      const group = rememberedById.get(id);
      if (!group) return null;
      let checked = checkedGroups.get(group);
      if (checked?.stretch !== othersRan) {
        checked = { stretch: othersRan, unchanged: now.getTime() >= group.checkedAt
          && unreportedFingerprint(group.source, group.destination) === group.fingerprint };
        checkedGroups.set(group, checked);
      }
      const key = groupKeyOf(group.source, group.destination);
      if (!checked.unchanged) { nextGroups.delete(key); return null; }
      nextGroups.set(key, group);
      const prior = group.rows.get(id)!;
      return { ...prior, row: { ...prior.row }, ageMinutes: minutesSince(prior.evidenceAt, now) };
    };

    // The rows each rule looks at. The id lists are judged on a fresh getById per row; the two finders return whole
    // rows, which are read again by id once other code may have run since the list was read.
    const listedAt = othersRan;
    for (const listed of indexed(() => deps.queueRepo.findOverdue({ now: nowIso, waiting: false }))) {
      if (dueToYield()) await yieldLoop();
      const row = listedAt !== othersRan ? indexed(() => deps.queueRepo.findOverdue({ now: nowIso, qitemId: listed.qitemId, waiting: false }))[0] : listed;
      const c = row ? overdueCandidate(row) : null;
      if (!c || deliveryHeld(c.row)) continue;
      candidates.push(c);
      try {
        // Only a transition and an event: no index or listed row changes.
        deps.queueRepo.recordClosureOverdue(row!.qitemId, { now: nowIso });
      } catch (err) {
        log(`[stuck-sweep] failed to record closure-overdue for ${row!.qitemId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    for (const { qitem_id } of deps.db
      .prepare("SELECT qitem_id FROM queue_items WHERE state IN ('pending', 'in-progress') AND claimed_at IS NOT NULL")
      .all() as Array<{ qitem_id: string }>) {
      if (dueToYield()) await yieldLoop();
      const c = stalledCandidate(qitem_id);
      if (c && !deliveryHeld(c.row)) candidates.push(c);
    }

    for (const { job_id } of deps.db.prepare("SELECT job_id FROM watchdog_jobs WHERE state = 'active' AND policy = 'periodic-reminder'")
      .all() as Array<{ job_id: string }>) {
      if (dueToYield()) await yieldLoop();
      const c = waitCandidate(job_id);
      if (c && !deliveryHeld(c.row)) candidates.push(c);
    }

    for (const { qitem_id } of deps.db.prepare("SELECT qitem_id FROM queue_items WHERE state='blocked' AND last_nudge_result LIKE 'failed:%'")
      .all() as Array<{ qitem_id: string }>) {
      if (dueToYield()) await yieldLoop();
      const c = parkedCandidate(qitem_id);
      if (c && !deliveryHeld(c.row)) candidates.push(c);
    }

    for (const { qitem_id } of deps.db.prepare("SELECT qitem_id FROM queue_items WHERE state='blocked' AND blocked_on IS NOT NULL")
      .all() as Array<{ qitem_id: string }>) {
      if (dueToYield()) await yieldLoop();
      const c = loopCandidate(qitem_id);
      if (c && !deliveryHeld(c.row)) candidates.push(c);
    }

    // The candidate ids are read without deriving any row (in yielding windows on a file database), and each row is
    // derived by id between this pass's yields, so a long candidate set never runs as one synchronous read.
    const undeliveredIds = await deps.queueRepo.undeliveredCandidateIds();
    othersMayHaveRun();
    for (const qitemId of undeliveredIds) {
      if (dueToYield()) await yieldLoop();
      if (unchangedUnroutable(qitemId)) continue;
      // A revoked recipient disappears from the live delivery ledger. Restore the lead's follow-up before that filter.
      if (deps.queueRepo.recoverLateAnswerDelivery(qitemId)) {
        othersMayHaveRun();
        continue;
      }
      let row = undeliveredNow(qitemId);
      if (!row || isFindingRow(row) || deliveryHeld(row)) continue;
      if (wakeToRetry(row)) {
        await deps.queueRepo.deliverWakeForSuccessor(row.qitemId, row.destinationSession, true, row.sourceSession);
        othersMayHaveRun();
        // judged again on the row as the send (and anyone else during it) left it
        row = undeliveredNow(row.qitemId);
        if (!row || !recordsNoWakeRoute(row.lastNudgeResult)) continue;
      }
      const c = undeliveredCandidate(row, true);
      if (c && !deliveryHeld(c.row)) candidates.push(c);
    }

    // #4489: a row whose closed recovery still covers it (nothing has happened on the row since, as findQueueRecovery judges
    // it) gets nothing from this pass's per-task work: below, it would only be routed and its recovery read again. So it
    // isn't judged again, takes no place under the row cap and isn't deferred. A row with an open recovery stays a
    // candidate, as do the two shapes that can renew a closed one below: an in-progress row (a later deadline) and a
    // blocker loop (one that formed again). The unclaimed rows next are neither. A lookup that can't be read covers nothing:
    // the row stays a candidate, as it was before this check, and the log says so, as for a finding's unreadable title history.
    const settledCovers = (id: string): boolean => {
      try {
        const shared = recoveries.find(id);
        return !!shared && !["pending", "in-progress", "blocked"].includes(shared.state);
      } catch (error) {
        log(`[stuck-sweep] recovery unreadable for ${JSON.stringify(id)}; keeping it a candidate: ${String(error)}`);
        return false;
      }
    };
    for (const { qitem_id } of deps.db
      .prepare(
        `SELECT qitem_id FROM queue_items
          WHERE state = 'pending'
            AND claimed_at IS NULL
            AND destination_session IS NOT NULL AND destination_session != ''
            AND ts_created <= ?`,
      )
      .all(cutoff) as Array<{ qitem_id: string }>) {
      if (dueToYield()) await yieldLoop();
      const c = unchangedUnroutable(qitem_id) ?? (settledCovers(qitem_id) ? null : unclaimedCandidate(qitem_id, true));
      if (c && !deliveryHeld(c.row)) candidates.push(c);
    }

    const custodyHours = deps.custodyWindowHours ?? STUCK_SWEEP_CUSTODY_WINDOW_HOURS;
    const custodyCutoff = new Date(now.getTime() - custodyHours * 3_600_000).toISOString();
    const previouslyDeferred = deferredCandidatesByDb.get(deps.db);
    const custodyRecheckIds: string[] = [];
    for (const [id, kind] of previouslyDeferred ?? []) {
      if (kind === "dangling-closure") custodyRecheckIds.push(id);
    }
    const danglingPrefix = "stuck-sweep:dangling-closure:";
    for (const { tags } of deps.db
      .prepare(`SELECT tags FROM queue_items WHERE state IN ('pending', 'in-progress', 'blocked') AND tags LIKE ?`)
      .all(`%"${danglingPrefix}%`) as Array<{ tags: string }>) {
      try {
        for (const tag of JSON.parse(tags) as string[]) {
          if (tag.startsWith(danglingPrefix)) {
            custodyRecheckIds.push(tag.slice(danglingPrefix.length));
          }
        }
      } catch {
        // Skip malformed tags
      }
    }
    const custodyRows = deps.db
      .prepare(
        // Bound candidates before checking state: including handed-off in the
        // state index scan would otherwise revisit all historical atomic handoffs.
        `WITH custody_candidates AS MATERIALIZED (
           SELECT qitem_id, state, handed_off_to, closure_target, closure_reason
             FROM queue_items WHERE ts_updated >= ?
           UNION
           SELECT qitem_id, state, handed_off_to, closure_target, closure_reason
             FROM queue_items WHERE qitem_id IN (SELECT value FROM json_each(?))
         )
         SELECT q.qitem_id FROM custody_candidates q
          WHERE (q.state IN ('done', 'canceled') OR (q.state = 'handed-off'
            AND (q.handed_off_to IS NULL OR q.closure_target IS NOT q.handed_off_to)))
            AND (q.closure_target LIKE 'qitem-%' OR q.closure_reason = 'handed_off_to')`,
      )
      .all(custodyCutoff, JSON.stringify(custodyRecheckIds)) as Array<{ qitem_id: string }>;
    successors = createLinkedSuccessorLookup(deps.db, custodyRows.map((r) => r.qitem_id));
    const lookup = successors;
    for (const { qitem_id } of custodyRows) {
      if (dueToYield()) await yieldLoop();
      const c = custodyCandidate(qitem_id, successorsPerRow
        ? (source, target) => hasLinkedSuccessor(deps.db, source, target)
        : (source, target) => lookup.has(source, target));
      if (c && !deliveryHeld(c.row)) candidates.push(c);
    }

    // #3635: order newly eligible work by evidence age and preserve the prior deferral order.
    const candidateTimeMs = (c: Candidate): number => {
      const parsed = Date.parse(c.evidenceAt || c.row.tsCreated);
      return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
    };
    const consolidated = new Map<string, Candidate>();
    for (const c of candidates) {
      if (dueToYield()) await yieldLoop();
      const previous = consolidated.get(c.row.qitemId);
      if (previous?.kind === "undelivered-wake" && c.kind === "unclaimed-obligation"
        && recordsNoWakeRoute(previous.row.lastNudgeResult)) {
        const destination = deps.queueRepo.classifyDestinationOf(c.row.destinationSession);
        // Keep the stop diagnosis when the same row also passes the age threshold.
        if (destination.class === "unroutable" && destination.stopped) continue;
      }
      consolidated.set(c.row.qitemId, c);
    }
    // #4489: a candidate any other rule found is checked the same way (settledCovers, above) before the row cap.
    for (const [id, c] of consolidated) {
      if (dueToYield()) await yieldLoop();
      if (c.kind !== "blocker-loop" && c.row.state !== "in-progress" && settledCovers(id)) consolidated.delete(id);
    }
    const dedupedCandidates = [...consolidated.values()];
    dedupedCandidates.sort((a, b) => {
      const na = candidateTimeMs(a);
      const nb = candidateTimeMs(b);
      if (na !== nb) return na - nb;
      return a.row.qitemId.localeCompare(b.row.qitemId);
    });
    const deferredCandidates = new Map<string, Candidate["kind"]>();
    let activeCandidates = dedupedCandidates;
    if (maxRowsPerPass > 0 && dedupedCandidates.length > maxRowsPerPass) {
      const waiting: Candidate[] = [];
      for (const id of previouslyDeferred?.keys() ?? []) {
        const candidate = consolidated.get(id);
        if (candidate) waiting.push(candidate);
      }
      for (const candidate of dedupedCandidates) {
        if (!previouslyDeferred?.has(candidate.row.qitemId)) waiting.push(candidate);
      }
      activeCandidates = waiting.slice(0, maxRowsPerPass);
      for (const candidate of waiting.slice(maxRowsPerPass)) {
        deferredCandidates.set(candidate.row.qitemId, candidate.kind);
      }
      deferredCandidatesByDb.set(deps.db, deferredCandidates);
      log(`[stuck-sweep] pass row cap (${maxRowsPerPass}) deferred ${deferredCandidates.size} candidate(s)`);
    } else {
      deferredCandidatesByDb.delete(deps.db);
    }
    const deferredCount = deferredCandidates.size;

    // A finding for a confirmed-missing session goes to a live recovery seat when one is available,
    // since nothing would ever wake the missing one (the ladder covers handed-off batons only): the
    // operator agent, else the operator seat (the ladder's own floor, the person approvals use), else
    // the stuck row's creator, skipping any that is unset, confirmed missing or this seat. When none
    // qualifies, the finding stays addressed to the missing session and says so; it's never dropped.
    // A live seat keeps its own.
    function stoppedReason(session: string) {
      const nodeId = resolveSessionNodeId(deps.db, session);
      return nodeId === null ? null : nodeExecutorStoppedReason(deps.db, nodeId);
    }
    function sessionMissing(session: string): boolean {
      return deps.sessionConfirmedMissing ? deps.sessionConfirmedMissing(session) : stoppedReason(session) !== null;
    }
    const signedOutNow = (session: string): boolean => { try { return deps.seatSignedOut?.(session) === true; } catch { return false; } };
    /** When nobody in a seat's own line can take its finding, its person can, as a compaction recovery notice falls through to
     *  the registered person (#5110), by the same resolution (workflowHumanDestination). The person, or why it can't be. */
    const personFor = (c: Candidate): { person: string } | { why: string } => {
      let person: string | null = null;
      let unresolved = "";
      try { person = workflowHumanDestination(deps.resolvePerson); }
      catch (error) { unresolved = error instanceof Error ? error.message : String(error); }
      if (person && person !== c.route && deps.queueRepo.acceptsDestination(person)) return { person };
      return { why: `the registered person ${person ? `(${person}) isn't an address this queue takes` : `couldn't be resolved${unresolved ? ` (${unresolved})` : ""}`}` };
    };
    const routeAroundMissing = (c: Candidate): void => {
      const missing = sessionMissing(c.route);
      // #331: a claim's owner that can't take its finding (confirmed missing, or a seat stopped on purpose, which only
      // something else can start) sends it to the claim's parent route first, which knows the work.
      const stopped = ownerFirstKind(c.kind) && c.route === c.row.destinationSession && !missing && (() => {
        const destination = deps.queueRepo.classifyDestinationOf(c.route);
        return destination.class === "unroutable" && destination.stopped === true;
      })();
      const needsInput = ownerFirstKind(c.kind) && c.route === c.row.destinationSession && c.row.pickup?.state === "needs-input";
      // A seat signed out of its provider can't act on a finding until someone signs it in: handing it one only fails at once.
      // It goes where a missing seat's does, and says the seat is waiting for sign-in. Not knowing keeps it here, as before.
      const signedOut = !missing && !stopped && !needsInput && signedOutNow(c.route);
      const stoppedDescription = needsInput ? "is waiting for input"
        : signedOut ? "is signed out of its provider (provider_auth_error) and waiting for sign-in"
        : stopped ? "is a stopped seat" : stoppedReason(c.route) === "pane_exited"
          ? "has a confirmed exited pane (pane_exited)" : "is confirmed missing (session_missing)";
      if (ownerFirstKind(c.kind) && c.route === c.row.destinationSession) {
        const parent = missing || stopped || needsInput || signedOut ? resolveOrch(c.route, c.row) : null;
        if (parent && parent !== c.route && !sessionMissing(parent) && !signedOutNow(parent)) {
          c.why += `; ${c.route} ${stoppedDescription}, so this finding goes to its parent route ${parent}`;
          c.route = parent;
          return;
        }
      }
      if (!missing && !stopped && !needsInput && !signedOut) return;
      recoverySeats ??= [(deps.resolveRecoveryAgentSeat ?? resolveRecoveryAgentSeat)(), (deps.resolveOperatorSeat ?? resolveOperatorSeat)()];
      const choices = [...recoverySeats, creatorAddress(deps.db, c.row)];
      const chosen = choices.findIndex((seat) => !!seat && seat !== c.route && !sessionMissing(seat) && !signedOutNow(seat));
      const floor = chosen < 0 ? null : choices[chosen]!;
      if (!floor) {
        const nobody = `; ${c.route} ${stoppedDescription} and no live recovery seat is available (operator agent, operator seat and creator are each unset, missing, signed out or this seat; an operator agent setting that's unreadable or isn't an agent's session counts as unset)`;
        const fallback = personFor(c);
        if ("person" in fallback) {
          c.why += `${nobody}, so this finding goes to the registered person, ${fallback.person}`;
          c.route = fallback.person;
          return;
        }
        c.why += `${nobody}, and ${fallback.why}, so this finding stays addressed to it`;
        return;
      }
      // Name the rule that chose it, so whoever receives the finding knows why, and which setting to change.
      c.why += `; ${c.route} ${stoppedDescription}, so this finding goes to ${floor}, ${RECOVERY_SEAT_RULES[chosen]}`;
      c.route = floor;
    };

    // A destination its own wake found unroutable, and still is (no terminal, not a person: a hosted member, or a
    // mistyped address), can't hear its finding either; a seat launched since its wake keeps its own. A hosted member
    // OpenRig rings, whose work is still unclaimed (its ring failed, or it didn't pick the work up by the unclaimed
    // age), goes the same way; one that claimed and stalled keeps its own finding, which rings it. Only a person can
    // make a hosted member check its work, so the person goes first: the operator seat when it's a person's address,
    // else the row's creator, else the operator agent, skipping any that is unset, this seat, confirmed missing,
    // unroutable or a terminal seat itself. A bound terminal seat goes the same way: the queue wake types nothing into
    // it, and nothing there can claim work.
    function classOf(seat: string) { return deps.queueRepo.classifyDestinationOf(seat).class; }
    /** Who hears about work for a destination that can't hear it: the index into NO_WAKE_ROUTE_RULES and the seat, or -1. */
    const noWakeRecipient = (destination: string, creator: string | null): { chosen: number; seat: string | null } => {
      const operatorSeat = (deps.resolveOperatorSeat ?? resolveOperatorSeat)();
      const person = operatorSeat && classOf(operatorSeat) === "gateway-routable" ? operatorSeat : null;
      const choices = [person, creator, (deps.resolveRecoveryAgentSeat ?? resolveRecoveryAgentSeat)()];
      const chosen = choices.findIndex((seat) => !!seat && seat !== destination && !sessionMissing(seat) && classOf(seat) !== "unroutable"
        && !isBoundTerminalSeat(deps.db, seat));
      return { chosen, seat: chosen < 0 ? null : choices[chosen]! };
    };
    /** The person (the operator seat when it's a person's address) or the operator agent: recipients that may see any row. */
    const seesAnyRow = (seat: string): boolean => {
      const operatorSeat = (deps.resolveOperatorSeat ?? resolveOperatorSeat)();
      if (operatorSeat === seat && classOf(seat) === "gateway-routable") return true;
      return (deps.resolveRecoveryAgentSeat ?? resolveRecoveryAgentSeat)() === seat;
    };
    const routeAroundNoWake = (c: Candidate): void => {
      if (c.route !== c.row.destinationSession) return;
      const destination = deps.queueRepo.classifyDestinationOf(c.row.destinationSession);
      const noRoute = destination.class === "unroutable" && recordsNoWakeRoute(c.row.lastNudgeResult);
      const terminalSeat = destination.class === "pane-bound" && isBoundTerminalSeat(deps.db, c.row.destinationSession);
      if (!noRoute && !terminalSeat && !(destination.class === "hosted" && !c.row.claimedAt)) return;
      c.noWake = true;
      const recipient = noWakeRecipient(c.route, creatorAddress(deps.db, c.row));
      c.why += noRoute
        ? destination.class === "unroutable" && destination.stopped
          ? c.kind === "undelivered-wake" ? "" : `; ${destination.teaching.replace(/\.$/, "")}`
          : deps.queueRepo.isIssuedConversation(c.route)
          ? `; ${c.route} is an address OpenRig issued to a person's own conversation: no wake is sent to it, and OpenRig can't see its activity, so ask its person`
          : deps.queueRepo.isSelfRoutedConversation(c.route)
          ? `; ${c.route} is a conversation that named itself as its work's return route: no wake is sent to it, and OpenRig can't see its activity, so ask its person`
          : deps.queueRepo.isExternalCliSeat(c.route)
            ? `; ${c.route} is a seat attached from an outside program (rig attach): no wake is sent to it, and OpenRig can't see its activity, so ask whoever runs it`
          : `; ${c.route} has no wake route on this daemon (no terminal, not a person). If it's a hosted member, it sees this work only when it next checks, so ask it to; otherwise fix the address`
        : terminalSeat
          ? `; ${c.route} is a terminal seat; nothing there can claim this work, and no wake is typed into it. Route the work to an agent seat`
          : `; ${c.route} is a hosted member. OpenRig rang its trigger (${c.row.lastNudgeResult ?? "no ring recorded"}), and it hasn't claimed this work. It sees work only when it checks, so ask it to`;
      if (!recipient.seat) {
        c.why += `. No person, creator or operator agent that can be reached is available, so this finding stays addressed to it`;
        return;
      }
      c.why += `. This finding goes to ${recipient.seat}, ${NO_WAKE_ROUTE_RULES[recipient.chosen]}`;
      c.route = recipient.seat;
    };
    for (const c of activeCandidates) {
      if (dueToYield()) await yieldLoop();
      if (!unchangedUnroutable(c.row.qitemId)) routeAroundMissing(c);
    }
    for (const c of activeCandidates) {
      if (dueToYield()) await yieldLoop();
      if (!unchangedUnroutable(c.row.qitemId)) routeAroundNoWake(c);
    }

    // Route: idempotent per (row, kind). An existing open finding refreshes its age; a
    // new one is created durable + waking (the create path's default nudge).
    const findings: StuckSweepFindingAction[] = [];
    const liveDedupTags = new Set<string>();
    const candidateIds = new Set(activeCandidates.map((c) => c.row.qitemId));
    const drainDeferredIds = new Set<string>();
    const failedCreates: string[] = [];
    const unknownRig = (err: unknown): boolean => err instanceof QueueRepositoryError && err.code === "unknown_destination_rig";
    const missingRig = (seat: string): boolean => parseSessionName(seat).kind === "canonical" && !deps.queueRepo.acceptsDestination(seat);
    const sourceAgent = (source: string | null, destination: string): string | null =>
      source !== null && source !== destination && parseSessionName(source).kind === "canonical" && !isHumanSeatSessionRef(source)
      && !isMachinerySession(source) && deps.queueRepo.acceptsDestination(source) && !sessionMissing(source)
      && !deps.queueRepo.isHumanDestination(source) && !isBoundTerminalSeat(deps.db, source) ? source : null;
    const gapNote = (source: string, destination: string): string =>
      `stuck-sweep routing gap: ${destination} references an unknown rig; no route to originating agent ${source}`;
    const hasGap = deps.db.prepare(`SELECT 1 FROM queue_transitions WHERE qitem_id = ? AND actor_session = 'daemon@system' AND transition_note = ? LIMIT 1`);
    const reportGap = (action: { row: QueueItem; kind: StuckFindingKind; destination: string; findingQitemId?: string }): void => {
      const { row, kind, destination, findingQitemId = "" } = action;
      const note = gapNote(row.sourceSession, destination);
      if (!hasGap.get(row.qitemId, note)) {
        // A same-state daemon note is bookkeeping, not work progress or a new recovery episode.
        deps.queueRepo.transitionLog.append({ qitemId: row.qitemId, state: row.state, actorSession: "daemon@system", transitionNote: note });
        log(`[stuck-sweep] ${row.qitemId}: ${note}`);
      }
      findings.push({ kind, qitemId: row.qitemId, findingQitemId, action: "unreported", destination });
    };
    const recordFailure = (context: string, err: unknown): void => {
      const message = `${context}: ${err instanceof Error ? err.message : String(err)}`;
      log(`[stuck-sweep] ${message}`);
      failedCreates.push(message);
    };
    // Selected by the finding tag alone: a handoff gives its successor an ordinary qitem id while keeping the tags, so
    // an id-prefix filter would miss a finding handed to a source whose origin rig is later deleted.
    const pendingFindings = deps.db.prepare<[string], { qitem_id: string; destination_session: string }>(`
      SELECT qitem_id, destination_session FROM queue_items
      WHERE state = 'pending' AND claimed_at IS NULL AND tags LIKE ?`)
      .all(`%"${STUCK_SWEEP_FINDING_TAG}"%`);
    const perRowKinds: readonly StuckFindingKind[] = ["overdue-claim", "undelivered-wake", "undelivered-human-notice",
      "unclaimed-obligation", "dangling-closure", "stalled-after-claim", "unconsumed-wait", "parked-owner-no-input", "blocker-loop"];
    for (const ref of pendingFindings) {
      if (dueToYield()) await yieldLoop();
      if (!missingRig(ref.destination_session)) continue;
      const row = indexed(() => deps.queueRepo.getById(ref.qitem_id, { waiting: false }));
      if (!row || row.state !== "pending" || row.claimedAt || row.destinationSession !== ref.destination_session || deliveryHeld(row)) continue;
      const kind = perRowKinds.find((kind) => kind === findingKindOf(row)?.replace(/^successor-verification-required$/, "dangling-closure"));
      if (!kind || !isFindingRow(row)) continue;
      const source = creatorAddress(deps.db, row);
      const target = source === null ? null : sourceAgent(source, row.destinationSession);
      if (target) {
        try {
          const { created } = await deps.queueRepo.handoff({
            qitemId: row.qitemId, fromSession: "stuck-sweep@system", toSession: target,
            body: `${row.body}\n\nOriginal finding destination ${row.destinationSession} references a missing rig. This finding was handed back to the originating agent.`,
            summary: row.summary, evidenceRef: row.evidenceRef, evidenceRefRoots: row.evidenceRefRoots,
          });
          othersMayHaveRun();
          findings.push({ kind, qitemId: row.qitemId, findingQitemId: created.qitemId, action: "created" });
          continue;
        } catch (err) {
          othersMayHaveRun();
          if (!unknownRig(err)) {
            recordFailure(`orphaned finding ${row.qitemId} not handed off`, err);
            continue;
          }
        }
      }
      reportGap({ row, kind, destination: row.destinationSession, findingQitemId: row.qitemId });
    }
    // #2430: an unclaimed row whose finding would go back to its own agent seat (no delegation parent and no escalates_to
    // route declared) tells that seat nothing: it already holds the row. A seat that reads its rows without claiming
    // them, a person's front door, got one such finding per row. Those rows share one standing notice per seat instead
    // (below). A finding per row stays for a person's address or a terminal seat, for a declared route that failed (its
    // finding names why, and a declared delegation parent with no session is one), and for a row that already has a
    // recovery.
    /** An agent seat's node: one whose runtime isn't a terminal, with no declared delegation parent, at an address that
     *  isn't a person's. An address the human registry can't classify counts as a person's. null for anything else. Read
     *  once per seat until other code may have run (agentSeats). */
    function agentSeatNode(session: string): { logicalId: string; rig: string } | null {
      if (agentSeats.has(session)) return agentSeats.get(session)!;
      const nodeId = resolveSessionNodeId(deps.db, session);
      const node = nodeId ? deps.db.prepare(`SELECT n.logical_id AS logicalId, n.runtime AS runtime, r.name AS rig,
          EXISTS (SELECT 1 FROM edges e WHERE e.target_id = n.id AND e.kind = 'delegates_to') AS parent
          FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?`)
        .get(nodeId) as { logicalId: string; runtime: string | null; rig: string; parent: number } | undefined : undefined;
      let agent: { logicalId: string; rig: string } | null = null;
      try {
        if (node && node.runtime !== "terminal" && !node.parent && !deps.queueRepo.isHumanDestination(session)) {
          agent = { logicalId: node.logicalId, rig: node.rig };
        }
      } catch { /* unclassifiable: a person's, as above */ }
      agentSeats.set(session, agent);
      return agent;
    }
    // A wake that failed at a live agent seat with no delegation parent or escalates_to made its finding that same seat's,
    // so the finding's own wake went to the seat that had just failed to take one, onto whatever was in its input box.
    // The row's creator can act on it (resend, reroute or ask), as the waiting and parked-owner findings already route;
    // for a seat that sent itself the work, a row OpenRig's own machinery created, or a creator that is a bound terminal
    // seat (nothing there can claim it, as for the no-wake rule), the operator agent can. A declared
    // route that failed keeps its fallback, and a finding the two re-routes above moved keeps its recipient. A wake that
    // found no route never reached the seat, so a seat launched since keeps its own finding, whose wake is the one it missed.
    // A parked reminder refused before input uses this same route around the destination that could not hear it.
    // A wake OpenRig pasted with its Enter withheld, standing in the seat's input past the bounded follow-up, is a wake that
    // couldn't wake too: the seat is holding it and what comes after it, so its finding goes around it the same way.
    const routeAroundFailedWake = (c: Candidate): void => {
      if (!["undelivered-wake", "parked-owner-no-input"].includes(c.kind) || !(startsWithCI(c.row.lastNudgeResult, "failed:") || c.withheldPaste) || c.noWake
        || c.route !== c.row.destinationSession
        || routeNotes.has(c.row.qitemId) || agentSeatNode(c.route) === null) return;
      const choices = [creatorAddress(deps.db, c.row), (deps.resolveRecoveryAgentSeat ?? resolveRecoveryAgentSeat)()];
      const chosen = choices.findIndex((seat) => !!seat && seat !== c.route && !isMachinerySession(seat)
        && !sessionMissing(seat) && deps.queueRepo.acceptsDestination(seat) && !isBoundTerminalSeat(deps.db, seat));
      if (chosen < 0) {
        const nobody = `; ${c.route} declares no delegation parent or escalates_to, and its creator and the operator agent (agents.operator_session) are each unset, missing, this seat, OpenRig's own machinery, a terminal seat or not an address this queue takes`;
        // Nobody in the seat's own line can act on it, so its person can (personFor). Only when the person can't be resolved
        // does it stay with the seat.
        const fallback = personFor(c);
        if ("person" in fallback) {
          c.why += `${nobody}, so this finding goes to the registered person, ${fallback.person}`;
          c.route = fallback.person;
          return;
        }
        c.why += `${nobody}, and ${fallback.why}, so this finding stays addressed to it`;
        return;
      }
      c.why += `; ${c.route} declares no delegation parent or escalates_to, so this finding goes to ${choices[chosen]}, ${FAILED_WAKE_ROUTE_RULES[chosen]}`;
      c.route = choices[chosen]!;
      if (chosen === 0) c.failedWakeToCreator = true;
    };
    /** The three re-routes, in order, for one candidate. The third reads no earlier pass: a failed wake's finding is
     *  routed only here, on the row as it is right before the finding is created. */
    const routeCandidate = (c: Candidate): void => { routeAroundMissing(c); routeAroundNoWake(c); routeAroundFailedWake(c); };
    const selfRoutedUnclaimed = (c: Candidate): boolean => c.kind === "unclaimed-obligation"
      && c.route === c.row.destinationSession && !routeNotes.has(c.row.qitemId) && agentSeatNode(c.route) !== null;
    // A hosted member that polls for its work (no wake trigger) can't hear a finding, so each unclaimed row went to a
    // person as a finding of its own. Those rows share one standing notice per member instead, unless a route the member
    // declares (a delegation parent or escalates_to) takes them.
    const polledUnclaimed = (c: Candidate): boolean => c.kind === "unclaimed-obligation" && c.noWake === true
      && !routeNotes.has(c.row.qitemId) && polledRow(c.row);
    // #2988: an unclaimed row whose finding goes to its seat's one declared delegation parent (a live seat the re-routes
    // left in place) shares one standing notice per (parent, child seat) instead of a finding per row, each waking the
    // parent. A route the row's seat declares otherwise (escalates_to, a consumed hop, a re-route) keeps a finding per row.
    const parentRoutedUnclaimed = (c: Candidate): boolean => c.kind === "unclaimed-obligation" && c.noWake !== true
      && c.route !== c.row.destinationSession && delegationParent.get(c.row.qitemId) === c.route
      && !routeNotes.has(c.row.qitemId) && !routed.has(c.row.qitemId);
    /** The standing notice a candidate belongs to (the seat or member it stands for, or the parent and child seat), or null
     *  for a finding of its own. */
    const backlogKeyOf = (c: Candidate): string | null =>
      polledUnclaimed(c) ? c.row.destinationSession : selfRoutedUnclaimed(c) ? c.route
        : parentRoutedUnclaimed(c) ? `${c.row.destinationSession}${PARENT_BACKLOG_SEPARATOR}${c.route}` : null;
    /** #2988's transition: an open per-row unclaimed finding the sweep filed to the parent before, for a row that now joins
     *  that parent's notice. It's folded in (closed, once the notice that takes its row is written) rather than kept
     *  beside the notice. Keyed by the row; the value is the per-row finding. */
    const foldFrom = new Map<string, string>();
    /** The per-row finding this candidate's row would fold into a parent's notice, or null. */
    const foldable = (c: Candidate, shared: { qitemId: string; state: string } | null): string | null => {
      // Only one nobody has taken up: a finding the parent claimed or parked is its work now, and stays as it is.
      if (!shared || shared.state !== "pending" || !parentRoutedUnclaimed(c)) return null;
      const finding = indexed(() => deps.queueRepo.getById(shared.qitemId, { waiting: false }));
      return finding && isFindingRow(finding) && finding.state === "pending" && !finding.claimedAt
        && finding.destinationSession === c.route
        && (finding.tags ?? []).includes(findingDedupTag("unclaimed-obligation", c.row.qitemId)) ? finding.qitemId : null;
    };
    /** The batch successor index reads a seat's chained rows only from its oldest seat-naming source's creation, so its
     *  "no successor" is a candidate, not a verdict: a custody finding it would keep open is confirmed on the row as it is
     *  now, as a new one already is before it's created. Every one is confirmed, whatever the mode is now: a yield can
     *  switch the pass to per-row reads after the candidate came from the index. True when the row no longer qualifies,
     *  so nothing is kept. */
    const keptOnBoundedRead = (c: Candidate): boolean =>
      c.kind === "dangling-closure" && freshCandidate(c.kind, c.row.qitemId) === null;
    function isHumanTarget(session: string): boolean {
      try { return deps.queueRepo.isHumanDestination(session); } catch { return true; }
    }
    function sessionStoppedOrMissing(session: string): boolean {
      if (sessionMissing(session)) return true;
      const row = deps.db.prepare(
        "SELECT status FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1",
      ).get(session) as { status: string } | undefined;
      return !row || ["exited", "superseded", "detached"].includes(row.status);
    }
    const isUnreachableUnclaimed = (c: Candidate): boolean =>
      c.kind === "unclaimed-obligation"
      && c.route === c.row.destinationSession
      && !routeNotes.has(c.row.qitemId)
      && !polledRow(c.row)
      && !isHumanTarget(c.row.destinationSession)
      && (classOf(c.row.destinationSession) === "unroutable" || sessionMissing(c.row.destinationSession))
      && sessionStoppedOrMissing(c.row.destinationSession);
    const activeBacklogKeyOf = (c: Candidate): string | null => {
      const key = backlogKeyOf(c);
      if (!key) return null;
      return selfRoutedUnclaimed(c) && isUnreachableUnclaimed(c) ? null : key;
    };
    const unroutableGroups = new Map<string, { source: string; destination: string; creator: string | null; rows: Candidate[] }>();
    const enqueueUnroutable = (candidate: Candidate): void => {
      const groupKey = `${candidate.row.sourceSession}${UNROUTABLE_NOTICE_SEPARATOR}${candidate.row.destinationSession}`;
      const group = unroutableGroups.get(groupKey);
      const creator = creatorAddress(deps.db, candidate.row);
      if (group) { group.rows.push(candidate); if (group.creator !== creator) group.creator = null; }
      else unroutableGroups.set(groupKey, { source: candidate.row.sourceSession, destination: candidate.row.destinationSession, creator, rows: [candidate] });
    };
    /** #331: an open finding about a claim that went to its owner moves, once, to the seat that can act when the owner
     *  hasn't answered on the task itself for the bound (the
     *  ladder's own suppression window, so no new setting). It moves at once when the owner is now positively unable to
     *  act (waiting on a person, missing, stopped, no wake route), as a new finding would. The target is the claim's parent route,
     *  past a missing one as the re-routes go. The successor is addressed to that seat, so it never moves again; with no
     *  route, the finding stays with the owner. This is where it goes and why, or null while it stays. */
    const unansweredRoute = (c: Candidate, finding: QueueItem, states: readonly string[]): { to: Candidate; reason: string } | null => {
      const owner = c.row.destinationSession;
      if (!ownerFirstKind(c.kind) || !isFindingRow(finding) || !ownerFirstKind((findingKindOf(finding) ?? "") as StuckFindingKind)
        || finding.destinationSession !== owner || !states.includes(finding.state)) return null;
      routeNotes.delete(c.row.qitemId);
      routed.delete(c.row.qitemId);
      const now_ = freshCandidate(c.kind, c.row.qitemId, c.jobId);
      if (!now_ || now_.row.destinationSession !== owner) return null;
      const answerSince = latestIso(finding.tsCreated, lastMeaningfulTransition(deps.db, c.row.qitemId)?.at);
      const answerDue = now.getTime() - Date.parse(answerSince) >= suppressionMinutes * 60_000;
      routeCandidate(now_); // the owner, or past it when it can't act now
      let reason = `${owner} can't act on it now`;
      if (now_.route === owner) {
        if (!answerDue) return null;
        reason = `no answer from ${owner} within ${suppressionMinutes} min`;
        const parent = resolveOrch(owner, now_.row);
        if (!parent || parent === owner) return null;
        now_.why += `; ${owner} didn't answer this finding within ${suppressionMinutes} min since ${answerSince} (no queue change on ` +
          `${c.row.qitemId}), so it goes to its parent route ${parent}`;
        now_.route = parent;
        routeAroundMissing(now_);
      }
      if (now_.route === owner || sessionMissing(now_.route)) return null;
      return { to: now_, reason };
    };
    /** #5478: the owner closed that finding itself and left the task as it was. Closing the alert doesn't answer the task,
     *  so the move it promised still happens, at the same bound, as a new finding to the same seat. A claim, note or
     *  heartbeat on the task since the finding opened answered it, and a finding anyone else closed covers the claim. */
    const ownerClosedRoute = (c: Candidate, finding: QueueItem): Candidate | null => {
      const closed = ["done", "canceled", "denied", "failed"];
      if (!ownerFirstKind(c.kind) || !closed.includes(finding.state)) return null;
      const answeredAt = latestIso(lastMeaningfulTransition(deps.db, c.row.qitemId)?.at, c.row.lastHeartbeat, c.row.claimedAt);
      if (evidenceIsNewer(answeredAt, finding.tsCreated)
        || latestClose(deps.db, finding.qitemId, closed)?.actor_session !== c.row.destinationSession) return null;
      // With no parent route nothing is filed again, even when the owner can't act now.
      const parent = resolveOrch(c.row.destinationSession, c.row, false);
      if (!parent || parent === c.row.destinationSession) return null;
      // Once per closed finding, however either one is written to afterwards.
      if (deps.queueRepo.getById(freshRecoveryId(deps.db, c.row.qitemId, undefined, undefined, finding.qitemId), { waiting: false })) return null;
      const to = unansweredRoute(c, finding, closed)?.to;
      if (to) to.why += `; ${c.row.destinationSession} closed finding ${finding.qitemId} without a queue change on ${c.row.qitemId}`;
      return to ?? null;
    };
    /** True when it moved. */
    const moveUnanswered = (c: Candidate, finding: QueueItem): Promise<boolean> | null => {
      const move = unansweredRoute(c, finding, ["pending", "in-progress"]);
      if (!move) return null;
      const { to: now_, reason } = move;
      const owner = c.row.destinationSession;
      const tags = finding.tags ?? [];
      // A no-op stays synchronous: yielding without invalidating the pass indexes admits stale reads.
      return (async () => {
        try {
          const { created } = await deps.queueRepo.handoff({
            qitemId: finding.qitemId, fromSession: STUCK_SWEEP_SESSION, toSession: now_.route,
            body: evidenceBody(deps.db, now_, false, seatEvidenceLines(owner, deps.seatEvidence, now), guidanceFor(now_))
              + (routeNotes.has(c.row.qitemId) ? `\nescalation route: ${routeNotes.get(c.row.qitemId)}` : ""),
            summary: findingTitle(now_.kind, c.row.qitemId, now_.ageMinutes),
            tags: routed.has(c.row.qitemId) && !tags.includes(ESCALATION_HOP_TAG) ? [...tags, ESCALATION_HOP_TAG] : tags,
            transitionNote: `stuck-sweep: finding moved from ${owner} to ${now_.route}: ${reason}`,
            evidenceRef: finding.evidenceRef,
          });
          othersMayHaveRun();
          findings.push({ kind: c.kind, qitemId: c.row.qitemId, findingQitemId: created.qitemId, action: "created" });
          return true;
        } catch (err) {
          othersMayHaveRun();
          recordFailure(`${c.kind} finding ${finding.qitemId} for ${c.row.qitemId} not moved to ${now_.route}`, err);
          return false;
        }
      })();
    };
    const unclaimedBacklog = new Map<string, Candidate[]>();
    for (const c of activeCandidates) {
      if (dueToYield()) await yieldLoop();
      // #3315: a terminal server can be lost during the pass too, with no maintenance drain active.
      if (deps.queueRepo.deliveryDrains.anyHeld()
        && deliveryHeld(deps.queueRepo.getById(c.row.qitemId, { waiting: false }) ?? c.row)) {
        drainDeferredIds.add(c.row.qitemId);
        continue;
      }
      if (unchangedUnroutable(c.row.qitemId)) { enqueueUnroutable(c); continue; }
      const dedupTag = findingDedupTag(c.kind, c.row.qitemId);
      const shared = recoveries.find(c.row.qitemId);
      const fold = foldable(c, shared);
      const backlogKey = shared && !fold ? null : activeBacklogKeyOf(c);
      if (backlogKey) {
        if (fold) foldFrom.set(c.row.qitemId, fold); else foldFrom.delete(c.row.qitemId);
        const rows = unclaimedBacklog.get(backlogKey);
        if (rows) rows.push(c); else unclaimedBacklog.set(backlogKey, [c]);
        continue;
      }
      if (!shared && isUnreachableUnclaimed(c)) {
        enqueueUnroutable(c);
        continue;
      }
      const sharedRow = shared ? indexed(() => deps.queueRepo.getById(shared.qitemId, { waiting: false })) : null;
      // A later accepted deadline can expire after the previous finding closed.
      // Its newer time is fresh evidence even when the pickup candidate wins this row.
      // An OPEN recovery still owns custody.
      const renewedDeadline = c.row.state === "in-progress" && sharedRow
        && Date.parse(c.row.closureRequiredAt ?? "") <= now.getTime()
        && !["pending", "in-progress", "blocked"].includes(sharedRow.state)
        && evidenceIsNewer(c.row.closureRequiredAt ?? "", sharedRow.tsUpdated);
      // #4712: a closed blocker-loop finding is renewed only by evidence newer than its closure: a loop that formed again
      // (downstream of a waiting row that never changed) is a new episode. With no newer evidence, whoever closed it (the
      // sweep or its owner) stays closed. A loop that formed while a recovery of another kind owned the row was only noted
      // on it, never reported: once that recovery closes, the loop is measured against the last blocker-loop finding on the
      // row instead (none: it was never reported), so its recipient hears about it without waiting for a change on its path.
      const lastLoopReport = c.kind === "blocker-loop" && sharedRow && findingKindOf(sharedRow) !== "blocker-loop"
        ? (deps.db.prepare(`SELECT ts_updated FROM queue_items WHERE (tags LIKE '%"stuck-sweep:%') AND tags LIKE ?
            ORDER BY ts_updated DESC LIMIT 1`).get(`%"${dedupTag}"%`) as { ts_updated: string } | undefined)?.ts_updated
          ?? new Date(0).toISOString()
        : sharedRow?.tsUpdated;
      const renewedLoop = c.kind === "blocker-loop" && !!sharedRow
        && !["pending", "in-progress", "blocked"].includes(sharedRow.state)
        && evidenceIsNewer(c.evidenceAt, lastLoopReport ?? "");
      const ownerClosed = sharedRow && !renewedDeadline ? ownerClosedRoute(c, sharedRow) : null;
      const renewed = renewedDeadline || renewedLoop || ownerClosed !== null;
      if (shared && !renewed) {
        if (keptOnBoundedRead(c) && ["pending", "in-progress", "blocked"].includes(shared.state)) continue;
        const existingTags = sharedRow?.tags ?? [];
        for (const tag of existingTags) if (tag.startsWith("stuck-sweep:")) liveDedupTags.add(tag);
        // Keep the original evidence as history, but do not leave it presented as
        // the current reason when a different condition now owns this recovery.
        // Only the sweep's own findings are mutable here, and only while they carry
        // the title it wrote: other recovery rows that share custody, and any owner-handled
        // finding (including a claim, note or tag), keep both their title and evidence body.
        if (sharedRow && isFindingRow(sharedRow)) {
          const currentKind = findingKindOf(sharedRow);
          const pickupOrDeadline = (kind: string) => kind === "stalled-after-claim" || kind === "overdue-claim";
          const humanUpdateNotice = currentKind === "unclaimed-obligation"
            && c.kind === "undelivered-human-notice"
            && deps.queueRepo.isRegisteredHumanUpdate(c.row);
          if (currentKind && currentKind !== c.kind && ((pickupOrDeadline(currentKind) && pickupOrDeadline(c.kind)) || humanUpdateNotice)
            && stillStuck(c)) { // the new reason must still hold on the row as it is now
            let replaceGeneratedText = false;
            try {
              replaceGeneratedText = isUntouchedGeneratedTitle(sharedRow, deps.queueRepo.transitionLog.listForQitem(sharedRow.qitemId),
                STUCK_SWEEP_SESSION, summary => sweepTitled(summary, c.row.qitemId));
            } catch (error) {
              log(`[stuck-sweep] title history unreadable for ${JSON.stringify(sharedRow.qitemId)}; preserving title and body: ${String(error)}`);
            }
            if (replaceGeneratedText) {
              const marker = "\n\n--- Original finding (historical) ---\n";
              const original = sharedRow.body.includes(marker) ? sharedRow.body.split(marker, 2)[1]! : sharedRow.body;
              const body = evidenceBody(deps.db, { ...c, route: sharedRow.destinationSession }, false,
                seatEvidenceLines(c.row.destinationSession, deps.seatEvidence, now), guidanceFor({ ...c, route: sharedRow.destinationSession })) + marker + original;
              const summary = findingTitle(c.kind, c.row.qitemId, c.ageMinutes);
              deps.db.prepare("UPDATE queue_items SET body = ?, summary = ? WHERE qitem_id = ? AND body = ? AND summary = ? AND state IN ('pending', 'in-progress', 'blocked')")
                .run(body, summary, shared.qitemId, sharedRow.body, sharedRow.summary);
            }
          }
        }
        const moving = sharedRow ? moveUnanswered(c, sharedRow) : null;
        if (moving && await moving) continue;
        if (["pending", "in-progress", "blocked"].includes(shared.state)) findings.push({ kind: c.kind, qitemId: c.row.qitemId, findingQitemId: shared.qitemId, action: "refreshed" });
        continue;
      }
      liveDedupTags.add(dedupTag);
      const existing = deps.db
        .prepare(
          // The first term is implied by the second (its pattern starts with that literal); it lets
          // the planner use idx_queue_items_recovery_tags (migration 099) instead of a full scan.
          `SELECT qitem_id, source_session, state, ts_updated FROM queue_items
            WHERE (tags LIKE '%"stuck-sweep:%') AND tags LIKE ? AND tags NOT LIKE '%"${BACKLOG_FOLDED_TAG}"%'
            ORDER BY CASE WHEN state IN ('pending', 'in-progress', 'blocked') THEN 0 ELSE 1 END,
                     ts_updated DESC, ts_created DESC, qitem_id DESC
            LIMIT 1`,
        )
        .get(`%"${dedupTag}"%`) as
        | { qitem_id: string; source_session: string; state: string; ts_updated: string }
        | undefined;
      const existingIsOpen = existing && ["pending", "in-progress", "blocked"].includes(existing.state);
      if (existing && existingIsOpen) {
        if (keptOnBoundedRead(c)) { liveDedupTags.delete(dedupTag); continue; }
        // Age is derived at read time; an unchanged scan is not a transition.
        findings.push({ kind: c.kind, qitemId: c.row.qitemId, findingQitemId: existing.qitem_id, action: "refreshed" });
      } else if (renewed || !existing || evidenceIsNewer(c.evidenceAt, existing.ts_updated)) {
        // The row was found stuck before the pass's later yields and awaited writes: its rule runs again on the row as
        // it is now, and a row that no longer qualifies gets no new finding (its dedup tag stays live this pass).
        // the escalation note and hop recorded at listing belong to that route; keep only what this run records
        // (ownerClosed was read and routed just above, with nothing awaited since)
        if (!ownerClosed) {
          routeNotes.delete(c.row.qitemId);
          routed.delete(c.row.qitemId);
        }
        const now_ = ownerClosed ?? freshCandidate(c.kind, c.row.qitemId, c.jobId);
        if (!now_) continue;
        if (!ownerClosed) routeCandidate(now_); // its destination, reason and targets as they are now
        if (!shared && !activeBacklogKeyOf(now_) && isUnreachableUnclaimed(now_)) {
          enqueueUnroutable(now_);
          continue;
        }
        // A person's own row (their answer or ask) waits on a live agent seat that only couldn't take a wake, and its
        // finding comes back to them (routeAroundFailedWake). Nothing in it is theirs to do, so it reaches them as a notice
        // from OpenRig: an update from the sweep, at the person's own address, never an ask from themselves. The other
        // routes back to a creator (no wake route, a terminal seat, a missing seat) ask the person to act, and stay asks.
        // When the person's address can't be read, the finding is written as before, so it's never lost.
        let noticeTo: string | null = null;
        if (c.kind === "undelivered-wake" && !now_.verificationTargets && now_.failedWakeToCreator && now_.route === creatorAddress(deps.db, now_.row)) {
          try {
            const person = isHumanSeatSessionRef(now_.route) ? now_.route : deps.queueRepo.reachablePerson(now_.route);
            noticeTo = person && isHumanSeatSessionRef(person) ? person : null;
          } catch { noticeTo = null; }
        }
        const personNotice = noticeTo !== null;
        const input = {
          // A finding folded into a parent's notice (#2988) holds its id without owning the row: a new one gets its own.
          qitemId: freshRecoveryId(deps.db, c.row.qitemId, renewedDeadline ? c.row.closureRequiredAt! : undefined,
            renewedLoop ? c.evidenceAt : undefined, ownerClosed ? sharedRow!.qitemId : undefined),
          // The detector is machinery, not a seat: the obligation's own creator is the
          // finding's source (the workflow-exception precedent), except on a person's notice about their own row.
          sourceSession: personNotice ? STUCK_SWEEP_SESSION : c.row.sourceSession,
          ...(!personNotice ? { creatorQitemId: c.row.qitemId } : {}),
          destinationSession: noticeTo ?? now_.route,
          body: evidenceBody(deps.db, now_, personNotice, seatEvidenceLines(now_.row.destinationSession, deps.seatEvidence, now), guidanceFor(now_))
            + (routeNotes.has(c.row.qitemId) ? `\nescalation route: ${routeNotes.get(c.row.qitemId)}` : ""),
          summary: now_.verificationTargets
            ? custodyHeadline(c.row.qitemId, now_.verificationTargets, now_.ageMinutes)
            : personNotice
              ? personNoticeTitle(c.row.qitemId, now_.row.destinationSession, now_.ageMinutes)
              : findingTitle(c.kind, c.row.qitemId, now_.ageMinutes),
          ...(personNotice ? { humanIntent: "update" as const } : {}),
          ...(!personNotice && now_.row.returnRoute ? {
            returnRoute: now_.row.returnRoute,
            returnRouteBasis: now_.row.returnRouteBasis,
          } : {}),
          evidenceRef: `rig queue show ${c.row.qitemId}`,
          tags: [STUCK_SWEEP_FINDING_TAG, dedupTag, recoveryTag(c.row.qitemId),
            ...(routed.has(c.row.qitemId) || now_.row.tags?.includes(ESCALATION_HOP_TAG) ? [ESCALATION_HOP_TAG] : []),
            ...(now_.row.tags ?? []).filter((tag) => /^(project|mission|slice):/.test(tag))],
          // OpenRig's own finding, whoever created the stuck row.
          wakeTrigger: "openrig" as const,
        };
        const createFinding = async (payload: typeof input): Promise<void> => {
          const created = await deps.queueRepo.create(payload);
          // An existing row with this id, same source and destination, comes back as an idempotent retry: a closed one is
          // no finding for the row now, so it's reported, never counted as created.
          if (!["pending", "in-progress", "blocked"].includes(created.state)) {
            throw new Error(`${created.qitemId} already exists and is ${created.state}`);
          }
          findings.push({ kind: c.kind, qitemId: c.row.qitemId, findingQitemId: created.qitemId, action: "created" });
        };
        const failure = `${c.kind} finding for ${c.row.qitemId} to ${now_.route} not created`;
        // The parent route's finding has no fallback to the originating agent: a rig it can't reach is a reported failure.
        if (ownerClosed || !missingRig(now_.route) && !(hasGap.get(c.row.qitemId, gapNote(now_.row.sourceSession, now_.route))
          && !deps.queueRepo.acceptsDestination(now_.route))) {
          try {
            await createFinding(input);
            othersMayHaveRun();
            continue;
          } catch (err) {
            othersMayHaveRun();
            if (ownerClosed || !unknownRig(err)) {
              recordFailure(failure, err);
              continue;
            }
          }
        }
        routeNotes.delete(c.row.qitemId);
        routed.delete(c.row.qitemId);
        const live = freshCandidate(c.kind, c.row.qitemId, c.jobId);
        if (!live || deliveryHeld(live.row) || recoveries.find(c.row.qitemId)) continue;
        routeCandidate(live);
        if (live.route !== now_.route) continue;
        const target = sourceAgent(creatorAddress(deps.db, live.row), now_.route);
        if (target) {
          try {
            // To an agent: the finding as it always was, never a person's notice.
            await createFinding({ ...input, destinationSession: target, sourceSession: c.row.sourceSession, humanIntent: undefined,
              returnRoute: live.row.returnRoute,
              returnRouteBasis: live.row.returnRouteBasis,
              summary: personNotice ? findingTitle(c.kind, c.row.qitemId, now_.ageMinutes) : input.summary,
              tags: input.tags.filter((tag) => tag !== ESCALATION_HOP_TAG || live.row.tags?.includes(tag)),
              body: `${evidenceBody(deps.db, { ...live, route: target }, false, seatEvidenceLines(live.row.destinationSession, deps.seatEvidence, now), guidanceFor({ ...live, route: target }))}\nOriginal finding destination ${now_.route} references a missing rig. This finding goes to the originating agent.` });
            othersMayHaveRun();
            continue;
          } catch (err) {
            othersMayHaveRun();
            if (!unknownRig(err)) {
              recordFailure(`${failure} (source fallback to ${target})`, err);
              continue;
            }
          }
        }
        reportGap({ row: live.row, kind: live.kind, destination: now_.route });
      }
    }

    // A seat's standing notice for those rows. It stands for every row it has listed until that row is resolved at its
    // source (the evidence a finding per row needs to close: claimed, parked, closed) or gets a finding of its own, so a
    // detection filter (a raised threshold, the wake ladder) never reads as done. While any is left it stays open and is
    // rewritten in place; once none is, the sweep closes it. A closed notice, dismissed or resolved, holds back only the
    // rows it stood for, each only until it has newer evidence than the close: any other row files a new notice. It wakes
    // the seat once, when it's filed.
    const backlogRow = (c: Candidate): BacklogRow => ({ qitemId: c.row.qitemId, since: c.evidenceAt, from: c.row.sourceSession, creator: creatorAddress(deps.db, c.row), summary: c.row.summary });
    const backlogPrefix = unclaimedBacklogTag("");
    const backlogSeats = new Set(unclaimedBacklog.keys());
    for (const { tags } of deps.db.prepare(`SELECT tags FROM queue_items WHERE state IN ('pending', 'in-progress', 'blocked')
        AND (tags LIKE '%"stuck-sweep:%') AND tags LIKE ?`).all(`%"${backlogPrefix}%`) as Array<{ tags: string }>) {
      try {
        for (const tag of JSON.parse(tags) as string[]) if (tag.startsWith(backlogPrefix)) backlogSeats.add(tag.slice(backlogPrefix.length));
      } catch { /* Skip malformed tags */ }
    }
    /** #2988: the one declared delegation parent a seat's rows go to now, or null (none, several, another route, or a
     *  resolver the caller supplied, whose outcome isn't known). Read once per seat until other code may have run. */
    const parentNow = (seat: string): string | null => {
      if (deps.resolveOrchestrator) return null;
      if (!parentsNow.has(seat)) {
        const route = resolveEscalationOwner(deps.db, seat, target => deps.queueRepo.acceptsDestination(target));
        parentsNow.set(seat, route.outcome === "parent" ? route.owner : null);
      }
      return parentsNow.get(seat)!;
    };
    /** #2988: the open notice with this key lists the row (one actually written: a create that failed leaves the row
     *  where it was). */
    const openNoticeLists = (tag: string, id: string): boolean => {
      const open = deps.db.prepare(`SELECT body FROM queue_items WHERE state IN ('pending', 'in-progress', 'blocked')
          AND (tags LIKE '%"stuck-sweep:%') AND tags LIKE ? ESCAPE '\\' LIMIT 1`)
        .get(`%"${tag.replace(/[\\%_]/g, (ch) => `\\${ch}`)}"%`) as { body: string } | undefined;
      return open ? backlogRowsOf(open.body)?.has(id) === true : false;
    };
    /** #2988: an open notice to this seat's delegation parent lists the row. */
    const parentNoticeStandsFor = (seat: string, id: string): boolean => {
      const parent = parentNow(seat);
      return parent ? openNoticeLists(parentBacklogTag(parent, seat), id) : false;
    };
    /** #2988: a row a parent's notice stands for no longer goes to that parent (another parent, none, or a used hop). The
     *  notice lets go of it only once something written stands for it where it goes now: the open notice it goes to lists
     *  it, or a closed one there holds it back this pass (a finding of its own lets go of it before this). Under a detection
     *  filter (a raised threshold, the wake ladder), or while that notice can't be written, nothing does, and the old notice
     *  keeps standing for it: a detection filter never reads as done. A pass files a seat's rows before it reads the notices no row goes to, so a
     *  row usually moves in one pass; at worst it is in both notices for one more. */
    /** #2988: per notice key, the rows a closed notice held back this pass (below), so a notice a row leaves can tell. */
    const heldBack = new Map<string, Set<string>>();
    const coveredElsewhere = (seat: string, id: string): boolean => {
      if (hasConsumedEscalationHop(deps.db, id)) return false;
      const next = parentNow(seat);
      const tag = next ? parentBacklogTag(next, seat) : unclaimedBacklogTag(seat);
      // A closed notice there that holds the row back (dismissed by where it goes now) stands for it too.
      return openNoticeLists(tag, id) || heldBack.get(tag)?.has(id) === true;
    };
    /** Closes the per-row findings a parent's notice now stands for (#2988's transition), once that notice is written. The
     *  rows and their findings were read before the pass yielded and awaited writes, so each fold rechecks, right before
     *  it writes and with nothing awaited in between, everything it rests on: the row still waits unclaimed at the
     *  seat, the seat's one declared delegation parent is still this parent (and the row's one hop unused), the
     *  finding is still the row's open recovery, nobody's taken it up, and the written notice is open and lists the
     *  row. Anything else, or anything it can't read, leaves the finding open and unmarked. */
    const foldInto = async (noticeId: string, seat: string, parent: string, rowIds: string[]): Promise<void> => {
      for (const id of rowIds) {
        const findingId = foldFrom.get(id);
        if (!findingId) continue;
        foldFrom.delete(id);
        if (dueToYield()) await yieldLoop();
        const row = deps.queueRepo.getById(id, { waiting: false });
        if (!row || row.state !== "pending" || row.claimedAt || row.destinationSession !== seat) continue;
        if (deps.resolveOrchestrator || hasConsumedEscalationHop(deps.db, id)) continue;
        // The whole rule that made the row's finding, on the row as it is now (a wake that failed meanwhile, a person's
        // ask, a live ladder), not only its state.
        if (!unclaimedCandidate(id, false)) continue;
        const route = resolveEscalationOwner(deps.db, seat, target => deps.queueRepo.acceptsDestination(target));
        if (route.outcome !== "parent" || route.owner !== parent) continue;
        const finding = deps.db.prepare("SELECT state, claimed_at, destination_session FROM queue_items WHERE qitem_id = ?").get(findingId) as
          { state: string; claimed_at: string | null; destination_session: string } | undefined;
        if (!finding || finding.state !== "pending" || finding.claimed_at || finding.destination_session !== parent) continue;
        if (findQueueRecovery(deps.db, id)?.qitemId !== findingId) continue;
        // The notice still reaches the parent: one that changed hands (a handoff, a fallback) isn't the parent's signal.
        const notice = deps.db.prepare("SELECT state, body, destination_session FROM queue_items WHERE qitem_id = ?").get(noticeId) as
          { state: string; body: string; destination_session: string } | undefined;
        if (!notice || !["pending", "in-progress", "blocked"].includes(notice.state) || notice.destination_session !== parent
          || backlogRowsOf(notice.body)?.has(id) !== true) continue;
        try {
          // The mark and the close together: a close that fails leaves the finding open and unmarked, as it was.
          deps.db.transaction(() => {
            deps.db.prepare(`UPDATE queue_items SET tags = json_insert(tags, '$[#]', ?) WHERE qitem_id = ? AND json_valid(tags)
              AND NOT EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)`).run(BACKLOG_FOLDED_TAG, findingId, BACKLOG_FOLDED_TAG);
            deps.queueRepo.update({
              qitemId: findingId,
              actorSession: "stuck-sweep@system",
              state: "done",
              closureReason: "no-follow-on",
              transitionNote: `stuck-sweep folded: unclaimed-obligation on ${id} into the standing unclaimed-backlog notice ${noticeId} for ${parent}, which now stands for this row`,
            });
          })();
          findings.push({ kind: "unclaimed-obligation", qitemId: id, findingQitemId: findingId, action: "closed" });
        } catch (err) {
          const message = `unclaimed-obligation finding ${findingId} for ${id} not folded into ${noticeId}: ${err instanceof Error ? err.message : String(err)}`;
          log(`[stuck-sweep] ${message}`);
          failedCreates.push(message);
        }
        othersMayHaveRun();
      }
    };
    /** A notice its owner parked with a wake that's still live, or that the owner's own recurring reminder still serves:
     *  the owner's way back to it, which closing the notice would end. Read as it is now. */
    const parkedWithLiveWake = (noticeId: string): boolean => {
      const notice = deps.db.prepare("SELECT state FROM queue_items WHERE qitem_id = ?").get(noticeId) as { state: string } | undefined;
      return notice?.state === "blocked" && (deps.queueRepo.getParkWakeStatus(noticeId)?.live === true
        || deps.queueRepo.parkWakeServedByOwnReminder(noticeId));
    };
    for (const key of backlogSeats) {
      if (dueToYield()) await yieldLoop();
      const rows = unclaimedBacklog.get(key) ?? [];
      const { seat, parent } = backlogKeyParts(key);
      const tag = parent ? parentBacklogTag(parent, seat) : unclaimedBacklogTag(seat);
      liveDedupTags.add(tag);
      const node = agentSeatNode(seat);
      // A polling member's notice says whether it's checking in; an agent seat's names the route to add instead; a
      // parent's says whose backlog it is.
      const polled = !parent && (rows.length > 0 ? rows.some(polledUnclaimed) : pollsForWork(seat));
      const backlogText = (standsFor: BacklogRow[]) => parent
        ? parentBacklogText(seat, parent, standsFor, ageMinutes, parentNow(seat) === parent)
        : polled && deps.queueRepo.isIssuedConversation(seat)
          ? conversationBacklogText(seat, standsFor, ageMinutes, "conversation", deps.queueRepo.lastInboxCheckIn(seat), now)
          : polled && deps.queueRepo.isSelfRoutedConversation(seat)
            ? conversationBacklogText(seat, standsFor, ageMinutes, "named", deps.queueRepo.lastInboxCheckIn(seat), now)
          : polled && deps.queueRepo.isExternalCliSeat(seat)
            ? conversationBacklogText(seat, standsFor, ageMinutes, "attached", deps.queueRepo.lastInboxCheckIn(seat), now)
          : polled
            ? polledBacklogText(seat, standsFor, ageMinutes, deps.queueRepo.hostedMemberCheckIn(seat, now), now)
            : unclaimedBacklogText(seat, standsFor, ageMinutes, node);
      // A polling member's notice goes where its rows' findings went: the person, else their creator when they share one,
      // else the operator agent. With none, it stays with the member, which reads it when it next checks. A parent's
      // notice uses the same parent/default receiver/person rule as an unclaimed reminder, without a creator override.
      const recipientFor = (creators: Array<string | null>): string | null => {
        try {
          if (parent) return unclaimedReminderRecipient(deps.db, deps.queueRepo, seat, null);
          if (!polled) return seat;
          const distinct = [...new Set(creators)];
          return noWakeRecipient(seat, distinct.length === 1 ? distinct[0]! : null).seat ?? seat;
        } catch (err) {
          const message = `unclaimed-backlog notice for ${parent ? `${seat}, to its delegation parent ${parent},` : seat} not routed: ${err instanceof Error ? err.message : String(err)}`;
          log(`[stuck-sweep] ${message}`);
          failedCreates.push(message);
          return null;
        }
      };
      /** Files a notice and wakes its recipient; its id, or null when deferred or when the create failed (reported in failedCreates). */
      const fileNotice = async (text: { summary: string; body: string }, recipient: string, creators: Array<string | null> = []): Promise<string | null> => {
        if (deps.queueRepo.deliveryDrains.holds(seat)) return null;
        try {
          const created = await deps.queueRepo.create({
            // A notice about a seat's own rows comes from that seat, as a restore notice does; OpenRig wakes its recipient.
            sourceSession: seat,
            destinationSession: recipient,
            body: text.body,
            summary: text.summary,
            evidenceRef: `rig queue list --destination ${seat} --state pending`,
            tags: [STUCK_SWEEP_FINDING_TAG, tag,
              ...(polled && recipient !== seat && creators.length > 0 && creators.every((c) => c === recipient)
                ? [creatorMark(recipient)] : [])],
            wakeTrigger: "openrig" as const,
          });
          othersMayHaveRun();
          findings.push({ kind: "unclaimed-backlog", qitemId: key, findingQitemId: created.qitemId, action: "created" });
          return created.qitemId;
        } catch (err) {
          const message = `unclaimed-backlog notice for ${parent ? `${seat}, to its delegation parent ${parent},` : seat} not created: ${err instanceof Error ? err.message : String(err)}`;
          othersMayHaveRun();
          log(`[stuck-sweep] ${message}`);
          failedCreates.push(message);
          return null;
        }
      };
      /** A notice parked with a live wake (parkedWithLiveWake) whose currently tracked rows got a replacement notice
       *  (`filed`) stays parked with that wake instead of closing. Rows temporarily held or tracked elsewhere may be absent
       *  from the replacement. It stops tracking every row and lets go of this key, so it's no longer the seat's standing
       *  notice and the sweep doesn't rewrite or close it again, and it says where the replacement went. Whether that was
       *  written: a notice with no live wake, or one no longer parked, closes as before. */
      const releaseParked = (noticeId: string, filed: string, recipient: string, refiled: string): boolean => deps.db.transaction(() => {
        const notice = deps.db.prepare("SELECT body FROM queue_items WHERE qitem_id = ?").get(noticeId) as { body: string } | undefined;
        if (!notice || !parkedWithLiveWake(noticeId)) return false;
        const body = notice.body.split("\n").filter((l) => !l.startsWith(BACKLOG_ROWS_PREFIX)).join("\n")
          + `\nnote: a replacement notice for the rows this one currently tracked went to ${recipient} (${filed}). Rows ` +
          `temporarily held or tracked elsewhere may not be in it. This notice no longer tracks any row, and the sweep won't ` +
          `rewrite or close it: it stays parked with its wake. Close it once it's no longer needed.`
          + `\n${BACKLOG_ROWS_PREFIX}[]`;
        const written = deps.db.prepare(`UPDATE queue_items SET body = ?, tags = (SELECT json_group_array(value) FROM json_each(tags)
            WHERE NOT (type = 'text' AND value = ?))
          WHERE qitem_id = ? AND state = 'blocked' AND json_valid(tags)`).run(body, tag, noticeId).changes === 1;
        // A same-state daemon note is bookkeeping, not the owner's response or a new park: the park and its wake stand.
        if (written) deps.queueRepo.transitionLog.append({ qitemId: noticeId, state: "blocked", actorSession: "daemon@system",
          transitionNote: `${refiled} (${filed}). It was parked with a live wake, so it stays parked with that wake instead of closing; it no longer stands for any row` });
        return written;
      })();
      const last = deps.db
        .prepare(
          // The first term lets the planner use idx_queue_items_recovery_tags, as the finding lookup above does.
          `SELECT qitem_id, state, ts_updated, summary, body, destination_session, tags FROM queue_items
            WHERE (tags LIKE '%"stuck-sweep:%') AND tags LIKE ? ESCAPE '\\'
            ORDER BY CASE WHEN state IN ('pending', 'in-progress', 'blocked') THEN 0 ELSE 1 END,
                     ts_updated DESC, ts_created DESC, qitem_id DESC
            LIMIT 1`,
        )
        .get(`%"${tag.replace(/[\\%_]/g, (ch) => `\\${ch}`)}"%`) as
        | { qitem_id: string; state: string; ts_updated: string; summary: string | null; body: string; destination_session: string; tags: string | null }
        | undefined;
      if (deps.queueRepo.deliveryDrains.holds(seat)) {
        // A hold is not completion. Keep the standing notice unless every named source has positively closed.
        const sources = last ? backlogRowsOf(last.body) : null;
        const unresolved = !sources || deps.db.prepare(`SELECT 1 FROM json_each(?) source
          LEFT JOIN queue_items q ON q.qitem_id = source.value
          WHERE q.qitem_id IS NULL OR q.state IN ('pending', 'in-progress', 'blocked') LIMIT 1`)
          .get(JSON.stringify([...sources])) !== undefined;
        if (unresolved) continue;
      }
      if (last && ["pending", "in-progress", "blocked"].includes(last.state)) {
        const listedNow = new Set(rows.map((c) => c.row.qitemId));
        // An unreadable list is rebuilt as every row still waiting unclaimed at the seat: all it could have stood for that
        // nothing has resolved yet, and maybe more, never just the rows that qualify on this pass (review of #3049). From
        // there the notice follows its rows as any other: it lets go of each one only as it's resolved or covered elsewhere.
        // A member's notice the sweep marked as filed to the one creator of its rows only ever listed that creator's rows:
        // the mark alone proves it, and it names that creator, whoever holds the notice now (any rewrite that brings in
        // another creator's row drops it). Without the mark (an operator that is no longer recognized, an older notice,
        // unreadable tags), it carries every unresolved row.
        const readable = backlogRowsOf(last.body);
        const onlyFrom = markedCreator(last.tags); // Already-resolved notice metadata; never reinterpret it as a creator row.
        // A released creator spelling cannot filter current creators; rebuild the unreadable list from every unresolved row.
        const filterCreator = onlyFrom !== null && unattributedSessionAddress(deps.db, onlyFrom) !== null ? onlyFrom : null;
        const stoodFor = readable ?? new Set((deps.db.prepare(`SELECT qitem_id AS qitemId, source_session AS sourceSession FROM queue_items WHERE destination_session = ?
            AND state = 'pending' AND claimed_at IS NULL
            AND NOT (json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?))`)
          .all(seat, STUCK_SWEEP_FINDING_TAG) as Array<Pick<QueueItem, "qitemId" | "sourceSession">>)
          .filter(row => filterCreator === null || creatorAddress(deps.db, row) === filterCreator).map(row => row.qitemId));
        // #2988: rows this notice lets go of only because something else stands for them now (a finding of their own,
        // another parent's or the seat's own notice, a temporary typing hold, or this pass's route for them). Nothing resolved them, so a notice the
        // sweep closes doesn't hold them back: they leave its list before it closes. Each is kept with the row as read, for a
        // parked notice that keeps listing them (below).
        const routedAway = new Map<string, QueueItem>();
        // Read within the sweep's bounded yield (a rebuilt list can be long); a notice changed meanwhile is left for the next pass.
        const still: BacklogRow[] = [];
        let yielded = false;
        for (const id of [...stoodFor].filter((x) => !listedNow.has(x))) {
          if (dueToYield()) {
            await yieldLoop();
            yielded = true;
          }
          const row = indexed(() => deps.queueRepo.getById(id, { waiting: false }));
          // Gone, someone else's now, or resolved at its source.
          if (!row || row.destinationSession !== seat) continue;
          // A typing hold is temporary custody, not a dismissal of this work. Let the closed notice release the row:
          // when the hold clears, it can qualify again even without a newer pending timestamp or wake attempt.
          if (row.state === "pending" && !row.claimedAt && row.lastNudgeResult === "retained:typing_guard") {
            routedAway.set(id, row);
            continue;
          }
          if (deliveryResolutionEvidence(deps, "unclaimed-obligation", id, now)) continue;
          // Held by a finding or recovery of its own (one actually written, so a create that failed this pass leaves the row
          // here): that finding holds it back from now on, a dismissed one too. The notice lets go of it rather than also
          // holding it once closed: a fold into a parent's notice (#2988) can release that finding's custody, and the row
          // must then be able to reach a notice again.
          if (recoveries.find(id)) {
            routedAway.set(id, row);
            continue;
          }
          // A parent's notice lets go of a row whose seat's delegation parent is now another seat (or none), or whose one
          // escalation hop is used; a seat's own notice, of a row its new parent's notice already stands for (#2988).
          if (parent
            ? (parentNow(seat) !== parent || hasConsumedEscalationHop(deps.db, id)) && coveredElsewhere(seat, id)
            : parentNoticeStandsFor(seat, id)) {
            routedAway.set(id, row);
            continue;
          }
          still.push({ qitemId: id, since: pendingSince(deps.db, id) ?? row.tsCreated, from: row.sourceSession, creator: creatorAddress(deps.db, row), summary: row.summary });
        }
        if (yielded) {
          const noticeNow = deps.db.prepare("SELECT state, body FROM queue_items WHERE qitem_id = ?").get(last.qitem_id) as { state: string; body: string } | undefined;
          if (!noticeNow || !["pending", "in-progress", "blocked"].includes(noticeNow.state) || noticeNow.body !== last.body) {
            findings.push({ kind: "unclaimed-backlog", qitemId: key, findingQitemId: last.qitem_id, action: "refreshed" });
            continue;
          }
        }
        const standsFor = [...rows.map(backlogRow), ...still];
        if (standsFor.length === 0) {
          // Routing isn't resolution. A notice parked with a live wake (parkedWithLiveWake) doesn't close while a row it
          // stood for is only routed elsewhere (a typing hold, a finding of its own, another notice): that would end the
          // park and stop its wake. It's left exactly as it is, still listing its rows, so a row that comes back rejoins it
          // with no new notice, and a row resolved meanwhile stays in the list a closed notice holds back. It closes below
          // once every row it lists is resolved, or once its wake is no longer live.
          if (routedAway.size > 0 && parkedWithLiveWake(last.qitem_id)) {
            findings.push({ kind: "unclaimed-backlog", qitemId: key, findingQitemId: last.qitem_id, action: "refreshed" });
            continue;
          }
          if (routedAway.size > 0 || !readable) {
            // Only the rows something resolved stay in the list the closed notice holds back. A notice whose list was
            // unreadable never knew its rows, so it holds none back.
            const kept = readable ? [...readable].filter((id) => !routedAway.has(id)) : [];
            const body = last.body.split("\n").filter((l) => !l.startsWith(BACKLOG_ROWS_PREFIX)).join("\n")
              + `\n${BACKLOG_ROWS_PREFIX}${JSON.stringify(kept)}`;
            deps.db.prepare("UPDATE queue_items SET body = ? WHERE qitem_id = ? AND body = ? AND state IN ('pending', 'in-progress', 'blocked')")
              .run(body, last.qitem_id, last.body);
          }
          await deps.queueRepo.update({
            qitemId: last.qitem_id,
            actorSession: "stuck-sweep@system",
            state: "done",
            closureReason: "no-follow-on",
            transitionNote: parent
              ? `stuck-sweep resolved: unclaimed-backlog on ${seat} for ${parent}: every row it stood for is claimed, parked, closed, temporarily held, has its own finding or no longer goes to ${parent}`
              : `stuck-sweep resolved: unclaimed-backlog on ${seat}: every row it stood for is claimed, parked, closed, temporarily held, has its own finding or is in its delegation parent's notice`,
          });
          othersMayHaveRun();
          findings.push({ kind: "unclaimed-backlog", qitemId: key, findingQitemId: last.qitem_id, action: "closed" });
          continue;
        }
        // A notice that went to one of its rows' creators (no person reachable) shows that creator only rows it sent. When a
        // row from anyone else would join it, one notice for every row it stands for goes where a new notice would go now,
        // which wakes that recipient, and only then does this one close: a notice the sweep closed holds its rows back, so a
        // failed create leaves it open as it was (not rewritten), and the next pass tries again. A person, the operator
        // agent and the member see any of the rows.
        // Reuse this refile-before-close path when a standing parent's notice no longer reaches an acting owner.
        // A notice someone already handed elsewhere keeps that custody.
        // A notice its owner parked with a wake that's still live isn't closed here: closing it would end that park and stop
        // its wake, the owner's own way back to it. It lets go of every row and of this key instead (releaseParked).
        const selectParent = parent && parentNow(seat) === parent && last.destination_session === parent;
        const parentRecipient = selectParent ? recipientFor([]) : null;
        if (selectParent && parentRecipient === null) continue;
        if ((parentRecipient !== null && parentRecipient !== parent)
          || (polled && last.destination_session !== seat && !seesAnyRow(last.destination_session)
            && standsFor.some((r) => r.creator !== last.destination_session))) {
          const creators = standsFor.map((r) => r.creator);
          const recipient = parentRecipient ?? recipientFor(creators);
          if (recipient === null) continue;
          const filed = await fileNotice(backlogText(standsFor), recipient, creators);
          if (!filed) continue;
          const refiled = parent
            ? `stuck-sweep re-filed: unclaimed-backlog on ${seat}: its delegation parent ${parent} is no longer an eligible recipient; a replacement notice for the rows it currently tracks went to ${recipient}`
            : `stuck-sweep re-filed: unclaimed-backlog on ${seat}: a row it stands for didn't come from ${last.destination_session}, the creator it went to; a replacement notice for the rows it currently tracks went to ${recipient}`;
          if (releaseParked(last.qitem_id, filed, recipient, refiled)) continue;
          await deps.queueRepo.update({
            qitemId: last.qitem_id,
            actorSession: "stuck-sweep@system",
            state: "done",
            closureReason: "no-follow-on",
            transitionNote: refiled,
          });
          othersMayHaveRun();
          findings.push({ kind: "unclaimed-backlog", qitemId: key, findingQitemId: last.qitem_id, action: "closed" });
          continue;
        }
        // A creator's notice that now stands for another creator's row (its recipient sees any row) is no longer creator-only.
        if (onlyFrom !== null && standsFor.some((r) => r.creator !== onlyFrom)) {
          deps.db.prepare(`UPDATE queue_items SET tags = (SELECT json_group_array(value) FROM json_each(tags)
              WHERE NOT (type = 'text' AND substr(value, 1, length(?)) = ?))
            WHERE qitem_id = ? AND json_valid(tags)`).run(BACKLOG_TO_CREATOR_PREFIX, BACKLOG_TO_CREATOR_PREFIX, last.qitem_id);
        }
        // A notice parked with a live wake (parkedWithLiveWake) keeps listing the rows that are only routed elsewhere for now,
        // each as it was listed, beside the rows it stands for. Dropped here, they'd be gone from its list once the rest are
        // resolved: it would read as resolved and close, ending its park and wake while they still wait, and a returning row
        // would get a new notice. Any other notice lets go of them, as before.
        const routedKept: BacklogRow[] = routedAway.size > 0 && parkedWithLiveWake(last.qitem_id)
          ? [...routedAway.values()].map((row) => ({ qitemId: row.qitemId, since: pendingSince(deps.db, row.qitemId) ?? row.tsCreated,
            from: row.sourceSession, creator: creatorAddress(deps.db, row), summary: row.summary }))
          : [];
        const text = backlogText([...standsFor, ...routedKept]);
        let written = text.summary === last.summary && text.body === last.body;
        if (!written) {
          written = deps.db.prepare("UPDATE queue_items SET body = ?, summary = ? WHERE qitem_id = ? AND body = ? AND summary IS ? AND state IN ('pending', 'in-progress', 'blocked')")
            .run(text.body, text.summary, last.qitem_id, last.body, last.summary).changes === 1;
        }
        findings.push({ kind: "unclaimed-backlog", qitemId: key, findingQitemId: last.qitem_id, action: "refreshed" });
        if (parent && written) await foldInto(last.qitem_id, seat, parent, standsFor.map((r) => r.qitemId));
        continue;
      }
      if (rows.length === 0) continue;
      // Each row's rule again, on the row as it is now, as a finding per row is checked right before it's created.
      const current = rows.flatMap((c) => {
        routeNotes.delete(c.row.qitemId);
        routed.delete(c.row.qitemId);
        const now_ = freshCandidate(c.kind, c.row.qitemId);
        if (now_) routeCandidate(now_);
        if (!now_ || activeBacklogKeyOf(now_) !== key) {
          if (now_ && !recoveries.find(now_.row.qitemId) && !activeBacklogKeyOf(now_) && isUnreachableUnclaimed(now_)) {
            enqueueUnroutable(now_);
          }
          return [];
        }
        // A row held by a recovery stays out, unless that recovery is the per-row finding this notice folds in.
        const held = recoveries.find(now_.row.qitemId);
        return !held || (parent && foldFrom.get(now_.row.qitemId) === held.qitemId) ? [now_] : [];
      });
      if (current.length === 0) continue;
      // A closed notice whose list is unreadable holds back every row, each until it has newer evidence than the close.
      const covered = last ? backlogRowsOf(last.body) : null;
      if (last && !current.some((c) => (covered !== null && !covered.has(c.row.qitemId)) || evidenceIsNewer(c.evidenceAt, last.ts_updated))) {
        heldBack.set(tag, new Set(current.map((c) => c.row.qitemId)));
        continue;
      }
      const creators = current.map(c => creatorAddress(deps.db, c.row));
      const recipient = recipientFor(creators);
      if (recipient === null) continue;
      const filed = await fileNotice(backlogText(current.map(backlogRow)), recipient,
        creators);
      if (filed && parent) await foldInto(filed, seat, parent, current.map((c) => c.row.qitemId));
    }

    // #514: create-once notices for unreachable unclaimed obligations, identified by STUCK_SWEEP_FINDING_TAG plus
    // unroutableNoticeTag(source, destination) alone (matching unclaimed-backlog notices).
    const reachableNoticeTarget = (seat: string | null | undefined, destination: string): seat is string => {
      if (!seat || seat === destination || isMachinerySession(seat) || sessionMissing(seat)
        || classOf(seat) === "unroutable" || isBoundTerminalSeat(deps.db, seat)
        || !deps.queueRepo.acceptsDestination(seat)) return false;
      if (!isHumanTarget(seat)) {
        const latest = deps.db.prepare(
          "SELECT status FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1",
        ).get(seat) as { status: string } | undefined;
        if (latest && ["exited", "superseded", "detached"].includes(latest.status)) return false;
      }
      return true;
    };
    const unreachableNoticeTarget = (destination: string, creator: string | null): string | null =>
      [creator, (deps.resolveRecoveryAgentSeat ?? resolveRecoveryAgentSeat)(), (deps.resolveOperatorSeat ?? resolveOperatorSeat)()]
        .find((seat) => reachableNoticeTarget(seat, destination)) ?? null;
    const findLatestNonSweepClosedUnroutable = (
      source: string,
      destination: string,
    ): { qitemId: string; tsUpdated: string } | null => {
      const closed = findUnroutableNotice(deps.db, source, destination, { states: ["done", "canceled"] });
      if (!closed) return null;
      return closedBySweepResolution(deps.db, closed.qitemId, closed.state)
        ? null
        : { qitemId: closed.qitemId, tsUpdated: closed.tsUpdated };
    };
    const recountQualifyingUnroutable = (rows: Candidate[], source: string, destination: string): Candidate[] => {
      const current: Candidate[] = [];
      for (const c of rows) {
        routeNotes.delete(c.row.qitemId);
        routed.delete(c.row.qitemId);
        delegationParent.delete(c.row.qitemId);
        const reused = unchangedUnroutable(c.row.qitemId);
        if (reused) { current.push(reused); continue; }
        const now_ = freshCandidate("unclaimed-obligation", c.row.qitemId);
        if (!now_ || now_.row.sourceSession !== source || now_.row.destinationSession !== destination) continue;
        routeAroundMissing(now_);
        routeAroundNoWake(now_);
        if (!recoveries.find(now_.row.qitemId) && !activeBacklogKeyOf(now_) && isUnreachableUnclaimed(now_)) {
          current.push(now_);
        }
      }
      return current;
    };
    class DuplicateOpenUnroutableNoticeError extends Error {
      constructor(readonly existingQitemId: string) { super(existingQitemId); }
    }
    class UnroutableNoticeSkippedError extends Error {}
    const recordUnroutableGap = (
      row: QueueItem,
      note: string,
      logLine: string,
      destination: string,
      findingQitemId = "",
    ): void => {
      if (!hasGap.get(row.qitemId, note)) {
        // A same-state daemon note is bookkeeping, not work progress or a new recovery episode.
        deps.queueRepo.transitionLog.append({ qitemId: row.qitemId, state: row.state, actorSession: "daemon@system", transitionNote: note });
        log(logLine);
      }
      findings.push({ kind: "unroutable-notice", qitemId: row.qitemId, findingQitemId, action: "unreported", destination });
    };
    const refreshUnroutableCount = (notice: QueueItem, source: string, destination: string, count: number): void => {
      const { countLine, summary } = unroutableNoticeText(source, destination, count);
      const note = `stuck-sweep ${countLine}`;
      const latest = deps.db.prepare(
        `SELECT transition_note FROM (
           SELECT transition_id, transition_note FROM queue_transitions
            WHERE qitem_id = ? AND actor_session = 'daemon@system' AND transition_note LIKE ?
           UNION ALL
           SELECT transition_id, transition_note FROM queue_transitions_archive
            WHERE qitem_id = ? AND actor_session = 'daemon@system' AND transition_note LIKE ?
         ) ORDER BY transition_id DESC LIMIT 1`,
      ).get(notice.qitemId, `${UNROUTABLE_NOTICE_COUNT_NOTE}%`,
        notice.qitemId, `${UNROUTABLE_NOTICE_COUNT_NOTE}%`) as TransitionNoteRow | undefined;
      if (latest ? latest.transition_note === note
        : notice.summary === summary || notice.body.split("\n").includes(countLine)) return;
      deps.queueRepo.transitionLog.append({
        qitemId: notice.qitemId,
        state: notice.state,
        actorSession: "daemon@system",
        transitionNote: note,
      });
    };
    const liveUnroutableTags = new Set<string>();
    const recoverOrphanedUnroutableNotice = async (
      noticeRow: QueueItem,
      source: string,
      destination: string,
      groupKey: string,
      tag: string,
      creator: string | null,
      recordConcurrentRefresh: boolean,
    ): Promise<void> => {
      const target = unreachableNoticeTarget(destination, creator);
      if (target) {
        try {
          const { created } = await deps.queueRepo.handoff({
            qitemId: noticeRow.qitemId,
            fromSession: "stuck-sweep@system",
            toSession: target,
            body: `${noticeRow.body}\n\nOriginal notice destination ${noticeRow.destinationSession} no longer receives this group's notice. This notice was handed off to ${target}.`,
            summary: noticeRow.summary,
            evidenceRef: noticeRow.evidenceRef,
          });
          othersMayHaveRun();
          liveUnroutableTags.add(tag);
          findings.push({ kind: "unroutable-notice", qitemId: groupKey, findingQitemId: created.qitemId, action: "created" });
          return;
        } catch (err) {
          othersMayHaveRun();
          if (!unknownRig(err)) {
            const latest = indexed(() => deps.queueRepo.getById(noticeRow.qitemId, { waiting: false }));
            if (latest && ["pending", "in-progress", "blocked"].includes(latest.state)
              && (latest.state !== "pending" || latest.claimedAt)) {
              liveUnroutableTags.add(tag);
              if (recordConcurrentRefresh) {
                findings.push({ kind: "unroutable-notice", qitemId: groupKey, findingQitemId: latest.qitemId, action: "refreshed" });
              }
              return;
            }
            recordFailure(`orphaned unroutable-notice ${noticeRow.qitemId} not handed off`, err);
            liveUnroutableTags.add(tag);
            return;
          }
        }
      }
      liveUnroutableTags.add(tag);
      const note = `stuck-sweep routing gap: ${noticeRow.destinationSession} references an unknown rig; no reachable source, operator agent or operator seat for ${groupKey}`;
      recordUnroutableGap(
        noticeRow,
        note,
        `[stuck-sweep] unreported #514 orphaned notice ${noticeRow.qitemId} at ${noticeRow.destinationSession}: no reachable source, operator agent or operator seat`,
        noticeRow.destinationSession,
        noticeRow.qitemId,
      );
    };
    // Only an active row initiates group work. Include deferred rows when counting that group's backlog.
    if (unroutableGroups.size > 0) {
      for (const [id, kind] of deferredCandidates) {
        if (kind !== "unclaimed-obligation") continue;
        if (dueToYield()) await yieldLoop();
        const candidate = consolidated.get(id)!;
        const { sourceSession, destinationSession } = candidate.row;
        const key = `${sourceSession}${UNROUTABLE_NOTICE_SEPARATOR}${destinationSession}`;
        if (unroutableGroups.has(key)) enqueueUnroutable(candidate);
      }
    }
    for (const [groupKey, group] of unroutableGroups) {
      if (dueToYield()) await yieldLoop();
      if (deps.queueRepo.deliveryDrains.holds(group.destination)) continue;
      const liveRows: Candidate[] = [];
      let refreshYielded = false;
      for (const c of group.rows) {
        if (dueToYield()) {
          await yieldLoop();
          refreshYielded = true;
        }
        routeNotes.delete(c.row.qitemId);
        routed.delete(c.row.qitemId);
        delegationParent.delete(c.row.qitemId);
        const reused = unchangedUnroutable(c.row.qitemId);
        if (reused) { liveRows.push(reused); continue; }
        const now_ = freshCandidate("unclaimed-obligation", c.row.qitemId);
        if (!now_ || now_.row.sourceSession !== group.source || now_.row.destinationSession !== group.destination) continue;
        routeAroundMissing(now_);
        routeAroundNoWake(now_);
        if (!recoveries.find(now_.row.qitemId) && !activeBacklogKeyOf(now_) && isUnreachableUnclaimed(now_)) {
          liveRows.push(now_);
        }
      }
      if (deps.queueRepo.deliveryDrains.holds(group.destination) || liveRows.length === 0) continue;
      const tag = unroutableNoticeTag(group.source, group.destination);
      const surviving = refreshYielded ? recountQualifyingUnroutable(liveRows, group.source, group.destination) : liveRows;
      if (surviving.length === 0) continue;
      const openNotice = findUnroutableNotice(deps.db, group.source, group.destination);
      if (openNotice) {
        const noticeRow = indexed(() => deps.queueRepo.getById(openNotice.qitemId, { waiting: false }));
        if (noticeRow && ["pending", "in-progress", "blocked"].includes(noticeRow.state)) {
          const target = unreachableNoticeTarget(group.destination, group.creator);
          const creatorChanged = unattributedSessionAddress(deps.db, group.source) === null
            && target !== null && (!noticeRow.handedOffFrom || noticeRow.sourceSession === "stuck-sweep@system")
            && noticeRow.destinationSession !== target && !isHumanTarget(noticeRow.destinationSession)
            && ![(deps.resolveRecoveryAgentSeat ?? resolveRecoveryAgentSeat)(), (deps.resolveOperatorSeat ?? resolveOperatorSeat)()]
              .includes(noticeRow.destinationSession);
          if (noticeRow.state === "pending" && !noticeRow.claimedAt
            && (missingRig(noticeRow.destinationSession) || creatorChanged) && !deliveryHeld(noticeRow)) {
            await recoverOrphanedUnroutableNotice(noticeRow, group.source, group.destination, groupKey, tag, group.creator, true);
            continue;
          }
          refreshUnroutableCount(noticeRow, group.source, group.destination, surviving.length);
          liveUnroutableTags.add(tag);
          findings.push({ kind: "unroutable-notice", qitemId: groupKey, findingQitemId: noticeRow.qitemId, action: "refreshed" });
          continue;
        }
      }
      const dismissed = findLatestNonSweepClosedUnroutable(group.source, group.destination);
      if (dismissed && !surviving.some((c) => evidenceIsNewer(c.evidenceAt, dismissed.tsUpdated))) continue;
      const target = unreachableNoticeTarget(group.destination, group.creator);
      if (!target) {
        liveUnroutableTags.add(tag);
        for (const c of surviving) {
          if (deferredCandidates.has(c.row.qitemId)) continue;
          const note = `stuck-sweep routing gap: ${group.destination} unreachable; no reachable source, operator agent or operator seat`;
          recordUnroutableGap(
            c.row,
            note,
            `[stuck-sweep] unreported #514 unreachable row ${c.row.qitemId} at ${group.destination}: no reachable source, operator agent or operator seat`,
            group.destination,
          );
        }
        // Partial groups, quiet-hours custody and bound late answers keep their per-row checks. A late answer's
        // original recipient can change outside this group's routing inputs; a future ladder marker can become live
        // without any write. Read the same newest/exhausted marker as hasLiveLadder before remembering the group.
        try {
          if (!surviving.every(c => unchangedUnroutable(c.row.qitemId))
            && !surviving.some(c => deferredCandidates.has(c.row.qitemId) || quietHoldCustody(deps.db, c.row.qitemId, now)
              || deps.queueRepo.isBoundLateAnswerDelivery(c.row.qitemId)
              || (ladderMarkerAt(deps.db, c.row.qitemId) ?? -Infinity) > now.getTime())) {
            const members = queryPendingMeta(group.source, group.destination);
            const ids = new Set(surviving.map(c => c.row.qitemId));
            if (members.length === ids.size && members.every(m => ids.has(m.qitem_id))) {
              const fingerprint = unreportedFingerprint(group.source, group.destination);
              if (fingerprint !== null) nextGroups.set(groupKey, { source: group.source, destination: group.destination,
                fingerprint, checkedAt: now.getTime(), rows: new Map(surviving.map(c => [c.row.qitemId, c])) });
            }
          }
        } catch { /* A failed optional fingerprint leaves normal classification in place next time. */ }
        continue;
      }
      const text = unroutableNoticeText(group.source, group.destination, surviving.length);
      const createInput = {
        sourceSession: group.destination,
        destinationSession: target,
        body: text.body,
        summary: text.summary,
        evidenceRef: unroutableNoticeEvidenceRef(group.destination),
        tags: [STUCK_SWEEP_FINDING_TAG, tag],
        wakeTrigger: "openrig" as const,
      };
      try {
        const created = await deps.queueRepo.create(createInput, () => {
          if (deps.queueRepo.deliveryDrains.holds(group.destination)) throw new UnroutableNoticeSkippedError();
          const existing = findUnroutableNotice(deps.db, group.source, group.destination);
          if (existing) throw new DuplicateOpenUnroutableNoticeError(existing.qitemId);
          othersMayHaveRun();
          const recounted = recountQualifyingUnroutable(group.rows, group.source, group.destination);
          if (recounted.length === 0) throw new UnroutableNoticeSkippedError();
          const latestDismissed = findLatestNonSweepClosedUnroutable(group.source, group.destination);
          if (latestDismissed && !recounted.some((c) => evidenceIsNewer(c.evidenceAt, latestDismissed.tsUpdated))) {
            throw new UnroutableNoticeSkippedError();
          }
          if (recounted.length !== surviving.length) {
            const refreshedText = unroutableNoticeText(group.source, group.destination, recounted.length);
            createInput.body = refreshedText.body;
            createInput.summary = refreshedText.summary;
          }
        });
        othersMayHaveRun();
        liveUnroutableTags.add(tag);
        findings.push({ kind: "unroutable-notice", qitemId: groupKey, findingQitemId: created.qitemId, action: "created" });
      } catch (err) {
        othersMayHaveRun();
        if (err instanceof DuplicateOpenUnroutableNoticeError) {
          const notice = indexed(() => deps.queueRepo.getById(err.existingQitemId, { waiting: false }));
          const recounted = recountQualifyingUnroutable(group.rows, group.source, group.destination);
          if (notice && ["pending", "in-progress", "blocked"].includes(notice.state) && recounted.length > 0) {
            refreshUnroutableCount(notice, group.source, group.destination, recounted.length);
          }
          liveUnroutableTags.add(tag);
          findings.push({ kind: "unroutable-notice", qitemId: groupKey, findingQitemId: err.existingQitemId, action: "refreshed" });
          continue;
        }
        if (err instanceof UnroutableNoticeSkippedError) continue;
        const message = `unroutable-notice for ${groupKey} not created: ${err instanceof Error ? err.message : String(err)}`;
        log(`[stuck-sweep] ${message}`);
        failedCreates.push(message);
      }
    }

    const inspectUnreachableUnclaimed = (row: QueueItem): "live" | "recovery" | "delivery" | "other" => {
      if (row.state !== "pending" || row.claimedAt || polledRow(row)) return "other";
      if (classOf(row.destinationSession) !== "unroutable" && !sessionMissing(row.destinationSession)) return "other";
      if (recoveries.find(row.qitemId)) return "recovery";
      if (deliveryResolutionEvidence(deps, "unclaimed-obligation", row.qitemId, now)) return "delivery";
      const savedNotes = new Map(routeNotes);
      const savedRouted = new Set(routed);
      const savedParents = new Map(delegationParent);
      try {
        const route = resolveOrch(row.destinationSession, row) ?? row.destinationSession;
        const probe: Candidate = { kind: "unclaimed-obligation", row, route, ageMinutes: 0, evidenceAt: row.tsCreated, why: "" };
        routeAroundMissing(probe);
        routeAroundNoWake(probe);
        return !activeBacklogKeyOf(probe) && isUnreachableUnclaimed(probe) ? "live" : "other";
      } finally {
        routeNotes.clear();
        for (const [k, v] of savedNotes) routeNotes.set(k, v);
        routed.clear();
        for (const k of savedRouted) routed.add(k);
        delegationParent.clear();
        for (const [k, v] of savedParents) delegationParent.set(k, v);
      }
    };
    const openUnroutableNotices = deps.db.prepare(
      `SELECT q.qitem_id, q.tags
         FROM queue_items q
        WHERE +q.state IN ('pending', 'in-progress', 'blocked')
          AND (q.tags LIKE '%"stuck-sweep:%')
          AND json_valid(q.tags)
          AND EXISTS (SELECT 1 FROM json_each(q.tags) j WHERE typeof(j.value) = 'text' AND j.value = ?)
          AND EXISTS (SELECT 1 FROM json_each(q.tags) j WHERE typeof(j.value) = 'text' AND substr(j.value, 1, length(?)) = ?)`,
    ).all(STUCK_SWEEP_FINDING_TAG, UNROUTABLE_NOTICE_PREFIX, UNROUTABLE_NOTICE_PREFIX) as Array<{ qitem_id: string; tags: string | null }>;
    for (const notice of openUnroutableNotices) {
      if (dueToYield()) await yieldLoop();
      const pair = parseUnroutableNoticeTags(notice.tags);
      if (!pair) continue;
      const { source, dest } = pair;
      const noticeTag = unroutableNoticeTag(source, dest);
      if (liveUnroutableTags.has(noticeTag)) continue;
      const key = `${source}${UNROUTABLE_NOTICE_SEPARATOR}${dest}`;
      const hasOrdinaryPending = (): boolean => deps.db.prepare(
        `SELECT 1 FROM queue_items
          WHERE destination_session = ? AND source_session = ? AND state = 'pending' AND claimed_at IS NULL
            AND NOT (json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?))
          LIMIT 1`,
      ).get(dest, source, STUCK_SWEEP_FINDING_TAG) !== undefined;
      const pendingRows = deps.db.prepare(
        `SELECT qitem_id FROM queue_items
          WHERE destination_session = ? AND source_session = ? AND state = 'pending' AND claimed_at IS NULL
            AND NOT (json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?))`,
      ).all(dest, source, STUCK_SWEEP_FINDING_TAG) as Array<{ qitem_id: string }>;
      const keepOpenOrphanedNotice = async (): Promise<void> => {
        if (deps.queueRepo.deliveryDrains.holds(dest)) return;
        const noticeRow = indexed(() => deps.queueRepo.getById(notice.qitem_id, { waiting: false }));
        if (!noticeRow || noticeRow.state !== "pending" || noticeRow.claimedAt) return;
        const liveTags = deps.db.prepare("SELECT tags FROM queue_items WHERE qitem_id = ?")
          .get(noticeRow.qitemId) as { tags: string | null } | undefined;
        const livePair = parseUnroutableNoticeTags(liveTags?.tags ?? null);
        if (!livePair || livePair.source !== source || livePair.dest !== dest) return;
        if (!missingRig(noticeRow.destinationSession) || deliveryHeld(noticeRow)) return;
        const creators = new Set(pendingRows.map(row => indexed(() => deps.queueRepo.getById(row.qitem_id, { waiting: false })))
          .filter((row): row is QueueItem => row !== null).map(row => creatorAddress(deps.db, row)));
        await recoverOrphanedUnroutableNotice(noticeRow, source, dest, key, noticeTag,
          pendingRows.length ? creators.size === 1 ? [...creators][0]! : null : unattributedSessionAddress(deps.db, source), false);
      };
      if (deps.queueRepo.deliveryDrains.holds(dest)) {
        if (pendingRows.length > 0) continue;
      } else {
        let hasLivePending = false;
        const inspected = new Map<string, {
          tsUpdated: string;
          lastNudgeResult: string | null;
          rawTags: string | null;
          maxTid: number;
          skipReason: "recovery" | "delivery" | "other";
          envKey: string;
        }>();
        // Zero-yield fast path avoids pairEnvKey(source, dest) and MAX(transition_id) queries until a yield actually fires.
        const preYieldVerdicts = new Map<string, "recovery" | "delivery" | "other">();
        let currentEnv: string | null = null;
        let metaById = new Map<string, PendingCloseMeta>();
        let toScan: Array<{ qitem_id: string }> = pendingRows;
        for (let pass = 0; ; pass++) {
          let passYielded = false;
          for (const pending of toScan) {
            if (dueToYield()) {
              if (currentEnv === null && preYieldVerdicts.size > 0) {
                const preYieldEnv = pairEnvKey(source, dest);
                for (const meta of queryPendingMeta(source, dest)) {
                  const skipReason = preYieldVerdicts.get(meta.qitem_id);
                  if (!skipReason) continue;
                  inspected.set(meta.qitem_id, {
                    tsUpdated: meta.ts_updated,
                    lastNudgeResult: meta.last_nudge_result,
                    rawTags: meta.tags,
                    maxTid: meta.max_tid,
                    skipReason,
                    envKey: preYieldEnv,
                  });
                }
                preYieldVerdicts.clear();
              }
              await yieldLoop();
              passYielded = true;
              if (deps.queueRepo.deliveryDrains.holds(dest)) {
                hasLivePending = hasOrdinaryPending();
                break;
              }
              currentEnv = pairEnvKey(source, dest);
              metaById = new Map(queryPendingMeta(source, dest).map((m) => [m.qitem_id, m]));
            }
            const row = indexed(() => deps.queueRepo.getById(pending.qitem_id, { waiting: false }));
            if (!row) {
              preYieldVerdicts.delete(pending.qitem_id);
              inspected.delete(pending.qitem_id);
              continue;
            }
            const verdict = inspectUnreachableUnclaimed(row);
            if (verdict === "live") {
              hasLivePending = true;
              break;
            }
            if (row.state === "pending" && !row.claimedAt && row.sourceSession === source && row.destinationSession === dest) {
              if (currentEnv === null) {
                preYieldVerdicts.set(row.qitemId, verdict);
              } else {
                const meta = metaById.get(row.qitemId);
                if (meta) {
                  inspected.set(row.qitemId, {
                    tsUpdated: row.tsUpdated,
                    lastNudgeResult: row.lastNudgeResult ?? null,
                    rawTags: meta.tags,
                    maxTid: meta.max_tid,
                    skipReason: verdict,
                    envKey: currentEnv,
                  });
                } else {
                  inspected.delete(row.qitemId);
                }
              }
            } else {
              preYieldVerdicts.delete(pending.qitem_id);
              inspected.delete(pending.qitem_id);
            }
          }
          if (hasLivePending || !passYielded) break;
          if (deps.queueRepo.deliveryDrains.holds(dest)) {
            hasLivePending = hasOrdinaryPending();
            break;
          }
          if (classOf(dest) !== "unroutable" && !sessionMissing(dest)) break;
          const nowEnv = pairEnvKey(source, dest);
          const currentPending = queryPendingMeta(source, dest);
          const dirty = currentPending.filter((pending) => {
            const prev = inspected.get(pending.qitem_id);
            if (!prev) return true;
            if (prev.envKey !== nowEnv) return true;
            if (prev.tsUpdated !== pending.ts_updated) return true;
            if (prev.lastNudgeResult !== pending.last_nudge_result) return true;
            if (prev.rawTags !== pending.tags) return true;
            if (prev.maxTid !== pending.max_tid) return true;
            if (prev.skipReason === "recovery" && !recoveries.find(pending.qitem_id)) return true;
            if (prev.skipReason === "delivery" && !deliveryResolutionEvidence(deps, "unclaimed-obligation", pending.qitem_id, now)) return true;
            return false;
          });
          if (dirty.length === 0) break;
          if (pass >= 2) {
            hasLivePending = true;
            break;
          }
          currentEnv = nowEnv;
          metaById = new Map(dirty.map((m) => [m.qitem_id, m]));
          toScan = dirty;
        }
        if (hasLivePending) {
          await keepOpenOrphanedNotice();
          continue;
        }
      }
      const liveNotice = deps.db.prepare(
        "SELECT state, tags FROM queue_items WHERE qitem_id = ?",
      ).get(notice.qitem_id) as { state: string; tags: string | null } | undefined;
      if (!liveNotice || !["pending", "in-progress", "blocked"].includes(liveNotice.state)) continue;
      const livePair = parseUnroutableNoticeTags(liveNotice.tags);
      if (!livePair || livePair.source !== source || livePair.dest !== dest) continue;
      if (deps.queueRepo.deliveryDrains.holds(dest) && hasOrdinaryPending()) continue;
      await deps.queueRepo.update({
        qitemId: notice.qitem_id,
        actorSession: "stuck-sweep@system",
        state: "done",
        closureReason: "no-follow-on",
        transitionNote: `stuck-sweep resolved: unroutable-notice on ${key} no pending unreachable work from ${source} at ${dest}`,
      });
      othersMayHaveRun();
      findings.push({ kind: "unroutable-notice", qitemId: key, findingQitemId: notice.qitem_id, action: "closed" });
    }

    // #3269 — rows staged for a host that receives by pull aren't queue rows, so no rule above reads them as undelivered or
    // unroutable: waiting for the receiver's pull is expected. One notice per (source seat, receiver) while it's open,
    // once the oldest row waits past the unclaimed age; a separate one when the registry no longer names that receiver
    // (nothing will collect the rows). A notice someone closed comes back only for rows staged after it closed; one the
    // sweep closed itself (its condition went away) doesn't hold the same rows back. Each closes in the resolution below
    // once its condition no longer holds.
    {
      // An injected isPullReceiver without hasHostEntry leaves the entry's existence unknown, rather than read from the real registry.
      const pullRegistry = deps.isPullReceiver ? null : defaultPullRegistryView(log);
      const isPullReceiver = deps.isPullReceiver ?? pullRegistry!.isPullReceiver;
      const hasHostEntry = deps.hasHostEntry ?? pullRegistry?.hasHostEntry ?? (() => null);
      const pullAgeMinutes = deps.unclaimedAgeMinutes ?? resolveStuckSweepUnclaimedAgeMinutes();
      const withTag = (open: boolean, tag: string) => deps.db.prepare(
        `SELECT qitem_id, state, ts_updated, body, summary FROM queue_items
          WHERE ${open ? "+state IN ('pending', 'in-progress', 'blocked')" : "+state NOT IN ('pending', 'in-progress', 'blocked')"}
            AND tags LIKE '%"stuck-sweep:%' AND json_valid(tags)
            AND EXISTS (SELECT 1 FROM json_each(tags) j WHERE typeof(j.value) = 'text' AND j.value = ?)
            AND EXISTS (SELECT 1 FROM json_each(tags) j WHERE typeof(j.value) = 'text' AND j.value = ?)
          ORDER BY ts_updated DESC LIMIT 1`,
      ).get(STUCK_SWEEP_FINDING_TAG, tag) as { qitem_id: string; state: string; ts_updated: string; body: string; summary: string | null } | undefined;
      for (const [key, group] of stagedPullNoticeGroups(deps.db)) {
        if (dueToYield()) await yieldLoop();
        const verdict = isPullReceiver(group.receiver);
        const seat = group.seat;
        if (verdict === null) {
          // No verdict this pass: an open notice stays as it is, neither refreshed nor closed.
          liveDedupTags.add(findingDedupTag("pull-wait", key));
          liveDedupTags.add(findingDedupTag("pull-receiver-missing", key));
          continue;
        }
        const kind = !verdict ? "pull-receiver-missing" as const
          : minutesSince(group.oldestStagedAt, now) >= pullAgeMinutes ? "pull-wait" as const : null;
        if (!kind) continue;
        const tag = findingDedupTag(kind, key);
        liveDedupTags.add(tag);
        const entryExists = kind === "pull-receiver-missing" ? hasHostEntry(group.receiver) : null;
        const text = pullNoticeText(kind, seat, group.receiver, group.count, group.oldestStagedAt, entryExists);
        const open = withTag(true, tag);
        if (open) {
          // The open notice keeps its id and custody; only its count and oldest time follow the rows still staged.
          // No transition, event or wake: the seat already has this notice.
          if (text.body !== open.body || text.summary !== open.summary) {
            deps.db.prepare("UPDATE queue_items SET body = ?, summary = ? WHERE qitem_id = ? AND body = ? AND summary IS ? AND state IN ('pending', 'in-progress', 'blocked')")
              .run(text.body, text.summary, open.qitem_id, open.body, open.summary);
          }
          findings.push({ kind, qitemId: key, findingQitemId: open.qitem_id, action: "refreshed" });
          continue;
        }
        const closed = withTag(false, tag);
        if (closed && !closedBySweepResolution(deps.db, closed.qitem_id, closed.state)
          && !evidenceIsNewer(group.newestStagedAt, closed.ts_updated)) continue;
        // The new notice states the rows that wait now (part of the group may have cleared since it was read).
        const current = stagedPullNoticeGroups(deps.db).get(key);
        if (!current) continue;
        const fresh = pullNoticeText(kind, seat, group.receiver, current.count, current.oldestStagedAt, entryExists);
        const recipient = unattributedSessionAddress(deps.db, seat);
        if (recipient === null) { findings.push({ kind, qitemId: key, findingQitemId: "", action: "unreported" }); continue; }
        try {
          const created = await deps.queueRepo.create({
            sourceSession: STUCK_SWEEP_SESSION,
            destinationSession: recipient,
            body: fresh.body,
            summary: fresh.summary,
            evidenceRef: `rig queue staged --for ${group.receiver}`,
            tags: [STUCK_SWEEP_FINDING_TAG, tag],
            wakeTrigger: "openrig" as const,
          }, () => {
            if (withTag(true, tag)) throw new UnroutableNoticeSkippedError();
            // Rechecked at the create decision: the rows read above may have been accepted or erased since (this pass
            // yields between groups). No notice is made for work that no longer waits.
            const still = stagedPullNoticeGroups(deps.db).get(key);
            if (unattributedSessionAddress(deps.db, seat) !== recipient || !still || (kind === "pull-wait" && minutesSince(still.oldestStagedAt, now) < pullAgeMinutes)) {
              throw new UnroutableNoticeSkippedError();
            }
          });
          findings.push({ kind, qitemId: key, findingQitemId: created.qitemId, action: "created" });
        } catch (err) {
          if (!(err instanceof UnroutableNoticeSkippedError)) {
            failedCreates.push(`${kind} notice for ${key} not created: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        othersMayHaveRun();
      }
    }

    // Resolution: an open finding whose underlying condition is no longer detected closes
    // with its reason — the sweep cleans up after itself, no human unwind.
    const openFindings = deps.db
      .prepare(
        `SELECT qitem_id, tags FROM queue_items
          WHERE state IN ('pending', 'in-progress', 'blocked')
            AND tags LIKE ?`,
      )
      .all(`%"${STUCK_SWEEP_FINDING_TAG}"%`) as Array<{ qitem_id: string; tags: string }>;
    for (const f of openFindings) {
      if (dueToYield()) await yieldLoop();
      let tags: string[] = [];
      try {
        tags = JSON.parse(f.tags) as string[];
      } catch {
        continue;
      }
      const dedupTag = tags.find((t) => t.startsWith("stuck-sweep:"));
      if (!dedupTag || liveDedupTags.has(dedupTag)) continue;
      const [, kind, stuckId] = dedupTag.match(/^stuck-sweep:([a-z-]+):(.+)$/) ?? [];
      if (kind === "unroutable-notice") continue;
      // A retry marker only suppresses reporting. Other reporting filters (a new
      // unconfirmed send, a fresh post window, or a larger unclaimed age) do not
      // prove resolution either: delivery/pickup findings need source evidence.
      if (suppressedTags.has(dedupTag)) continue;
      // #3635: candidates deferred beyond this pass's row cap stay eligible on the next pass; do not close their open findings.
      if (stuckId && deferredCandidates.has(stuckId)) continue;
      // A permission wait pauses claim recovery; it is not evidence the underlying work moved.
      // Keep its existing finding actionable after the person answers, without creating another recovery row.
      if (stuckId && (kind === "stalled-after-claim" || kind === "overdue-claim")) {
        const work = deps.queueRepo.getById(stuckId, { waiting: false });
        if (work && deps.queueRepo.claimedWorkWaitsOnPerson(work)) continue;
      }
      // #2661: a claim working only on a grace (a background shell, a pending managed restore, or only because a person's
      // answered permission wait isn't counted) is not resolved: the grace stops new detection, and an open stall recovery
      // stays open, so the ceiling's expiry stays actionable.
      if (kind === "stalled-after-claim" && stuckId && deps.queueRepo.getById(stuckId, { waiting: false })?.pickup?.grace) continue;
      let resolution = "no longer detected";
      if (stuckId && (kind === "undelivered-wake" || kind === "undelivered-human-notice" || kind === "unclaimed-obligation")) {
        const evidence = deliveryResolutionEvidence(deps, kind, stuckId, now);
        if (!evidence) continue;
        resolution = evidence;
      }
      // The list was read before this loop's yields: the finding's owner may have closed it since (done -> done is
      // refused, and would fail the whole pass).
      const current = deps.db.prepare("SELECT state FROM queue_items WHERE qitem_id = ?").get(f.qitem_id) as { state: string } | undefined;
      if (!current || !["pending", "in-progress", "blocked"].includes(current.state)) continue;
      // "No longer detected" rests on lists read before this loop's yields: a row that came back (blocked, then
      // in-progress past its deadline) during the pass still holds, so its rule runs again on the row as it is now.
      // A drain-deferred candidate likewise needs its live rule checked: deferral is not completion.
      // (A row this pass did find, whose finding isn't live because another recovery now holds its custody, closes as
      // the base closed it.)
      if (kind && stuckId && resolvedByRule.has(kind) && (!candidateIds.has(stuckId) || drainDeferredIds.has(stuckId)) && ruleHolds(kind as StuckFindingKind, stuckId)) continue;
      await deps.queueRepo.update({
        qitemId: f.qitem_id,
        // The sweep performed this transition; ownership stays on the existing row.
        actorSession: "stuck-sweep@system",
        state: "done",
        closureReason: "no-follow-on",
        transitionNote: `stuck-sweep resolved: ${kind ?? "finding"} on ${stuckId ?? "row"} ${resolution}`,
      });
      othersMayHaveRun();
      if (kind && stuckId) {
        findings.push({
          kind: kind as StuckFindingKind,
          qitemId: stuckId,
          findingQitemId: f.qitem_id,
          action: "closed",
        });
      }
    }

    // Owed turn-failure notices ride this existing periodic sweep: a failed queue write is retried
    // here without another report or a health read, and no separate polling loop is added.
    try {
      await reconcilePendingTurnFailureNoticesForSeats(deps.db, deps.queueRepo);
    } catch (err) {
      log(`[stuck-sweep] turn-failure notice reconciliation failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    unreportedGroupsByRepo.set(deps.queueRepo, nextGroups);
    const undelivered = findings.filter((finding) => finding.action === "unreported").length;
    const counts = { ...findingCounts(deps.db, findings), undelivered, deferred: deferredCount };
    if (failedCreates.length > 0) {
      // Not a clean or complete pass: say so, while keeping the findings that were made.
      const error = failedCreates.join("; ");
      status?.record("failed", { error, ...counts });
      return { outcome: "failed", findings, ...(deferredCount > 0 ? { deferredCount } : {}), error };
    }
    const outcome: StuckSweepOutcome = undelivered > 0 || deferredCount > 0
      ? "partial"
      : findings.length > 0 ? "findings" : "clean";
    status?.record(outcome, counts);
    return { outcome, findings, ...(deferredCount > 0 ? { deferredCount } : {}) };
  } catch (err) {
    unreportedGroupsByRepo.delete(deps.queueRepo);
    const message = err instanceof Error ? err.message : String(err);
    // Loud, never silent: the failure lands on the log AND the status surface (healthz).
    log(`[stuck-sweep] SWEEP FAILED (skipping this tick loudly): ${message}`);
    status?.record("failed", { error: message });
    return { outcome: "failed", findings: [], error: message };
  }
  };
  return typeof deps.queueRepo.withMemoizedHumanRegistry === "function"
    ? deps.queueRepo.withMemoizedHumanRegistry(run)
    : run();
}
