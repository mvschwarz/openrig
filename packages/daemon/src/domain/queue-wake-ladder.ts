import { resolveEscalationOwner, ESCALATION_HOP_TAG, hasConsumedEscalationHop } from "./escalation-owner.js";
import { tmuxAttachCommand } from "../adapters/tmux-server.js";
import type { HookReviewObservation } from "./kernel-hook-review.js";
import type { ArbitratedSeatState } from "./activity-taxonomy.js";
import { seatRuntimeHomeBySession } from "./seat-runtime-home.js";
import { setTimeout as yieldToLoop } from "node:timers/promises";
import { isOpenRigSender, OPENRIG_SENDER } from "../lib/pane-envelope.js";
import { renderQueueHandoffNudge } from "./queue-nudge-text.js";
import { quietHoldCustody } from "./quiet-hold-custody.js";
import { latestHookState, latestHookMovedOn, latestHookPermissionPending, latestHookWaitsOnPerson, permissionPromptHook } from "./agent-activity-store.js";
import { PERMISSION_REQUEST_GRACE_MS } from "./seat-activity-service.js";
import type { AgentActivity } from "./types.js";
import type { OperatorDeliveryEngine } from "./gateway/operator-delivery-engine.js";
import { openPromptRefusals, CLOSE_PREFIX, PARKED_OWNER_POLICY_NAME, REFUSED_PREFIX } from "./policies/parked-owner-consumer.js";
import { findQueueRecovery, isUntouchedGeneratedTitle, recoveryTag, withRecoveryIndex } from "./queue-recovery.js";
import { nativeAskHoldsPrompt } from "./runner-permissions.js";
import { HANDED_ON_ROUTE_MINUTES, HANDED_ON_STATE_SQL, handedOnRoutedRow, isHandedOnRow, PROMPT_ROUTED_WORK_PREFIX, RELAY_CLAIMED_PREFIX, RELAY_FOR_PREFIX, RELAY_KEY_PREFIX, RETURN_ROUTE_NOTE_PREFIX, isEpisodeRelay,
  promptKindFromReason, resolveEscalationReturnRoute, routeOnThisHost, type PromptKind } from "./return-route.js";
import { retireRelayTask } from "./relay-retirement.js";
import { isTypedGateBlocker } from "@openrig/work-rules/queue-blocker";
import { lastMeaningfulTransition, type WaitingView } from "./queue-waiting.js";
import { HELD_SENDER_NOTICE_PREFIX, WITHHELD_INPUT_NOTICE_START } from "./outbox-handler.js";
import { readWakeOutcome } from "./connection-contract.js";
import { recordSlowSyncSite, runSyncSite } from "./sync-site-wrap.js";
// S01 (OPR.0.5.5.1) — WAKE OR ESCALATE ON BATONS. A handoff whose wake fails must never
// silently park: today one failed nudge is recorded and nothing follows (the measured
// dominant 0.5.3 failure class — a perfect surviving packet, a recipient never woken).
// This module gives every baton (handed-off row) whose wake FAILED a bounded retry ladder,
// then named escalation rungs — the destination's orchestrator (aggregated per destination,
// never a duplicate row per baton), then the operator surface — each step a recorded
// transition, none silent.
//
// NAMED INVARIANT (mini-req 7): THE ROW CARRIES THE OBLIGATION EXACTLY-ONCE; THE WAKE IS
// AT-LEAST-ONCE. The ladder retries the NUDGE — an envelope pointer at the row — never the
// content, so a re-attempt can never double-deliver the obligation.
//
// AM-P3-F6: the transitions ARE the ladder state. Attempts, rungs, suspension and
// exhaustion are all markers on the row's transition log, and every tick DERIVES its
// position from them — a daemon restart can neither forget a ladder (silent park returns)
// nor restart its counts (cap violated by repetition). Marker vocabulary is imported from
// queue-stuck-sweep (AM-P3-F5): S02's undelivered half skips rows whose ladder is live and
// remains the net for the exhausted handback; created-with-destination obligations stay
// S02 territory (the baton filter here is handed_off_from — the named hole is explicit).
//
// AM-P3-F1: `rendered-unconfirmed`-class outcomes (queue grammar: delivered-ack-pending,
// indeterminate:*, gateway-owned:*) NEVER retry — the measured false-negative class — but
// they enter the ladder on a confirmation path: unconfirmed + zero pickup evidence within
// the config-keyed window escalates directly, skipping the retry rung entirely (escalation
// is not a re-send; it cannot double-deliver).
//
// AM-P3-F2: suspension is DERIVED, never declared — the destination's post-swap state
// (nodes.handover_at within a bounded grace; the handover txn itself is atomic and
// unobservable) suspends wake attempts, with suspend/resume recorded. The manually
// declared window survives ONLY as an operator override (OPENRIG_WAKE_SUSPEND, fresh-read).
//
// AM-P3-F4 + AM-R25: rungs DELIVER, not just record. The orchestrator rung attempts a real
// wake on the aggregate escalation row; a rung whose own wake fails advances after one
// bounded cycle. OPR.0.5.6.1 (A1.2/AM-F3): the operator rung's delivery leg IS the
// delivery rules engine — the rung dispatches through the injected engine port, records
// dispatched-to-engine with the decision, and the ladder does NOT advance past the rung
// until the engine's outcome resolves (a posted receipt or a delivery-termination record);
// exactly one delivery per episode, never immediate-plus-deferred. When no engine port is
// wired (fixtures, pre-wire boot), the rung keeps the pre-engine floor honestly
// (escalation view + daemon-health) and exhausts as before.

import type Database from "better-sqlite3";
import type { OwedNoticeCursor, QueueItem, QueueRepository } from "./queue-repository.js";
import { queueCreatorAddress } from "./seat-address-identity.js";
import { deriveUsageLimitPools, type UsageLimitPool } from "./provider/provider-signals.js";
import type { FourBlockReadModel } from "./provider/provider-types.js";
import {
  USAGE_LIMIT_BLOCKER_TAG,
  USAGE_LIMIT_POOL_TAG_PREFIX,
} from "./queue-wake-repository.js";
import { SettingsStore } from "./user-settings/settings-store.js";
import { resolveDefaultReceiver } from "./default-receiver.js";
import { loadHumanRegistry, resolveRegisteredHumanAddress, type LoadResult } from "./gateway/human-registry.js";
import { parseSessionName } from "./session-name.js";
import { resolveCurrentSessionAddress } from "./session-registry.js";
import {
  LADDER_ATTEMPT_PREFIX,
  LADDER_RUNG_PREFIX,
  LADDER_EXHAUSTED_PREFIX,
  STUCK_SWEEP_FINDING_TAG,
  resolveOperatorSeat,
  resolveSessionNodeId,
  resolveStuckSweepIntervalSeconds,
} from "./queue-stuck-sweep.js";
import {
  RELAY_OWNER_NOTIFICATION_ACCEPTED_PREFIX,
  RELAY_OWNER_NOTIFICATION_TRANSPORT_FAILED_PREFIX,
} from "./queue-transition-log.js";

export const WAKE_RETRY_INTERVAL_KEY = "queue.wake_retry_interval_seconds";
export const DEFAULT_WAKE_RETRY_INTERVAL_SECONDS = 300;
export const WAKE_RETRY_CAP_KEY = "queue.wake_retry_cap";
export const DEFAULT_WAKE_RETRY_CAP = 3;
export const WAKE_UNCONFIRMED_WINDOW_KEY = "queue.wake_unconfirmed_window_minutes";
export const DEFAULT_WAKE_UNCONFIRMED_WINDOW_MINUTES = 30;
export const WAKE_SWAP_GRACE_KEY = "queue.wake_swap_grace_seconds";
export const DEFAULT_WAKE_SWAP_GRACE_SECONDS = 180;
/** Whether the operator rung posts agent-to-agent escalations to a person.
 *  "always" (default) keeps today's behavior; "explicit-only" ends the ladder at
 *  the escalation row (operator seat or rig lead) unless the row's destination is
 *  a person: any `@external` address, or one the human registry resolves to a
 *  person. An ask that needs a person must be addressed to the person. An instance
 *  that has never set up the human registry can't read it, so there explicit-only
 *  posts everything, as "always" does. */
export const WAKE_HUMAN_RUNG_KEY = "queue.wake_human_rung";
export type WakeHumanRung = "always" | "explicit-only";
export const DEFAULT_WAKE_HUMAN_RUNG: WakeHumanRung = "always";

// S16: this margin absorbs provider reset granularity and host/provider clock
// skew. Fleet dedup already prevents a thundering herd; narrowing it toward zero
// would recreate a wake delivered while the seat is still usage-limited.
export const USAGE_LIMIT_JITTER_FLOOR_SECONDS = 30;
export const USAGE_LIMIT_JITTER_CEILING_SECONDS = 90;
export function drawUsageLimitJitterSeconds(random: () => number = Math.random): number {
  return USAGE_LIMIT_JITTER_FLOOR_SECONDS + Math.floor(
    random() * (USAGE_LIMIT_JITTER_CEILING_SECONDS - USAGE_LIMIT_JITTER_FLOOR_SECONDS + 1),
  );
}

/** The operator-declared suspension override (F2: override, never the mechanism).
 *  Format: comma-separated `<session>:<untilIso>` pairs; fresh-read every tick. */
export const WAKE_SUSPEND_OVERRIDE_ENV = "OPENRIG_WAKE_SUSPEND";

/** Stamp tag on the per-destination aggregate escalation row. */
export const WAKE_ESCALATION_TAG = "wake-escalation";
export function escalationDedupTag(destination: string): string {
  return `wake-escalation:${destination}`;
}

// Suspension markers (attempt/rung/exhausted come from the S02 seam vocabulary).
export const LADDER_SUSPEND_PREFIX = "ladder-suspend:";
export const LADDER_RESUME_PREFIX = "ladder-resume:";
/** #48: the one notice a held row's sender gets per held episode, beside its owner's escalation. */
export const LADDER_SENDER_NOTICE_PREFIX = "held-sender-notice:";

const LADDER_ACTOR = "wake-ladder@system";
const UNACCEPTED_CARRIER_REROUTE = "unaccepted wake escalation uses a local carrier; human dispatch still requires readiness";

export interface WakeLadderStatusSnapshot {
  lastTickAt: string | null;
  lastOutcome: "clean" | "actions" | "failed" | null;
  lastError: string | null;
  consecutiveFailures: number;
  activeLadders: number;
  escalationsOpen: number;
  exhaustedTotal: number;
}

export interface WakeLadderStatus {
  record(outcome: "clean" | "actions" | "failed", detail?: { error?: string; active?: number; escalations?: number; exhausted?: number }): void;
  snapshot(): WakeLadderStatusSnapshot;
}

/** The loop's observable heartbeat — rides /healthz beside the S02 sweep's. */
export function createWakeLadderStatus(): WakeLadderStatus {
  const state: WakeLadderStatusSnapshot = {
    lastTickAt: null,
    lastOutcome: null,
    lastError: null,
    consecutiveFailures: 0,
    activeLadders: 0,
    escalationsOpen: 0,
    exhaustedTotal: 0,
  };
  return {
    record(outcome, detail) {
      state.lastTickAt = new Date().toISOString();
      state.lastOutcome = outcome;
      state.lastError = outcome === "failed" ? (detail?.error ?? "unknown error") : null;
      state.consecutiveFailures = outcome === "failed" ? state.consecutiveFailures + 1 : 0;
      if (detail?.active !== undefined) state.activeLadders = detail.active;
      if (detail?.escalations !== undefined) state.escalationsOpen = detail.escalations;
      if (detail?.exhausted) state.exhaustedTotal += detail.exhausted;
    },
    snapshot() {
      return { ...state };
    },
  };
}

function resolveNumber(key: string, fallback: number): number {
  try {
    const v = new SettingsStore().resolveOne(key as never).value;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  } catch {
    return fallback;
  }
}

export const resolveWakeRetryIntervalSeconds = (): number =>
  resolveNumber(WAKE_RETRY_INTERVAL_KEY, DEFAULT_WAKE_RETRY_INTERVAL_SECONDS);
export const resolveWakeRetryCap = (): number => resolveNumber(WAKE_RETRY_CAP_KEY, DEFAULT_WAKE_RETRY_CAP);
export const resolveWakeUnconfirmedWindowMinutes = (): number =>
  resolveNumber(WAKE_UNCONFIRMED_WINDOW_KEY, DEFAULT_WAKE_UNCONFIRMED_WINDOW_MINUTES);
export const resolveWakeSwapGraceSeconds = (): number =>
  resolveNumber(WAKE_SWAP_GRACE_KEY, DEFAULT_WAKE_SWAP_GRACE_SECONDS);
export function resolveWakeHumanRung(): WakeHumanRung {
  try {
    const v = new SettingsStore().resolveOne(WAKE_HUMAN_RUNG_KEY as never).value;
    return v === "explicit-only" ? "explicit-only" : DEFAULT_WAKE_HUMAN_RUNG;
  } catch {
    return DEFAULT_WAKE_HUMAN_RUNG;
  }
}

export interface WakeLadderDeps {
  db: Database.Database;
  queueRepo: QueueRepository;
  status?: WakeLadderStatus;
  /** Attempt a wake to `target` for `qitemId`; returns the outcome in the queue nudge
   *  grammar (verified | delivered-ack-pending | indeterminate:* | failed:*). Default
   *  rides maybeNudge — the wake is the envelope pointer, never the content. `occurrence` names the one event a wake is
   *  for (a new permission prompt); the default joins it to the wake text, so each occurrence is its own delivery and a
   *  repeat of one keeps its delivery identity. */
  attemptWake?: (qitemId: string, target: string, occurrence?: string) => Promise<string>;
  resolveOrchestrator?: (session: string) => string | null;
  retryIntervalSeconds?: number;
  retryCap?: number;
  unconfirmedWindowMinutes?: number;
  swapGraceSeconds?: number;
  /** Shipped provider telemetry, injected by the daemon. Absent/read failure keeps
   *  every pre-S16 ladder path byte-identical. */
  getProviderReadModel?: () => Promise<Pick<FourBlockReadModel, "signals" | "bindings">>;
  usageLimitJitterSeconds?: number;
  /** Cached arbitrated activity only: no new probe or native input. */
  readPromptState?: (destination: string, refusedAt: string) => "blocked" | "clear" | "unknown";
  /** The kind of prompt a seat's cached activity reports (its needs-input reason); "unknown" when it doesn't say. */
  readPromptKind?: (destination: string) => PromptKind;
  /** Current-occupant permission hooks; no capture or attempted wake is needed. */
  readPermissionPrompts?: (destination?: string) => PermissionPromptObservation[];
  /** Capture-free hook-review candidates from the existing activity and structural caches. */
  readHookReviewCandidates?: () => readonly string[];
  /** Live proof only for the selected destinations; no native input or new scheduler. */
  readHookReviews?: (destinations: readonly string[]) => Promise<HookReviewObservation[]>;
  now?: Date;
  log?: (line: string) => void;
  /** OPR.0.5.6.1 — the operator rung's delivery leg. dispatchEscalation delivers
   *  (or defers) through the rules engine and reports whether the outcome
   *  resolved synchronously; absent = pre-engine floor behavior. */
  deliveryEngine?: OperatorDeliveryEngine;
  /** Defaults to the queue.wake_human_rung setting. */
  humanRung?: WakeHumanRung;
  /** The human registry the explicit-only rung uses to tell a handoff addressed to a
   *  person from agent-to-agent work. Defaults to the daemon's registry. */
  loadHumanRegistry?: () => LoadResult;
}

export interface WakeLadderAction {
  qitemId: string;
  action: "retry" | "escalate-orchestrator" | "escalate-operator" | "suspend" | "resume" | "exhaust" | "park-usage-limit";
  target?: string;
}

export interface WakeLadderTickResult {
  outcome: "clean" | "actions" | "failed";
  actions: WakeLadderAction[];
  error?: string;
}

interface MarkerRow {
  ts: string;
  transition_note: string | null;
}

interface LadderView {
  attempts: number;
  lastMarkerTs: number | null;
  orchRung: boolean;
  orchRungFailed: boolean;
  opRung: boolean;
  opEngineDispatched: boolean;
  opEngineKey: string | null;
  opOutcomeResolved: boolean;
  opUnresolved: string | null;
  exhausted: boolean;
  /** The latest exhaustion marker's note: why the ladder stopped. */
  exhaustedNote: string | null;
  suspendEpisodeOpen: boolean;
  firstMarkerTs: number | null;
  senderNoticed: boolean;
}

function readLadder(db: Database.Database, qitemId: string, after = lastMeaningfulTransition(db, qitemId)?.id ?? 0): LadderView {
  const rows = db
    .prepare("SELECT ts, transition_note FROM queue_transitions WHERE qitem_id = ? AND transition_id > ? ORDER BY transition_id")
    .all(qitemId, after) as MarkerRow[];
  const view: LadderView = {
    attempts: 0,
    lastMarkerTs: null,
    orchRung: false,
    orchRungFailed: false,
    opRung: false,
    opEngineDispatched: false,
    opEngineKey: null,
    opOutcomeResolved: false,
    opUnresolved: null,
    exhausted: false,
    exhaustedNote: null,
    suspendEpisodeOpen: false,
    firstMarkerTs: null,
    senderNoticed: false,
  };
  let suspends = 0;
  let resumes = 0;
  for (const r of rows) {
    const note = r.transition_note ?? "";
    // This unaccepted route changed owners. Its old self-skip/floor did not wake the new fallback.
    if (note.startsWith("fallback-routed: ") && note.endsWith(`(${UNACCEPTED_CARRIER_REROUTE})`)) {
      view.orchRung = false;
      view.orchRungFailed = false;
      view.exhausted = false;
      view.exhaustedNote = null;
      view.lastMarkerTs = null;
    }
    const isAttempt = note.startsWith(LADDER_ATTEMPT_PREFIX);
    const isRung = note.startsWith(LADDER_RUNG_PREFIX);
    if (isAttempt) view.attempts += 1;
    if (isRung && /^escalation-rung:\s*orchestrator/.test(note)) {
      view.orchRung = true;
      view.orchRungFailed = /outcome=failed:/.test(note);
    }
    if (isRung && /^escalation-rung:\s*operator/.test(note)) view.opRung = true;
    if (isRung && note.startsWith(`${LADDER_RUNG_PREFIX} operator unresolved-route decision=`)) {
      view.opUnresolved = note.slice(`${LADDER_RUNG_PREFIX} operator unresolved-route decision=`.length);
    }
    if (isRung && /^escalation-rung:\s*operator dispatched-to-engine/.test(note)) {
      view.opEngineDispatched = true;
      const keyMatch = note.match(/notification_key=(\S+)/);
      if (keyMatch) view.opEngineKey = keyMatch[1]!;
      // R2 003f4786: the key derives BEFORE any resolution note counts — a
      // receipt that PRECEDES this dispatch belongs to an older episode, so
      // any provisional resolution seen so far is discarded here.
      view.opOutcomeResolved = false;
    }
    // Outcome resolution (AM-F3, R1 B-3, R2 pre-marker discriminator): the S14
    // posted receipt, relay-owner-notification-accepted receipt, or the termination record closes the episode ONLY when it
    // (a) follows the dispatch marker chronologically (this loop resets the
    // flag at each dispatch, so pre-marker notes never survive) and (b) carries
    // the dispatched key when the marker is keyed. An unkeyed dispatch
    // (injected legacy ports) keeps the any-following-note shape.
    if (
      note.startsWith("slack-owner-notification-posted ") ||
      note.startsWith(`${RELAY_OWNER_NOTIFICATION_ACCEPTED_PREFIX} `) ||
      note.startsWith("delivery-termination:") ||
      // A relay task's pickup at the goal's return route (return-route.ts).
      note.startsWith(`${RELAY_CLAIMED_PREFIX} `)
    ) {
      if (view.opEngineKey === null || note.split(/\s+/).includes(`notification_key=${view.opEngineKey}`)) {
        view.opOutcomeResolved = true;
      }
    }
    if (note.startsWith(LADDER_EXHAUSTED_PREFIX)) { view.exhausted = true; view.exhaustedNote = note; }
    if (note.startsWith(LADDER_SUSPEND_PREFIX)) suspends += 1;
    if (note.startsWith(LADDER_RESUME_PREFIX)) resumes += 1;
    if (note.startsWith(LADDER_SENDER_NOTICE_PREFIX)) view.senderNoticed = true;
    if (isAttempt || isRung) {
      const t = Date.parse(r.ts);
      if (!Number.isNaN(t)) {
        view.lastMarkerTs = Math.max(view.lastMarkerTs ?? t, t);
        view.firstMarkerTs = view.firstMarkerTs === null ? t : Math.min(view.firstMarkerTs, t);
      }
    }
  }
  view.suspendEpisodeOpen = suspends > resumes;
  return view;
}

/** Pickup evidence (the S04 receipt join, F1): a claim, a heartbeat, or any transition
 *  that is neither a founding record nor ladder machinery — someone real moved. */
function hasPickupEvidence(db: Database.Database, row: Pick<QueueItem, "qitemId" | "claimedAt" | "lastHeartbeat">): boolean {
  if (row.claimedAt) return true;
  // Keep this null arm for the 0.5.7 mechanized-pull turn-end hook that knows the in-flight row;
  // it is the first honest row-scoped writer, and wiring reopens only in that slice.
  if (row.lastHeartbeat) return true;
  const rows = db
    .prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ?")
    .all(row.qitemId) as Array<{ transition_note: string | null }>;
  for (const r of rows) {
    const note = r.transition_note ?? "";
    if (note === "created") continue;
    if (note.startsWith("handoff")) continue;
    if (
      note.startsWith(LADDER_ATTEMPT_PREFIX) ||
      note.startsWith(LADDER_RUNG_PREFIX) ||
      note.startsWith(LADDER_EXHAUSTED_PREFIX) ||
      note.startsWith(LADDER_SUSPEND_PREFIX) ||
      note.startsWith(LADDER_RESUME_PREFIX) ||
      note.startsWith(LADDER_SENDER_NOTICE_PREFIX) ||
      // OPR.0.5.6.1: delivery-leg records are ladder machinery, not pickup —
      // a receipt/termination/deferral stamp must not pull the row out of the
      // ladder before the resolution pass reads it.
      note.startsWith("slack-owner-notification-") ||
      note.startsWith(`${RELAY_OWNER_NOTIFICATION_ACCEPTED_PREFIX} `) ||
      note.startsWith(`${RELAY_OWNER_NOTIFICATION_TRANSPORT_FAILED_PREFIX} `) ||
      note.startsWith("delivery-termination:") ||
      note.startsWith("delivery-deferral-") ||
      // Quiet hours: holding an ask and releasing it are delivery machinery too, never someone picking it up.
      note.startsWith("delivery-decision: quiet-hold ") ||
      note.startsWith("quiet-release-") ||
      // The return route's records: a relay's pickup, a conflict or another host's route (return-route.ts).
      note.startsWith(RETURN_ROUTE_NOTE_PREFIX)
    )
      continue;
    return true;
  }
  return false;
}

/** `held`: the seat's typing guard or interruption level held the wake on purpose (nothing typed). A retry would be held
 *  again, so it's never re-nudged: past the same window as an unconfirmed wake, one notice escalates it, worded as held. */
type WakeMode = "failed" | "unconfirmed" | "held";

function classifyWakeResult(lastNudgeResult: string | null): WakeMode | null {
  // A claimed row's unconfirmed result is presented as `claimed` (presentedNudgeResult): the claim is pickup, which
  // outranks any wake outcome.
  if (lastNudgeResult === "claimed") return null;
  const outcome = readWakeOutcome(lastNudgeResult);
  if (!outcome) return null;
  switch (outcome.fact) {
    // Nothing reached the seat, so a retry can't double-deliver. An address no route can carry (`none`) has nothing
    // to retry; its own notice covers it.
    case "not-delivered":
      return outcome.route === "none" ? null : "failed";
    // A webhook failure after the POST: its effect is unknown, but it keeps the failed path and retry policy it has
    // always had.
    case "failed-effect-unknown":
      return "failed";
    // #344 follow-up — a typing-guard refusal (retained:) wrote NO pane input, so an
    // unclaimed baton keeps a retry path instead of stranding behind a terminal
    // recovery. Admission is scoped to unclaimed batons by unclaimedWakeMode(): the
    // claimed parked-owner arm's retry readback still selects `failed:%` only, so
    // admitting retained there would make recovery OWN a row that nothing retries.
    // Retry behaviour, as it actually runs: the first retry re-probes the guard and
    // records a fresh attempt; later retries reuse the same delivery id, whose
    // retained readback returns `retained` again even after the guard has cleared —
    // so the row re-probes once and then escalates rather than looping probes.
    // A draft-aware hold can clear on its own (the draft is sent or cleared), so it keeps that retry path. A hold or a
    // level that holds the wake is the person's choice: retrying is held again, so it reads as held.
    case "held":
      return outcome.heldBy === "typing-guard" ? "held" : "failed";
    // A rendered terminal wake, or a hosted trigger that took the ring (the stuck sweep owns a hosted member's
    // unclaimed work), never enters. An unverified terminal send rides the confirmation path.
    case "accepted":
      return outcome.renderVerified || outcome.route === "hosted-trigger" ? null : "unconfirmed";
    // Unknown, including a recorded result no reader recognises: it never retries (input may have arrived), and it
    // escalates past the window when nothing picked the work up, instead of reading as delivered.
    case "queued-not-started":
    case "turn-started":
    case "unknown":
      return "unconfirmed";
  }
}

/** A retained (typing-guard) result is retryable ONLY for an unclaimed baton. The
 * ladder's claimed-row retry query selects `failed:%` only, so a claimed row whose
 * last result is `retained:` would be owned without ever being retried — the
 * parked-owner watchdog would then skip it. Keep the retained class scoped to the
 * unclaimed baton path the PR is about, and to a held created row (#48); every other state keeps the pre-change
 * `null` classification. */
function unclaimedWakeMode(row: HeldRowFacts): WakeMode | null {
  const mode = classifyWakeResult(row.lastNudgeResult);
  if (mode === null) return null;
  const retained = readWakeOutcome(row.lastNudgeResult)?.fact === "held";
  if (retained && !(row.state === "pending" && !row.claimedAt && (row.handedOffFrom || heldCreatedRow(row)))) return null;
  return mode;
}

type HeldRowFacts = Pick<QueueItem, "state" | "claimedAt" | "handedOffFrom" | "lastNudgeResult" | "sourceSession" | "tags">;

/** #48: a created row (no handoff) whose wake the seat's guard held. The stuck sweep leaves a hold-mode row alone, so
 *  the ladder gives it the one held escalation batons get, and a draft-aware one once its idle retries reach the cap.
 *  Rows OpenRig raised itself (escalations, sweep findings, reminders) keep their own paths. */
/** A queue wake the draft-aware guard held (as against a typing-guard hold, which is the person's choice). */
export const DRAFT_HELD_WAKE_RESULT = "retained:draft_aware";

/** #48, #4041: a pending, unclaimed row whose wake the draft-aware guard held, retried by its seat's idle report and the
 *  periodic offer (QueueRepository.retryDraftHeldWakesOnIdle selects the same rows). The ladder's retry rung doesn't
 *  retry it too; the ladder takes it once those tries reach the cap or the unconfirmed window passes.
 *  - A created row #48 covers.
 *  - A `rig queue handoff` successor, since handing work over is how it ordinarily reaches a seat, while its seat is in
 *    draft-aware mode (`idleRetryOwns`), which is when those tries can run. Otherwise it keeps the ladder's own retry
 *    path (#344), so there's one retry owner at a time and a successor is never left with none. */
function idleRetriedDraftHold(row: HeldRowFacts & { destinationSession: string }, idleRetryOwns?: (session: string) => boolean): boolean {
  if (row.state !== "pending" || row.claimedAt || row.lastNudgeResult !== DRAFT_HELD_WAKE_RESULT) return false;
  return row.handedOffFrom ? idleRetryOwns?.(row.destinationSession) === true : heldCreatedRow(row);
}

function heldCreatedRow(row: HeldRowFacts): boolean {
  return row.state === "pending" && !row.claimedAt && !row.handedOffFrom && readWakeOutcome(row.lastNudgeResult)?.fact === "held"
    && !isOpenRigSender(row.sourceSession) && !row.sourceSession.endsWith("@system")
    && !(row.tags ?? []).some(tag => tag === WAKE_ESCALATION_TAG || tag === PROMPT_ALERT_TAG || tag === STUCK_SWEEP_FINDING_TAG);
}

/** A producer-retired prompt alert no longer owns wake continuation. Keep this
 * exception identical for the consumer, executing ladder and waiting readback;
 * other terminal dispositions (including manual closure) retain ownership. */
function findWakeRecovery(db: Database.Database, qitemId: string) {
  const recovery = findQueueRecovery(db, qitemId);
  if (!recovery || ["pending", "in-progress", "blocked"].includes(recovery.state)) return recovery;
  const endedPrompt = Boolean(db.prepare(`SELECT 1 FROM queue_items q WHERE q.qitem_id = ?
        AND json_valid(q.tags) AND EXISTS (SELECT 1 FROM json_each(q.tags) WHERE value = ?)
        AND EXISTS (SELECT 1 FROM queue_transitions t WHERE t.qitem_id = q.qitem_id
          AND t.actor_session = q.source_session AND t.transition_note IN (?, ?))`)
        .get(recovery.qitemId, PROMPT_ALERT_TAG, PROMPT_RETIRED_NOTE, LEGACY_PROMPT_RETIRED_NOTE));
  return endedPrompt ? null : recovery;
}

/** Below this many rows, reading each row's recovery custody on its own costs less than building the recovery index
 * once: on a 1.9 GB queue copy (5,672 recovery-tagged rows), the index took ~80 ms and a row read 7-25 ms. */
export const RECOVERY_INDEX_MIN_ROWS = 4;

/** queueRecoveryOwnsWake for a set of rows read in one synchronous pass: the ids whose wake the recovery already
 * owns. From RECOVERY_INDEX_MIN_ROWS rows up, the pass shares one recovery index. getRow reads a row; the custody
 * check reads only the row's own fields, so it can skip the waiting view. */
export function queueRecoveryOwnedAmong(db: Database.Database, qitemIds: string[], getRow: (qitemId: string) => QueueItem | null): Set<string> {
  return new Set(queueRecoveryOwnersAmong(db, qitemIds, getRow).keys());
}

/** Which part of the existing ladder owns a row's next wake: an open (or just-closed) recovery row, or the ladder's own
 *  retry and confirmation of a failed or unconfirmed wake, with no recovery row. */
export type QueueWakeOwner = "recovery" | "ladder";

/** queueRecoveryOwnedAmong with the owner of each owned row, read in the same pass and recovery index. */
export function queueRecoveryOwnersAmong(db: Database.Database, qitemIds: string[], getRow: (qitemId: string) => QueueItem | null): Map<string, QueueWakeOwner> {
  const owners = () => {
    const found = new Map<string, QueueWakeOwner>();
    for (const qitemId of qitemIds) {
      const owner = queueRecoveryOwnerOf(db, getRow(qitemId));
      if (owner) found.set(qitemId, owner);
    }
    return found;
  };
  return qitemIds.length < RECOVERY_INDEX_MIN_ROWS ? owners() : withRecoveryIndex(db, owners);
}

/** Another consumer may diagnose the same parked seat, but the existing
 * delivery ladder/disposition already owns these obligations' next wake.
 * Diagnosis remains visible; only duplicate delivery is suppressed. */
export function queueRecoveryOwnsWake(db: Database.Database, row: QueueItem | null): boolean {
  return queueRecoveryOwnerOf(db, row) !== null;
}

/** queueRecoveryOwnsWake, saying which owner: the recovery row, or the ladder itself. */
export function queueRecoveryOwnerOf(db: Database.Database, row: QueueItem | null): QueueWakeOwner | null {
  if (!row || !["pending", "in-progress", "blocked"].includes(row.state)) return null;
  const recovery = findWakeRecovery(db, row.qitemId);
  if (recovery) {
    if (["pending", "in-progress", "blocked"].includes(recovery.state)) return "recovery";
    // The ladder keeps a lead's closed disposition. Only the consumer's duplicate-wake
    // suppression expires, so an idle owner can receive its ordinary reminder again.
    const closed = db.prepare(`SELECT ts FROM queue_transitions WHERE qitem_id = ?
      AND state NOT IN ('pending', 'in-progress', 'blocked') AND closure_reason IS NOT NULL
      ORDER BY transition_id DESC LIMIT 1`).get(recovery.qitemId) as { ts: string } | undefined;
    const ageMs = Date.now() - Date.parse(closed?.ts ?? "");
    // Missing, invalid or future closure times cannot justify suppressing a wake.
    return ageMs >= 0 && ageMs < resolveStuckSweepIntervalSeconds() * 1000 ? "recovery" : null;
  }
  const mode = unclaimedWakeMode(row);
  if (!mode) return null;
  if (row.state === "pending" && !row.claimedAt && row.handedOffFrom) {
    return mode === "failed" || !hasPickupEvidence(db, row) ? "ladder" : null;
  }
  return row.state === "in-progress" && mode === "failed" && Boolean(db.prepare(
    "SELECT 1 FROM queue_transitions WHERE qitem_id = ? AND transition_note LIKE 'parked-owner wake delivery failed:%' LIMIT 1",
  ).get(row.qitemId)) ? "ladder" : null;
}

/** F2 — derived suspension: the destination's post-swap grace (nodes.handover_at within
 *  the bound), or the operator-declared override. Returns the reason, or null. */
function readSuspension(
  db: Database.Database,
  destination: string,
  graceSeconds: number,
  now: Date,
  current: Date = now,
): { reason: string; until: string } | null {
  const override = process.env[WAKE_SUSPEND_OVERRIDE_ENV];
  if (override) {
    for (const entry of override.split(",")) {
      // Match this destination's own prefix: an external destination can itself hold a colon
      // (`slack:U...@external`), and the rest is whatever date form Date.parse reads.
      if (!entry.startsWith(`${destination}:`)) continue;
      const untilIso = entry.slice(destination.length + 1);
      const until = Date.parse(untilIso);
      if (!Number.isNaN(until) && now.getTime() < until) {
        return { reason: `operator override (${WAKE_SUSPEND_OVERRIDE_ENV}) until ${untilIso}`, until: untilIso };
      }
    }
  }
  // The durable session→node binding — never a string transform of the session name
  // (canonical dash-form sessions and dotted logical ids are independent identities).
  const nodeId = resolveSessionNodeId(db, destination);
  if (!nodeId) return null;
  const row = db
    .prepare("SELECT handover_at AS handoverAt FROM nodes WHERE id = ? LIMIT 1")
    .get(nodeId) as { handoverAt: string | null } | undefined;
  if (!row?.handoverAt) return null;
  const swapAt = Date.parse(row.handoverAt);
  if (Number.isNaN(swapAt)) return null;
  // `now` can be a tick's start, and the tick waits on its wakes and between phases; `current` is the clock read again.
  // A handover between the two happened during the tick: it has just happened, so it is in grace. One later than the
  // clock read again is a stored time in the future, not a swap; it holds nothing, as before.
  if (swapAt > current.getTime()) return null;
  const ageS = Math.max(0, (now.getTime() - swapAt) / 1000);
  if (ageS < graceSeconds) {
    return { reason: `destination in post-swap grace (handover ${Math.round(ageS)}s ago, grace ${graceSeconds}s)`, until: new Date(swapAt + graceSeconds * 1000).toISOString() };
  }
  return null;
}

function suspensionReason(db: Database.Database, destination: string, graceSeconds: number, now: Date, current: Date = now): string | null {
  return readSuspension(db, destination, graceSeconds, now, current)?.reason ?? null;
}

/** Read the existing ladder's next eligible action; never create an intent,
 * reserve a retry, consume provider state or change its policy. The scheduler
 * still makes the final live-state decision at delivery time. */
export function readWakeLadderBackstop(db: Database.Database, qitemId: string, acceptsDestination?: (destination: string) => boolean,
  idleRetryOwns?: (session: string) => boolean): WaitingView["nextBackstop"] | null {
  const row = db.prepare(`SELECT qitem_id AS qitemId, state, source_session AS sourceSession,
    destination_session AS destinationSession, claimed_at AS claimedAt, handed_off_from AS handedOffFrom,
    last_heartbeat AS lastHeartbeat, last_nudge_result AS lastNudgeResult,
    last_nudge_attempt AS lastNudgeAttempt, ts_created AS tsCreated, tags AS tagsJson FROM queue_items WHERE qitem_id = ?`)
    .get(qitemId) as Pick<QueueItem, "qitemId" | "state" | "sourceSession" | "destinationSession" | "claimedAt" | "handedOffFrom" | "lastHeartbeat" | "lastNudgeResult" | "lastNudgeAttempt" | "tsCreated"> & { tagsJson: string | null } | undefined;
  if (!row || !["pending", "in-progress"].includes(row.state)) return null;
  const escalationOwner = () => hasConsumedEscalationHop(db, qitemId)
    ? null : resolveEscalationOwner(db, row.destinationSession, acceptsDestination).owner;
  const recovery = findWakeRecovery(db, qitemId);
  const disposition = recovery ? db.prepare("SELECT destination_session, tags FROM queue_items WHERE qitem_id = ?")
    .get(recovery.qitemId) as { destination_session: string; tags: string | null } : null;
  const recoveryBackstop = (): WaitingView["nextBackstop"] => ({
    owner: disposition!.destination_session, mechanism: `queue-recovery:${["pending", "in-progress", "blocked"].includes(recovery!.state) ? "delegated" : "resolved"}`,
    dueAt: null, intervalSeconds: null, recovery: { qitemId: recovery!.qitemId, state: recovery!.state },
    note: "Current recovery disposition owns the continuation; inspect that row. New source evidence is evaluated afresh.",
  });
  if (recovery && !["pending", "in-progress", "blocked"].includes(recovery.state)) return recoveryBackstop();
  if (recovery && disposition && JSON.parse(disposition.tags ?? "[]").includes(PROMPT_ALERT_TAG)) return recoveryBackstop();
  // A held created row (#48) isn't eligible here: until the ladder's one notice it reads as held, and after it the
  // recovery row it raised is its next step. A draft-held handoff successor whose seat is in draft-aware mode is retried by
  // the idle report (#4041), so the ladder's retry time isn't its next step either.
  const facts = { ...row, tags: JSON.parse(row.tagsJson ?? "[]") as string[] };
  const mode = unclaimedWakeMode(facts);
  const eligible = (row.state === "pending" && !row.claimedAt && row.handedOffFrom && !idleRetriedDraftHold(facts, idleRetryOwns))
    || (row.state === "in-progress" && row.claimedAt && mode === "failed" && db.prepare(
      "SELECT 1 FROM queue_transitions WHERE qitem_id = ? AND transition_note LIKE 'parked-owner wake delivery failed:%' LIMIT 1",
    ).get(qitemId));
  if (!eligible || !mode || ((mode === "unconfirmed" || mode === "held") && hasPickupEvidence(db, row))) return recovery ? recoveryBackstop() : null;
  const ladder = readLadder(db, qitemId);
  if (ladder.exhausted) return recovery ? recoveryBackstop() : {
    owner: escalationOwner() ?? row.destinationSession,
    mechanism: "queue-wake-ladder:exhausted; queue-stuck-sweep:undelivered", dueAt: null, intervalSeconds: null,
    note: "No further ladder retry. Inspect the retained exhaustion and delivery evidence; the stuck sweep is the safety net.",
  };
  const interval = resolveWakeRetryIntervalSeconds(), cap = resolveWakeRetryCap(), now = new Date();
  const retry = mode === "failed" && ladder.attempts < cap;
  if (!retry && recovery && !JSON.parse(disposition!.tags ?? "[]").includes(WAKE_ESCALATION_TAG)) return recoveryBackstop();
  const last = ladder.lastMarkerTs ?? (row.lastNudgeAttempt ? Date.parse(row.lastNudgeAttempt) : null);
  let due = last === null || Number.isNaN(last) ? now.getTime() : last + interval * 1000;
  if (mode === "unconfirmed" || mode === "held") {
    // The existing gate compares rounded age-minutes; display its actual
    // earliest eligibility, without changing that policy to fit the face.
    due = Math.max(due, Date.parse(row.tsCreated) + Math.max(0, resolveWakeUnconfirmedWindowMinutes() - 0.5) * 60_000);
  }
  if (retry) {
    // Same per-destination attempt budget as the executing ladder. An attempt
    // exactly on the lower bound still counts, hence the one millisecond edge.
    const attempts = db.prepare(`SELECT t.ts FROM queue_transitions t JOIN queue_items q ON q.qitem_id = t.qitem_id
      WHERE q.destination_session = ? AND t.transition_note LIKE ? AND t.ts >= ? ORDER BY t.ts DESC LIMIT ?`)
      .all(row.destinationSession, `${LADDER_ATTEMPT_PREFIX}%`, new Date(now.getTime() - interval * 1000).toISOString(), cap) as Array<{ ts: string }>;
    if (attempts.length >= cap) due = Math.max(due, Date.parse(attempts[cap - 1]!.ts) + interval * 1000 + 1);
  }
  const suspension = readSuspension(db, row.destinationSession, resolveWakeSwapGraceSeconds(), now);
  if (suspension) due = Math.max(due, Date.parse(suspension.until));
  const orch = disposition?.destination_session ?? escalationOwner();
  const operator = ladder.orchRung || orch === null || orch === row.destinationSession;
  return {
    owner: retry ? row.destinationSession : operator ? resolveOperatorSeat() ?? row.sourceSession : orch!,
    mechanism: retry ? "queue-wake-ladder:retry" : ladder.opEngineDispatched ? "queue-wake-ladder:operator-outcome" : operator ? "queue-wake-ladder:operator" : "queue-wake-ladder:orchestrator",
    dueAt: ladder.opEngineDispatched ? null : new Date(due).toISOString(), intervalSeconds: interval,
    ...(suspension ? { suspendedUntil: suspension.until, note: suspension.reason }
      : mode === "held" ? { held: true, note: `Held by ${row.destinationSession}'s typing guard: nothing was typed, and it isn't retried. Read it with rig seat held-messages ${row.destinationSession}; one notice goes out if it's still waiting then.` }
        : { note: "Earliest eligibility; the next scheduler pass rechecks provider state, custody and the shared destination budget." }),
  };
}

function deliveryHeld(repo: QueueRepository, row: QueueItem): boolean {
  return repo.deliveryDrains.holds(row.destinationSession);
}

function appendMarker(repo: QueueRepository, row: QueueItem, note: string, admittedOutcome = false): void {
  // A new drain defers admission, not the durable outcome of an attempt already admitted.
  if (!admittedOutcome && deliveryHeld(repo, row)) return;
  repo.transitionLog.append({
    qitemId: row.qitemId,
    state: row.state,
    actorSession: LADDER_ACTOR,
    transitionNote: note,
    // A scheduler receipt does not clear the claim's original gate. State writes do.
    closureTarget: row.state === "in-progress" ? repo.retainedClaimBlocker(row.qitemId) : undefined,
  });
}

/** A ladder note that records a disposition (a superseded relay, a removal kept beside an owner's hold), not a delivery:
 *  a drain defers admission to a seat, so it doesn't hold this back. */
function appendDisposition(repo: QueueRepository, row: QueueItem, note: string): void {
  appendMarker(repo, row, note, true);
}

interface HeldSenderNotice { sender: string; body: string; outboxId: string | null }

/** #48: a held row's sender is told once per held episode, beside the recovery row to its owner, that the row is held
 *  and not lost. Nothing is typed into the held seat. A sender that is OpenRig, a person (or one the human registry can't
 *  classify) or the destination itself is skipped. The notice is recorded in the outbox here, before the owner's rung is
 *  marked, and sent after it (sendHeldSenderNotice): a restart in between, or a send that definitely wrote nothing,
 *  leaves it owed for the next tick's owed-notice pass, never lost and never marked told. */
function stageHeldSenderNotice(deps: WakeLadderDeps, m: { row: QueueItem; view: LadderView }, owner: string, now: Date): HeldSenderNotice | null {
  const { row } = m, dest = row.destinationSession, sender = row.sourceSession ? queueCreatorAddress(deps.db, row) : null;
  const held = readWakeOutcome(row.lastNudgeResult);
  if (m.view.senderNoticed || held?.fact !== "held" || !sender || sender === dest || isOpenRigSender(sender)
    || /@(system|external)$/.test(sender)) return null;
  try { if (deps.queueRepo.isHumanDestination(sender)) return null; } catch { return null; }
  const body = held.heldBy === "typing-guard"
    ? `Your queue row ${row.qitemId} to ${dest} is held, not lost: ${dest}'s typing guard holds its wakes, so nothing was typed there. It's readable with rig seat held-messages ${dest}, and a recovery row went to ${owner}.`
    // Held for a person's draft at a seat without the draft-aware checks: there's no guard there to name.
    : deps.queueRepo.wakeHeldForPersonDraft?.(row.qitemId)
    ? `Your queue row ${row.qitemId} to ${dest} is still held after ${minutesSince(row.tsCreated, now)} min (${m.view.attempts} retries): a person is writing a draft in ${dest}'s input, so each try stopped before typing anything into it. The row stays pending, not lost, and a recovery row went to ${owner}.`
    : `Your queue row ${row.qitemId} to ${dest} is still held after ${minutesSince(row.tsCreated, now)} min (${m.view.attempts} retries): ${dest}'s draft-aware guard stopped each try before typing anything (a draft, a prompt, a seat that wasn't ready, or input it couldn't read or reach). The row stays pending, not lost, and a recovery row went to ${owner}.`;
  const episode = lastMeaningfulTransition(deps.db, row.qitemId)?.id ?? 0;
  return { sender, body, outboxId: deps.queueRepo.stageHeldSenderNotice(row.qitemId, episode, sender, body) };
}

/** #48: send a staged notice and record its actual outcome on the row. With no outbox it's sent at once, as before. */
async function sendHeldSenderNotice(deps: WakeLadderDeps, row: QueueItem, notice: HeldSenderNotice | null): Promise<void> {
  if (!notice || deps.queueRepo.transferFence(row.qitemId)) return;
  const outcome = notice.outboxId ? await deps.queueRepo.deliverHeldSenderNotice(notice.outboxId)
    : await deps.queueRepo.noticeHeldSender(notice.sender, notice.body, row.qitemId);
  if (deps.queueRepo.transferFence(row.qitemId)) return;
  // A recorded notice that wasn't sent now (no transport yet, or already settled) gets no marker: it's owed or done.
  if (notice.outboxId && outcome.startsWith("skipped:")) return;
  appendMarker(deps.queueRepo, row, `${LADDER_SENDER_NOTICE_PREFIX} ${notice.sender} outcome=${outcome}`, true);
}

/** #48: sender notices recorded but not sent (a restart came between the owner's rung and the send) or definitely not
 *  written, while their row is still pending and held in the same episode. A failed one goes again after the retry
 *  interval, up to the retry cap; delivered, uncertain or held ones are never sent again, and one whose sender's rig is
 *  draining waits. A notice whose row moved on is retired with why. */
async function deliverOwedSenderNotices(deps: WakeLadderDeps, now: Date, intervalS: number, cap: number): Promise<void> {
  for (const owed of nextOwedNoticePage(deps)) {
    const row = owed.qitemId ? deps.queueRepo.getById(owed.qitemId) : null;
    const episode = row ? lastMeaningfulTransition(deps.db, row.qitemId)?.id ?? 0 : 0;
    if (!row || row.state !== "pending" || readWakeOutcome(row.lastNudgeResult)?.fact !== "held"
      || owed.outboxId !== `${HELD_SENDER_NOTICE_PREFIX}${row.qitemId}-${episode}`) {
      if (deps.queueRepo.retireHeldSenderNotice(owed.outboxId, LADDER_ACTOR, "its row is no longer held in that episode") && row) {
        appendMarker(deps.queueRepo, row, `${LADDER_SENDER_NOTICE_PREFIX} ${owed.sender} outcome=retired:no longer held`, true);
      }
      continue;
    }
    if (deps.queueRepo.deliveryDrains.holds(owed.sender)) continue;
    if (owed.state === "failed") {
      const prefix = `${LADDER_SENDER_NOTICE_PREFIX} ${owed.sender} outcome=`;
      const tried = deps.db.prepare(`SELECT COUNT(*) AS n, MAX(ts) AS last FROM queue_transitions WHERE qitem_id = ? AND transition_id > ?
        AND substr(transition_note, 1, ?) = ?`).get(row.qitemId, episode, prefix.length, prefix) as { n: number; last: string | null };
      if (tried.n >= cap || (tried.last !== null && now.getTime() - Date.parse(tried.last) < intervalS * 1000)) continue;
    }
    const outcome = await deps.queueRepo.deliverHeldSenderNotice(owed.outboxId);
    if (!outcome.startsWith("skipped:")) appendMarker(deps.queueRepo, row, `${LADDER_SENDER_NOTICE_PREFIX} ${owed.sender} outcome=${outcome}`, true);
  }
}

/** #48: the owed-notice pass looks at one bounded page per tick, starting where the last tick's page ended and going back
 *  to the oldest after a short page. Notices that can't go now (capped, a draining sender) keep their place and their
 *  evidence, and the notices after them are still reached. */
const OWED_NOTICE_PAGE = 50;
const owedNoticeCursors = new WeakMap<Database.Database, OwedNoticeCursor>();

function nextOwedNoticePage(deps: WakeLadderDeps): ReturnType<QueueRepository["listOwedHeldSenderNotices"]> {
  const after = owedNoticeCursors.get(deps.db);
  let page = deps.queueRepo.listOwedHeldSenderNotices(OWED_NOTICE_PAGE, after);
  if (after && page.length === 0) page = deps.queueRepo.listOwedHeldSenderNotices(OWED_NOTICE_PAGE);
  if (page.length < OWED_NOTICE_PAGE) owedNoticeCursors.delete(deps.db);
  else owedNoticeCursors.set(deps.db, page[page.length - 1]!.cursor);
  return page;
}

function minutesSince(ts: number | string | null | undefined, now: Date): number {
  if (ts === null || ts === undefined) return 0;
  const t = typeof ts === "number" ? ts : Date.parse(ts);
  if (Number.isNaN(t)) return 0;
  return Math.max(0, Math.round((now.getTime() - t) / 60_000));
}

function usageLimitPoolTag(poolKey: string): string {
  return `${USAGE_LIMIT_POOL_TAG_PREFIX}${poolKey}`;
}

function rigOf(session: string): string {
  return session.slice(session.lastIndexOf("@") + 1);
}

async function ensureUsageLimitBlocker(
  deps: Pick<WakeLadderDeps, "db" | "queueRepo">,
  pool: UsageLimitPool,
  now: Date,
  jitterSeconds: number,
): Promise<QueueItem> {
  const poolTag = usageLimitPoolTag(pool.poolKey);
  const existing = deps.db.prepare(
    `SELECT qitem_id FROM queue_items
      WHERE state IN ('pending', 'in-progress', 'blocked')
        AND EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value = ?)
        AND EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value = ?)
      LIMIT 1`,
  ).get(USAGE_LIMIT_BLOCKER_TAG, poolTag) as { qitem_id: string } | undefined;

  let blocker = existing ? deps.queueRepo.getById(existing.qitem_id) : null;
  if (blocker) {
    const wake = deps.queueRepo.getParkWakeStatus(blocker.qitemId);
    if (wake?.kind === "timer" && wake.live) return blocker;
    if (wake) throw new Error(`usage-limit blocker ${blocker.qitemId} has a non-live timer`);
  } else {
    const rig = rigOf(pool.seatSessions[0]!);
    blocker = await deps.queueRepo.create({
      sourceSession: LADDER_ACTOR,
      destinationSession: `wake-ladder@${rig}`,
      body: `Provider usage limit for ${pool.poolKey}; release every dependent once at ${pool.expiresAt}.`,
      tags: [USAGE_LIMIT_BLOCKER_TAG, poolTag],
      expiresAt: new Date(Date.parse(pool.expiresAt) + jitterSeconds * 1000).toISOString(),
      nudge: false,
    });
  }

  const wakeAtMs = Date.parse(pool.expiresAt) + jitterSeconds * 1000;
  const wakeAfterSeconds = Math.max(1, Math.ceil((wakeAtMs - now.getTime()) / 1000));
  deps.queueRepo.update({
    qitemId: blocker.qitemId,
    actorSession: LADDER_ACTOR,
    state: "blocked",
    blockedOn: `external:provider-limit:${pool.poolKey}`,
    transitionNote: `usage-limit cause=${pool.source} pool=${pool.poolKey} reset=${pool.expiresAt} wake=${new Date(wakeAtMs).toISOString()}`,
    wakeAfterSeconds,
  });
  return deps.queueRepo.getById(blocker.qitemId)!;
}

/**
 * One ladder tick. Everything is derived from the row + transition log — the tick holds
 * no memory (F6). Never throws: a tick that cannot run is loud on the status surface
 * and the log, because a silent skip is the exact class this slice kills.
 */
export async function runWakeLadderTick(deps: WakeLadderDeps): Promise<WakeLadderTickResult> {
  const log = deps.log ?? ((line: string) => console.error(line));
  const status = deps.status;
  try {
    const now = deps.now ?? new Date();
    // The tick's clock read again (it waits on its wakes and between phases): the wall clock, or with an injected `now`
    // (tests), that time plus the time the tick has run.
    const startedAt = performance.now();
    const current = deps.now ? () => new Date(now.getTime() + (performance.now() - startedAt)) : () => new Date();
    const mark = tickPhaseClock();
    // The phases run one after another, and each can be long and synchronous on a busy daemon. After a long stretch,
    // the tick lets other work run before its next phase, so one tick doesn't hold the event loop for the sum of its
    // phases. It yields only where nothing a phase derived is used later: after the prompt refusals and the sender
    // notices. The candidate loop also yields between rows (#4489, at the loop), reading again what a row's decision
    // uses, so a row is never parked on pools read before a wait. The scheduler starts no tick while one runs, so ticks
    // never overlap. A quick tick doesn't yield at all.
    let sinceYield = performance.now();
    const betweenPhases = async () => {
      if (performance.now() - sinceYield < WAKE_LADDER_YIELD_AFTER_MS) return;
      // A timer, not an immediate: the loop then runs its due timers as well as its I/O before the tick resumes.
      await yieldToLoop(0);
      mark();
      sinceYield = performance.now();
    };
    // Retire only aggregates whose explicitly tagged underlying members all
    // resolved. Legacy untagged history is not interpreted from its body.
    const aggregates = deps.db.prepare("SELECT qitem_id, source_session, tags, ts_created FROM queue_items WHERE state IN ('pending','in-progress','blocked') AND tags LIKE ?").all(`%"${WAKE_ESCALATION_TAG}"%`) as Array<{ qitem_id: string; source_session: string; tags: string; ts_created: string }>;
    for (const aggregate of aggregates) {
      if ((JSON.parse(aggregate.tags) as string[]).includes(PROMPT_ALERT_TAG)) continue;
      const ids = (JSON.parse(aggregate.tags) as string[]).filter(t => t.startsWith("recovery-for:")).map(t => t.slice("recovery-for:".length));
      if (ids.length && ids.every(id => {
        const row = deps.queueRepo.getById(id);
        return row && (!["pending", "in-progress", "blocked"].includes(row.state) || row.lastNudgeResult === "verified" || Boolean(row.claimedAt && row.claimedAt > aggregate.ts_created));
      })) await deps.queueRepo.update({ qitemId: aggregate.qitem_id, actorSession: aggregate.source_session, state: "done", closureReason: "no-follow-on", transitionNote: "wake recovery resolved: tagged obligations no longer require delivery recovery" });
    }
    mark("retire_aggregates");
    const intervalS = deps.retryIntervalSeconds ?? resolveWakeRetryIntervalSeconds();
    const cap = deps.retryCap ?? resolveWakeRetryCap();
    const windowMin = deps.unconfirmedWindowMinutes ?? resolveWakeUnconfirmedWindowMinutes();
    const graceS = deps.swapGraceSeconds ?? resolveWakeSwapGraceSeconds();
    const resolveOrch =
      deps.resolveOrchestrator ?? ((session: string) => {
        return resolveEscalationOwner(deps.db, session, target => deps.queueRepo.acceptsDestination(target)).owner;
      });
    const sendWake =
      deps.attemptWake ??
      (async (qitemId: string, target: string, occurrence?: string): Promise<string> => {
        // A ladder retry is OpenRig's own scheduling on the row, whoever created it.
        // It is sent as OpenRig (daemon@kernel); the row's original source stays visible in the body.
        const row = deps.queueRepo.getById(qitemId);
        // The delivery ID derives from this text, so an occurrence in it makes that occurrence's own delivery.
        const bodyOverride = `${renderQueueHandoffNudge(qitemId, null)}${row?.sourceSession ? ` Row source: ${row.sourceSession}.` : ""}`
          + `${occurrence ? ` ${occurrence}` : ""}`;
        await deps.queueRepo.maybeNudge(qitemId, target, true, OPENRIG_SENDER, bodyOverride, "openrig");
        return deps.queueRepo.getById(qitemId)?.lastNudgeWireResult ?? "indeterminate:no transport available";
      });

    const attemptWake = async (id: string, target: string, occurrence?: string): Promise<string> => {
      const row = deps.queueRepo.getById(id);
      if ((row && deliveryHeld(deps.queueRepo, row)) || deps.queueRepo.deliveryDrains.holds(target)) return "deferred:rig_delivery_drain";
      // A wake with no occurrence is called exactly as before.
      return occurrence === undefined ? sendWake(id, target) : sendWake(id, target, occurrence);
    };

    const actions: WakeLadderAction[] = [];
    try {
      await advancePromptRefusals(deps, now, intervalS, graceS, resolveOrch, attemptWake, actions, current);
    } catch (err) {
      log(`[wake-ladder] prompt refusal pass failed; continuing existing ladder: ${err instanceof Error ? err.message : String(err)}`);
    }
    mark("prompt_refusals");
    await betweenPhases();
    try {
      await deliverOwedSenderNotices(deps, now, intervalS, cap);
    } catch (err) {
      log(`[wake-ladder] held sender notice pass failed; continuing existing ladder: ${err instanceof Error ? err.message : String(err)}`);
    }
    mark("sender_notices");
    await betweenPhases();
    let exhaustedThisTick = 0;
    const usagePoolBySeat = new Map<string, UsageLimitPool>();
    const readUsagePools = async (getProviderReadModel: NonNullable<WakeLadderDeps["getProviderReadModel"]>): Promise<void> => {
      usagePoolBySeat.clear();
      try {
        const model = await getProviderReadModel();
        const pools = deriveUsageLimitPools({
          ...model,
          now,
          fallbackSeconds: intervalS,
          // A Claude seat with its own config dir has its own login and limit, so it pools apart.
          claudeHomeOf: (seatSession) => seatRuntimeHomeBySession(deps.db, seatSession, "claude-code"),
        });
        for (const pool of pools) {
          for (const seat of pool.seatSessions) usagePoolBySeat.set(seat, pool);
        }
      } catch (err) {
        log(`[wake-ladder] provider signal read unavailable; preserving shipped ladder: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    if (deps.getProviderReadModel) await readUsagePools(deps.getProviderReadModel);
    mark("usage_pools");
    const blockerByPool = new Map<string, QueueItem>();

    // Batons: handed-off rows still pending and unclaimed. Created-with-destination rows
    // are explicitly NOT here — that hole is S02's net (F5) — except one whose wake the seat's guard held (#48;
    // heldCreatedRow decides which).
    const batonRows = deps.db
      .prepare(
        `SELECT qitem_id FROM queue_items
          WHERE state = 'pending' AND claimed_at IS NULL AND (handed_off_from IS NOT NULL OR last_nudge_result LIKE 'retained:%')`,
      )
      .all() as Array<{ qitem_id: string }>;

    // OPR.0.5.6.24 B2 (advisor-ruled one-engine arm): claimed in-progress rows
    // that a parked-owner consumer wake FAILED into join the SAME ladder flow.
    // Consumer ORIGIN is the row's durable FAILED transition note (the ladder's
    // own retries overwrite last_nudge_result with generic transport detail, so
    // the column carries only failed-CLASS eligibility, never origin — R2's
    // one-shot-entry finding). Retry cap and exhaustion stay bounded by the
    // ladder's own derived markers; the consumer never retries.
    const parkedOwnerFailureRows = deps.db
      .prepare(
        `SELECT q.qitem_id FROM queue_items q
          WHERE q.state = 'in-progress' AND q.claimed_at IS NOT NULL
            AND q.last_nudge_result LIKE 'failed:%'
            AND EXISTS (
              SELECT 1 FROM queue_transitions t
               WHERE t.qitem_id = q.qitem_id
                 AND t.transition_note LIKE 'parked-owner wake delivery failed:%'
            )`,
      )
      .all() as Array<{ qitem_id: string }>;

    interface Member {
      row: QueueItem;
      view: LadderView;
      mode: WakeMode;
      reason: string;
      /** Actions (wakes, rung advances) are due-gated and suspension-gated; the
       *  aggregate REFRESH is detection-gated only (the S02 shape — F3). */
      due: boolean;
      suspended: string | null;
      /** How many times the loop had yielded when this member's row was read (#4489, below). */
      readAtYield: number;
    }
    mark("candidate_reads");
    /** Escalation-phase members grouped per destination (F3 aggregation). */
    const escalating = new Map<string, Member[]>();
    /** Per-destination wake attempts inside the current window, across ALL ladders (F3
     *  rate bound). Seeded from recorded markers so restarts keep the bound too. */
    const windowBudget = new Map<string, number>();
    let activeLadders = 0;

    const budgetFor = (dest: string): number => {
      if (!windowBudget.has(dest)) {
        const since = new Date(now.getTime() - intervalS * 1000).toISOString();
        const counted = deps.db
          .prepare(
            `SELECT COUNT(*) AS n FROM queue_transitions t JOIN queue_items q ON q.qitem_id = t.qitem_id
              WHERE q.destination_session = ? AND t.transition_note LIKE ? AND t.ts >= ?`,
          )
          .get(dest, `${LADDER_ATTEMPT_PREFIX}%`, since) as { n: number };
        windowBudget.set(dest, counted.n);
      }
      return windowBudget.get(dest)!;
    };

    // #4489: the candidate loop is one long synchronous stretch when thousands of rows are owed to one seat (about 1.5 s
    // for 2,600 rows on a warm test database, after the per-row reads were made cheap), so it yields once a stretch passes
    // WAKE_LADDER_YIELD_AFTER_MS, before reading its next row. Each row is read as it is after the yield. The attempt
    // budget per destination carries across, read once and counted on by the tick, as across its wakes before: the ticks
    // never overlap, and a seat's idle retry of a draft-held wake (QueueRepository) also writes attempt markers, which the
    // next tick counts. The usage-limit pools are read again after a yield while any seat is in one, so a row is never
    // parked on pools read before a wait; with none, or when that read fails (as a failed first read does), a seat
    // limited meanwhile is woken as at a tick's start, and its wake's result says so. A member gathered for escalation
    // before a yield is checked again before it's used: its row, and its seat's post-swap grace.
    let ladderYields = 0;
    for (const { qitem_id } of [...batonRows, ...parkedOwnerFailureRows]) {
      if (performance.now() - sinceYield >= WAKE_LADDER_YIELD_AFTER_MS) {
        mark("ladders");
        await yieldToLoop(0);
        mark();
        ladderYields += 1;
        if (usagePoolBySeat.size > 0 && deps.getProviderReadModel) {
          await readUsagePools(deps.getProviderReadModel);
          blockerByPool.clear();
        }
        sinceYield = performance.now();
      }
      // The ladder reads the row's own fields, never its waiting view, and that view costs a per-destination attempt
      // read for each row: with thousands of rows owed to one seat, a tick spent most of its time building views it threw away.
      const row = deps.queueRepo.getById(qitem_id, { waiting: false });
      if (!row || deliveryHeld(deps.queueRepo, row) || recoversEscalationNotice(deps, row)) continue;
      // #48: a created row is here only for its held escalation, so anything else, and correspondence or a decision for a
      // person (as in the stuck sweep), keeps its own path before any park or wake.
      const createdHeld = heldCreatedRow(row);
      if (row.state === "pending" && !row.handedOffFrom && (!createdHeld
        || deps.queueRepo.isRegisteredHumanUpdate(row) || deps.queueRepo.isLocalHumanDecisionWithoutGateway(row))) continue;
      const usagePool = usagePoolBySeat.get(row.destinationSession);
      // OPR.0.5.6.24: the usage-limit PARK mutation applies only to pending
      // batons — a claimed in-progress row is someone's live work and is never
      // state-mutated here; it falls through to ordinary mode classification.
      if (usagePool && row.state === "pending") {
        let blocker = blockerByPool.get(usagePool.poolKey);
        if (!blocker) {
          blocker = await ensureUsageLimitBlocker(
            deps,
            usagePool,
            now,
            deps.usageLimitJitterSeconds ?? drawUsageLimitJitterSeconds(),
          );
          blockerByPool.set(usagePool.poolKey, blocker);
        }
        if (deliveryHeld(deps.queueRepo, row)) continue;
        deps.queueRepo.update({
          qitemId: row.qitemId,
          actorSession: LADDER_ACTOR,
          state: "blocked",
          blockedOn: blocker.qitemId,
          transitionNote: `usage-limit suppressed: pool=${usagePool.poolKey} reset=${usagePool.expiresAt}; waiting on shared blocker ${blocker.qitemId}`,
        });
        actions.push({ qitemId: row.qitemId, action: "park-usage-limit" });
        continue;
      }
      const mode = unclaimedWakeMode(row);
      if (!mode) continue;
      const disposition = findWakeRecovery(deps.db, row.qitemId);
      if (disposition && !["pending", "in-progress", "blocked"].includes(disposition.state)) continue;
      const view = readLadder(deps.db, row.qitemId);
      if (view.exhausted) continue; // finite: an exhausted ladder never re-fires
      // #48, #4041: a draft-aware hold, on a created row or a handoff successor, is retried on its seat's idle report and the
      // periodic offer (retryDraftHeldWakesOnIdle), never on this timer. The ladder takes it once those tries reach the cap,
      // or once the unconfirmed window passes, since a draft left in the box gives no idle report.
      const idleRetried = idleRetriedDraftHold(row, session => deps.queueRepo.draftHeldIdleRetryOwns?.(session) === true);
      if (idleRetried && mode === "failed" && view.attempts < cap && minutesSince(row.tsCreated, now) < windowMin) continue;

      // F1 gates for the unconfirmed class: never re-nudge; enter only past the window
      // with zero pickup evidence.
      if (mode === "unconfirmed" || mode === "held") {
        if (minutesSince(row.tsCreated, now) < windowMin) continue;
        if (hasPickupEvidence(deps.db, row)) continue;
      }
      // An ask held for quiet hours (or released and waiting for its post) belongs to its window's release job, which
      // posts it when quiet ends; escalating it would post to the person during quiet. An orphaned hold isn't owned, and
      // a release whose post failed is an ordinary failed delivery.
      const quiet = quietHoldCustody(deps.db, row.qitemId, now);
      if (quiet && (quiet.state === "held" || quiet.state === "released")) continue;
      // An ask handed to a person without an alert waits on them on Steering by design; escalating it would alert them.
      if (deps.queueRepo.humanAskWithoutAlert(row.qitemId)) continue;
      // So does an ask to a person with no connector binding, asked on Steering and in the Feed only (as the sweep rules).
      if (!quiet && deps.queueRepo.humanAskFeedOnly(row.qitemId)) continue;
      activeLadders += 1;

      // Due-ness: the latest ladder marker (or the original nudge attempt) is older than
      // the retry interval. No markers + no recorded attempt = due now. Gates ACTIONS
      // only — detection (and the aggregate refresh) is not throttled by it.
      const lastActivity =
        view.lastMarkerTs ?? (row.lastNudgeAttempt ? Date.parse(row.lastNudgeAttempt) : null);
      const due =
        lastActivity === null || Number.isNaN(lastActivity) || now.getTime() - lastActivity >= intervalS * 1000;
      const suspended = due ? suspensionReason(deps.db, row.destinationSession, graceS, now, current()) : null;

      const recovery = disposition;
      const recoveryRow = recovery ? deps.queueRepo.getById(recovery.qitemId) : null;
      // The open prompt recovery owns continuation before the retry cap too.
      // Do not retry the blocked original, duplicate its aggregate, or exhaust
      // the original (which would retire that aggregate).
      if (recoveryRow?.tags?.includes(PROMPT_ALERT_TAG)
        && ["pending", "in-progress", "blocked"].includes(recoveryRow.state)) continue;

      // Retry rung — failed outcomes only, under the cap, inside the destination budget. A draft-held row's retries are
      // its idle report's (#48, #4041).
      if (mode === "failed" && view.attempts < cap && !createdHeld && !idleRetried) {
        if (!due) continue;
        // F2 — derived suspension, checked only when the ladder would otherwise act.
        if (suspended) {
          if (!view.suspendEpisodeOpen) {
            appendMarker(deps.queueRepo, row, `${LADDER_SUSPEND_PREFIX} ${suspended}`);
            actions.push({ qitemId: row.qitemId, action: "suspend" });
          }
          continue;
        }
        if (view.suspendEpisodeOpen) {
          appendMarker(deps.queueRepo, row, `${LADDER_RESUME_PREFIX} suspension over; ladder resumes`);
          actions.push({ qitemId: row.qitemId, action: "resume" });
        }
        if (budgetFor(row.destinationSession) >= cap) continue; // destination-bounded (F3)
        const outcome = await attemptWake(row.qitemId, row.destinationSession);
        if (outcome === "deferred:rig_delivery_drain") continue;
        windowBudget.set(row.destinationSession, budgetFor(row.destinationSession) + 1);
        appendMarker(
          deps.queueRepo,
          row,
          `${LADDER_ATTEMPT_PREFIX} ${view.attempts + 1}/${cap} outcome=${outcome}`,
          true,
        );
        actions.push({ qitemId: row.qitemId, action: "retry", target: row.destinationSession });
        continue;
      }

      if (recovery && !recoveryRow?.tags?.includes(WAKE_ESCALATION_TAG)) {
        appendExhausted(deps.queueRepo, row, `recovery disposition already held by ${recovery.qitemId} (${recovery.state})`);
        continue;
      }

      // Escalation phase (past the cap, or the F1 direct path). Grouped per destination
      // regardless of due-ness so the aggregate refresh rides every detection pass.
      // OpenRig's own paste standing in the destination's input with its Enter withheld is named, with its ids and what
      // the input last showed, as the stuck sweep's finding names it: for a row whose wake is that paste or is held behind it.
      const behindPaste = row.lastNudgeResult === DRAFT_HELD_WAKE_RESULT
        || (row.lastNudgeResult?.startsWith("indeterminate:") === true && row.lastNudgeResult.includes(WITHHELD_INPUT_NOTICE_START));
      const withheldPaste = behindPaste ? deps.queueRepo.withheldPasteFinding?.(row.destinationSession)?.text : undefined;
      const held =
        (createdHeld || idleRetried) && mode === "failed" && deps.queueRepo.wakeHeldForPersonDraft?.(row.qitemId)
          ? `held for a person's draft in ${row.destinationSession}'s input for ${minutesSince(row.tsCreated, now)} min (${view.attempts} retries): each try stopped before typing anything into it`
          : (createdHeld || idleRetried) && mode === "failed"
          ? `held by ${row.destinationSession}'s draft-aware guard for ${minutesSince(row.tsCreated, now)} min (${view.attempts} retries): each try stopped before typing anything (a draft, a prompt, a seat that wasn't ready, or input it couldn't read or reach)`
          : mode === "failed"
          ? `wake failed ${view.attempts} times over ${minutesSince(view.firstMarkerTs ?? row.tsCreated, now)} min`
          : mode === "held"
            ? `held by ${row.destinationSession}'s typing guard for ${minutesSince(row.tsCreated, now)} min: nothing was typed, and it isn't retried; read it with rig seat held-messages ${row.destinationSession}`
            : readWakeOutcome(row.lastNudgeResult)?.route === null
              ? `wake outcome unknown (unrecognised result "${row.lastNudgeResult!.slice(0, 80)}") with no pickup evidence over ${minutesSince(row.tsCreated, now)} min`
              : `unconfirmed delivery with no pickup evidence over ${minutesSince(row.tsCreated, now)} min`;
      const reason = withheldPaste ? `${held}; ${withheldPaste}` : held;
      if (hasConsumedEscalationHop(deps.db, row.qitemId)) {
        if (!due || suspended) continue;
        const consumedReason = `${reason}; escalates_to one-hop delivery already used; existing fallback retained`;
        // Keep this recovery visible without sharing the ordinary destination aggregate or forwarding another hop.
        const escalation = await ensureEscalationRow(deps, row.destinationSession, humanAlertCarrier(deps, row.destinationSession, row.sourceSession),
          [{ row, reason: consumedReason }], consumedReason, `consumed-hop:${row.qitemId}`, [ESCALATION_HOP_TAG]);
        if (!escalation) continue;
        const carrierDeferred = () => {
          const carrier = deps.queueRepo.getById(escalation.qitemId);
          return !!carrier && deliveryHeld(deps.queueRepo, carrier);
        };
        if (deliveryHeld(deps.queueRepo, row) || carrierDeferred()) continue;
        if (!view.orchRung) appendMarker(deps.queueRepo, row, `${LADDER_RUNG_PREFIX} orchestrator self-skip reason=${consumedReason}`);
        if (await operatorRung(deps, row, consumedReason, actions, view, true, carrierDeferred)) {
          appendExhausted(deps.queueRepo, row, "consumed escalation hop reached operator fallback");
          exhaustedThisTick += 1;
        }
        continue;
      }
      const dest = row.destinationSession;
      if (!escalating.has(dest)) escalating.set(dest, []);
      escalating.get(dest)!.push({ row, view, mode, reason, due, suspended, readAtYield: ladderYields });
    }

    mark("ladders");
    // F3 — per-destination aggregation: ONE escalation carrying the row list, refreshed
    // not duplicated (the S02 idempotency shape), and rung markers on every member baton.
    for (const [dest, gathered] of escalating) {
      const members = unchangedSinceRead(deps.db, gathered, ladderYields);
      if (members.length === 0) continue;
      if (members.some(m => deliveryHeld(deps.queueRepo, m.row))) continue;
      const orch = openEscalationOwner(deps, escalationDedupTag(dest)) ?? resolveOrch(dest);
      const route = !deps.resolveOrchestrator
        ? resolveEscalationOwner(deps.db, dest, target => deps.queueRepo.acceptsDestination(target)) : null;
      const routeReason = route && route.outcome !== "none" && route.outcome !== "parent" ? route.reason : "";
      for (const member of members) if (routeReason) member.reason += `; ${routeReason}`;

      // F3 — the aggregate refresh is detection-gated (the S02 idempotency shape): a
      // live escalation group refreshes its one open row every pass, no wake attached.
      await refreshEscalationRowIfExists(deps, dest, members);
      if (members.some(m => deliveryHeld(deps.queueRepo, m.row))) continue;
      // #4489: a member read before the loop's latest yield had its seat's suspension (a swap's grace) read then too: a
      // handover since then must hold its escalation, so read it once more for the destination.
      if (members.some((m) => m.readAtYield < ladderYields)) {
        const suspendedNow = suspensionReason(deps.db, dest, graceS, now, current());
        for (const m of members) if (m.readAtYield < ladderYields) m.suspended = m.due ? suspendedNow : null;
      }

      const actionable = members.filter((m) => m.due && !m.suspended);
      const needsOrchRung = actionable.filter((m) => !m.view.orchRung);
      const reason = needsOrchRung[0]?.reason ?? members[0]!.reason;

      if (needsOrchRung.length > 0) {
        if (orch === null || orch === dest) {
          // F4: rung 1 self-skips when it resolves to the destination itself (or nowhere)
          // — never escalate INTO the dead seat; fall through to the operator rung now.
          // The operator floor must be a VISIBLE OBJECT, not markers alone: ensure the
          // per-destination escalation row has an admissible carrier so the
          // escalations view and the health count
          // expose it — it stays open past the batons' exhaustion.
          const floorDest = humanAlertCarrier(deps, dest, needsOrchRung[0]!.row.sourceSession);
          const escalation = await ensureEscalationRow(deps, dest, floorDest, needsOrchRung, reason);
          if (!escalation) continue;
          const carrierDeferred = () => {
            const carrier = deps.queueRepo.getById(escalation.qitemId);
            return !!carrier && deliveryHeld(deps.queueRepo, carrier);
          };
          if (members.some(m => deliveryHeld(deps.queueRepo, m.row)) || carrierDeferred()) continue;
          for (const m of needsOrchRung) {
            const notice = stageHeldSenderNotice(deps, m, floorDest, now);
            appendMarker(
              deps.queueRepo,
              m.row,
              `${LADDER_RUNG_PREFIX} orchestrator self-skip (resolves to ${orch === null ? "no orchestrator" : "destination"}) reason=${m.reason}`,
            );
            await sendHeldSenderNotice(deps, m.row, notice);
            if (await operatorRung(deps, m.row, m.reason, actions, m.view, true, carrierDeferred)) {
              appendExhausted(deps.queueRepo, m.row, "operator rung resolved");
              exhaustedThisTick += 1;
            }
          }
        } else {
          const escRow = await ensureEscalationRow(deps, dest, orch, members, reason);
          // An already-open recovery retains its owner, including a claim made before topology changed.
          if (!escRow || members.some(m => deliveryHeld(deps.queueRepo, m.row))) continue;
          const recoveryOwner = deps.queueRepo.getById(escRow.qitemId)?.destinationSession ?? orch;
          const outcome = await attemptWake(escRow.qitemId, recoveryOwner);
          if (outcome === "deferred:rig_delivery_drain") continue;
          for (const m of needsOrchRung) {
            const notice = stageHeldSenderNotice(deps, m, recoveryOwner, now);
            appendMarker(
              deps.queueRepo,
              m.row,
              `${LADDER_RUNG_PREFIX} orchestrator -> ${recoveryOwner} outcome=${outcome} reason=${m.reason}`,
              true,
            );
            actions.push({ qitemId: m.row.qitemId, action: "escalate-orchestrator", target: recoveryOwner });
            await sendHeldSenderNotice(deps, m.row, notice);
            if (!outcome.startsWith("failed:")) {
              // Delivered (or durable-unconfirmed — the aggregate row itself is now the
              // orchestrator's durable obligation; S02 nets it if it sits unclaimed).
              appendExhausted(
                deps.queueRepo,
                m.row,
                `escalated to orchestrator (${outcome === "verified" ? "delivered" : outcome})`,
                true,
              );
              exhaustedThisTick += 1;
            }
          }
        }
        continue; // one rung per destination per tick — bounded advance (F4)
      }

      // Orchestrator rung recorded and failed → advance to the operator rung.
      for (const m of actionable) {
        // A self-skip whose readiness was deferred still owes its first operator rung.
        if (m.view.orchRung && (m.view.orchRungFailed || !m.view.opRung || m.view.opUnresolved !== null) && !m.view.opEngineDispatched) {
          if (await operatorRung(deps, m.row, m.reason, actions, m.view, true, () => {
            const carrier = openEscalationOwner(deps, escalationDedupTag(dest));
            return !!carrier && deps.queueRepo.deliveryDrains.holds(carrier);
          })) {
            appendExhausted(deps.queueRepo, m.row, "operator rung resolved");
            exhaustedThisTick += 1;
          }
        }
      }

      // AM-F3 resolution pass: a rung whose engine outcome was pending exhausts
      // once the row carries its resolution (posted receipt or termination) —
      // never before, never silently.
      for (const m of members) {
        if (m.view.opEngineDispatched && !m.view.exhausted && m.view.opOutcomeResolved) {
          appendExhausted(deps.queueRepo, m.row, "engine outcome resolved");
          exhaustedThisTick += 1;
        }
      }
    }

    mark("escalations");
    const escalationsOpen = (
      deps.db
        .prepare(
          `SELECT COUNT(*) AS n FROM queue_items
            WHERE state IN ('pending','in-progress','blocked') AND tags LIKE ?`,
        )
        .get(`%"${WAKE_ESCALATION_TAG}"%`) as { n: number }
    ).n;
    mark("finish");
    const outcome = actions.length > 0 ? "actions" : "clean";
    status?.record(outcome, { active: activeLadders, escalations: escalationsOpen, exhausted: exhaustedThisTick });
    return { outcome, actions };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`[wake-ladder] TICK FAILED (skipping loudly): ${message}`);
    status?.record("failed", { error: message });
    return { outcome: "failed", actions: [], error: message };
  }
}

/** An old idle observation cannot clear a newly observed transport refusal.
 * Keep uncertainty until the existing oracle supplies a newer clear state: needs-input
 * evidence observed after the refusal. A declared rung that never reported, or a newer
 * working/idle update on top of an older clear, is not that evidence. */
export function classifyPromptAfterRefusal(
  state: Pick<ArbitratedSeatState, "activity" | "needsInput" | "needsInputEvidence"> | null | undefined,
  refusedAt: string,
): "blocked" | "clear" | "unknown" {
  if (!state || state.activity === "unknown") return "unknown";
  // The seat's own report alone (Claude's `waiting`: a dialog, or a permission prompt) doesn't hold a wake as blocked: it can
  // outlive a closed settings panel, since closing one fires no hook. It isn't a clear either, so the caller reads the stored
  // hook next, which still holds a prompt that waits on a person, and says unknown when nothing shows one.
  if (state.needsInput.count > 0) return state.needsInputEvidence?.rung === "self-report" ? "unknown" : "blocked";
  const evidence = state.needsInputEvidence;
  if (!evidence) return "unknown";
  return Date.parse(evidence.observedAt) > Date.parse(refusedAt) ? "clear" : "unknown";
}

/** The production prompt-kind read: the seat's cached needs-input reason (selection or permission), and "unknown" otherwise. */
export function makePromptKindReader(deps: {
  db: Database.Database;
  getSeatState?: (nodeId: string) => Pick<ArbitratedSeatState, "needsInput"> | null | undefined;
}): (destination: string) => PromptKind {
  return destination => {
    const nodeId = resolveSessionNodeId(deps.db, destination);
    const state = nodeId ? deps.getSeatState?.(nodeId) : null;
    return state && state.needsInput.count > 0 ? promptKindFromReason(state.needsInput.reason) : "unknown";
  };
}

/** The oracle's pane check of a Codex seat's permission requests; null or absent when it tracks none. */
export type CodexPermissionStateRead =
  (nodeId: string, raisedAt: string | null | undefined, after?: string) => "blocked" | "clear" | "unknown" | null | undefined;

/** The production prompt read for a refused destination. For a Codex request the oracle tracks, its pane check answers;
 *  otherwise the activity oracle answers first; when it has no
 *  evidence, the ladder reads the same retained runtime hook the send gate refused on, so a held wake still
 *  escalates after the activity service is rebuilt, or when the oracle does not yet trust the hook source
 *  (Codex's). A generation-valid hook observed after the refusal that means work started, the turn ended,
 *  or a Codex permission prompt cleared answers "clear", as does the oracle; anything else stays "unknown". */
export function makePromptStateReader(deps: {
  db: Database.Database;
  getSeatState?: (nodeId: string) => Pick<ArbitratedSeatState, "activity" | "needsInput" | "needsInputEvidence"> | null | undefined;
  getLatestHook?: (sessionName: string, runtime: string | null) => AgentActivity | null | undefined;
  /** The oracle's pane check of a Codex seat's permission requests (`SeatActivityService.codexPermissionState`). */
  getCodexPermissionState?: CodexPermissionStateRead;
}): (destination: string, refusedAt: string) => "blocked" | "clear" | "unknown" {
  return (destination, refusedAt) => {
    const nodeId = resolveSessionNodeId(deps.db, destination);
    if (!nodeId) return "unknown";
    const node = deps.db.prepare("SELECT runtime FROM nodes WHERE id = ?").get(nodeId) as { runtime: string | null } | undefined;
    const runtime = node?.runtime ?? null;
    const hook = deps.getLatestHook?.(destination, runtime);
    // A Codex request hook alone shows no prompt: an auto-approved request draws none, and the next hook is usually the
    // turn's Stop. The oracle reads the pane for a request it tracks, and that answers first, so its grace holds on every
    // path; only when it tracks none (the service rebuilt) does the hook hold, as before.
    const permissionPending = latestHookPermissionPending(hook, runtime);
    const checked = permissionPending ? deps.getCodexPermissionState?.(nodeId, hook!.eventAt, refusedAt) : null;
    if (checked) return checked;
    const verdict = classifyPromptAfterRefusal(deps.getSeatState?.(nodeId), refusedAt);
    if (verdict !== "unknown") return verdict;
    if (latestHookWaitsOnPerson(hook, runtime) || permissionPending) return "blocked";
    if (
      (runtime === "codex" || runtime === "claude-code") && hook?.rawEvent === "PermissionPromptCleared" &&
      hook.evidenceSource === "runtime_hook" &&
      (hook.stale !== true || hook.reason === "stale_runtime_hook") &&
      Date.parse(hook.eventAt ?? "") > Date.parse(refusedAt)
    ) return "clear";
    return latestHookMovedOn(hook, refusedAt, runtime) ? "clear" : "unknown";
  };
}

export interface PermissionPromptObservation extends HookReviewObservation {
  evidenceRef: string;
  /** When the prompt the seat waits at started, so each prompt of one occupant is its own. Absent when that can't be told. */
  prompt?: string;
}

/** A permission hook can need an answer even when its seat holds no work. Like the refusal path,
 * read the latest retained hook, with its current-occupant verdict, until a newer hook moves on. */
export function makePermissionPromptReader(deps: {
  db: Database.Database;
  getLatestHook: (destination: string, runtime: string | null) => AgentActivity | null | undefined;
  /** When the occupant's current prompt started (AgentActivityStore.findPermissionPromptStart). */
  getPromptStart?: (destination: string, generation: string) => string | null | undefined;
  /** The oracle's pane check of a Codex seat's permission requests, read as the refusal path reads it. */
  getCodexPermissionState?: CodexPermissionStateRead;
  /** The oracle's arbitrated seat state, which answers a Codex request it doesn't track, as on the refusal path. */
  getSeatState?: (nodeId: string) => Pick<ArbitratedSeatState, "activity" | "needsInput" | "needsInputEvidence"> | null | undefined;
  log?: (line: string) => void;
}): (destination?: string) => PermissionPromptObservation[] {
  return (onlyDestination) => (deps.db.prepare(`SELECT n.id AS nodeId, s.session_name AS destination, n.runtime
    FROM sessions s JOIN nodes n ON n.id=s.node_id JOIN rigs r ON r.id=n.rig_id
    WHERE r.archived_at IS NULL AND s.status NOT IN ('stopped','exited','detached','superseded')
      AND (? IS NULL OR s.session_name = ?)
      AND s.id=(SELECT latest.id FROM sessions latest
      WHERE latest.node_id=n.id ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1)`)
    .all(onlyDestination ?? null, onlyDestination ?? null) as Array<{ nodeId: string; destination: string; runtime: string | null }>).map(({ nodeId, destination, runtime }) => {
      let hook: AgentActivity | null | undefined;
      try { hook = deps.getLatestHook(destination, runtime); }
      catch (error) { (deps.log ?? console.error)(`[wake-ladder] permission hook unreadable for ${JSON.stringify(destination)}: ${String(error)}`); }
      const current = hook?.evidenceSource === "runtime_hook" && hook.generationProvenance === "resolved"
        && (hook.stale !== true || hook.reason === "stale_runtime_hook");
      const retainedState = current ? latestHookState(hook, runtime) : "unknown";
      const permission = permissionPromptHook(hook, runtime) === "prompt";
      const permissionPending = current && latestHookPermissionPending(hook, runtime);
      const checked = permissionPending ? deps.getCodexPermissionState?.(nodeId, hook!.eventAt) : null;
      // A request the oracle doesn't track (it was rebuilt after the request): its own pane read, past the request's grace,
      // answers before the bare hook does. A pane it can't read leaves the hook's "blocked".
      const raisedMs = Date.parse(hook?.eventAt ?? "");
      const paneRead = permissionPending && !checked && Number.isFinite(raisedMs)
        ? classifyPromptAfterRefusal(deps.getSeatState?.(nodeId), new Date(raisedMs + PERMISSION_REQUEST_GRACE_MS).toISOString())
        : "unknown";
      const state = !current ? "unknown"
        : checked ? checked
        : paneRead !== "unknown" ? paneRead
        : retainedState === "needs_input" && permission || permissionPending ? "blocked"
        : hook?.rawEvent === "PermissionPromptCleared" || retainedState === "running" || retainedState === "idle" ? "clear" : "unknown";
      let prompt: string | null | undefined;
      if (state === "blocked" && hook?.generation) {
        try { prompt = deps.getPromptStart?.(destination, hook.generation); }
        catch (error) { (deps.log ?? console.error)(`[wake-ladder] permission prompt start unreadable for ${JSON.stringify(destination)}: ${String(error)}`); }
      }
      return { destination, state, episode: hook?.generation ?? "unknown", ...(prompt ? { prompt } : {}), observedAt: hook?.eventAt ?? "",
        evidenceRef: `rig telemetry events --start retained --node ${nodeId} --limit 128 --json` };
    });
}

/** Marks the row that asks a person to resolve a seat stuck at a permission or approval prompt. */
export const PROMPT_ALERT_TAG = "wake-prompt-refusal";
const PROMPT_EPISODE_TAG = "prompt-episode:";

function promptAlertDestination(tags: unknown): string | undefined {
  if (!Array.isArray(tags)) return undefined;
  const tag = tags.find(t => typeof t === "string"
    && (t.startsWith("prompt-destination:") || t.startsWith("consumed-prompt-destination:")));
  return tag?.slice(tag.startsWith("consumed-") ? "consumed-prompt-destination:".length : "prompt-destination:".length);
}

/** A prompt alert's record of its seat's rig, written when the alert is raised: an adopted session name doesn't say its
 *  rig, and a rig's sessions go with it when it's deleted. */
export const PROMPT_RIG_TAG = "prompt-rig:";
/** The name of that rig, recorded with it: after a deletion, an adopted session name is the only way left to tell whether a
 *  rig of the same name came back. */
export const PROMPT_RIG_NAME_TAG = "prompt-rig-name:";

/** The prompt-rig tags for a seat on this host (its rig's id and name): the rig of its latest session of that name, else of the
 *  seat the address resolves to now (routed work names a seat by its member@rig address, whose adopted session may be named
 *  otherwise, such as `my-terminal`). None when neither resolves: unknown, never guessed. */
export function promptRigTags(db: Database.Database, dest: string): string[] {
  let rig = db.prepare(`SELECT n.rig_id AS rigId, r.name AS rigName FROM sessions s JOIN nodes n ON n.id = s.node_id
    JOIN rigs r ON r.id = n.rig_id WHERE s.session_name = ? ORDER BY s.id DESC LIMIT 1`).get(dest) as { rigId: string; rigName: string } | undefined;
  if (!rig) {
    const seat = resolveCurrentSessionAddress(db, dest);
    if (seat) rig = db.prepare(`SELECT n.rig_id AS rigId, r.name AS rigName FROM nodes n JOIN rigs r ON r.id = n.rig_id
      WHERE n.id = ?`).get(seat.nodeId) as { rigId: string; rigName: string } | undefined;
  }
  return rig?.rigId ? [`${PROMPT_RIG_TAG}${rig.rigId}`, ...(rig.rigName ? [`${PROMPT_RIG_NAME_TAG}${rig.rigName}`] : [])] : [];
}

/** Why a prompt alert's seat is gone for good, or null while its prompt may still read clear. Gone: no session of that
 *  name, and no session of the seat that member@rig address names (an adopted session named otherwise), is running or in a
 *  rig that isn't archived; no rig of the seat's rig name is live (one re-created, restored or left by a rolled-back removal
 *  keeps the alert; the name is the address's, else the one the alert recorded, PROMPT_RIG_NAME_TAG); and there's a positive
 *  record of the seat's rig going: the rig the alert recorded when raised (PROMPT_RIG_TAG) is deleted or archived, or, for an
 *  alert raised before that record, a rig of the address's name is there, archived. A rig this daemon has no record of is
 *  unknown, not deleted. The ladder reads this at the moment it decides, never from an earlier snapshot. */
export function promptSeatRemoval(db: Database.Database, dest: string, tags: readonly string[]): "rig deleted" | "rig archived" | null {
  if (db.prepare(`SELECT 1 FROM sessions s JOIN nodes n ON n.id = s.node_id JOIN rigs r ON r.id = n.rig_id
    WHERE s.session_name = ? AND (r.archived_at IS NULL OR s.status = 'running') LIMIT 1`).get(dest)) return null;
  const at = dest.lastIndexOf("@");
  // The same seat by its member@rig address: a forced archive leaves an adopted session running, and it can still clear its prompt.
  if (at > 0 && db.prepare(`SELECT 1 FROM nodes n JOIN rigs r ON r.id = n.rig_id JOIN sessions s ON s.node_id = n.id
    WHERE replace(n.logical_id, '.', '-') || '@' || r.name = ? AND (r.archived_at IS NULL OR s.status = 'running') LIMIT 1`).get(dest)) return null;
  const rigName = at > 0 ? dest.slice(at + 1) : tags.find(t => t.startsWith(PROMPT_RIG_NAME_TAG))?.slice(PROMPT_RIG_NAME_TAG.length);
  const named = rigName ? db.prepare("SELECT archived_at FROM rigs WHERE name = ?").all(rigName) as Array<{ archived_at: string | null }> : [];
  if (named.some(rig => !rig.archived_at)) return null;
  const rigId = tags.find(t => t.startsWith(PROMPT_RIG_TAG))?.slice(PROMPT_RIG_TAG.length);
  if (rigId) {
    const rig = db.prepare("SELECT archived_at FROM rigs WHERE id = ?").get(rigId) as { archived_at: string | null } | undefined;
    return !rig ? "rig deleted" : rig.archived_at ? "rig archived" : null;
  }
  return named.length ? "rig archived" : null;
}
const LEGACY_PROMPT_RETIRED_NOTE = "prompt escalation retired: prompt cleared or original episode ended; not a delivery receipt";
const PROMPT_RETIRED_NOTE = "prompt escalation retired: the seat's prompt read clear; not a delivery receipt";
/** The ladder's positive-clear boundary, independent of whether the alert's owner still holds its custody.
 * A transition, not the resolution: a fallback route may already hold that field's text. */
const PROMPT_CLEARED_NOTE = "prompt escalation: the seat's prompt read clear";
const PROMPT_NEW_NOTE = "prompt escalation: a new permission prompt joined this alert";

/** The permission prompts a prompt alert carries, read from its permission-hook episode tags: each one's seat occupant
 *  (hook generation) and, when it was read, when the prompt started. None for any other row. */
function permissionPromptsOf(tags: readonly unknown[] | null | undefined): Array<{ occupant: string; start?: string }> {
  if (!Array.isArray(tags) || !tags.includes(PROMPT_ALERT_TAG)) return [];
  const dest = promptAlertDestination(tags);
  if (!dest) return [];
  const prefix = `${PROMPT_EPISODE_TAG}${dest}|permission-hook:`;
  const prompts: Array<{ occupant: string; start?: string }> = [];
  for (const tag of tags) {
    if (typeof tag !== "string" || !tag.startsWith(prefix)) continue;
    // `<occupant>[|prompt:<start>]|after:<alert id or start>`: the occupant is what's left once the end is cut off.
    let rest = tag.slice(prefix.length);
    const after = rest.lastIndexOf("|after:");
    if (after >= 0) rest = rest.slice(0, after);
    const prompt = rest.lastIndexOf("|prompt:");
    const start = prompt >= 0 ? rest.slice(prompt + "|prompt:".length) : undefined;
    if (prompt >= 0) rest = rest.slice(0, prompt);
    if (rest) prompts.push({ occupant: rest, ...(start ? { start } : {}) });
  }
  return prompts;
}

/** The seat occupants (hook generations) whose permission prompts a prompt alert carries, read from its permission-hook
 *  episode tags; none for any other row. A person's permission-alert delay (#5234) applies only to an alert with some. */
export function permissionPromptOccupants(tags: readonly unknown[] | null | undefined): string[] {
  return [...new Set(permissionPromptsOf(tags).map(p => p.occupant))];
}

/** Where a person's delay before a permission-prompt alert posts (#5234) stands, from what this ladder recorded on the
 *  alert after the delay began, and the seat as it reads now:
 *  - "answered": the ladder read the seat's prompt clear (its clear marker or its retirement), no new prompt joined the
 *    alert after that (by a new-prompt note, or by a prompt start the alert records from after the clear), the alert is
 *    closed, and every prompt it carries is one of the occupants the delay began for.
 *  - "confirming": the delay has ended, the seat reads clear now for one of those occupants, and the ladder's next pass
 *    can still record it: the alert is open and no owner holds it (the ladder retires it), or it's closed and carries no
 *    clear marker yet (an agent answered the prompt and closed the alert first; the ladder marks a closed alert once, so
 *    one that has a marker gets no other). The deferral waits for that record, for at most `confirmMs` past the end.
 *  - "owed": anything else, including a different occupant, a prompt still waiting, and a row or seat that can't be read.
 *    Once the delay ends, the post goes out.
 *  Claims, wakes and other notes on the alert change none of this, and nothing here moves the delay's end. */
export function permissionAlertDelayState(
  queueRepo: Pick<QueueRepository, "getById" | "transitionLog" | "readPermissionPrompts">,
  check: { qitemId: string; jobId: string; occupants: readonly string[]; overdueMs: number },
  confirmMs: number,
): "answered" | "confirming" | "owed" {
  try {
    const row = queueRepo.getById(check.qitemId);
    if (!row) return "owed";
    const transitions = queueRepo.transitionLog.listForQitem(check.qitemId);
    const armed = transitions.findIndex(t => (t.transitionNote ?? "").startsWith(`delivery-deferral-armed job_id=${check.jobId} `));
    if (armed < 0) return "owed";
    const prompts = permissionPromptsOf(row.tags);
    // A prompt of another occupant joined the alert: a clear the ladder read for it says nothing of this delay's prompts.
    if (prompts.some(prompt => !check.occupants.includes(prompt.occupant))) return "owed";
    let cleared = false;
    let clearedAt = Number.NaN;
    for (const t of transitions.slice(armed + 1)) {
      const note = t.transitionNote ?? "";
      if ((t.actorSession === LADDER_ACTOR && note === PROMPT_CLEARED_NOTE)
        || (t.actorSession === row.sourceSession && note === PROMPT_RETIRED_NOTE)) { cleared = true; clearedAt = Date.parse(t.ts); }
      else if (t.actorSession === LADDER_ACTOR && note.startsWith(PROMPT_NEW_NOTE)) cleared = false;
    }
    // A prompt that started after that clear isn't the one the ladder read clear. An owner-held alert first keyed by its
    // occupant alone takes its first readable prompt start with no new-prompt note (runWakeLadderTick), so the start the
    // alert records is the only sign of a later prompt there. A start that can't be read as a time isn't shown covered.
    if (cleared && prompts.some(prompt => prompt.start !== undefined && !(Date.parse(prompt.start) <= clearedAt))) cleared = false;
    const closed = !["pending", "in-progress", "blocked"].includes(row.state);
    if (cleared && closed) return "answered";
    if (check.overdueMs < 0 || check.overdueMs >= confirmMs || row.state === "blocked"
      || (closed && transitions.some(t => t.actorSession === LADDER_ACTOR && t.transitionNote === PROMPT_CLEARED_NOTE))) return "owed";
    const dest = promptAlertDestination(row.tags);
    if (!dest) return "owed";
    const current = queueRepo.readPermissionPrompts(dest).find(o => o.destination === dest);
    return current?.state === "clear" && check.occupants.includes(current.episode) ? "confirming" : "owed";
  } catch {
    return "owed";
  }
}
/** Rows whose tag text could hold the prompt alert tag: valid JSON stores a string verbatim or with backslash
 * escapes, so this superset (LIKE also ignores case) loses no row the exact json_each test below accepts. It only
 * spares JSON parsing of the rows that cannot match. The alert tag holds no LIKE wildcard. */
/** Byte-identical to idx_queue_items_prompt_alert's WHERE (migration 223), so the tick's alert reads use that partial
 *  index instead of walking every queue row. */
export const PROMPT_ALERT_ROWS = `(tags LIKE '%"${PROMPT_ALERT_TAG}"%' OR tags LIKE '%\\%')`;

/** Every tag of every closed choice-prompt alert with the time it closed, read once per tick (`closedEpisode`). */
export const CLOSED_PROMPT_ALERT_TAGS_SQL = `WITH alerts AS MATERIALIZED (
        SELECT qitem_id, tags, state, source_session, handed_off_from FROM queue_items WHERE ${PROMPT_ALERT_ROWS}
          AND json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)),
      closed AS MATERIALIZED (
        SELECT tags, (SELECT MIN(f.ts) FROM queue_transitions f WHERE f.qitem_id = q.qitem_id AND f.state = q.state) AS closed_at
          FROM alerts q WHERE state NOT IN ('pending','in-progress','blocked')
          AND (state != 'handed-off' OR NOT EXISTS (
            SELECT 1 FROM alerts successor WHERE successor.handed_off_from = q.qitem_id))
          -- A tagged local successor carries custody; replaced tags or no local successor leave a final disposition.
          -- Older automatic retirements without a clear
          -- marker likewise cannot silence a prompt that is still positively blocked. Manual closes stay final.
          AND NOT EXISTS (SELECT 1 FROM queue_transitions t WHERE t.qitem_id = q.qitem_id
            AND t.actor_session = q.source_session AND t.transition_note = ?
            AND NOT EXISTS (SELECT 1 FROM queue_transitions c WHERE c.qitem_id = q.qitem_id
              AND c.actor_session = ? AND c.transition_note = ?)))
      SELECT j.value, closed.closed_at FROM closed, json_each(closed.tags) j`;

/** Each choice-prompt alert's permission-hook episode tags, newest first, read when a permission prompt reads clear. */
export const PERMISSION_PROMPT_ALERT_TAGS_SQL = `SELECT q.qitem_id, j.value FROM (
            SELECT qitem_id, tags, ts_created FROM queue_items WHERE ${PROMPT_ALERT_ROWS}
              AND json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)) q, json_each(q.tags) j
          WHERE j.type = 'text' AND substr(j.value, 1, ?) = ? AND instr(j.value, '|permission-hook:') > 0
          ORDER BY q.ts_created DESC, q.qitem_id DESC`;

/** The rows a prompt refusal can still concern: open rows, and the rows an open prompt alert recovers (its exact
 * `recovery-for:<id>` tags), each kept when one of its own transitions carries a refusal note. Read from the open rows
 * (the state index) and then each candidate's own transitions (the qitem index), not by matching the note across the
 * whole transition log, which only grows. Ordered by each row's first refusal: the order the whole-log read returned
 * under its observed plan (it had no ORDER BY), now explicit. A recovered id is cut after the 13-byte ASCII prefix as
 * bytes, because text substr stops at a NUL, which a caller-supplied id can hold; the join then compares it exactly. */
export const PROMPT_REFUSAL_CANDIDATES_SQL = `WITH scored AS MATERIALIZED (
    SELECT q.qitem_id, q.destination_session,
      (SELECT min(t.transition_id) FROM queue_transitions t
        WHERE t.qitem_id = q.qitem_id AND t.transition_note LIKE @refused) AS first_refusal
    FROM (
      SELECT qitem_id FROM queue_items WHERE state IN ('pending','in-progress','blocked')
      UNION
      SELECT CAST(substr(CAST(j.value AS BLOB), 14) AS TEXT) FROM queue_items a,
        json_each(CASE WHEN json_valid(a.tags) THEN a.tags ELSE '[]' END) j
      WHERE a.state IN ('pending','in-progress','blocked') AND json_valid(a.tags)
        AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(a.tags) THEN a.tags ELSE '[]' END) WHERE value = @alertTag)
        AND j.type = 'text' AND substr(j.value, 1, 13) = 'recovery-for:'
    ) c JOIN queue_items q ON q.qitem_id = c.qitem_id)
  SELECT qitem_id, destination_session FROM scored WHERE first_refusal IS NOT NULL ORDER BY first_refusal`;

/** A tick that has run this long since it last yielded lets other work run before its next phase. */
export const WAKE_LADDER_YIELD_AFTER_MS = 50;

/** #4489: the escalation members whose rows are as the candidate loop read them. A member read before the loop's latest
 *  yield is kept only while its row's state, claim, wake result, destination and update time are unchanged; any change
 *  leaves it to the next tick, which reads it afresh. One read for all of a destination's members. */
function unchangedSinceRead<M extends { row: QueueItem; readAtYield: number }>(db: Database.Database, members: M[], yields: number): M[] {
  const earlier = members.filter((m) => m.readAtYield < yields);
  if (earlier.length === 0) return members;
  const live = new Map((db.prepare(`SELECT qitem_id, state, claimed_at, last_nudge_result, last_nudge_attempt, destination_session, ts_updated
      FROM queue_items WHERE qitem_id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(earlier.map((m) => m.row.qitemId))) as Array<{ qitem_id: string; state: string; claimed_at: string | null;
      last_nudge_result: string | null; last_nudge_attempt: string | null; destination_session: string; ts_updated: string }>)
    .map((r) => [r.qitem_id, r]));
  return members.filter((m) => {
    if (m.readAtYield >= yields) return true;
    const r = live.get(m.row.qitemId);
    return !!r && r.state === m.row.state && (r.claimed_at ?? null) === (m.row.claimedAt ?? null)
      && (r.last_nudge_result ?? null) === (m.row.lastNudgeResult ?? null) && (r.last_nudge_attempt ?? null) === (m.row.lastNudgeAttempt ?? null)
      && r.destination_session === m.row.destinationSession && r.ts_updated === m.row.tsUpdated;
  });
}

/** Names a tick's phases in the slow-operation log. Each mark records the time since the previous one (or since the
 *  clock started) as `queue.wake_ladder.tick.<phase>`, only when it reaches the recorder's slow threshold, as a sync site
 *  does. A phase can include awaited work, so a span is the phase's elapsed time, not proof the loop was held for all of
 *  it; lined up with the event-loop gaps, it says which part of the tick was running during a freeze. */
export function tickPhaseClock(now: () => number = () => performance.now()): (phase?: string) => void {
  let last = now();
  // Without a phase, the clock restarts unrecorded: the time the tick spent yielded to other work isn't a phase's.
  return (phase) => {
    const at = now();
    if (phase !== undefined) recordSlowSyncSite(`queue.wake_ladder.tick.${phase}`, at - last, "ok");
    last = at;
  };
}

/** Named in the slow-operation log, so a stall during it is attributed to this read: one begin and one end record per tick. */
export function readPromptRefusalCandidates(db: Database.Database): Array<{ qitem_id: string; destination_session: string }> {
  return runSyncSite("queue.wake_ladder.prompt_candidates", () => db.prepare(PROMPT_REFUSAL_CANDIDATES_SQL)
    .all({ refused: `${REFUSED_PREFIX}%`, alertTag: PROMPT_ALERT_TAG }) as Array<{ qitem_id: string; destination_session: string }>);
}

/** Active watchdog jobs whose latest attempt was refused at a target's prompt. A run of refusals starts
 * after the job's latest other entry at that target (looked up past the 50-entry read when the read is all refusals) or
 * after this seat's latest prompt-cleared alert retirement, whichever is later; the key names that boundary, so it stays
 * the same until a reminder lands or the prompt clears. Jobs are found through the refused outcome's index. The
 * parked-owner job's refusals already arrive as notes on the rows it wakes. */
function refusedWatchdogJobs(db: Database.Database, clearedAlert: (dest: string) => { qitemId: string; at: string } | null,
  readAt: (dest: string, refusedAt: string) => "blocked" | "clear" | "unknown"):
  Array<{ jobId: string; dest: string; registeredBy: string; key: string; refusedAt: string; choice: boolean; choiceSince?: string }> {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watchdog_history'").get()) return [];
  const jobs = db.prepare(`SELECT job_id, registered_by_session FROM watchdog_jobs WHERE state = 'active' AND policy != ?
    AND job_id IN (SELECT job_id FROM watchdog_history WHERE outcome = 'refused')`).all(PARKED_OWNER_POLICY_NAME) as Array<{ job_id: string; registered_by_session: string }>;
  const recent = db.prepare(`SELECT history_id, outcome, delivery_target_session AS dest, evaluated_at, evaluation_notes FROM watchdog_history
    WHERE job_id = ? ORDER BY evaluated_at DESC, history_id DESC LIMIT 50`);
  const before = db.prepare(`SELECT history_id, evaluated_at FROM watchdog_history WHERE job_id = ?
    AND NOT (outcome = 'refused' AND delivery_target_session IS ?) ORDER BY evaluated_at DESC, history_id DESC LIMIT 1`);
  // Read the choice run oldest first, beyond the 50-entry window, so a clear observed before any alert existed
  // can discard the old refusals without discarding a returned prompt's first uncleared refusal too.
  const choiceRun = db.prepare(`WITH boundary AS (SELECT evaluated_at, history_id FROM watchdog_history WHERE job_id = ?
      AND NOT (outcome = 'refused' AND delivery_target_session IS ? AND COALESCE(evaluation_notes, '') LIKE '%(selection_prompt)%')
      ORDER BY evaluated_at DESC, history_id DESC LIMIT 1)
    SELECT evaluated_at AS at FROM watchdog_history WHERE job_id = ?
      AND (evaluated_at, history_id) > (COALESCE((SELECT evaluated_at FROM boundary), ''), COALESCE((SELECT history_id FROM boundary), ''))
      AND evaluated_at > ? ORDER BY evaluated_at, history_id`);
  type Entry = { history_id: string; outcome: string; dest: string | null; evaluated_at: string; evaluation_notes?: string | null };
  return jobs.flatMap(({ job_id, registered_by_session }) => {
    const entries = recent.all(job_id) as Entry[];
    const dest = entries[0]?.dest;
    if (!dest) return [];
    const end = entries.findIndex(e => e.outcome !== "refused" || e.dest !== dest);
    const run = end === -1 ? entries : entries.slice(0, end);
    const anchor = end !== -1 ? entries[end]! : entries.length === 50 ? before.get(job_id, dest) as Pick<Entry, "history_id" | "evaluated_at"> | undefined : undefined;
    const retired = run.length ? clearedAlert(dest) : null;
    const cleared = retired && (!anchor || retired.at > anchor.evaluated_at) ? retired : null;
    if (!run.some(e => !cleared || e.evaluated_at > cleared.at)) return [];
    const after = cleared ? `alert:${cleared.qitemId}` : anchor?.history_id ?? "start";
    const choice = (entries[0]!.evaluation_notes ?? "").includes("(selection_prompt)");
    let choiceSince: string | undefined;
    if (choice && readAt(dest, entries[0]!.evaluated_at) !== "clear") {
      for (const { at } of choiceRun.iterate(job_id, dest, job_id, cleared?.at ?? '') as IterableIterator<{ at: string }>) {
        if (readAt(dest, at) !== "clear") { choiceSince = at; break; }
      }
    }
    return [{ jobId: job_id, dest, registeredBy: registered_by_session, key: `${dest}|watchdog:${job_id}|after:${after}`, refusedAt: entries[0]!.evaluated_at,
      choice, choiceSince }];
  });
}

/** Marks a prompt alert whose every refusal was at a choice prompt, such as a usage-limit dialog. */
const PROMPT_CHOICE_TAG = "prompt-kind:choice";
/** Why a choice-prompt alert stopped when queue.wake_human_rung kept it a visible row for an agent operator seat. */
const PROMPT_FLOOR_EXHAUSTED = "explicit-only floor: a visible row, not posted to a person";

/** Another open choice-prompt alert on this machine whose operator rung already went to the delivery engine. */
function postedPromptAlert(db: Database.Database, except: string): string | null {
  const row = db.prepare(`SELECT qitem_id FROM queue_items WHERE qitem_id != ? AND state IN ('pending','in-progress','blocked')
      AND ${PROMPT_ALERT_ROWS} AND json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)
      AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)
      AND EXISTS (SELECT 1 FROM queue_transitions t WHERE t.qitem_id = queue_items.qitem_id AND t.transition_note LIKE ?)
    ORDER BY ts_created LIMIT 1`).get(except, PROMPT_ALERT_TAG, PROMPT_CHOICE_TAG, `${LADDER_RUNG_PREFIX} operator dispatched-to-engine%`) as { qitem_id: string } | undefined;
  return row?.qitem_id ?? null;
}

/** Keep both ordinary and consumed-recovery choice alerts behind the same durable gate. */
function waitsOnPostedPromptAlert(deps: WakeLadderDeps, row: QueueItem, choiceOnly: boolean): boolean {
  const posted = choiceOnly && deps.deliveryEngine ? postedPromptAlert(deps.db, row.qitemId) : null;
  if (!posted) return false;
  const waiting = `${LADDER_RUNG_PREFIX} operator waiting on ${posted}`;
  if (!deps.queueRepo.listTransitions(row.qitemId).some(t => t.transitionNote?.startsWith(waiting))) {
    appendMarker(deps.queueRepo, row, `${waiting} reason=one person alert at a time for seats blocked at a prompt`);
  }
  return true;
}

/** Carrier selection skips positively identified people; missing registry data does not turn an agent into a person. */
function knownPerson(deps: WakeLadderDeps, destination: string): boolean {
  if (parseSessionName(destination).kind === "external") return true;
  try {
    const registry = (deps.loadHumanRegistry ?? (() => loadHumanRegistry()))();
    return registry.ok && resolveRegisteredHumanAddress(destination, registry.entities) !== null;
  } catch { return false; }
}

function gatewayOwnsEscalation(deps: WakeLadderDeps, row: QueueItem): boolean {
  return readLadder(deps.db, row.qitemId, 0).opEngineDispatched
    || Boolean(deps.deliveryEngine?.hasAcceptedEscalation?.(row));
}

// The operator engine owns actual human delivery. Its non-nudged queue carrier
// must still be locally admissible; cross-host source provenance is not a local destination.
function humanAlertCarrier(deps: WakeLadderDeps, dest: string, source?: string, avoidSubject = false): string {
  const candidates = [resolveOperatorSeat(), resolveDefaultReceiver(deps.db).session, source];
  return candidates.find((candidate): candidate is string => Boolean(candidate && (!avoidSubject || candidate !== dest)
    && !knownPerson(deps, candidate) && deps.queueRepo.acceptsDestination(candidate))) ?? (avoidSubject ? "human@kernel" : dest);
}

/** A delivery-recovery finding about our own notice stays readable without spawning another notice.
 * Ordinary human asks still use the existing recovery route; the original obligations are untouched. */
function recoversEscalationNotice(deps: WakeLadderDeps, row: QueueItem): boolean {
  const prefix = "stuck-sweep:undelivered-human-notice:";
  return row.tags?.some(tag => tag.startsWith(prefix)
    && deps.queueRepo.getById(tag.slice(prefix.length))?.tags?.includes(WAKE_ESCALATION_TAG)) ?? false;
}

/** Positive refusals enter the existing rungs without ever retrying the blocked
 * seat. One aggregate carries the episode's obligations and notification key;
 * original work remains owned by its current recipient. */
async function advancePromptRefusals(
  deps: WakeLadderDeps,
  now: Date,
  intervalS: number,
  graceS: number,
  resolveOrch: (destination: string) => string | null,
  attemptWake: (qitemId: string, target: string, occurrence?: string) => Promise<string>,
  actions: WakeLadderAction[],
  current: () => Date = () => now,
): Promise<void> {
  const groups = new Map<string, { keys: string[]; rowKeys: Map<string, Set<string>>; jobKeys: Set<string>; rows: Map<string, QueueItem>; jobs: Map<string, string>; refusedAt: string; choiceSince?: string; choice?: boolean; other?: boolean; latestChoice?: boolean; hookReview?: string; permissionHook?: string;
    /** Routed work stuck at this seat's prompt (return-route.ts), by id, and its episode keys. */
    waiters?: Map<string, QueueItem>; waiterKeys?: Set<string> }>();
  const readAt = (dest: string, refusedAt: string): "blocked" | "clear" | "unknown" => {
    try { return deps.readPromptState?.(dest, refusedAt) ?? "unknown"; } catch { return "unknown"; }
  };
  const unreadableDestinations = new Set<string>();
  const loggedRows = new Set<string>();
  const readCandidate = (id: string, destination: string): QueueItem | null => {
    try { return deps.queueRepo.getById(id); } catch {
      unreadableDestinations.add(destination);
      if (!loggedRows.has(id)) {
        loggedRows.add(id);
        (deps.log ?? console.error)(`[wake-ladder] unreadable prompt row ${JSON.stringify(id)}; retaining its destination for this tick`);
      }
      return null;
    }
  };
  const candidates = readPromptRefusalCandidates(deps.db);
  // Every tag value of every final prompt disposition, read once per tick when the first episode needs it,
  // rather than one scan of all terminal rows per open episode. The row predicates are the per-episode lookup's;
  // membership is the same exact json_each value equality; and nothing below writes before the last episode is
  // checked, so every episode sees the snapshot its own lookup would have read.
  let closedAlertTags: Set<unknown> | undefined;
  /** For each tag on a closed alert, when the latest such alert closed (its first transition into its final state). */
  let closedAlertAt: Map<string, string> | undefined;
  const closedEpisode = (episodeTag: string, promptStart?: string): boolean => {
    if (!closedAlertTags) {
      const closedRows = deps.db.prepare(CLOSED_PROMPT_ALERT_TAGS_SQL)
        .all(PROMPT_ALERT_TAG, LEGACY_PROMPT_RETIRED_NOTE, LADDER_ACTOR, PROMPT_CLEARED_NOTE) as Array<{ value: unknown; closed_at: string | null }>;
      closedAlertTags = new Set(closedRows.map(row => row.value));
      closedAlertAt = new Map();
      for (const row of closedRows) {
        if (typeof row.value !== "string" || !row.closed_at) continue;
        const known = closedAlertAt.get(row.value);
        if (!known || Date.parse(row.closed_at) > Date.parse(known)) closedAlertAt.set(row.value, row.closed_at);
      }
    }
    if (closedAlertTags.has(episodeTag)) return true;
    // A prompt whose start became readable only later was keyed by its generation alone before. An alert closed under that
    // key while the prompt had already started disposed of it too; a prompt that started after that close is new.
    if (!promptStart) return false;
    const fallbackClosedAt = closedAlertAt!.get(episodeTag.replace(`|prompt:${promptStart}|`, "|"));
    return fallbackClosedAt !== undefined && Date.parse(promptStart) <= Date.parse(fallbackClosedAt);
  };
  for (const { qitem_id, destination_session } of candidates) {
    const primary = readCandidate(qitem_id, destination_session);
    if (!primary || deliveryHeld(deps.queueRepo, primary) || recoversEscalationNotice(deps, primary)) continue;
    // The shared no-route change is prospective, never a revival of old ladders.
    if (readLadder(deps.db, qitem_id).exhausted) continue;
    for (const episode of openPromptRefusals(deps.queueRepo.listTransitions(qitem_id))) {
      if (!episode.key.startsWith(`${primary.destinationSession}|`)) continue;
      // Ordinary work shares an episode; consumed recoveries retain independent dispositions.
      const rows = episode.ids.map(id => readCandidate(id, primary.destinationSession)).filter((row): row is QueueItem =>
        Boolean(row && !recoversEscalationNotice(deps, row) && row.destinationSession === primary.destinationSession && ["pending", "in-progress", "blocked"].includes(row.state)
          && !closedEpisode(`${PROMPT_EPISODE_TAG}${episode.key}${hasConsumedEscalationHop(deps.db, row.qitemId) ? `|consumed:${row.qitemId}` : ""}`)));
      if (!rows.length) continue;
      let group = groups.get(primary.destinationSession);
      if (!group) { group = { keys: [], rowKeys: new Map(), jobKeys: new Set(), rows: new Map(), jobs: new Map(), refusedAt: episode.refusedAt }; groups.set(primary.destinationSession, group); }
      if (Date.parse(episode.refusedAt) > Date.parse(group.refusedAt)) group.refusedAt = episode.refusedAt;
      // The transport refused at a choice prompt, such as a usage-limit dialog, that no permission hook announces.
      const choice = episode.note.includes("(selection_prompt)");
      if (episode.refusedAt === group.refusedAt) group.latestChoice = choice;
      if (!choice) group.other = true;
      else {
        group.choice = true;
        // Only a choice prompt that nothing newer has cleared keeps its age; a cleared one lends none to a later refusal.
        if (readAt(primary.destinationSession, episode.refusedAt) !== "clear"
          && (!group.choiceSince || Date.parse(episode.refusedAt) < Date.parse(group.choiceSince))) group.choiceSince = episode.refusedAt;
      }
      for (const row of rows) {
        const key = `${PROMPT_EPISODE_TAG}${episode.key}${hasConsumedEscalationHop(deps.db, row.qitemId) ? `|consumed:${row.qitemId}` : ""}`;
        if (!group.keys.includes(key)) group.keys.push(key);
        if (!group.rowKeys.has(row.qitemId)) group.rowKeys.set(row.qitemId, new Set());
        group.rowKeys.get(row.qitemId)!.add(key);
        group.rows.set(row.qitemId, row);
      }
    }
  }

  // A watchdog reminder refused at a prompt joins its seat's episode; the row carries the job ids. The
  // seat's latest positive-clear marker bounds the run, even while its owner holds the alert; an ended episode doesn't.
  const clearedAlerts = new Map<string, { qitemId: string; at: string } | null>();
  const clearedAlert = (dest: string) => {
    if (!clearedAlerts.has(dest)) clearedAlerts.set(dest, (deps.db.prepare(`SELECT q.qitem_id AS qitemId, MAX(t.ts) AS at
        FROM queue_items q JOIN queue_transitions t ON t.qitem_id = q.qitem_id
       WHERE ${PROMPT_ALERT_ROWS} AND json_valid(q.tags)
         AND EXISTS (SELECT 1 FROM json_each(q.tags) WHERE value = ?)
         AND t.actor_session = ? AND t.transition_note = ?
       GROUP BY q.qitem_id ORDER BY at DESC LIMIT 1`).get(`prompt-destination:${dest}`, LADDER_ACTOR, PROMPT_CLEARED_NOTE) as { qitemId: string; at: string } | undefined) ?? null);
    return clearedAlerts.get(dest)!;
  };
  for (const job of refusedWatchdogJobs(deps.db, clearedAlert, readAt)) {
    if (deps.queueRepo.deliveryDrains.holds(job.dest, job.jobId)) continue;
    const tag = `${PROMPT_EPISODE_TAG}${job.key}`;
    if (closedEpisode(tag)) continue;
    let group = groups.get(job.dest);
    if (!group) { group = { keys: [], rowKeys: new Map(), jobKeys: new Set(), rows: new Map(), jobs: new Map(), refusedAt: job.refusedAt }; groups.set(job.dest, group); }
    if (Date.parse(job.refusedAt) > Date.parse(group.refusedAt)) group.refusedAt = job.refusedAt;
    if (job.refusedAt === group.refusedAt) group.latestChoice = job.choice;
    group.keys.push(tag);
    group.jobKeys.add(tag);
    group.jobs.set(job.jobId, job.registeredBy);
    if (job.choice) {
      group.choice = true;
      if (job.choiceSince && readAt(job.dest, job.choiceSince) !== "clear"
        && (!group.choiceSince || Date.parse(job.choiceSince) < Date.parse(group.choiceSince))) group.choiceSince = job.choiceSince;
    } else group.other = true;
  }

  const permissionObservations = new Map<string, PermissionPromptObservation>();
  // Every permission-hook episode tag of every prompt alert, newest alert first, read once per tick when the first clear
  // needs it, rather than one scan of the alert rows per observed seat. A seat's pick is the first entry whose tag starts
  // with its prefix: the newest alert (ts_created, then qitem_id, both descending) that the per-seat LIMIT 1 chose. The
  // loop below writes only transitions (appendMarker), never a row's tags or ts_created, so the snapshot stays exact.
  let permissionAlertTags: Array<{ qitem_id: string; value: string }> | undefined;
  try {
    for (const observation of deps.readPermissionPrompts?.() ?? []) {
      const { state } = observation;
      permissionObservations.set(observation.destination, observation);
      // An owner may already have closed the alert. A later clear still bounds that episode,
      // without reopening or changing the owner's disposition; the next prompt gets a new key.
      if (state === "clear") {
        const prefix = `${PROMPT_EPISODE_TAG}${observation.destination}|permission-hook:${observation.episode}|`;
        permissionAlertTags ??= deps.db.prepare(PERMISSION_PROMPT_ALERT_TAGS_SQL)
          .all(PROMPT_ALERT_TAG, PROMPT_EPISODE_TAG.length, PROMPT_EPISODE_TAG) as Array<{ qitem_id: string; value: string }>;
        const latest = permissionAlertTags.find(tag => tag.value.startsWith(prefix));
        const row = latest && deps.queueRepo.getById(latest.qitem_id);
        if (row && !["pending", "in-progress", "blocked"].includes(row.state)
          && !deps.queueRepo.listTransitions(row.qitemId).some(t => t.actorSession === LADDER_ACTOR && t.transitionNote === PROMPT_CLEARED_NOTE)) {
          appendMarker(deps.queueRepo, row, PROMPT_CLEARED_NOTE);
        }
      }
      if (state !== "blocked" || deps.queueRepo.deliveryDrains.holds(observation.destination)) continue;
      // The seat's own prompt is already asked through OpenRig (a native ask, slice 15), and that ask is still taking an
      // answer: its person is being asked there, so this alert waits until the ask ends.
      if (nativeAskHoldsPrompt(deps.db, observation.destination)) continue;
      // Each prompt is its own episode when its start is known; otherwise the occupant's prompts share one key.
      const key = `${PROMPT_EPISODE_TAG}${observation.destination}|permission-hook:${observation.episode}`
        + `${observation.prompt ? `|prompt:${observation.prompt}` : ""}|after:${clearedAlert(observation.destination)?.qitemId ?? "start"}`;
      if (closedEpisode(key, observation.prompt)) continue;
      let group = groups.get(observation.destination);
      if (!group) { group = { keys: [], rowKeys: new Map(), jobKeys: new Set(), rows: new Map(), jobs: new Map(), refusedAt: observation.observedAt }; groups.set(observation.destination, group); }
      group.keys.push(key);
      group.permissionHook = key;
      group.other = true;

    }
  } catch { /* An unreadable hook is unknown; existing obligations keep their own evidence. */ }

  const aggregates = deps.db.prepare(`SELECT qitem_id, tags FROM queue_items WHERE state IN ('pending','in-progress','blocked')
    AND json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)`)
    .all(PROMPT_ALERT_TAG) as Array<{ qitem_id: string; tags: string }>;
  const hookObservations = new Map<string, HookReviewObservation>();
  const freshHook = (observation: HookReviewObservation): boolean =>
    Number.isFinite(Date.parse(observation.observedAt)) && Math.abs(now.getTime() - Date.parse(observation.observedAt)) <= 15_000;
  if (deps.readHookReviews) {
    const candidates = new Set<string>();
    try { for (const destination of deps.readHookReviewCandidates?.() ?? []) candidates.add(destination); }
    catch { /* An unavailable cache cannot nominate a new alert; existing episodes still get their live proof. */ }
    for (const aggregate of aggregates) {
      const tags: unknown = JSON.parse(aggregate.tags);
      const destination = promptAlertDestination(tags);
      if (destination && Array.isArray(tags)
        && tags.some(tag => typeof tag === "string" && tag.startsWith(`${PROMPT_EPISODE_TAG}${destination}|hook-review:`))) {
        candidates.add(destination);
      }
    }
    try {
      for (const observation of candidates.size ? await deps.readHookReviews([...candidates]) : []) {
        if (!freshHook(observation) || deps.queueRepo.deliveryDrains.holds(observation.destination)) continue;
        hookObservations.set(observation.destination, observation);
        const key = `${PROMPT_EPISODE_TAG}${observation.destination}|hook-review:${observation.episode}|after:${clearedAlert(observation.destination)?.qitemId ?? "start"}`;
        if (closedEpisode(key)) continue;
        // Unknown screens retain an existing episode but never start one.
        const existing = deps.db.prepare(`SELECT 1 FROM queue_items WHERE state IN ('pending','in-progress','blocked')
          AND json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)`).get(key);
        if (observation.state !== "blocked" && !existing) continue;
        let group = groups.get(observation.destination);
        if (!group) { group = { keys: [], rowKeys: new Map(), jobKeys: new Set(), rows: new Map(), jobs: new Map(), refusedAt: observation.observedAt }; groups.set(observation.destination, group); }
        group.keys.push(key);
        group.hookReview = key;
        group.other = true; // hook trust is a person's decision, not an automated choice rung
      }
    } catch { /* No new evidence; existing hook episodes remain unresolved below. */ }
  }

  // Work handed over with a return route that's stuck at a seat's prompt: held by that seat, or waiting on it (blocked on the
  // seat, or on a row the seat holds). The person who chose that route is the one to answer, so this raises the seat's prompt
  // alert even though no wake was refused. Work without a route is unchanged. Only a positive needs-input reading starts an
  // episode; it ends when the seat's prompt reads clear, and a prompt after that is a new one.
  for (const work of routedPromptWork(deps.db)) {
    const dest = work.subject;
    if (deps.queueRepo.deliveryDrains.holds(dest) || readAt(dest, now.toISOString()) !== "blocked") continue;
    // The seat's prompt is being asked through OpenRig right now (a native ask, slice 15): no relay task while it is.
    if (nativeAskHoldsPrompt(deps.db, dest)) continue;
    const key = `${PROMPT_EPISODE_TAG}${dest}|routed-work:${work.qitemId}|after:${clearedAlert(dest)?.qitemId ?? "start"}`;
    if (closedEpisode(key)) continue;
    const row = readCandidate(work.qitemId, dest);
    if (!row || !(work.handedOn ? isHandedOnRow(row) : ["pending", "in-progress", "blocked"].includes(row.state))
      || deliveryHeld(deps.queueRepo, row)) continue;
    let group = groups.get(dest);
    if (!group) { group = { keys: [], rowKeys: new Map(), jobKeys: new Set(), rows: new Map(), jobs: new Map(), refusedAt: now.toISOString() }; groups.set(dest, group); }
    if (!group.keys.includes(key)) group.keys.push(key);
    (group.waiterKeys ??= new Set()).add(key);
    (group.waiters ??= new Map()).set(row.qitemId, row);
    // The kind the seat's activity reports. A choice prompt keeps the choice route and its setting, and a permission prompt
    // the permission route; a kind it doesn't report marks neither, so it's never taken for a positively identified one.
    let kind: PromptKind = "unknown";
    try { kind = deps.readPromptKind?.(dest) ?? "unknown"; } catch { /* unknown */ }
    if (kind === "choice") {
      group.choice = true;
      if (group.refusedAt === now.toISOString()) group.latestChoice = true;
    } else if (kind === "permission") group.other = true;
  }

  // A recovery returned to the blocked seat inherits only its source row's episodes.
  // Reconstruct this membership before retirement, even when the recovery has no refusal of its own.
  for (const [dest, group] of groups) {
    for (const row of [...group.rows.values()]) {
      if (hasConsumedEscalationHop(deps.db, row.qitemId)) continue;
      // The newer ordinary alert must not hide the underlying returned recovery on the next tick.
      const recovery = findQueueRecovery(deps.db, row.qitemId, PROMPT_ALERT_TAG);
      if (!recovery || !["pending", "in-progress", "blocked"].includes(recovery.state)) continue;
      const held = readCandidate(recovery.qitemId, dest);
      if (!held || held.destinationSession !== dest || held.tags?.includes(PROMPT_ALERT_TAG)) continue;
      const suffix = hasConsumedEscalationHop(deps.db, held.qitemId) ? `|consumed:${held.qitemId}` : "";
      for (const sourceKey of group.rowKeys.get(row.qitemId) ?? []) {
        const key = `${sourceKey}${suffix}`;
        if (closedEpisode(key)) continue;
        if (!group.keys.includes(key)) group.keys.push(key);
        if (!group.rowKeys.has(held.qitemId)) group.rowKeys.set(held.qitemId, new Set());
        group.rowKeys.get(held.qitemId)!.add(key);
        group.rows.set(held.qitemId, held);
      }
    }
  }

  const promptState = (dest: string, since?: string): "blocked" | "clear" | "unknown" => {
    const group = groups.get(dest);
    if (group?.hookReview) return hookObservations.get(dest)?.state ?? "unknown";
    if (group?.permissionHook) return permissionObservations.get(dest)?.state ?? "unknown";
    const state = readAt(dest, group?.refusedAt ?? since ?? now.toISOString());
    // A choice prompt no hook announces leaves the seat's own evidence unknown, and the transport's refusal is a read of
    // that prompt. While the latest refusal is at a choice prompt, one held one retry interval with nothing newer clearing
    // it reads blocked; one answered within seconds never escalates, and a current non-choice refusal keeps its own rule.
    if (state === "unknown" && group?.latestChoice && group.choiceSince
      && now.getTime() - Date.parse(group.choiceSince) >= intervalS * 1000) return "blocked";
    return state;
  };
  // Destinations whose alert this pass retired, or kept held, because their seat's rig is gone: the rest of the pass leaves
  // them alone, so evidence read before the removal (a blocked prompt) can't raise a new alert for a seat that no longer exists.
  const removedDestinations = new Set<string>();
  for (const { qitem_id } of aggregates) {
    const aggregate = deps.queueRepo.getById(qitem_id);
    if (!aggregate || !Array.isArray(aggregate.tags)) continue;
    const dest = promptAlertDestination(aggregate.tags);
    if (!dest) continue;
    // Incomplete membership is not evidence that an episode ended.
    if (unreadableDestinations.has(dest)) continue;
    // An alert raised before it carried its seat's rig (or that rig's name) gets that record while the seat is still here to
    // read it. A name is added only for the rig the alert already recorded.
    let alertTags: string[] = aggregate.tags;
    if (!alertTags.some(t => t.startsWith(PROMPT_RIG_TAG)) || !alertTags.some(t => t.startsWith(PROMPT_RIG_NAME_TAG))) {
      try {
        const rigTags = promptRigTags(deps.db, dest);
        const recorded = alertTags.find(t => t.startsWith(PROMPT_RIG_TAG));
        const added = (!recorded || rigTags.includes(recorded) ? rigTags : []).filter(t => !alertTags.includes(t));
        if (added.length) {
          deps.db.prepare("UPDATE queue_items SET tags=? WHERE qitem_id=?").run(JSON.stringify([...alertTags, ...added]), qitem_id);
          alertTags = [...alertTags, ...added];
        }
      } catch (err) {
        (deps.log ?? console.error)(`[wake-ladder] prompt alert ${qitem_id}: its seat's rig not recorded: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // A seat whose rig is gone can never read clear: the ladder reads only live seats. Its alert is retired with that
    // removal as its reason, never as an answer to its prompt; an owner's explicit hold is kept with the removal noted, as
    // on a clear. The removal and the alert's custody are read here and written in the same step, with nothing awaited
    // between, so a hold, a re-created rig or a rolled-back removal recorded before this moment is what's acted on.
    let removal: "rig deleted" | "rig archived" | null = null;
    try {
      removal = promptSeatRemoval(deps.db, dest, alertTags);
      if (removal) {
        const why = `${dest}'s rig was ${removal === "rig deleted" ? "deleted" : "archived"}`;
        if (aggregate.state === "blocked") {
          const note = `prompt escalation retained: ${why}; owner hold and wake retained`;
          if (!deps.queueRepo.listTransitions(qitem_id).some(t => t.actorSession === LADDER_ACTOR && t.transitionNote === note)) {
            appendDisposition(deps.queueRepo, aggregate, note);
          }
        } else {
          deps.queueRepo.update({ qitemId: qitem_id, actorSession: aggregate.sourceSession, state: "done", closureReason: "no-follow-on",
            transitionNote: `prompt escalation retired: ${why}; not an answer to its prompt` });
        }
        await supersedeRelays(deps, qitem_id, why);
      }
    } catch (err) {
      (deps.log ?? console.error)(`[wake-ladder] prompt alert ${qitem_id} not retired after its seat's rig went away: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (removal) { removedDestinations.add(dest); continue; }
    const group = groups.get(dest);
    const tags = alertTags;
    if (tags.some(t => t.startsWith(`${PROMPT_EPISODE_TAG}${dest}|hook-review:`))
      && (!hookObservations.has(dest) || hookObservations.get(dest)?.state === "unknown")) continue;
    const sameEpisode = group?.keys.some(key => tags.includes(key));
    const permission = permissionObservations.get(dest);
    const state = tags.some(t => t.startsWith(`${PROMPT_EPISODE_TAG}${dest}|permission-hook:`))
      ? permission && tags.some(t => t.startsWith(`${PROMPT_EPISODE_TAG}${dest}|permission-hook:${permission.episode}|`))
        ? permission.state : "unknown"
      : promptState(dest, aggregate.tsCreated);
    const cleared = state === "clear";
    // Keep the prompt boundary without closing the owner's hold. A later refusal is a new episode even if
    // no reminder was delivered between them; repeated clear ticks do not move that boundary forward.
    if (cleared && !deps.queueRepo.listTransitions(qitem_id).some(t => t.actorSession === LADDER_ACTOR
      && t.transitionNote === PROMPT_CLEARED_NOTE && Date.parse(t.ts) >= Date.parse(group?.refusedAt ?? aggregate.tsCreated))) {
      appendMarker(deps.queueRepo, aggregate, PROMPT_CLEARED_NOTE);
    }
    if (cleared) await supersedeRelays(deps, aggregate.qitemId, `${dest}'s prompt read clear`);
    // Missing work/episode membership says nothing about the seat's prompt. Keep an explicit owner's hold
    // (including its wake) even on a positive clear; only its owner can dispose of that custody.
    const retained = cleared && aggregate.state === "blocked"
      ? "the seat's prompt read clear; owner hold and wake retained"
      : !sameEpisode && !cleared ? `original episode ended; prompt ${state}; not evidence of clearing`
        : state === "unknown" ? "prompt state unknown; not evidence of clearing" : null;
    if (retained) {
      const note = `prompt escalation retained: ${retained}`;
      if (!deps.queueRepo.listTransitions(qitem_id).some(t => t.actorSession === LADDER_ACTOR && t.transitionNote === note)) {
        appendMarker(deps.queueRepo, aggregate, note);
      }
    }
    if (cleared && aggregate.state !== "blocked") {
      await deps.queueRepo.update({ qitemId: qitem_id, actorSession: aggregate.sourceSession, state: "done",
        closureReason: "no-follow-on", transitionNote: PROMPT_RETIRED_NOTE });
    }
  }

  for (const [dest, group] of groups) {
    if (removedDestinations.has(dest)) continue;
    if (deps.queueRepo.deliveryDrains.holds(dest) || [...group.rows.values()].some(row => deliveryHeld(deps.queueRepo, row))) continue;
    if (unreadableDestinations.has(dest)) continue;
    const state = promptState(dest);
    if (state === "clear") {
      for (const row of group.rows.values()) {
        for (const { key } of openPromptRefusals(deps.queueRepo.listTransitions(row.qitemId))) {
          appendMarker(deps.queueRepo, row, `${CLOSE_PREFIX} ${key} (interactive prompt cleared)`);
        }
      }
      continue;
    }
    if (state !== "blocked" || suspensionReason(deps.db, dest, graceS, now, current())) continue;
    const members = [...group.rows.values()].map(row => ({ row, reason: "interactive prompt refuses the parked-owner wake" }));
    // Recovery owned elsewhere already has a route. A fallback finding sent
    // into this same blocked seat does not: include it in the aggregate while
    // retaining its original body/custody, rather than treating it as delivery.
    const waitingRecoveryOwners = new Set<string>();
    const ownedElsewhere = members.some(({ row }) => {
      if (hasConsumedEscalationHop(deps.db, row.qitemId)) return false;
      const recovery = findQueueRecovery(deps.db, row.qitemId);
      if (!recovery || !["pending", "in-progress", "blocked"].includes(recovery.state)) return false;
      const held = deps.queueRepo.getById(recovery.qitemId);
      if (!held) return false;
      if (held.tags?.includes(PROMPT_ALERT_TAG)) return false;
      // A recovery parked on this same prompted work cannot clear it. Keep its owner's
      // hold, but let the prompt reach the operator instead of routing back into that wait.
      if (held.destinationSession !== dest && held.state === "blocked"
          && (held.blockedOn === row.qitemId || held.blockedOn === dest)) {
        waitingRecoveryOwners.add(held.destinationSession);
        return false;
      }
      return held.destinationSession !== dest;
    });
    if (ownedElsewhere) continue;
    // A consumed recovery owns its own operator continuation. It must not change
    // the route or one-hop marker of unrelated work/watchdogs at the same prompt.
    for (let i = members.length - 1; i >= 0; i--) {
      const member = members[i]!;
      if (!hasConsumedEscalationHop(deps.db, member.row.qitemId)) continue;
      const recovery = findQueueRecovery(deps.db, member.row.qitemId);
      const heldRecovery = recovery ? deps.queueRepo.getById(recovery.qitemId) : null;
      if (recovery && ["pending", "in-progress", "blocked"].includes(recovery.state)
        && heldRecovery?.destinationSession !== dest
        && !heldRecovery?.tags?.includes(`consumed-hop:${member.row.qitemId}`)) {
        members.splice(i, 1);
        continue;
      }
      const view = readLadder(deps.db, member.row.qitemId, 0);
      if (!view.exhausted && (view.lastMarkerTs === null || now.getTime() - view.lastMarkerTs >= intervalS * 1000)) {
        const reason = "interactive prompt blocks recovery; escalates_to one-hop delivery already used; existing fallback retained";
        const choiceOnly = Boolean(group.choice && !group.other);
        const promptTags = choiceOnly ? [PROMPT_ALERT_TAG, PROMPT_CHOICE_TAG, `consumed-prompt-destination:${dest}`,
          ...promptRigTags(deps.db, dest), ...(group.rowKeys.get(member.row.qitemId) ?? [])] : [];
        const continuation = await ensureEscalationRow(deps, dest, humanAlertCarrier(deps, dest, member.row.sourceSession),
          [{ row: member.row, reason }], reason, `consumed-hop:${member.row.qitemId}`, [ESCALATION_HOP_TAG, ...promptTags]);
        if (!continuation || deliveryHeld(deps.queueRepo, member.row)) continue;
        if (!view.orchRung) appendMarker(deps.queueRepo, member.row, `${LADDER_RUNG_PREFIX} orchestrator self-skip reason=${reason}`);
        // A choice alert's tags and dispatch marker must live on the same durable row the shared gate reads.
        const operatorRow = choiceOnly ? deps.queueRepo.getById(continuation.qitemId)! : member.row;
        if (choiceOnly) {
          const missing = promptTags.filter(tag => !operatorRow.tags?.includes(tag));
          if (missing.length) deps.db.prepare("UPDATE queue_items SET tags=? WHERE qitem_id=?")
            .run(JSON.stringify([...(operatorRow.tags ?? []), ...missing]), operatorRow.qitemId);
        }
        if (waitsOnPostedPromptAlert(deps, operatorRow, choiceOnly)) {
          members.splice(i, 1);
          continue;
        }
        const operatorView = choiceOnly ? readLadder(deps.db, operatorRow.qitemId, 0) : view;
        if (choiceOnly && operatorView.exhausted) {
          members.splice(i, 1);
          continue;
        }
        if (await operatorRung(deps, operatorRow, reason, actions, operatorView, choiceOnly,
          () => deps.queueRepo.deliveryDrains.holds(dest) || deliveryHeld(deps.queueRepo, member.row))) {
          // Choice custody stays on the alert until it closes; exhausting its source now would retire the alert next tick.
          if (!choiceOnly) appendExhausted(deps.queueRepo, member.row, "consumed escalation hop reached operator fallback");
          if (choiceOnly) appendExhausted(deps.queueRepo, operatorRow, "operator rung resolved");
        }
      }
      members.splice(i, 1);
    }
    if (!members.length && !group.jobs.size && !group.hookReview && !group.permissionHook && !group.waiters?.size) continue;
    const orch = openEscalationOwner(deps, `prompt-destination:${dest}`) ?? resolveOrch(dest);
    const waiterTags = [...(group.waiters?.keys() ?? [])].map(id => `${PROMPT_ROUTED_WORK_PREFIX}${id}`);
    // A seat's prompt in work handed over with a return route goes to that conversation through the operator rung, not to the
    // seat's orchestrator: only the person can answer it, and they chose to answer there. A choice prompt keeps its route, and
    // so does a route on another host, which this daemon doesn't deliver to: the seat's lead is woken as usual.
    const resolution = resolveEscalationReturnRoute(deps.db,
      { qitemId: "", tags: [...members.map(m => recoveryTag(m.row.qitemId)), ...waiterTags] });
    const routed = !(group.choice && !group.other) && resolution.kind === "route" && routeOnThisHost(resolution.route) !== null;
    const toOperator = orch === null || orch === dest || waitingRecoveryOwners.has(orch) || routed;
    const route = !deps.resolveOrchestrator
      ? resolveEscalationOwner(deps.db, dest, target => deps.queueRepo.acceptsDestination(target)) : null;
    const reason = (group.hookReview
      ? `Seat ${dest} is stopped at Codex's "Hooks need review" (hook_trust_gate). Reach that pane on this host with ${tmuxAttachCommand(dest)}. Review the hooks there through Codex's hook review; approve them there only if you choose to. OpenRig does not approve or bypass this review. No input was sent.`
      : group.permissionHook ? `Seat ${dest} is waiting on the person at a permission prompt; no input was sent`
        : "interactive prompt blocks outstanding work; no input was sent")
      + (route && route.outcome !== "none" && route.outcome !== "parent" ? `; ${route.reason}` : "");
    // Every refusal at a choice prompt: the alert follows queue.wake_human_rung and holds for other choice alerts. Any other
    // prompt keeps the permission-prompt route.
    const choiceOnly = Boolean(group.choice && !group.other);
    const kindTags = choiceOnly ? [PROMPT_CHOICE_TAG] : [];
    const keys = group.keys.filter(key => key === group.hookReview || key === group.permissionHook || group.jobKeys.has(key) || group.waiterKeys?.has(key)
      || members.some(m => group.rowKeys.get(m.row.qitemId)?.has(key)));
    const waiting = [...(group.waiters?.values() ?? [])];
    const aggregate = await ensureEscalationRow(deps, dest,
      toOperator ? humanAlertCarrier(deps, dest, members[0]?.row.sourceSession ?? [...group.jobs.values()][0] ?? waiting[0]?.sourceSession, Boolean(group.permissionHook)) : orch!, members, reason,
      `prompt-destination:${dest}`, [PROMPT_ALERT_TAG, ...kindTags, ...promptRigTags(deps.db, dest), ...keys, ...waiterTags], group.jobs, waiting,
      group.permissionHook ? permissionObservations.get(dest)?.evidenceRef : undefined);
    if (!aggregate || deps.queueRepo.deliveryDrains.holds(dest) || members.some(m => deliveryHeld(deps.queueRepo, m.row))) continue;
    const row = deps.queueRepo.getById(aggregate.qitemId);
    // A prompt the alert hasn't carried, after an earlier prompt it has: its owner hears of it once, owner-held included.
    // Only prompts told apart by their own start count; a generation key keeps today's behaviour. While the orchestrator
    // rung below still owes the owner its first wake, that rung owns the new prompt: the membership update adds its key,
    // and the rung's one wake covers it.
    const permissionPrefix = `${PROMPT_EPISODE_TAG}${dest}|permission-hook:`;
    if (row && group.permissionHook?.includes("|prompt:") && !row.tags?.includes(group.permissionHook)
      && row.tags?.some(t => t.startsWith(permissionPrefix) && t.includes("|prompt:")) && !firstOwnerWakeOwed(deps, row, toOperator)) {
      // Re-read the seat first, as the send boundary below does: the observation came before the awaited hook-review read,
      // and its prompt may have cleared or changed since. Only a positive read lets the prompt be marked handled: clear, or
      // blocked at a prompt whose start reads. A read that throws, finds no seat, or returns unknown or blocked without a
      // start (as the reader does when its own reads fail) leaves the whole group for the next tick, so the prompt isn't
      // marked handled without a wake; a prompt that's positively gone or replaced gets no stale wake.
      let current: PermissionPromptObservation | undefined;
      try { current = deps.readPermissionPrompts?.(dest).find(o => o.destination === dest); }
      catch (error) {
        (deps.log ?? console.error)(`[wake-ladder] permission hook read before a new-prompt wake unreadable for ${JSON.stringify(dest)}: ${String(error)}`);
        continue;
      }
      if (current?.state !== "clear" && !(current?.state === "blocked" && current.prompt)) continue;
      const observed = permissionObservations.get(dest);
      if (current?.state === "blocked" && current.episode === observed?.episode && current.prompt === observed?.prompt
        && await wakeOwnerForNewPrompt(deps, row, dest, group.permissionHook, attemptWake,
          routed && resolution.kind === "route" ? { route: resolution.route, anchors: resolution.anchors } : null) === "deferred") {
        continue; // delivery is still owed: no membership update, so the next tick tries this prompt again
      }
    }
    // An owner-held alert first keyed by its occupant alone records the first prompt whose start reads, with no wake and
    // its hold untouched, so a later prompt has a start to differ from and wakes the owner once (above).
    if (row?.state === "blocked" && group.permissionHook?.includes("|prompt:") && !row.tags?.includes(group.permissionHook)
      && row.tags?.some(t => t.startsWith(permissionPrefix)) && !row.tags.some(t => t.startsWith(permissionPrefix) && t.includes("|prompt:"))) {
      const tags = [...row.tags, group.permissionHook];
      deps.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(tags), row.qitemId);
      row.tags = tags;
    }
    if (!row || row.state === "blocked") continue; // The explicit owner hold owns its next wake and disposition.
    const addedKeys = [...keys, ...waiterTags].filter(key => !row.tags?.includes(key));
    // A reminder's run keeps its key while its latest refusal changes kind, so the kind is recomputed on its own too.
    const kindChanged = choiceOnly !== Boolean(row.tags?.includes(PROMPT_CHOICE_TAG));
    // Routed work that left the group (finished, handed on, no longer waiting) leaves the alert too, or the engine's route
    // lookup still reads its route. Only while no operator delivery has gone out: an episode already dispatched, or one the
    // engine already holds, keeps its record and its custody.
    const departedWaiters = (row.tags ?? []).filter(t => t.startsWith(PROMPT_ROUTED_WORK_PREFIX) && !waiterTags.includes(t));
    const pruneDeparted = departedWaiters.length > 0 && !readLadder(deps.db, row.qitemId, 0).opEngineDispatched
      && !(deps.deliveryEngine?.hasAcceptedEscalation?.(row) ?? false);
    if (addedKeys.length || kindChanged || pruneDeparted) {
      const publishHookGuidance = group.hookReview && addedKeys.includes(group.hookReview);
      let replaceGeneratedTitle = false;
      if (publishHookGuidance && isOpenRigSender(row.sourceSession)) {
        try {
          replaceGeneratedTitle = isUntouchedGeneratedTitle(row, deps.queueRepo.transitionLog.listForQitem(row.qitemId),
            LADDER_ACTOR, summary => summary.startsWith("Wake escalation: ") || summary.startsWith("Waiting on the person: "));
        } catch (error) {
          (deps.log ?? console.error)(`[wake-ladder] title history unreadable for ${JSON.stringify(row.qitemId)}; preserving title: ${String(error)}`);
        }
      }
      const events = deps.db.transaction(() => {
        // The original body and its delivery receipt stay immutable. Publish newly
        // observed hook guidance on this same readable record before any exhausted
        // or accepted-delivery short-circuit, once per joined hook episode.
        const events = publishHookGuidance
          ? deps.queueRepo.updateWithinTransaction({ qitemId: row.qitemId, actorSession: LADDER_ACTOR,
              ...(replaceGeneratedTitle ? { summary: reason } : {}), transitionNote: `hook-review observed: ${reason}` }).persistedEvents
          : [];
        const nextTags = [...(row.tags ?? []).filter(t => t !== PROMPT_CHOICE_TAG && !(pruneDeparted && departedWaiters.includes(t))),
          ...kindTags, ...addedKeys];
        deps.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(nextTags), row.qitemId);
        // The rungs below read this row: routed work that just joined must reach the engine's route lookup.
        row.tags = nextTags;
        return events;
      })();
      deps.queueRepo.notifyCommitted(events);
      // An alert that already exists names a reminder that joins it; nothing is sent again for it.
      const addedJobs = [...group.jobs.keys()].filter(id => addedKeys.some(key => key.includes(`|watchdog:${id}|`)));
      if (addedJobs.length) deps.queueRepo.transitionLog.append({ qitemId: row.qitemId, state: row.state, actorSession: LADDER_ACTOR,
        transitionNote: `wake-escalation watchdog reminders added: ${addedJobs.join(", ")}`,
        closureTarget: row.state === "in-progress" ? deps.queueRepo.retainedClaimBlocker(row.qitemId) : undefined });
    }
    // The aggregate ID is the episode. Claiming it does not start a second
    // delivery episode or erase its accepted dispatch/receipt history.
    const view = readLadder(deps.db, row.qitemId, 0);
    // A crash can leave a durable gateway decision without its ladder marker. Reconcile that custody before any wake.
    if (!view.opEngineDispatched && deps.deliveryEngine?.hasAcceptedEscalation?.(row)) {
      if (await operatorRung(deps, row, reason, actions, view, false)) appendExhausted(deps.queueRepo, row, "engine outcome resolved");
      continue;
    }
    // The explicit-only floor stopped this alert without a person. If the seat's prompt now needs one (a permission prompt
    // joined it), the permission leg still runs; accepted or deferred delivery stays exactly-once.
    const floorOnly = view.exhausted && !view.opEngineDispatched
      && view.exhaustedNote === `${LADDER_EXHAUSTED_PREFIX} ${PROMPT_FLOOR_EXHAUSTED}`;
    // The seat's lead was woken before routed work joined this alert, and no operator delivery has gone out: that work's
    // conversation still gets its relay. Once one has, the exactly-once rule below keeps it.
    const routedAfterOrchestrator = routed && view.exhausted && !view.opEngineDispatched
      && (view.exhaustedNote?.startsWith(`${LADDER_EXHAUSTED_PREFIX} escalated to orchestrator`) ?? false);
    if (view.exhausted && !(floorOnly && !choiceOnly) && !routedAfterOrchestrator) continue;
    if (view.opEngineDispatched) {
      if (view.opOutcomeResolved) appendExhausted(deps.queueRepo, row, "engine outcome resolved");
      continue; // accepted/deferred delivery retains gateway custody
    }
    if (view.lastMarkerTs !== null && now.getTime() - view.lastMarkerTs < intervalS * 1000) continue;
    // Re-read at the send boundary after aggregate persistence.
    if (group.permissionHook) {
      let current: PermissionPromptObservation | undefined;
      try { current = deps.readPermissionPrompts?.(dest).find(o => o.destination === dest); }
      catch (error) {
        (deps.log ?? console.error)(`[wake-ladder] permission hook send read unreadable for ${JSON.stringify(dest)}: ${String(error)}`);
        continue;
      }
      if (!current || current.state !== "blocked"
          || current.episode !== permissionObservations.get(dest)?.episode) continue;
    }
    if (group.hookReview) {
      const current = (await deps.readHookReviews?.([dest]).catch(() => []) ?? []).find(o => o.destination === dest);
      if (!current || !freshHook(current) || current.state !== "blocked"
        || current.episode !== hookObservations.get(dest)?.episode) continue;
    }
    if (deps.queueRepo.deliveryDrains.holds(dest) || members.some(m => deliveryHeld(deps.queueRepo, m.row))) continue;
    if (promptState(dest) !== "blocked") continue;
    const freshMembers = members.map(m => readCandidate(m.row.qitemId, dest));
    if (unreadableDestinations.has(dest) || (!group.jobs.size && !group.hookReview && !group.permissionHook && !group.waiters?.size && !freshMembers.some(fresh =>
      fresh && fresh.destinationSession === dest && ["pending", "in-progress", "blocked"].includes(fresh.state)))) continue;
    if (!view.orchRung) {
      if (!toOperator) {
        const recoveryOwner = row.destinationSession;
        // The rung's wake names the prompts the alert carries, each by its own start. Resent after its marker was lost (a
        // restart between the send and the marker), it's the same delivery with the same prompts and a new one once a new
        // prompt has joined, so that prompt isn't absorbed into the first delivery's receipt. An alert whose prompts have
        // no start passes no occurrence, as before.
        const prompts = (row.tags ?? []).filter(t => t.startsWith(permissionPrefix) && t.includes("|prompt:")).sort();
        const outcome = await attemptWake(row.qitemId, recoveryOwner, prompts.length ? `Permission prompts on this alert: ${prompts.join(" ")}.` : undefined);
        if (outcome === "deferred:rig_delivery_drain") continue;
        appendMarker(deps.queueRepo, row, `${LADDER_RUNG_PREFIX} orchestrator -> ${recoveryOwner} outcome=${outcome} reason=${reason}`, true);
        actions.push({ qitemId: row.qitemId, action: "escalate-orchestrator", target: recoveryOwner });
        if (!outcome.startsWith("failed:")) appendExhausted(deps.queueRepo, row, `escalated to orchestrator (${outcome})`, true);
        continue;
      }
      appendMarker(deps.queueRepo, row, `${LADDER_RUNG_PREFIX} orchestrator self-skip reason=${reason}`);
    }
    // One choice-prompt alert to a person at a time on this machine: a prompt many seats hit together, such as a shared usage
    // limit, posts once. Each other choice alert stays open, names the alert it waits on, and posts after that one retires.
    // A permission prompt, which only a person can approve, never waits behind it.
    if (waitsOnPostedPromptAlert(deps, row, choiceOnly)) continue;
    if (await operatorRung(deps, row, reason, actions, view, choiceOnly,
      () => deps.queueRepo.deliveryDrains.holds(dest) || members.some(m => deliveryHeld(deps.queueRepo, m.row)))) {
      const floor = deps.queueRepo.listTransitions(row.qitemId).at(-1)?.transitionNote?.includes("human rung explicit-only");
      appendExhausted(deps.queueRepo, row, floor ? PROMPT_FLOOR_EXHAUSTED : "operator rung resolved");
    }
  }
}

/** A new prompt joined a seat's open alert: wake the alert's owner once for it, as the orchestrator rung does, and record it
 *  in one transition either way. The key on the alert marks the prompt handled. A person, the prompted seat or an address
 *  with no session here isn't woken; this adds no notice to a person. */
async function wakeOwnerForNewPrompt(deps: WakeLadderDeps, row: QueueItem, dest: string, key: string,
  attemptWake: (qitemId: string, target: string, occurrence?: string) => Promise<string>,
  route: { route: string; anchors: string[] } | null = null): Promise<"deferred" | "recorded"> {
  // Work handed over with a return route on this host: the person who chose that route answers its seat's prompts, so each
  // new prompt reaches them as its own relay task there, once (the 0.7.26 re-walk's Codex seat asked one approval after
  // another, and only the first reached the person). The owner isn't woken for it, as the first prompt's route didn't. The
  // route is the one the seat's current routed work resolves to, not work that has since left the alert.
  const local = route ? routeOnThisHost(route.route) : null;
  if (route && local && deps.deliveryEngine) {
    // The seat moved on, so the earlier prompt's task, if nobody picked it up, closes first: one live task per prompt.
    await supersedeRelays(deps, row.qitemId, `${dest} moved on to a new prompt`, key);
    const result = await deps.deliveryEngine.dispatchEscalation(row,
      `Seat ${dest} is waiting at a new permission prompt; no input was sent`, () => deps.queueRepo.deliveryDrains.holds(dest),
      { key, route: route.route, anchors: route.anchors });
    if (result.decision === "deferred:rig_delivery_drain") return "deferred";
    // The engine already tried its fallback. With no accepted delivery, keep the occurrence owed, as operatorRung does:
    // the alert's owner can be a sessionless carrier, so falling through would mark an unheard prompt handled forever.
    if (!result.dispatched) return "deferred";
    const relayed = [...(row.tags ?? []), key];
    deps.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(relayed), row.qitemId);
    row.tags = relayed;
    appendMarker(deps.queueRepo, row, `${PROMPT_NEW_NOTE}; relayed to ${local} decision=${result.decision}`
      + (result.notificationKey ? ` notification_key=${result.notificationKey}` : ""), true);
    return "recorded";
  }
  const owner = row.destinationSession;
  const notWoken = owner === dest ? "it is the prompted seat" : knownPerson(deps, owner) ? "it is a person"
    : !deps.db.prepare("SELECT 1 FROM sessions WHERE session_name = ? LIMIT 1").get(owner) ? "it has no session on this host" : null;
  // The prompt's key names this occurrence: a later prompt is a new delivery, and a retry of this one is the same delivery.
  const outcome = notWoken ? null : await attemptWake(row.qitemId, owner, `New permission prompt on this alert: ${key}.`);
  if (outcome === "deferred:rig_delivery_drain") return "deferred"; // the caller leaves the prompt for the next tick
  const tags = [...(row.tags ?? []), key];
  deps.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(tags), row.qitemId);
  row.tags = tags;
  appendMarker(deps.queueRepo, row, notWoken ? `${PROMPT_NEW_NOTE}; ${owner} not woken: ${notWoken}`
    : `${PROMPT_NEW_NOTE}; woke ${owner} outcome=${outcome}`, true);
  return "recorded";
}

/** The alert's orchestrator rung hasn't woken its owner yet and is the path that will (an open alert routed to a seat,
 *  with no rung, exhaustion or operator delivery): that one wake covers every prompt the alert carries. An owner hold,
 *  a rung already taken or an operator route leaves a new prompt's wake to wakeOwnerForNewPrompt. */
function firstOwnerWakeOwed(deps: WakeLadderDeps, row: QueueItem, toOperator: boolean): boolean {
  if (toOperator || row.state === "blocked") return false;
  const view = readLadder(deps.db, row.qitemId, 0);
  return !view.orchRung && !view.exhausted && !view.opEngineDispatched && !(deps.deliveryEngine?.hasAcceptedEscalation?.(row) ?? false);
}

/** Seats that handed routed work on since `?`. It reads idx_queue_items_open_routed (routed rows only, migration 172), not
 *  idx_queue_items_state: under that index the `done` arm walks every closed row in the queue on each tick. The `state IN`
 *  term repeats HANDED_ON_STATE_SQL's states so the partial index can be searched by state. */
export const HANDED_ON_ROUTED_SEATS_SQL = `SELECT DISTINCT destination_session AS seat
    FROM queue_items INDEXED BY idx_queue_items_open_routed
   WHERE state IN ('handed-off', 'done') AND ${HANDED_ON_STATE_SQL} AND return_route IS NOT NULL AND ts_updated >= ?`;

/** Open rows with a return route and the seat each is stuck on: its own holder, or for a blocked row the seat it's blocked on,
 *  directly or through a row that seat holds. */
function routedPromptWork(db: Database.Database): Array<{ qitemId: string; subject: string; handedOn?: true }> {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('queue_items') WHERE name = 'return_route'").get()) return [];
  const rows = db.prepare(`SELECT w.qitem_id, w.state, w.destination_session, w.blocked_on, b.destination_session AS blocker_owner, b.state AS blocker_state
      FROM queue_items w LEFT JOIN queue_items b ON b.qitem_id = w.blocked_on
     WHERE w.state IN ('pending','in-progress','blocked') AND w.return_route IS NOT NULL`)
    .all() as Array<{ qitem_id: string; state: string; destination_session: string; blocked_on: string | null; blocker_owner: string | null; blocker_state: string | null }>;
  const open: Array<{ qitemId: string; subject: string; handedOn?: true }> = rows.flatMap(row => {
    if (row.state !== "blocked") return [{ qitemId: row.qitem_id, subject: row.destination_session }];
    if (!row.blocked_on) return [];
    const subject = row.blocker_owner !== null
      ? (["pending", "in-progress", "blocked"].includes(row.blocker_state ?? "") ? row.blocker_owner : null)
      : !isTypedGateBlocker(row.blocked_on) && parseSessionName(row.blocked_on).kind === "canonical" ? row.blocked_on : null;
    return subject ? [{ qitemId: row.qitem_id, subject }] : [];
  });
  // A seat that holds no open routed work but just handed some on: its prompt is about that work (handedOnRoutedRow).
  const since = new Date(Date.now() - HANDED_ON_ROUTE_MINUTES * 60_000).toISOString();
  const seats = db.prepare(HANDED_ON_ROUTED_SEATS_SQL).all(since) as Array<{ seat: string }>;
  const handedOn = seats.flatMap(({ seat }) => {
    const row = handedOnRoutedRow(db, seat);
    return row ? [{ qitemId: row.qitemId, subject: seat, handedOn: true as const }] : [];
  });
  return [...open, ...handedOn];
}

/** Relay tasks still open for a prompt alert whose prompt read clear: an answer for that prompt must not be sent. One no agent
 *  has picked up is closed as canceled, so it leaves the conversation's list; one an agent holds keeps its custody and gets the
 *  note. A relay that can't be updated is logged and left as it is; it never stops the prompt pass. */
async function supersedeRelays(deps: WakeLadderDeps, alertId: string, why: string, keepOccurrence?: string): Promise<void> {
  const open = deps.db.prepare(`SELECT qitem_id FROM queue_items WHERE state IN ('pending','in-progress','blocked')
      AND json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)`).all(`${RELAY_FOR_PREFIX}${alertId}`) as Array<{ qitem_id: string }>;
  for (const { qitem_id } of open) {
    try {
      const relay = deps.queueRepo.getById(qitem_id);
      // Only the episode's own relay (its id, OpenRig as source, its tags); another row that carries the tag is left as it is.
      const key = relay?.tags?.find(t => t.startsWith(RELAY_KEY_PREFIX))?.slice(RELAY_KEY_PREFIX.length);
      if (!relay || !key || !isEpisodeRelay(relay, alertId, key, OPENRIG_SENDER)) continue;
      // The current prompt's own relay stays: a repeat after an interrupted tick reuses it.
      if (keepOccurrence && key.endsWith(`|${keepOccurrence}`)) continue;
      const note = `${RETURN_ROUTE_NOTE_PREFIX}superseded: ${why}, so don't send an answer for that prompt. A new prompt gets a new task.`;
      retireRelayTask(deps.queueRepo, relay, note, { closureReason: "canceled", closureTarget: "prompt-cleared" }, LADDER_ACTOR);
    } catch (err) {
      (deps.log ?? console.error)(`[wake-ladder] relay ${qitem_id} not superseded: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** Whether a destination is a person, decided as the gateway destination resolver
 *  decides it: every `@external` address is person-facing, registered or not (a one-off
 *  such as slack:U012AB3CD@external is never in the registry), and any other address is
 *  a person only when the human registry resolves it (a canonical alias such as
 *  human-founder@kernel), never by its shape. An unreadable registry is not evidence
 *  that no person was addressed, so the rung posts as it would by default. */
function addressedToPerson(deps: WakeLadderDeps, destination: string): boolean {
  if (parseSessionName(destination).kind === "external") return true;
  const registry = (deps.loadHumanRegistry ?? (() => loadHumanRegistry()))();
  if (!registry.ok) return true;
  return resolveRegisteredHumanAddress(destination, registry.entities) !== null;
}

/** The operator rung (OPR.0.5.6.1 A1.2/AM-F3): the delivery rules engine IS the rung's
 *  delivery leg. With an engine port wired, the rung dispatches exactly once per episode,
 *  records the decision, and exhausts ONLY when the outcome resolves (synchronously, or
 *  later via the posted receipt / termination record the resolution pass reads). Without
 *  a port the pre-engine floor stands honestly and exhausts as before.
 *  Returns true when the ladder may append its exhausted marker now. */
async function operatorRung(
  deps: WakeLadderDeps,
  row: QueueItem,
  reason: string,
  actions: WakeLadderAction[],
  view: LadderView,
  /** False for a seat at a permission prompt, which only a person can approve. A choice-prompt alert follows the setting. */
  humanRungSettingApplies = true,
  originatingDeliveryDeferred?: () => boolean,
): Promise<boolean> {
  const repo = deps.queueRepo;
  const deliveryDeferred = () => deliveryHeld(repo, row) || originatingDeliveryDeferred?.() === true;
  if (deliveryDeferred()) return false;
  if (!deps.deliveryEngine) {
    appendMarker(
      repo,
      row,
      `${LADDER_RUNG_PREFIX} operator floor=escalation view + daemon-health (delivery engine not wired) reason=${reason}`,
    );
    actions.push({ qitemId: row.qitemId, action: "escalate-operator" });
    return true;
  }
  if (
    humanRungSettingApplies &&
    !view.opEngineDispatched &&
    (deps.humanRung ?? resolveWakeHumanRung()) === "explicit-only" &&
    !addressedToPerson(deps, row.destinationSession)
  ) {
    // Agent-to-agent work: the escalation row stays the visible object for the
    // operator seat or rig lead, and nothing is posted to a person.
    appendMarker(
      repo,
      row,
      `${LADDER_RUNG_PREFIX} operator floor=escalation view (human rung explicit-only; not posted to a person) reason=${reason}`,
    );
    actions.push({ qitemId: row.qitemId, action: "escalate-operator" });
    return true;
  }
  if (view.opEngineDispatched) {
    // Exactly-once per episode: never re-dispatch; the resolution pass decides advance.
    return view.opOutcomeResolved;
  }
  const outcome = await deps.deliveryEngine.dispatchEscalation(row, reason, deliveryDeferred);
  if (outcome.decision === "deferred:rig_delivery_drain") return false;
  if (outcome.dispatched === false) {
    // A real policy change: no route used to exhaust. Re-resolution is silent
    // while the reason is unchanged; the scheduler supplies the retry cadence.
    if (view.opUnresolved !== outcome.decision) {
      appendMarker(repo, row, `${LADDER_RUNG_PREFIX} operator unresolved-route decision=${outcome.decision}`);
      actions.push({ qitemId: row.qitemId, action: "escalate-operator" });
    }
    return false;
  }
  appendMarker(
    repo,
    row,
    `${LADDER_RUNG_PREFIX} operator dispatched-to-engine decision=${outcome.decision} resolved=${outcome.resolved}${outcome.notificationKey ? ` notification_key=${outcome.notificationKey}` : ""}${outcome.decisionId ? ` decision_id=${outcome.decisionId}` : ""} reason=${reason}`,
    true, // the engine admitted and posted it; a drain that began since doesn't drop the record
  );
  actions.push({ qitemId: row.qitemId, action: "escalate-operator" });
  return outcome.resolved;
}

function appendExhausted(repo: QueueRepository, row: QueueItem, why: string, admittedOutcome = false): void {
  appendMarker(repo, row, `${LADDER_EXHAUSTED_PREFIX} ${why}`, admittedOutcome);
}

/** Ensure the per-destination aggregate escalation row (F3): one open row, deduped by
 *  tag, refreshed on re-detection — never one row per baton. The row is a NEW durable
 *  obligation addressed to the orchestrator; the baton itself is never duplicated. */
/** Refresh-only leg of the F3 aggregate: an already-open escalation row gains a
 *  detection-pass note naming the current member list; creation stays with the rung
 *  action so a row never exists before its first delivery attempt. */
async function refreshEscalationRowIfExists(
  deps: WakeLadderDeps,
  dest: string,
  members: Array<{ row: QueueItem }>,
  dedupTag = escalationDedupTag(dest),
): Promise<void> {
  if (deps.queueRepo.deliveryDrains.holds(dest) || members.some(m => deliveryHeld(deps.queueRepo, m.row))) return;
  const existing = deps.db
    .prepare(
      `SELECT qitem_id FROM queue_items
        WHERE state IN ('pending','in-progress','blocked') AND tags LIKE ? LIMIT 1`,
    )
    .get(`%"${dedupTag}"%`) as { qitem_id: string } | undefined;
  if (!existing) return;
  const row = deps.queueRepo.getById(existing.qitem_id)!;
  const tags = row.tags ?? [];
  const added = members.map(m => recoveryTag(m.row.qitemId)).filter(tag => !tags.includes(tag));
  if (!added.length) return;
  deps.db.transaction(() => {
    deps.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify([...tags, ...added]), existing.qitem_id);
    deps.queueRepo.transitionLog.append({ qitemId: existing.qitem_id, state: row.state, actorSession: LADDER_ACTOR,
      transitionNote: `wake-escalation members added: ${added.join(", ")}`,
      closureTarget: row.state === "in-progress" ? deps.queueRepo.retainedClaimBlocker(existing.qitem_id) : undefined });
  })();
}

/** Existing recovery custody takes precedence over a newly resolved topology fallback. */
function openEscalationOwner(deps: WakeLadderDeps, dedupTag: string): string | null {
  const found = deps.db.prepare(`SELECT qitem_id FROM queue_items WHERE state IN ('pending','in-progress','blocked')
    AND json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?) LIMIT 1`)
    .get(dedupTag) as { qitem_id: string } | undefined;
  const row = found ? deps.queueRepo.getById(found.qitem_id) : null;
  // An unaccepted legacy person carrier is not an orchestrator; reselect the existing fallback/visible route.
  return row && (!knownPerson(deps, row.destinationSession) || gatewayOwnsEscalation(deps, row)) ? row.destinationSession : null;
}

const PERMISSION_PROMPT_GUIDANCE = "Only the person can answer it, at that seat's prompt or where they answer its questions. Tell them what it asks; don't answer it for them.";

async function ensureEscalationRow(
  deps: WakeLadderDeps,
  dest: string,
  orch: string,
  members: Array<{ row: QueueItem; reason: string }>,
  reason: string,
  dedupTag = escalationDedupTag(dest),
  extraTags: string[] = [],
  /** Watchdog reminders refused at this seat's prompt: job id to the session that registered it. */
  jobs: ReadonlyMap<string, string> = new Map(),
  /** Routed work stuck at this seat's prompt (return-route.ts). Named, never taken over: their owners keep them. */
  waiting: readonly QueueItem[] = [],
  evidenceRef?: string,
): Promise<{ qitemId: string } | null> {
  if (deps.queueRepo.deliveryDrains.holds(dest) || deps.queueRepo.deliveryDrains.holds(orch)
    || members.some(m => deliveryHeld(deps.queueRepo, m.row))) return null;
  const existing = deps.db
    .prepare(
      `SELECT qitem_id FROM queue_items
        WHERE state IN ('pending','in-progress','blocked') AND tags LIKE ? LIMIT 1`,
    )
    .get(`%"${dedupTag}"%`) as { qitem_id: string } | undefined;
  if (existing) {
    const row = deps.queueRepo.getById(existing.qitem_id);
    const permissionHook = extraTags.some(t => t.startsWith(`${PROMPT_EPISODE_TAG}${dest}|permission-hook:`));
    const needsGuidance = permissionHook && row && !row.body.includes(PERMISSION_PROMPT_GUIDANCE);
    const transitions = needsGuidance ? deps.queueRepo.transitionLog.listForQitem(row.qitemId) : [];
    const publishPermissionGuidance = needsGuidance
      && !transitions.some(t => t.transitionNote?.includes(PERMISSION_PROMPT_GUIDANCE));
    // Guidance is independent of the title. Once someone has handled an alert, keep their title: a state write can
    // change it without a separate summary-change receipt. Only an untouched generated title is ours to replace.
    const replaceGeneratedTitle = publishPermissionGuidance && isOpenRigSender(row.sourceSession)
      && isUntouchedGeneratedTitle(row, transitions, LADDER_ACTOR, summary => summary.startsWith("Wake escalation: "));
    const addEvidence = permissionHook && evidenceRef && !row?.evidenceRef;
    if (row && (publishPermissionGuidance || addEvidence)) {
      // The owner keeps the park's timer and the claim's retained gate. This is metadata, not another state write.
      const events = deps.db.transaction(() => {
        const result = deps.queueRepo.updateWithinTransaction({ qitemId: row.qitemId, actorSession: LADDER_ACTOR,
          ...(replaceGeneratedTitle ? { summary: `Waiting on the person: ${reason}` } : {}),
          transitionNote: publishPermissionGuidance
            ? `Permission prompt observed: ${reason}\n${PERMISSION_PROMPT_GUIDANCE}`
            : "permission-hook evidence recorded" });
        if (addEvidence) {
          deps.db.prepare("UPDATE queue_items SET evidence_ref = ? WHERE qitem_id = ?").run(evidenceRef, row.qitemId);
          // This daemon-generated reference carries no writer's shared-root authority. Older fixtures predate that column.
          if (deps.db.prepare("SELECT 1 FROM pragma_table_info('queue_items') WHERE name = 'evidence_ref_roots'").get())
            deps.db.prepare("UPDATE queue_items SET evidence_ref_roots = NULL WHERE qitem_id = ?").run(row.qitemId);
        }
        return result.persistedEvents;
      })();
      deps.queueRepo.notifyCommitted(events);
    }
    const localFeed = permissionHook && orch === "human@kernel" && row?.destinationSession === orch;
    if (row && !gatewayOwnsEscalation(deps, row) && (permissionHook && row.destinationSession === dest
        || knownPerson(deps, row.destinationSession) && !localFeed)) {
      deps.queueRepo.routeToFallback(row.qitemId, knownPerson(deps, orch) && !permissionHook
        ? humanAlertCarrier(deps, dest, members[0]?.row.sourceSession) : orch,
        UNACCEPTED_CARRIER_REROUTE);
    }
    await refreshEscalationRowIfExists(deps, dest, members, dedupTag);
    return { qitemId: existing.qitem_id };
  }
  // The summary counts what the alert is about, routed goals waiting on the seat included, each row once: a routed goal
  // whose wake was also refused counts as a routed goal (the body still lists it under both). A count of none is left out
  // (a routed goal alone used to read "0 baton(s) stuck").
  const routed = new Set(waiting.map(w => w.qitemId));
  const batons = members.filter(m => !routed.has(m.row.qitemId)).length;
  const stuck = [
    ...(batons ? [`${batons} baton(s)`] : []),
    ...(jobs.size ? [`${jobs.size} watchdog reminder(s)`] : []),
  ].join(" and ");
  const counted = [
    ...(stuck ? [`${stuck} stuck at ${dest}`] : []),
    ...(waiting.length ? [`${waiting.length} routed goal(s) waiting on ${stuck ? "it" : dest}`] : []),
  ].join(" and ");
  // A permission prompt is a question for the person, not stuck work: its alert says so, and asks for it to be passed on,
  // never answered for them. Its tags stay the same, so every reader of prompt alerts still finds it.
  const forPerson = extraTags.some(t => t.startsWith(`${PROMPT_EPISODE_TAG}${dest}|permission-hook:`));
  const body = forPerson
    ? `WAITING ON THE PERSON (a permission prompt)\n` +
      `seat: ${dest}\n` +
      `reason: ${reason}\n` +
      `${PERMISSION_PROMPT_GUIDANCE}` +
      (members.length ? `\nwork waiting on the answer (${members.length}):\n${members.map((m) => `- ${m.row.qitemId}: ${m.row.summary ?? "outstanding work"}`).join("\n")}` : "") +
      (jobs.size ? `\nwatchdog reminders held at its prompt (${jobs.size}):\n${[...jobs.keys()].map(id => `- ${id}`).join("\n")}` : "") +
      (waiting.length ? `\nwork handed over with a return route, waiting on the answer (${waiting.length}):\n${waiting.map(w => `- ${w.qitemId}: ${w.summary ?? "routed work"}`).join("\n")}` : "") +
      `\nThe rows above keep their own obligations. Nothing is stuck: the seat goes on once the person answers.`
    : `WAKE ESCALATION (aggregated per destination)\n` +
    `destination: ${dest}\n` +
    `reason: ${reason}` +
    (members.length ? `\nstuck batons (${members.length}):\n${members.map((m) => `- ${m.row.qitemId}: ${m.row.summary ?? "outstanding work"} (${m.reason})`).join("\n")}` : "") +
    (jobs.size ? `\nwatchdog reminders refused at its prompt (${jobs.size}):\n${[...jobs.keys()].map(id => `- ${id}`).join("\n")}` : "") +
    (waiting.length ? `\nwork handed over with a return route, stuck at its prompt (${waiting.length}):\n${waiting.map(w => `- ${w.qitemId}: ${w.summary ?? "routed work"}`).join("\n")}` : "") +
    `\nThe rows above still carry their obligations exactly-once; this escalation is the wake, not the content.`;
  const route = !deps.resolveOrchestrator
    ? resolveEscalationOwner(deps.db, dest, target => deps.queueRepo.acceptsDestination(target)) : null;
  const oneHop = route?.outcome === "routed" && route.owner === orch;
  const created = await deps.queueRepo.create({
    sourceSession: OPENRIG_SENDER,
    destinationSession: orch,
    body,
    ...(evidenceRef ? { evidenceRef } : {}),
    summary: forPerson ? `Waiting on the person: ${reason}` : `Wake escalation: ${counted || dest} — ${reason}`,
    tags: [WAKE_ESCALATION_TAG, dedupTag,
      ...(oneHop ? [ESCALATION_HOP_TAG] : []), ...extraTags, ...members.map(m => recoveryTag(m.row.qitemId))],
    nudge: false, // delivery is the ladder's own rung attempt, recorded with its outcome
  });
  return { qitemId: created.qitemId };
}

export interface WakeLadderSchedulerDeps {
  runTick: () => Promise<WakeLadderTickResult>;
  tickIntervalMs?: number;
  setTimer?: (cb: () => void, ms: number) => NodeJS.Timeout;
  clearTimer?: (handle: NodeJS.Timeout) => void;
  onTickError?: (err: unknown) => void;
}

/** The standing loop — the watchdog-scheduler pattern (injected seams, runTickNow, no
 *  overlapping ticks), so the ladder is unit-drivable without timers. */
export class WakeLadderScheduler {
  private readonly deps: Required<Pick<WakeLadderSchedulerDeps, "runTick">> & WakeLadderSchedulerDeps;
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<unknown> | null = null;
  private shuttingDown = false;
  private started = false;

  constructor(deps: WakeLadderSchedulerDeps) {
    this.deps = deps;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.shuttingDown = false;
    this.scheduleNext();
  }

  async stop(): Promise<void> {
    this.shuttingDown = true;
    if (this.timer) {
      (this.deps.clearTimer ?? clearTimeout)(this.timer);
      this.timer = null;
    }
    if (this.inflight) await this.inflight.catch(() => {});
    this.started = false;
  }

  async runTickNow(): Promise<void> {
    if (this.inflight) {
      await this.inflight;
      return;
    }
    this.inflight = this.deps.runTick().finally(() => {
      this.inflight = null;
    });
    await this.inflight;
  }

  private scheduleNext(): void {
    if (this.shuttingDown) return;
    const ms = this.deps.tickIntervalMs ?? DEFAULT_WAKE_RETRY_INTERVAL_SECONDS * 1000;
    this.timer = (this.deps.setTimer ?? setTimeout)(() => {
      void this.runTickNow()
        .catch((err) => (this.deps.onTickError ?? console.error)(err))
        .finally(() => this.scheduleNext());
    }, ms);
  }
}
