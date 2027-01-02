import { registerAnswerQuestion, checkAnswerQuestionRetry, type AnswerConversation, type AnswerConversationCaller, type AnswerConversationFollowUp } from "./queue-answer-conversation.js";
import { isRosterReadyNotice } from "./roster-ready-notice.js";
import { queueDisplayText, QUEUE_DISPLAY_PREFIX_UNITS } from "./queue-display.js";
import { erasedIdKind, erasedStagedCreateMessage } from "./queue-erased-id.js";
import { RigDeliveryDrainStore } from "./rig-delivery-drain.js";
import { DRAFT_HELD_WAKE_RESULT, type PermissionPromptObservation, PROMPT_ALERT_TAG, WAKE_ESCALATION_TAG, readWakeLadderBackstop, resolveWakeRetryCap, resolveWakeRetryIntervalSeconds } from "./queue-wake-ladder.js";
import { LADDER_ATTEMPT_PREFIX } from "./queue-stuck-sweep.js";
import { urgentLineBy, withUrgentLine } from "./urgent-line.js";
import { quietCustodyBackstop, quietHoldCustody } from "./quiet-hold-custody.js";
import type Database from "better-sqlite3";
import { cooperativeReadFile, readRowsCooperatively } from "./execution-candidate-reader.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { recordedSeatAddress, pinQueueSeatOwners } from "./seat-address-identity.js";
import { slackSeatAddress, slackSeatNode } from "./gateway/slack/seat-identity.js";
import { constants } from "node:os";
import type { EventBus, NotifyRegister } from "./event-bus.js";
import { loadHumanRegistry, registeredPeople, resolveRegisteredHumanAddress, slackSubscriptionFor, withHumanAlertTag, type HumanFragment, type LoadResult } from "./gateway/human-registry.js";
import { DispatchBuffer } from "./gateway/dispatch-buffer.js";
import { loadRelayProfiles, type LoadRelayProfilesResult } from "./gateway/relay-config.js";
import { relayStatePaths, validateRelayOutboundEnvelope, type RelayPayloadCarry } from "./gateway/relay-outbound.js";
import { SeenStore } from "./gateway/slack/state-store.js";
import { getOpenRigHome } from "../openrig-compat.js";
import { readSharedChannelAddresses, resolveDefaultPerson, sharedChannelAddresses } from "./gateway/participants.js";
import { resolveExternal } from "./gateway/external-admission.js";
import type { AgentActivity, PersistedEvent } from "./types.js";
import {
  QueueTransitionLog,
  RELAY_OWNER_NOTIFICATION_ACCEPTED_PREFIX,
  RELAY_OWNER_NOTIFICATION_TRANSPORT_FAILED_PREFIX,
  formatRelayOwnerNotificationAccepted,
  formatRelayOwnerNotificationTransportFailed,
  parseRelayOwnerNotificationAccepted,
  parseRelayOwnerNotificationTransportFailed,
  type FormatRelayOwnerNotificationAcceptedInput,
  type FormatRelayOwnerNotificationTransportFailedInput,
  type OwnerNotificationLevel,
  type QueueTransition,
  type RecentQueueTransitionScope,
  type RelayOwnerNotificationReceipt,
  type RelayOwnerNotificationTransportFailure,
  DEFAULT_RECENT_TRANSITIONS_LIMIT,
  MAX_RECENT_TRANSITIONS_LIMIT,
} from "./queue-transition-log.js";

export {
  DEFAULT_RECENT_TRANSITIONS_LIMIT,
  MAX_RECENT_TRANSITIONS_LIMIT,
  RELAY_OWNER_NOTIFICATION_ACCEPTED_PREFIX,
  RELAY_OWNER_NOTIFICATION_TRANSPORT_FAILED_PREFIX,
  formatRelayOwnerNotificationAccepted,
  formatRelayOwnerNotificationTransportFailed,
  parseRelayOwnerNotificationAccepted,
  parseRelayOwnerNotificationTransportFailed,
  type FormatRelayOwnerNotificationAcceptedInput,
  type FormatRelayOwnerNotificationTransportFailedInput,
  type RelayOwnerNotificationReceipt,
  type RelayOwnerNotificationTransportFailure,
};

export type HumanIntent = "decision" | "update";

type LateAnswerRecipientStatus = "registered" | "ineligible" | Extract<LoadResult, { ok: false }>;

type LateAnswerRecord = {
  question_id: string;
  delivery_id: string;
  principal: string;
  lead: string;
  recipient: string;
  stopped: number;
  answer_transition_id: number | null;
  queued: number;
};

const LATE_ANSWER_PREFIX = "qitem-late-answer-";

/** #48: where a page of owed sender notices ended, in the selector's order. */
export interface OwedNoticeCursor { ts: string; rowid: number }

export const MC_OPERATION_TAG_PREFIX = "mc-operation:" as const;

export function mcOperationTag(operation: string): string {
  return `${MC_OPERATION_TAG_PREFIX}${operation}`;
}

export interface DecisionRevisionOptions {
  excludeOperationReply?: string | null;
}

export interface RecordRelayOwnerNotificationAcceptedInput extends FormatRelayOwnerNotificationAcceptedInput {
  qitemId: string;
  actorSession?: string;
  closeUpdate?: boolean;
  humanIntent?: HumanIntent | null;
}

export interface RecordRelayOwnerNotificationTransportFailedInput extends FormatRelayOwnerNotificationTransportFailedInput {
  qitemId: string;
  actorSession?: string;
}
import { DRAFT_HELD_ELIGIBLE_TAG, HELD_RETRY_NOT_ADMITTED, HELD_SENDER_NOTICE_PREFIX, STANDBY_WAKE_HELD_TAG, WAKE_INTENT_PREFIX, standingWithheldPaste, WITHHELD_INPUT_NOTICE_START, type DraftHeldPassEnd, type HeldPassEnd, type OutboxHandler, type OutboxEntry, type StandingWithheldPaste } from "./outbox-handler.js";
import type { LeftoverReading } from "./seat-delivery-guard.js";
import { readStandbyStop } from "./seat-standby.js";
import { keptMessageWake } from "./standby-send.js";
import { classifyColdStartStop } from "./seat-cold-start.js";
import { stopBeforeStart } from "./seat-stop-before-start.js";
import { resolveSessionNodeId } from "./queue-owner.js";
import { nodeExecutorStoppedReason } from "./node-inventory.js";
import { DRAFT_HELD_REOFFER_MS } from "./draft-held-reoffer.js";
/** A queue wake the draft-aware guard held for a draft in the input (#48). */
import { physicalSessionName, resolveCurrentSessionAddress, SessionRegistry } from "./session-registry.js";
import type { QueueWakeFacts } from "./draft-aware-delivery.js";
import { derivePickup, INBOX_CHECKIN_WRITE_INTERVAL_MS, isTerminalPickupState, readPickupCompaction, type PickupCompactionReader, type PickupReceipt } from "./queue-pickup.js";
import { withRecoveryIndex } from "./queue-recovery.js";
import { lastMeaningfulTransition, lastMeaningfulTransitionMany, meaningfulFor, readDependencyWaitView, readWaitingView, WaitingStatements, type DependencyWaitView, type WaitingView, type NetworkWait, type RemoteBlockerObservation, type WaitingActivityReader, type WaitingReads } from "./queue-waiting.js";
import { hostBlockerRef, isTypedGateBlocker, parseHostBlockerRef, typedGateBlockerPrefix } from "@openrig/work-rules/queue-blocker";
import type { RemoteBlockerItem } from "./remote-blocker.js";
import { networkContinuationBlocker } from "./network/network-continuation-blocker.js";
export { TYPED_GATE_BLOCKER_PREFIXES, isTypedGateBlocker, typedGateBlockerPrefix } from "@openrig/work-rules/queue-blocker";
import { isOpenRigSender, OPENRIG_SENDER, wrapPaneEnvelope, type PersonDiscovery } from "../lib/pane-envelope.js";
import { isBoundTerminalSeat, isTerminalSeat } from "./terminal-seat.js";
import { renderQueueHandoffNudge } from "./queue-nudge-text.js";
import { getSelfHostId } from "./hosts/fanout-contract.js";
import { parseSessionName, isHumanSeatSessionRef } from "./session-name.js";
import { isEpisodeRelay, isIssuedConversationAddress, RELAY_CLAIMED_PREFIX, RELAY_FOR_PREFIX, RELAY_KEY_PREFIX, RELAY_TAG, splitRoute } from "./return-route.js";
import { isSelfRoutedAddress } from "./issued-conversation-address.js";
import { nativeAskPastWindow, nativePermissionHook, nativeWindowEndedNote, nativeWordsForConversation, plainYesOrNo, runnerAnswerPassedNoticeId, runnerPermissionOrigin, stagedSuccessorGeneration, WORDS_PASSED_NOTE } from "./runner-permissions.js";
import { TEXT_PROVENANCE } from "./gateway/text-route-store.js";
import { isHostPairingAsk } from "./hosts/pairing-ask.js";
import { shellQuote } from "../adapters/shell-quote.js";
import { renderRelayedAnswers, askStillAsks, type DirectAnswer, type RelayJournal, type RelayAnswerWrite, type RelayedAnswerReceipt, type ReturnedRelayAnswer } from "./relayed-answers.js";
import { keptDestination, keptDestinationLabel, keptHandoffNote, keptHandoffRecordOf, keptHandoffRecordUnreadable, keptSuccessorFields, sameKeptDestination } from "./queue-erasure.js";
import { KEPT_HANDOFF_NOTE_PREFIX } from "./queue-transition-log.js";
import { parseReplyToChoice, parseArrivalThread, parseReplyToThreadMissing, formatReplyToChoice, describeReplyToFallback, REPLY_TO_CHOICE_ACTOR, type ReplyToChoice } from "./reply-to-choice.js";
import { classifyDestination, recordsNoWakeRoute, type DestinationClass } from "./gateway/destination-resolver.js";
import { isAbsolute, join } from "node:path";
import { SettingsStore } from "./user-settings/settings-store.js";
import { hostedMembersAt, hostedWakeFor, isHostedMemberAt, type RosterMember, type RosterWake } from "./rosters.js";
import { memberCheckInStatus, readWakeOutcome, type MemberCheckIn } from "./connection-contract.js";
import { hostedRingMayHaveArrived, ringHostedWake } from "./hosted-wake.js";
import { effectiveGateRoles, gateRolesOf, isGateTag } from "./gate-predicate.js";
import {
  computeClosureRequiredAt,
  validateClosure,
  type ClosureReason,
} from "@openrig/work-rules/hot-potato-enforcer";
import { validateHumanPark, validateHumanRoute } from "@openrig/work-rules/human-route-enforcer";
import {
  QueueWakeRepository,
  USAGE_LIMIT_BLOCKER_TAG,
  type ParkWakeStatus,
} from "./queue-wake-repository.js";
import { AUTO_REGISTERED_POLICIES, WatchdogJobsRepository, isGeneratedContinuityWatch, type WatchdogJob } from "./watchdog-jobs-repository.js";
import { DECLARED_RETIRED_REASONS, RIG_DOWN_STOP_REASON } from "./declared-watchdogs.js";
import { nextDueAt as nextJobDueAt } from "./watchdog-due.js";
import { isNode, parse as parseYaml, parseDocument, visit, type Document, type Node as YamlNode, type YAMLMap } from "yaml";
import { retargetReminderSpec, sameValue, withoutAnchors } from "./yaml-spec-edit.js";
import { parseWatchdogSpec, watchdogJobTarget } from "./watchdog-policy-engine.js";
import { periodicReminderSpecProblem } from "./policies/periodic-reminder.js";
import { NOTED_ON_QUEUED_ROW, QUEUED_AS_ROW, isQueueOnlyDeliveryCode } from "./watchdog-history-log.js";
import { parkedRowNotePrefix, queuedAsRowNote } from "./park-wake-text.js";
import { armQueueWait, backOffQueueWait, refreshQueueWaits, evaluateQueueWait, retargetQueueWait, isQueueWait } from "./queue-wait-backoff.js";
import { parseHumanQuestions, unansweredQuestions, describeTypedReplyPlacement, formatHumanAnswers, humanAnswerText, type HumanQuestion, type HumanAnswers, type TypedHumanReply, type RecordHumanAnswerResult } from "@openrig/work-rules/human-questions";
/** A step: a question its asker filed with an option of id "done" (an ask of steps is ticked off one step at a time). */
export const isStepQuestion = (q: HumanQuestion): boolean => q.options.some((o) => o.id === "done");
import { slackMicros } from "./gateway/slack/state-store.js";
import { askBackRoute, RUNNER_CLOSE_WAITS, terminalAnswerMeaning } from "./receiver-context.js";
import { runSyncSite, runSyncSiteWhenSlow } from "./sync-site-wrap.js";
import { resolveSeatKind, seatProcessOwner } from "./seat-kinds.js";
import { DeliveryGuardError, resolveGuardTarget } from "./seat-delivery-guard.js";
import { anyWakeWindowSet, readWakeWindowMs, WAKE_WINDOW_MAX_MEMBERS } from "./seat-wake-window.js";

/** #4490: one open wake window of a seat (see QueueRepository.holdForWakeWindow). */
interface WakeWindow {
  members: string[];
  timer?: ReturnType<typeof setTimeout>;
}

/** A direct ask's answer row ID: from the ask, or from the ask and the park episode its answer belongs to. */
/** The row holding a person's typed answer to an ask: one per ask, or per parked episode (`<ask>:<transitionId>`). */
export function humanAnswerId(askId: string, episodeKey?: string): string {
  return `qitem-human-answer-${createHash("sha256").update(episodeKey ? `${askId}\n${episodeKey}` : askId).digest("hex").slice(0, 20)}`;
}

/** A row's nudge result when its wake couldn't be staged: the row stands, and its wake is owed. */
/** Owed held-sender notices: byte-identical to idx_outbox_entries_owed_held_sender_notice's WHERE (migration 226), so the
 *  wake ladder's per-tick read uses that partial index instead of every pending and failed outbox entry. 19 is the length
 *  of HELD_SENDER_NOTICE_PREFIX (a test pins both). */
export const OWED_HELD_SENDER_NOTICE_ROWS = "substr(outbox_id, 1, 19) = 'held-sender-notice-' AND delivery_state IN ('pending','failed')";
const OWED_HELD_SENDER_NOTICE_INDEX = "idx_outbox_entries_owed_held_sender_notice";
const owedHeldSenderNoticesSql = (from: string) => `SELECT rowid, outbox_id, destination_session, audit_pointer, delivery_state, ts_dispatched
    FROM ${from}
   WHERE ${OWED_HELD_SENDER_NOTICE_ROWS}
     AND (? IS NULL OR ts_dispatched > ? OR (ts_dispatched = ? AND rowid > ?))
   ORDER BY ts_dispatched, rowid LIMIT ?`;
/** A page of owed held-sender notices after a (ts_dispatched, rowid) cursor, oldest first. Left to choose, SQLite picks the
 *  delivery-state index over the partial one, so INDEXED BY holds it there. */
export const OWED_HELD_SENDER_NOTICES_SQL = owedHeldSenderNoticesSql(`outbox_entries INDEXED BY ${OWED_HELD_SENDER_NOTICE_INDEX}`);
/** Owed wake intents: byte-identical to idx_outbox_entries_owed_wake_intent's WHERE (migration 238). 12 is the length of
 *  WAKE_INTENT_PREFIX (a test pins both). */
export const OWED_WAKE_INTENT_ROWS = "substr(outbox_id, 1, 12) = 'wake-intent-' AND delivery_state IN ('pending','failed','indeterminate')";
/** A returned result's other owed wake intents for one destination, in outbox_id order: the group claim's peers. Through
 *  the partial index it reads only the destination's owed wake intents, not every entry ever sent to it. */
export const WAKE_INTENT_GROUP_PEERS_SQL = `SELECT outbox_id FROM outbox_entries
   WHERE ${OWED_WAKE_INTENT_ROWS} AND destination_session = ?
     AND EXISTS (SELECT 1 FROM json_each(outbox_entries.tags) WHERE value = ?)
   ORDER BY outbox_id`;
/** The same page on a database migrated without 226 (a fixture that builds the outbox inline): same rows, unindexed. */
const OWED_HELD_SENDER_NOTICES_UNINDEXED_SQL = owedHeldSenderNoticesSql("outbox_entries");
const WAKE_NOT_RETAINED = "failed:wake not retained: ";
/** The notice a seat gets when it starts running again with rows whose wake failed (noticeMissedWakes). */
export const MISSED_WAKE_NOTICE_TAG = "missed-wake-notice";
/** A missed-wake notice's record of each row it covers, so a row is listed once. */
export const MISSED_WAKE_COVERS_PREFIX = "missed-wake-of:";

import { QUEUE_STATES, TERMINAL_QUEUE_STATES, isTerminalState, isHandoffKeptState, isBlockerLive,
  REOPEN_GUARDED_STATES, type QueueState } from "@openrig/work-rules/queue-states";
export { QUEUE_STATES, TERMINAL_QUEUE_STATES, isTerminalState, HANDOFF_KEPT_STATES, isHandoffKeptState, ACTIVE_QUEUE_STATES,
  isBlockerLive, REOPEN_GUARDED_STATES, type QueueState } from "@openrig/work-rules/queue-states";
import { blockerReleasesWaiters, closureFieldsRefusal, CORE_CLAIM_POLICY, decideBlocker, decideBlockerClosed, decideClaim,
  decideCreate, reopenRefusal, type WorkItem } from "@openrig/work-rules/queue-decisions";
import { WORK_ITEM_COLUMNS, workItemOf, workItemOfRow, type WorkItemRow } from "./work-rules-item.js";

function appendClosingResolution(previous: string | null, outcome: string | undefined): string | null {
  if (typeof outcome !== "string" || !outcome.trim()) return previous;
  return previous ? `${previous}\n${outcome}` : outcome;
}

/** The notice the seat holding a source gets when a cross-host handoff delivered a successor and the source kept its state: only what the
 *  record holds (the destination, the host and the successor id) and the source's id and state. */
function keptHandoffNoticeBody(qitemId: string, state: string, record: Pick<KeptHandoffRecord, "toSession" | "hostId" | "successorId">): string {
  return `A handoff of ${qitemId} to ${keptDestinationLabel(record.toSession)} on ${record.hostId} delivered ${record.successorId} there, but ${qitemId} read ${state} when this was checked and was not closed as a handoff: the work is not marked as moved. Check whether ${record.successorId} on ${record.hostId} is still wanted.`;
}

/** What a cross-host handoff that left its source in a kept state recorded: where it sent the work, on which host, the id the receiver
 *  returned, whether a redirect of the source had come after the forward began (`late`), and the receiver's identity (see `KeptHandoffFields`).
 *  The fields are separate, so a destination shaped like a queue id is never read as a successor. */
export interface KeptHandoffRecord { transitionId: number; toSession: string; hostId: string; successorId: string; late: boolean; receiver: string }

/** #96 — a Slack reply routes to the item that owns the thread root, so a later update may
 *  share that thread only while no reply there could answer a human decision. Deliberately
 *  BROADER than what makeHumanReplyResolver resolves today (it errs toward posting top-level): any
 *  active human-destined decision, or a row blocked on any human-class seat right now. A
 *  resolved park returns to in-progress; blocked_on alone (which the resolve verb documents
 *  keeping as provenance) is never a live gate. */
export function hasLiveHumanGate(item: {
  humanIntent?: string | null;
  state: string;
  destinationSession: string;
  blockedOn: string | null;
}): boolean {
  if (item.humanIntent === "update") return false;
  if (item.state === "blocked" && item.blockedOn && isHumanSeatSessionRef(item.blockedOn)) return true;
  return isBlockerLive(item.state) && isHumanSeatSessionRef(item.destinationSession);
}

const AUTO_UNPARK_WAKE_TAG = "queue:auto-unpark:blocker";
/** A durable wake OpenRig's own scheduling triggered (an auto-unpark, a row OpenRig creates), not an agent's create or
 *  handoff: it keeps that source when it's replayed later. Send, broadcast, queue create and the cross-host forward never
 *  set it from a request; the trusted local outbox recorder (/api/queue/outbox/record) accepts caller tags by design. */
const WAKE_TRIGGER_OPENRIG_TAG = "queue:wake-trigger:openrig";
/** The wake telling a claimer that a cross-host handoff overrode its claim (#2631): it's about a row closed by design. */
const CLAIM_OVERRIDDEN_WAKE_PREFIX = `${WAKE_INTENT_PREFIX}claim-overridden-`;
/** The first id after every such wake's, so a range on the outbox's primary key finds them all and nothing else. */
const CLAIM_OVERRIDDEN_WAKE_END = `${WAKE_INTENT_PREFIX}claim-overridden.`;
/** Byte-identical to the WHEREs of migration 240's partial indexes, so a read that includes one walks only those rows. */
const PENDING_WAKE_INTENT = "delivery_state = 'pending' AND substr(outbox_id, 1, 12) = 'wake-intent-'";
const OPEN_CLAIM_OVERRIDDEN_WAKE = "delivery_state IN ('pending','failed','indeterminate') AND substr(outbox_id, 1, 29) = 'wake-intent-claim-overridden-'";
const WAKE_DRAIN_INDEXES = ["idx_outbox_entries_pending_wake_intent", "idx_outbox_entries_open_claim_overridden_wake",
  "idx_outbox_entries_audit_pointer", "idx_queue_items_state"];
/** One page of open wake intents after the drain's cursor, up to its horizon. */
/** Whether a seat (any of its `n` addresses) has a wake still pending, never sent, for one of its pending rows: the check a
 *  running or idle reading runs before it drains them. CROSS JOIN keeps the seat's own pending rows first, through
 *  idx_queue_items_destination_state: left to choose, SQLite walks every pending outbox entry through the delivery-state
 *  index instead (tens of ms on a busy machine, at every reading). */
export const seatPendingWakeCheckSql = (n: number): string => `SELECT 1 FROM queue_items q
    CROSS JOIN outbox_entries o ON o.audit_pointer = q.qitem_id AND o.destination_session = q.destination_session
  WHERE q.destination_session IN (${Array.from({ length: n }, () => "?").join(",")}) AND q.state = 'pending'
    AND substr(o.outbox_id, 1, ?) = ? AND o.delivery_state = 'pending' LIMIT 1`;
const OPEN_WAKE_INTENT_PAGE = `o.rowid > ? AND o.rowid <= ? AND substr(o.outbox_id, 1, ?) = ?
          AND o.delivery_state IN ('pending','failed','indeterminate')
          AND json_extract(o.guard_delivery,'$.runner') IS NULL AND json_extract(o.guard_delivery,'$.nativeRequestId') IS NULL`;
/** A reroute's wake: `wake-intent-fallback-<transitionId>`, keyed on the reroute's transition (routeToFallback). When
 *  another entry already holds that id (a row created with the id `fallback-<transitionId>` has it as its create wake),
 *  the wake is `wake-intent-fallback-<transitionId>:<k>`, the first such id the outbox doesn't hold. */
const FALLBACK_WAKE_PREFIX = `${WAKE_INTENT_PREFIX}fallback-`;
/** The transition a reroute's wake is keyed on, from its id (either form above); NaN for any other id. */
function fallbackWakeTransition(outboxId: string): number {
  const key = /^(\d+)(?::\d+)?$/.exec(outboxId.slice(FALLBACK_WAKE_PREFIX.length));
  return outboxId.startsWith(FALLBACK_WAKE_PREFIX) && key ? Number(key[1]) : Number.NaN;
}
/** An unpark's wake: `wake-intent-blocker-<transitionId>`, keyed on the transition that made the row pending again. */
const BLOCKER_WAKE_PREFIX = `${WAKE_INTENT_PREFIX}blocker-`;
/** On a wake intent whose ring a hosted member's trigger accepted: recovery doesn't ring that intent again. */
const HOSTED_WAKE_ACCEPTED_TAG = "queue:hosted-wake-accepted";
/** A first failed intent with typed no-input proof permits one return retry; a claim consumes it. */
const WAKE_PRE_INPUT_FAILURE_TAG = "queue:wake-pre-input-failure";

/** Who triggered a wake, which is its source at the seat's interruption level: an agent's create or handoff nudge, or
 *  OpenRig's own scheduling on an agent's row (ladder retries, an auto-unpark, boot recovery, health re-presentation). */
export type WakeTrigger = "agent" | "openrig";
const AUTO_UNPARK_BLOCKER_TAG_PREFIX = "queue:auto-unpark:blocker-ref:";
const autoUnparkLine = (blockerQitemId: string, qitemId: string): string =>
  `Blocker ${blockerQitemId} resolved; parked qitem ${qitemId} is pending. Resume the recorded continuation and update the row.`;

/** The text of wakes that go in one send. #3896: the unpark wakes of rows parked on one blocker name the blocker once,
 *  then the rows, when their frozen envelopes differ only in the row (same sender, stamp and urgency); any other member
 *  keeps its own body. Each member still records its own outcome. */
function joinWakeBodies(members: readonly OutboxEntry[]): string {
  const merged = new Map<string, { blocker: string; head: string; tail: string; rows: string[] }>();
  const parts: Array<string | { key: string }> = [];
  for (const entry of members) {
    const blocker = entry.tags?.includes(AUTO_UNPARK_WAKE_TAG)
      ? entry.tags.find((tag) => tag.startsWith(AUTO_UNPARK_BLOCKER_TAG_PREFIX))?.slice(AUTO_UNPARK_BLOCKER_TAG_PREFIX.length)
      : undefined;
    const line = blocker && entry.auditPointer ? autoUnparkLine(blocker, entry.auditPointer) : undefined;
    const at = line ? entry.body.indexOf(line) : -1;
    if (!blocker || !line || at === -1 || entry.body.indexOf(line, at + 1) !== -1) { parts.push(entry.body); continue; }
    const head = entry.body.slice(0, at);
    const tail = entry.body.slice(at + line.length);
    const key = JSON.stringify([blocker, head, tail]);
    const group = merged.get(key);
    if (group) { group.rows.push(entry.auditPointer!); continue; }
    merged.set(key, { blocker, head, tail, rows: [entry.auditPointer!] });
    parts.push({ key });
  }
  return parts.map((part) => {
    if (typeof part === "string") return part;
    const { blocker, head, tail, rows } = merged.get(part.key)!;
    const text = rows.length === 1 ? autoUnparkLine(blocker, rows[0]!)
      : `Blocker ${blocker} resolved; ${rows.length} parked qitems are pending:\n${rows.map((row) => `- ${row}`).join("\n")}\nResume each row's recorded continuation and update the row.`;
    return head + text + tail;
  }).join("\n");
}

/** The actor on the transition routeToFallback writes; the row's own history is how a later reroute finds the line it wrote. */
const FALLBACK_ACTOR = "system:queue-fallback";
/** A transition that is an explicit redirect of a source: the reroute's own actor, with no identity provenance (a caller's request carries one). */
function isQueueRedirect(t: { actorSession: string; identityProvenance?: string | null }): boolean {
  return t.actorSession === FALLBACK_ACTOR && t.identityProvenance === null;
}

/** The actor of the one-shot park timer a seat move re-arms for the destination (#4420). */
export const SEAT_MOVE_ACTOR = "system:seat-move-work";
/** #4420: the seat name a seat move's dry run re-arms a timer for, to check the rewrite; no seat is named this. */
const SEAT_MOVE_PROBE_SESSION = "seat-move-check@openrig";

/** #4420: what a moved in-progress row's move says, in the reason its transition and resolution line carry: the work may
 *  already be under way at the source, and how to check. */
export function seatMoveReconcileText(sourceSession: string, qitemId: string): string {
  const id = commandArgument(qitemId);
  return `in progress at ${sourceSession}: it may already be running or partly done there; read the move with`
    + ` rig queue transitions --full ${id}, the row with rig queue show ${id}, and the prior work with rig transcript ${commandArgument(sourceSession)}`;
}

/** A value as the last argument of a printed command, so the command can be pasted: one shell word (quoted unless it is
 *  plain), after `--` when it starts with a hyphen and would otherwise read as an option. */
function commandArgument(value: string): string {
  const word = /^[A-Za-z0-9._@:\/+=-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
  return value.startsWith("-") ? `-- ${word}` : word;
}

/** #4420: one open row of a seat move, with the facts the move depends on and what it does to the row. */
export interface SeatMoveMember {
  qitemId: string;
  state: "pending" | "in-progress" | "blocked";
  destinationSession: string;
  claimedAt: string | null;
  claimGeneration: string | null;
  /** The blocker as the row holds it, for a preview only; a move's records keep its digest, so erasure leaves no copy. */
  blockedOn?: string | null;
  blockedOnDigest: string | null;
  wake: { kind: string; ref: string; phase: string; live: boolean; deliveryStatus: string | null } | null;
  /** A dry run's digest of this member's facts; a plan member must still match it (seat-move-work.ts). */
  check?: string;
  action:
    | { kind: "move"; wake: "pending_wake" | "reconcile_note" | "none" | "blocker_follows" | "repeating_wait_follows" | "watchdog_follows" | "rearm_one_shot" | "one_shot_used" | "one_shot_uncertain";
        deadline?: string; retireOccurrences?: string[];
        /** A re-armed one-shot: a digest of the timer's stored spec, so an edit after the preview (its reminder text, say) is
         *  a change. A plan or manifest from before this has none. */
        specDigest?: string }
    | { kind: "skip"; reason: string };
}

/** #4420: the pending row a seat move makes for the destination when it carries in-progress rows. */
export interface SeatMoveNotice {
  qitemId: string;
  /** A retry of the move: the row an earlier call with this move id made, as the move recorded it. */
  alreadyRecorded?: boolean;
  /** That row was erased since; it isn't made again. */
  erased?: boolean;
}

/** #4479 round 3: the source's queue addresses that another seat (archived, or an earlier one that ran) also derives,
 *  each with those seats; rows there are taken only when their claim generation is the source node's. */
export interface SeatMoveSharedAddresses { nodeId: string; addresses: Array<{ address: string; with: string[] }> }

/** #4420: one active watchdog job whose target or live row attachment is relevant to a seat move. */
export interface SeatMoveJobMember {
  jobId: string;
  policy: string;
  /** Stored watchdog_jobs.target_session used by the conditional writer. */
  targetSession: string;
  /** Effective recipient (the spec target except for policies that target the watched seat). */
  recipientSession: string;
  specHash: string;
  attachments: string[];
  /** A dry run's digest of this job's facts; a plan job must still match it (seat-move-work.ts). */
  check?: string;
  action: { kind: "move" } | { kind: "skip"; reason: string };
}

export interface SeatMoveLastOccurrence {
  status: "delivered" | "retained" | "indeterminate" | "failed" | "not_yet_due";
  targetSession?: string;
  occurrenceId?: string;
  /** When the scheduler next evaluates the job; absent when it is due now or that time can't be shown as a date. */
  nextDueAt?: string;
}

export interface SeatMoveJobOutcome {
  jobId: string;
  outcome: "moved" | "skipped";
  reason?: string;
  targetSession?: string;
  lastOccurrence?: SeatMoveLastOccurrence;
  alreadyRecorded?: boolean;
}

/** #4420: what a seat move did to one member. */
export interface SeatMoveOutcome {
  qitemId: string;
  outcome: "moved" | "skipped";
  reason?: string;
  state?: string;
  transitionId?: number;
  wake?: string;
  wakeIdTaken?: boolean;
  rearmedJobId?: string;
  replacedJobId?: string;
  alreadyRecorded?: boolean;
  /** A moved in-progress row: the work may be under way at the source, and how to check (seatMoveReconcileText). */
  reconcile?: string;
  /** Proved-unsent occurrences of the old one-shot that the move retired before it re-armed the timer. */
  retiredOccurrences?: string[];
}

/** #5094: whether an attached watchdog job will never wake its row again, so the row may move without it. Not
 *  active is too broad: a declared job `rig down` stopped resumes at the next `rig up`, and one retired because its
 *  rig was archived or deleted, or its member removed, is revived on a later start (declared-watchdogs.ts), and a
 *  move made while the rig is down would strand that wake at the source. A job that can't be found reads as unknown,
 *  not final, so its row keeps the skip it had before #5094. */
function seatMoveJobIsFinal(job: WatchdogJob | null): boolean {
  if (!job) return false;
  if (job.state === "stopped") return job.terminalReason !== RIG_DOWN_STOP_REASON;
  if (job.state === "terminal") return !(DECLARED_RETIRED_REASONS as readonly string[]).includes(job.terminalReason ?? "");
  return false;
}

/** What changed in a seat move job: its policy, target, spec, current attachments and eligibility. */
export function seatMoveJobChange(planned: SeatMoveJobMember, now: SeatMoveJobMember | undefined | null): string | null {
  // A job the plan keeps stays whatever its owner does to it (a repeating wait rewrites its spec after each delivery):
  // only a job that would now move is a change.
  if (planned.action.kind === "skip") return now?.action.kind === "move" ? "eligibility changed" : null;
  if (!now) return "job is no longer an active candidate or live attachment";
  if (planned.policy !== now.policy) return `policy changed from ${planned.policy} to ${now.policy}`;
  if (planned.targetSession !== now.targetSession || planned.recipientSession !== now.recipientSession) return "target changed";
  if (planned.specHash !== now.specHash) return "spec changed";
  if (canonicalJson(planned.attachments) !== canonicalJson(now.attachments)) return "attached rows changed";
  if (canonicalJson(planned.action) !== canonicalJson(now.action)) return "eligibility changed";
  return null;
}

/** What changed in a seat move member, read against the same row now, or null when nothing the move depends on did: its
 *  state, blocker, claim (time and generation), wake (kind, ref, phase, delivery status) and planned action (a timer deadline
 *  included). Shared by the plan check and the member transaction, so a retry never moves a row on stale facts (#4420). */
export function seatMoveMemberChange(planned: SeatMoveMember, now: SeatMoveMember | undefined | null): string | null {
  if (!now) return "no longer one of the source's open rows";
  if (now.state !== planned.state) return `state ${planned.state} -> ${now.state}`;
  if (now.blockedOnDigest !== planned.blockedOnDigest) return "blocker changed";
  if (now.claimedAt !== planned.claimedAt || now.claimGeneration !== planned.claimGeneration) return "claim changed";
  if ((now.wake?.kind ?? null) !== (planned.wake?.kind ?? null) || (now.wake?.ref ?? null) !== (planned.wake?.ref ?? null)
    || (now.wake?.phase ?? null) !== (planned.wake?.phase ?? null)
    || (now.wake?.deliveryStatus ?? null) !== (planned.wake?.deliveryStatus ?? null) || (now.wake?.live ?? null) !== (planned.wake?.live ?? null)) {
    return "wake changed";
  }
  // A plan or accepted manifest from before the action carried the timer's spec digest has none: compared as it was, so
  // its retry still works; the spec isn't checked for it.
  const nowAction = now.action.kind === "move" && planned.action.kind === "move" && planned.action.specDigest === undefined
    ? (({ specDigest: _omit, ...rest }) => rest)(now.action) : now.action;
  // A move accepted by the version before jobs could move skipped a row its attached watchdog job wakes, in that version's
  // words: with the row and its wake unchanged (checked above), it is still the same skip (#4420).
  if (planned.action.kind === "skip" && now.action.kind === "skip" && planned.wake?.kind === "watchdog"
    && planned.action.reason === earlierWatchdogSkipReason(planned.wake.ref)) return null;
  // A row planned to move on its event gate alone, its watchdog wake non-live and the job final, that now skips
  // or moves with its watchdog following, with the same wake facts: the job was resumed after the plan. A fired
  // non-repeating wake stays non-live through the resume, so the wake comparison above cannot see it; the wake is
  // still what changed (#5094).
  if (planned.action.kind === "move" && planned.action.wake === "none" && planned.wake?.kind === "watchdog"
    && planned.wake.live === false
    && (now.action.kind === "skip" || (now.action.kind === "move" && now.action.wake === "watchdog_follows"))) return "wake changed";
  if (canonicalJson(nowAction) !== canonicalJson(planned.action)) return "planned action changed";
  return null;
}

/** The skip reason the version before jobs could move gave a row its attached watchdog job wakes. */
const earlierWatchdogSkipReason = (jobId: string) =>
  `attached watchdog job ${jobId} wakes this row; move or detach it first (moving jobs comes in a later version)`;

/** JSON with object keys in sorted order, so two equal values compare equal whatever order a tool wrote their keys in. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : v);
}

/** Whether `next`, a re-armed timer's spec, is `prior` as the watchdog reads it apart from its target, and its target is
 *  `session`: it parses and passes the reminder policy's spec check, the watchdog reads `session` as its target (the
 *  spec's own, else the job's), and every other value is the same, of the same type (a date isn't its text, a set
 *  isn't a list). A move never writes a timer that fails this; it skips the row instead. */
function sameReminderApartFromTarget(prior: string, next: string, session: string): boolean {
  try {
    const parsed = parseWatchdogSpec(next);
    if (periodicReminderSpecProblem(parsed)) return false;
    if (watchdogJobTarget({ policy: "periodic-reminder", targetSession: session }, parsed.target).session !== session) return false;
    const { target: _old, ...before } = (parseYaml(prior) ?? {}) as Record<string, unknown>;
    const { target: _new, ...after } = (parseYaml(next) ?? {}) as Record<string, unknown>;
    return sameValue(before, after);
  } catch {
    return false;
  }
}

/** #4420: a blocked row's owed one-shot park timer, set to be re-armed for its new owner (QueueRepository.owedOneShot): the
 *  timer, its spec there, the spec for the rows still waiting on it at the source (none to change: undefined), and the
 *  failed occurrences to retire. */
interface OwedOneShot { prior: WatchdogJob; spec: string; sourceSpec: string | undefined; retire: readonly string[] }

/** What a row's park wake became when OpenRig moved the row with its wait (`keepWait`): `kept` (its blocker's wake, or a
 *  repeating wait that follows the row where it is), `rearmed` (its one-shot, set again for the new owner with the same
 *  deadline), `replaced` (it couldn't go as it was, for `reason`, so an ordinary one-shot for the new owner takes its place,
 *  due at `dueAt`, or at once when that has passed), or `none` (it had no live wake, so what it waits on is what releases
 *  it, as before). */
export type KeptWake = { kind: "kept" | "rearmed" | "none" } | { kind: "replaced"; reason: string; dueAt: string };

/** How a row's live park wake goes with it to a new owner (QueueRepository.keptWakePlan): what a `KeptWake` records. */
type KeptWakePlan = { kind: "none" } | { kind: "blocker" } | { kind: "follows" } | { kind: "rearm"; owed: OwedOneShot }
  | { kind: "replace"; reason: string; intervalSeconds: number; startedAt: string };

/** The spec a park timer is re-armed with for `session`, or null when the rewrite would change anything but the target
 *  (sameReminderApartFromTarget). */
function rearmedSpec(specYaml: string, session: string): string | null {
  try {
    const next = retargetReminderSpec(specYaml, session);
    return sameReminderApartFromTarget(specYaml, next, session) ? next : null;
  } catch {
    return null;
  }
}

/** Sets `key` of `map` to the string `value`, as a plain string with no tag or anchor (a `!!null` tag would read it as
 *  null). An alias of the node it replaces gets a copy of that node's value instead, so whatever read the old value
 *  through an alias reads the same. */
function setString(doc: Document, map: Document | YAMLMap, key: string, value: string): void {
  const old = map.get(key, true);
  if (isNode(old) && old.anchor) {
    visit(doc, { Alias(_key, alias) { return alias.resolve(doc) === old ? withoutAnchors(old.clone() as YamlNode) : undefined; } });
  }
  map.set(key, doc.createNode(value));
}

/** A park timer's reminder text where the periodic-reminder policy reads it: the top-level message, else
 *  `context.message`. */
function reminderMessageOf(specYaml: string): unknown {
  const spec = (parseYaml(specYaml) ?? {}) as Record<string, unknown>;
  if (spec.message !== undefined && spec.message !== null) return spec.message;
  return (spec.context as Record<string, unknown> | null | undefined)?.message;
}

/** A park timer's spec with its top-level message, which the policy reads before `context.message`, set to `message`.
 *  The rest, `context` with any YAML alias or anchor, stays as written; an alias of the old message keeps its value. */
function withReminderMessage(specYaml: string, message: string): string {
  const doc = parseDocument(specYaml);
  setString(doc, doc, "message", message);
  return String(doc);
}

/** The spec of a shared one-shot left at the source, its reminder set to `message`, or null when the rewrite would change
 *  anything else (#4479 round 3, case 2). As for the destination (sameReminderApartFromTarget): it parses and passes the
 *  reminder policy's spec check, the watchdog still reads the same target (the spec's own, else the job's), it reads
 *  `message` as the reminder, and every other value is the same, of the same type. */
function renamedReminderSpec(specYaml: string, message: string, targetSession: string): string | null {
  try {
    const next = withReminderMessage(specYaml, message);
    const job = { policy: "periodic-reminder", targetSession };
    const parsed = parseWatchdogSpec(next);
    if (periodicReminderSpecProblem(parsed)) return null;
    if (watchdogJobTarget(job, parsed.target).session !== watchdogJobTarget(job, parseWatchdogSpec(specYaml).target).session) return null;
    if (reminderMessageOf(next) !== message) return null;
    const { message: _old, ...before } = (parseYaml(specYaml) ?? {}) as Record<string, unknown>;
    const { message: _new, ...after } = (parseYaml(next) ?? {}) as Record<string, unknown>;
    return sameValue(before, after) ? next : null;
  } catch {
    return null;
  }
}

type QueueNote = { actorSession: string; ts: string; transitionNote: string };

function notePreview({ actorSession, ts, transitionNote }: QueueNote) {
  const text = Array.from(transitionNote.trim().replace(/\s+/g, " "));
  const excerpt = text.length > 120 ? text.slice(0, 119).join("") + "…" : text.join("");
  return { actorSession, ts, excerpt };
}

const FIXED_ANSWER_RECEIPTS = new Set([
  "RELAYED answer set returned to the asking seat",
  "Direct correction to a RELAYED answer",
  "Direct reply returned without placing it",
  "RELAYED answer recorded",
  "Direct answer recorded",
]);

/** Where the JSON array `text` begins with ends (the index after its closing bracket), read in one pass that skips the brackets
 *  inside its strings; -1 when it doesn't begin with one or never closes. */
function jsonArrayEnd(text: string): number {
  if (!text.startsWith("[")) return -1;
  let depth = 0, inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return i + 1;
  }
  return -1;
}

/** Older transitions store supplied text and generated receipts in the same column. */
function couldBeQueueNoteReceipt({ actorSession, transitionNote }: QueueNote): boolean {
  if (transitionNote === "summary updated" || FIXED_ANSWER_RECEIPTS.has(transitionNote)
    || parseRelayOwnerNotificationAccepted(transitionNote) || parseRelayOwnerNotificationTransportFailed(transitionNote)
    || /^slack-owner-notification-(?:posted|marked|transport-failed) notification_key=\S+/.test(transitionNote)) return true;
  if (/^blocker custody moved from .+ to .+$/.test(transitionNote)
    || /^relinquished: ownership moved to .+ for transfer .+ \(archive [a-f0-9]{12}\); fenced: awaiting reconciliation$/.test(transitionNote)
    || /^runner-permission-(?:taken-by-hook|call-resolved|tool-completed): /.test(transitionNote)) return true;

  // A filing correction's own record (addTags with remove): its two lists exactly as that write prints them. A tag's text can itself
  // hold "; added [", so the removed list ends where its JSON array closes (jsonArrayEnd, one pass with its strings), and each list is
  // parsed once: trying each "; added [" in turn parsed a growing prefix at every one.
  const changedPrefix = "tags changed: removed ";
  if (transitionNote.startsWith(changedPrefix)) {
    const rest = transitionNote.slice(changedPrefix.length);
    const end = jsonArrayEnd(rest);
    if (end === -1 || !rest.startsWith("; added ", end)) return false;
    const tagList = (v: unknown): v is string[] => Array.isArray(v) && v.every(tag => typeof tag === "string");
    try {
      const removed: unknown = JSON.parse(rest.slice(0, end)), added: unknown = JSON.parse(rest.slice(end + "; added ".length));
      return tagList(removed) && removed.length > 0 && tagList(added)
        && transitionNote === `${changedPrefix}${JSON.stringify(removed)}; added ${JSON.stringify(added)}`;
    } catch {
      return false;
    }
  }
  const tagsPrefix = "tags added: ";
  const answerPrefix = "human-answer-recorded: ";
  if (transitionNote.startsWith(tagsPrefix) || transitionNote.startsWith(answerPrefix)) {
    const tags = transitionNote.startsWith(tagsPrefix);
    const text = transitionNote.slice((tags ? tagsPrefix : answerPrefix).length);
    try {
      const value: unknown = JSON.parse(text);
      if (tags) {
        return Array.isArray(value) && value.length > 0 && value.every(tag => typeof tag === "string")
          && JSON.stringify(value) === text;
      }
      if (!value || typeof value !== "object" || !("questionId" in value) || !("optionId" in value)) return false;
      const { questionId, optionId } = value;
      return typeof questionId === "string" && typeof optionId === "string"
        && JSON.stringify({ questionId, optionId }) === text;
    } catch {
      return false;
    }
  }
  const deadline = transitionNote.replace(/^summary updated\n/, "");
  return deadline.startsWith("closure deadline re-estimated: ")
    && !deadline.includes("\n") && deadline.endsWith(`; accepted by ${actorSession}`);
}


/** The actor a terminal act is recorded as when it names no responder: explicitly unattributed, never a person. */
export const UNATTRIBUTED_ACTOR = "human@host";
/** Recorded on an ask whose answer is kept on it because its source's rig isn't known here (createHumanAnswer). */
export const ANSWER_NOT_RETURNED_PREFIX = "human-answer not returned:";
/** The second line of that note: who gave the kept answer. Their words follow it. */
const KEPT_ANSWER_FROM = "answered by: ";
/** The end of a kept answer's first line when it answered a park (its key, currentParkKey): a later park doesn't read it. */
const keptForPark = (key: string): string => ` (park ${key})`;
/** Recorded on an ask whose unplaced words are kept on it because its source's rig isn't known here (returnUnplacedReply).
 *  Not an answer: it never completes the set or stands in for one, as ANSWER_NOT_RETURNED_PREFIX's kept answer does. */
export const UNPLACED_REPLY_KEPT_PREFIX = "human-reply-unplaced kept:";

/**
 * #165: a claim is the destination acting on the row, which is stronger evidence than
 * the wake send could get. While the row is claimed, an unconfirmed wire result
 * (`delivered-ack-pending` or `indeterminate:*`) is presented as `claimed`. The stored
 * result is never rewritten, so a re-wake or an unclaim reads the wire result again.
 */
export function presentedNudgeResult(wireResult: string | null, claimedAt: string | null): string | null {
  if (!claimedAt || wireResult === null) return wireResult;
  if (wireResult === "delivered-ack-pending" || wireResult.startsWith("indeterminate:")) return "claimed";
  return wireResult;
}

/**
 * 0.5.1-54 DR-1 (classifier fold, PM ruling) — classify a create-path
 * nudge FAILURE so the surfaced count becomes ACTIONABLE (constraint iii). Two classes:
 *   - "permanent-topology": the destination is not resolvable on THIS daemon (the nudge can never
 *     succeed here — a local-registry lookup reporting "not found" for a seat that lives on another
 *     daemon). Retrying is a guaranteed-permanent failure repeated on a schedule → NOT retryable;
 *     these belong to the ADDRESSING family, not to retry machinery. (The live corpus: 9/10 strands.)
 *   - "transient": a live, resolvable seat that refused THIS attempt (busy at an interactive prompt) or
 *     the attempt timed out — the only class a future bounded re-attempt (DR-2, held n=1) would touch.
 *   - "unknown": a failure whose text matches NEITHER known pattern. NOT silently defaulted to transient
 *     (ship-block ruling): defaulting would assert "a live seat refused
 *     this attempt" for a string that only means "did not match the permanent pattern" — two different
 *     claims. An unknown must read as unknown (the same rule the ACTIVITY hookless=unknown ruling names);
 *     a default that collapses unknown into a known class is the exact sin, mirrored.
 * Returns null when `lastNudgeResult` is not a recorded failure (`failed:%`).
 *
 * Each class is a POSITIVE match — there is no default class. DR-2 (retry) stays HELD at n=1; this is
 * READ-side labeling only, making the strand's nature legible (addressing-fix vs retry vs triage-the-unknown).
 */
export function classifyNudgeFailure(lastNudgeResult: string | null | undefined): "permanent-topology" | "transient" | "unknown" | null {
  if (typeof lastNudgeResult !== "string" || !lastNudgeResult.startsWith("failed:")) return null;
  // permanent-topology: local-registry "not found" — the destination is not resolvable on THIS daemon.
  if (/\bnot found\b/i.test(lastNudgeResult)) return "permanent-topology";
  // transient: a live seat refused this attempt (busy at a prompt) or the attempt timed out.
  if (/interactive prompt|\btimed?\s?out\b/i.test(lastNudgeResult)) return "transient";
  // unknown: matched neither — do NOT collapse into transient. Honest label > convenient default.
  return "unknown";
}

export const QUEUE_PRIORITIES = ["routine", "urgent", "critical"] as const;
export type QueuePriority = (typeof QUEUE_PRIORITIES)[number];

/** A decision made on a person's behalf by the agent that would otherwise have asked them, inside the decision room of
 *  the mode they have on. Kept beside the person's own answers, never as one. */
export interface DelegatedDecision {
  applicationId: string;
  modeName: string;
  /** The mode's decision room as the person stated it, at the time of the decision. */
  decisionRoom: { words: string; exclusions: string[] };
  decidedBy: string;
  decidedAt: string;
  /** Per question: what was asked, the options offered, and the option chosen. A row with no structured questions
   *  records its subject as the question and the agent's choice as text. */
  choices: Array<{ questionId: string | null; question: string; options: Array<{ id: string; label: string }>; chosen: string }>;
  reason: string;
  reversible: boolean;
}

export type RecordDelegatedDecisionResult =
  | { status: "recorded"; item: QueueItem }
  | { status: "refused"; reason: "schema" | "not-found" | "not-pending" | "not-a-decision" | "permission-prompt" | "person-answering" | "not-the-asking-agent"
      | "no-active-mode" | "mode-changed" | "no-decision-room" | "not-the-persons-mode" | "invalid-choice"; message: string };

function networkRequester(tags: string[] | null): string | undefined {
  return tags?.find(tag => typeof tag === "string" && tag.startsWith("network-requester:"))?.slice("network-requester:".length).replace(/[\r\n]/g, " ").trim() || undefined;
}

export interface QueueItem {
  /** Display attribution from the network hub; sourceSession keeps the local daemon provenance. */
  networkRequester?: string;
  qitemId: string;
  tsCreated: string;
  tsUpdated: string;
  sourceSession: string;
  destinationSession: string;
  state: QueueState;
  priority: QueuePriority;
  tier: string | null;
  /** OPR.0.5.6.14 — the delivery LEDGER verdict for gateway-routed rows
   *  (posted / accepted / transport-failed / never-posted), derived from the row's own
   *  transitions. Pane-bound rows carry null — the field never lies about a
   *  class it does not govern. Populated on getById and findUndelivered. */
  deliveryOutcome?: "posted" | "accepted" | "transport-failed" | "never-posted" | null;
  /** The undelivered surface's class for ledger-derived entries (the route
   *  prefers this over the nudge-literal regex when present). */
  deliveryFailureClass?: string;
  /** Exact gateway receipt/error evidence for an undelivered ledger verdict. */
  deliveryFailureDetail?: string;
  tags: string[] | null;
  blockedOn: string | null;
  /** S04 — the DERIVED pickup receipt (unclaimed/working/needs-input/stalled-after-claim/parked/terminal).
   *  Never stored: computed at projection time from state + claimed_at + the transition log
   *  + heartbeat; a closed row is terminal, never stalled. */
  pickup?: PickupReceipt;
  waiting?: WaitingView;
  networkWait?: NetworkWait;
  handedOffTo: string | null;
  handedOffFrom: string | null;
  expiresAt: string | null;
  chainOfRecord: string[] | null;
  body: string;
  /** Explicit human delivery intent; null/omitted preserves legacy decisions. */
  humanIntent?: "decision" | "update" | null;
  /** One authored supplemental thread reply; the body remains a complete brief. */
  humanDetail?: string | null;
  /** #96 — the earlier qitem whose Slack thread this update posts into; null = own root. */
  replyTo?: string | null;
  /** #96 — set on full reads of a replyTo row: why delivery posted top-level instead
   *  (e.g. `root-missing`), or null when it threaded / has not been delivered. */
  replyToFallback?: string | null;
  /** #193 — structured questions on a decision (clickable options in Slack). */
  humanQuestions?: HumanQuestion[] | null;
  /** #193 — answers recorded from clicks, questionId → optionId; null until the first click. */
  humanAnswers?: HumanAnswers | null;
  /** A decision made on the person's behalf inside their mode's decision room; never their own answer. */
  delegatedDecision?: DelegatedDecision | null;
  relayedAnswers?: RelayJournal;
  /** Short human-readable subject; null for callers that omit it. */
  summary: string | null;
  /** OPR.0.4.4.19 FR-5 — pointer to the durable artifact a human judges
   *  (convention C3). NULL for all non-human-routed items (BR-1); required
   *  at the domain write path only when the §5 predicate is true. */
  evidenceRef: string | null;
  /** The shared roots evidenceRef's writer may read, recorded with it (migration 196): a list is a scoped grant's roots
   *  and limits what the Slack connector attaches; absent is a writer with no root grant, attached as before. */
  evidenceRefRoots?: string[];
  /** The evidence the row's own close named (--evidence-ref on that closing update; migration 239), and its writer's roots
   *  when recorded. Absent when the close named none, or the row is open. Unlike evidenceRef, no other update changes it:
   *  a network answer sends only this file (network-connector.ts). */
  closeEvidenceRef?: string;
  closeEvidenceRefRoots?: string[];
  /** Set only on a row whose content queue erasure removed (queue-erasure.ts): its body and other content are empty
   *  because they were erased, not because the row was written that way. */
  contentErasedAt?: string;
  /** Present only on a row with a return route (return-route.ts): the conversation a person chose to answer this goal from,
   *  which its handoffs carry and its new escalations deliver to, and how it was established. */
  returnRoute?: string;
  returnRouteBasis?: string | null;
  /** Present only on compact list rows, which omit these fields entirely so omitted content
   *  can't be mistaken for an empty value. Full reads never carry this marker. */
  fieldsElided?: Array<(typeof COMPACT_ELIDED_FIELDS)[number]>;
  closureReason: ClosureReason | null;
  closureTarget: string | null;
  /** Reporting only: local absence never proves a foreign successor is missing.
   * A matching local row suppresses it; this is not a continuing-custody check. */
  handoffAdvisory?: {
    status: "unverified";
    target: string;
    reason: "no-live-local-successor";
    message: string;
  };
  closureRequiredAt: string | null;
  claimedAt: string | null;
  lastNudgeAttempt: string | null;
  /** #165: the wake result as presented. A claimed row whose wire result was never
   *  confirmed (`delivered-ack-pending`, `indeterminate:*`) reads `claimed`; see
   *  `lastNudgeWireResult` for the result as recorded. */
  lastNudgeResult: string | null;
  /** #165: the wake send's result exactly as recorded, never rewritten by a claim. */
  lastNudgeWireResult: string | null;
  lastHeartbeat: string | null;
  resolution: string | null;
  /** PL-007 Workspace Primitive — typed repo scope for the qitem. Validated
   *  by the route layer against the source rig's RigSpec.workspace.repos[].
   *  Null when the task is unambiguously the rig's default_repo or
   *  ambiguity is absent. Stored as a dedicated TEXT column (migration 038). */
  targetRepo: string | null;
}

interface QueueItemRow {
  qitem_id: string;
  ts_created: string;
  ts_updated: string;
  source_session: string;
  destination_session: string;
  state: string;
  priority: string;
  tier: string | null;
  tags: string | null;
  blocked_on: string | null;
  handed_off_to: string | null;
  handed_off_from: string | null;
  expires_at: string | null;
  chain_of_record: string | null;
  body: string;
  human_intent?: "decision" | "update" | null;
  human_detail?: string | null;
  reply_to?: string | null;
  human_questions?: string | null;
  human_answers?: string | null;
  delegated_decision?: string | null;
  relayed_answers?: string | null;
  summary: string | null;
  evidence_ref: string | null;
  evidence_ref_roots?: string | null;
  close_evidence_ref?: string | null;
  close_evidence_ref_roots?: string | null;
  content_erased_at?: string | null;
  closure_reason: string | null;
  closure_target: string | null;
  closure_required_at: string | null;
  claimed_at: string | null;
  last_nudge_attempt: string | null;
  last_nudge_result: string | null;
  last_heartbeat: string | null;
  resolution: string | null;
  target_repo: string | null;
  return_route?: string | null;
  return_route_basis?: string | null;
}

/**
 * Async transport contract — exists in this domain module so QueueRepository
 * can do durable+waking handoffs (Phase A contract: queue create / handoff /
 * handoff-and-complete are nudging by default unless caller opts out).
 *
 * The wired-in implementation is `SessionTransport` (packages/daemon/src/
 * domain/session-transport.ts), but the repository depends only on this
 * minimal shape so test code can supply a stub.
 */
export interface QueueNudgeTransport {
  deliveryTarget?(session: string): import("./seat-delivery-guard.js").GuardTarget | null;
  /** Whether the seat's delivery target is a live pane: false for no target, or a pane that's dead or gone. */
  deliveryTargetLive?(session: string): Promise<boolean>;
  retentionTarget?(session: string, input?: import("./seat-delivery-guard.js").AdmissionInput): import("./seat-delivery-guard.js").GuardTarget | null;
  /** With an input, whether that input is delivered with the draft-aware checks at the seat; without one, its mode. */
  draftAwareTarget?(session: string, input?: import("./seat-delivery-guard.js").AdmissionInput): import("./seat-delivery-guard.js").GuardTarget | null;
  /** The paste the draft-aware guard holds as left unsubmitted at this seat, if any. */
  withheldPasteRecord?(session: string): import("./seat-delivery-guard.js").WithheldRecord | null;
  /** Every such paste, for the bounded follow-up. */
  withheldPasteRecords?(): import("./seat-delivery-guard.js").WithheldRecord[];
  /** One try of the bounded follow-up for it (SessionTransport.submitWithheldPaste); `admitted` is read again under its lease. */
  submitWithheldPaste?(session: string, admitted?: () => boolean): Promise<import("./session-transport.js").WithheldPasteTry>;
  configureGuardedWakes?(applicable: (entries: readonly QueueWakeFacts[]) => boolean, fenced?: (qitemId: string) => boolean): void;
  /** Whether a draft-held retry the seat's hook bridge hands back to typing may still go: no drain or pending restore
   *  stops it. A mode change doesn't hold one the bridge already has (#3991). */
  configureHeldRetryAdmission?(admitted: (sessionName: string) => boolean): void;
  send(
    sessionName: string,
    // (h): stampISO threads the nudge's compose time so the transport's delivered-latency calc can
    // measure the wait for a handoff nudge too (the real impl is SessionTransport, which accepts it).
    text: string,
    opts?: import("./session-transport.js").SendOpts
  ): Promise<{ ok: boolean; verified?: boolean; sent?: boolean; inputPhase?: "not_reached" | "attempted" | "written"; error?: string; reason?: string; outcome?: string;
    sessionName?: string; usageLimit?: { asOf: string; resetsAt: string }; outboxIds?: string[] }>;
}

/** The result of one wake attempt: its classification and its recorded result. */
/** The prompt-clear path owns these definite no-input refusals, even during a running hook. */
function isPromptOwnedWakeRefusal(result: string | null | undefined): boolean {
  return result === "failed:target_needs_input"
    || (result?.startsWith("failed:Refused:") === true && result.includes("interactive prompt"));
}

type WakeAttemptOutcome = {
  /** `bridged`: queued for the seat's hook bridge, which owns the outbox row from then on (#3270). */
  classified: "verified" | "indeterminate" | "failed" | "retained" | "bridged";
  nudgeResult: string;
  preInputFailure?: boolean;
  /** The outbox entries a held send covers, as the transport reports them. */
  heldOutboxIds?: string[];
  /** The transport's usage-limit record for a wake whose text reached the seat's input, with the session it was sent to. */
  usageLimit?: { asOf: string; resetsAt: string; sessionName?: string };
};

/** `principal:v1` marks only the transitions that record the request's own action. What that action sets off elsewhere
 *  (a successor's wake intent, a parked row released, a blocker moved) carries the seat's stamp, transport:v1. */
function sideEffectProvenance(provenance: string | null | undefined): string | null {
  return provenance === "principal:v1" ? "transport:v1" : provenance ?? null;
}

export interface QueueCreateInput {
  /** In-process derived work preserves its original creator stamp, including an unknown one; never accepted from a wire. */
  creatorQitemId?: string;
  /** Internal: a row OpenRig creates itself (a sweep finding, a health notice, a mode-end notice) wakes as OpenRig's own
   *  message at the destination's interruption level. Queue create and the cross-host forward never take it from a request. */
  wakeTrigger?: WakeTrigger;
  /** Internal (#4490): an agent's own row, created through the queue create route, whose wake may join or open its
   *  destination's wake window. Set only by that route, never taken from a request; any other create wakes at once. */
  wakeWindow?: boolean;
  qitemId?: string;
  /** Internal: the route's admitted caller, only for an existing row's retry comparison; never a request-body field. */
  admittedSourceSession?: string;
  sourceSession: string;
  destinationSession: string;
  body: string;
  priority?: QueuePriority;
  tier?: string;
  tags?: string[];
  expiresAt?: string;
  chainOfRecord?: string[];
  /** 0.5.1-53 Atom 2b — supersession back-link. When this qitem is the SUCCESSOR of a
   *  cancel-and-replace (the original recorded state=canceled + closure_reason=superseded +
   *  closure_target=<this>), handedOffFrom records the original so the successor is traversable
   *  back to what it replaced — the same lineage primitive handoff-and-complete already sets,
   *  now reachable from the raw create path so a supersession is not an unlinked orphan pair. */
  handedOffFrom?: string | null;
  /** PL-007 — typed repo scope for this qitem. Route validates against
   *  source rig's workspace.repos[]; unknown names rejected upstream. */
  targetRepo?: string | null;
  /** Explicit human delivery intent; omission preserves legacy decisions. */
  humanIntent?: "decision" | "update" | null;
  /** An ask to a person lands on Steering with no Slack alert; true also sends one alert, for something only they can do
   *  or an approval whose wait costs now. Its classification is stored with the create, so nothing later re-decides it. */
  humanAlert?: boolean;
  /** Explicit supplemental thread content, never an automatic split of the primary body. */
  humanDetail?: string | null;
  /** #96 — post this update into the named earlier qitem's Slack thread. Updates only; if
   *  that thread can't be used (e.g. a live human gate, see hasLiveHumanGate), it posts
   *  top-level and the row records why. */
  replyTo?: string | null;
  /** #822 — Slack inbound only: the item whose OpenRig thread a person's reply was typed in.
   *  Stored as this row's replyTo, so an update that answers this row (--reply-to it) walks on
   *  to that thread. It never steers this row's own posts: delivery reads replyTo on updates
   *  only. An item that does not exist is dropped, never a reason to lose the message. */
  inboundReplyTo?: string | null;
  /** A message that arrived from a person through the gateway (Slack inbound). Its words are already in Slack, so the
   *  row's create, when it's addressed to a person, is recorded for Steering and the TUI and isn't echoed back as an ask.
   *  Only the create reads it: a later park of the row is classified on its own update. */
  gatewayInbound?: boolean;
  /** #193 — 1–4 structured questions; accepted only with humanIntent "decision". */
  humanQuestions?: HumanQuestion[] | null;
  summary?: string | null;
  /** OPR.0.4.4.19 FR-5 — optional durable-artifact pointer. Persisted when
   *  present; required at the domain layer only for human-routed items. */
  evidenceRef?: string | null;
  /** The shared roots the writer of evidenceRef may read, stored with it: a scoped MCP grant's roots (an empty list for
   *  none). Absent or null is a writer with no root grant (a local seat or an owner). Ignored without evidenceRef. */
  evidenceRefRoots?: readonly string[] | null;
  /**
   * R1 fix (PL-004 Phase A revision): Phase A is durable + waking by default.
   * When true (or omitted), the repository nudges the destination after the
   * create transaction commits and persists last_nudge_attempt + last_nudge_result.
   * Operators opt out with `nudge: false` for cold-queue cases.
   */
  nudge?: boolean;
  /** P21 §4 era-stamp: the route passes `transport:v1` (sourceSession derived from the transport
   *  header chokepoint). Threaded onto the 'created' transition; absence = claimed-era. */
  identityProvenance?: string | null;
  /** With `principal:v1`: the caller the local MCP adapter named (resolveRecordedIdentity). */
  identityPrincipal?: string | null;
  writerRuntime?: string;
  /** Explicit opt-in by the local authenticated adapter, bound to its grant's registered person. */
  lateAnswerRecipient?: string;
  answerConversation?: AnswerConversation;
  /** The conversation a person chose to answer this goal from, already resolved by the create route (return-route.ts),
   *  and how it was established. A cancel-and-replace successor (handedOffFrom) without one keeps the original's. */
  returnRoute?: string | null;
  returnRouteBasis?: string | null;
}

/** A qitem can be created directly into the existing blocked state. */
export interface QueueCreateParkInput {
  /** Uses the same live qitem, human seat and typed gate rules as a blocked update. */
  blockedOn?: string;
  /** The existing one-shot park timer, in seconds. */
  wakeAfterSeconds?: number;
}

/** Tags to add to an existing row (`addTags`). */
/** #1933 follow-up: clear a held row's own park-generated timer. Each `expect*` is the caller's read of the row; a
 *  value that no longer holds writes nothing (`qitem_state_changed`). `expectWakeRef: null` expects no current wake. */
export interface QueueClearParkTimerInput {
  qitemId: string;
  actorSession: string;
  expectWakeRef?: string | null;
  /** The arm identity, since a repeating timer can reuse its job id on a later park. */
  expectArmTransitionId?: number | null;
  expectBlockedOn?: string | null;
  expectDestination?: string | null;
  identityProvenance?: string | null;
  identityPrincipal?: string | null;
  writerRuntime?: string;
}

export type QueueClearParkTimerResult =
  | { cleared: true; item: QueueItem; wake: { kind: "timer"; ref: string }; jobEffect: "stopped" | "detached" | "already_ended"; transitionId: number }
  | { cleared: false; item: QueueItem; reason: "no_timer" | "already_cleared" | "not_generated_timer"; wake: { kind: string; ref: string } | null };

export interface QueueTagAddInput {
  qitemId: string;
  actorSession: string;
  /** Exact tags to add; one the row already has adds nothing. */
  tags: readonly string[];
  /** Filing tags to remove in the same write (project:, mission:, slice: only; see changeTags). */
  remove?: readonly string[];
  /** The caller's earlier view of the row's filing: the filingTransitionId it read (null when no correction had been made). When
   *  given and the row's filing changed since (even back to the same tags), a correction (one that removes a filing tag) fails with
   *  `tags_changed`; an addition isn't checked. Absent, only a removed tag that's already gone is caught. */
  expectFilingTransitionId?: number | null;
  identityProvenance?: string | null;
  identityPrincipal?: string | null;
  writerRuntime?: string;
}

export interface QueueUpdateInput {
  qitemId: string;
  actorSession: string;
  state?: QueueState;
  /**
   * The caller's compare-and-set condition: the state it last read for the row. Checked inside the
   * update's own transaction, before anything else: when the row is in another state, the update
   * writes nothing (no state, note, transition, event or wake) and fails with `qitem_state_changed`,
   * naming the current state. Absent (or null), the update behaves as it always has.
   */
  expectState?: QueueState | null;
  /** The actor accepts this revised closure deadline without replacing the claim. */
  closureRequiredAt?: string;
  /** Explicit acknowledgment for a deliberate terminal → active repair. */
  reopen?: boolean;
  /**
   * OPR.0.4.6.WF3 FR-6 — set ONLY by the workflow domain's own write
   * paths (projector close, route close): they hold the frontier
   * invariant, so the close-path guard exempts them. Not a security
   * boundary — a correctness foot-gun guard (pm ruling: prevention).
   */
  viaWorkflowVerb?: boolean;
  transitionNote?: string;
  closureReason?: string;
  closureTarget?: string;
  /** The outcome stored in queue_items.resolution when this update closes a row that is still open;
   *  appended after anything the row already carries. Ignored on every other update. */
  resolution?: string;
  /**
   * PL-004 Phase D extension: when set, persists the queue_items.handed_off_to
   * column. Used by workflow-projector for state=handed-off transitions so
   * the canonical "next owner" pointer is recoverable from queue state alone.
   * Optional to preserve backward compatibility with existing update() callers.
   */
  handedOffTo?: string;
  /**
   * PL-004 Phase D extension: when set, persists the queue_items.blocked_on
   * column. Used by workflow-projector for state=blocked transitions so the
   * blocker reference (qitem id, gate name) is recoverable from queue state.
   */
  blockedOn?: string;
  /** OPR.0.5.5.03 — park continuation. Exactly one explicit wake form may
   *  accompany a blocked transition; a live qitem blocker is inferred. */
  wakeWatchdogId?: string;
  wakeAfterSeconds?: number;
  /** Internal opt-in to repeating, event-first park reminders. Evidence is
   * compared structurally; an acknowledgment note is never progress. */
  wakeMaxSeconds?: number;
  wakeProgressEvidence?: Record<string, unknown>;
  /** Internal caller-supplied text for an atomic timer. Public queue routes do
   *  not expose this; workflow projection uses it to re-present the exact
   *  occurrence-bound continuation action instead of a generic reminder. */
  wakeMessage?: string;
  /**
   * OPR.0.4.4.19 FR-6 — park-time inputs. summary + evidence_ref are
   * updatable with any state change, not create-only: `rig queue block
   * --summary --evidence-ref` persists them onto the EXISTING item so the
   * attention query + Packet 2 read them, and a done close leaves its
   * artifact on the finished row. A human-seat park still requires them.
   * A blank value is not stored (it would erase the row's subject or
   * evidence link); the update route reports any value
   * the stored row doesn't carry, so a caller never believes it was saved.
   */
  summary?: string | null;
  evidenceRef?: string | null;
  /** The shared roots the writer of evidenceRef may read, stored with it: a scoped MCP grant's roots (an empty list for
   *  none). Absent or null is a writer with no root grant (a local seat or an owner). Ignored without evidenceRef. */
  evidenceRefRoots?: readonly string[] | null;
  /** P21 §4 era-stamp: the route passes `transport:v1` (actorSession derived from the transport
   *  header chokepoint). Threaded onto the transition; absence = claimed-era. */
  identityProvenance?: string | null;
  /** With `principal:v1`: the caller the local MCP adapter named (resolveRecordedIdentity). */
  identityPrincipal?: string | null;
  writerRuntime?: string;
  /** System-owned ceremony kind. Never exposed as a free-form route field. */
  ownerNotificationKind?: "human-decision-resolved";
}

export interface QueueHandoffInput {
  /** Internal (#4490): an agent's own handoff, through the queue handoff routes, whose wake may join or open its
   *  destination's wake window. Set only by those routes, never taken from a request; any other handoff wakes at once. */
  wakeWindow?: boolean;
  qitemId: string;
  fromSession: string;
  toSession: string;
  body?: string;
  transitionNote?: string;
  priority?: QueuePriority;
  tier?: string;
  /** The successor's tags; the source's project, mission and slice stay above the highest level these name (handoffSuccessorTags). */
  tags?: string[];
  /** Default true; nudge the destination after the close+create transaction. */
  nudge?: boolean;
  /** PL-007 — typed repo scope for the new qitem. When omitted, the new
   *  qitem inherits the source's targetRepo. */
  targetRepo?: string | null;
  /** OPR.0.4.1.18 — optional ~1–2 sentence summary for the NEW qitem. NOT
   *  inherited from the source (a handoff authors its own summary); omitted
   *  → NULL → Story degrade. */
  summary?: string | null;
  /** OPR.0.4.4.19 FR-5 — optional durable-artifact pointer for the NEW qitem.
   *  NOT inherited from the source (same authorship semantics as summary). */
  evidenceRef?: string | null;
  /** The shared roots the writer of evidenceRef may read, stored with it: a scoped MCP grant's roots (an empty list for
   *  none). Absent or null is a writer with no root grant (a local seat or an owner). Ignored without evidenceRef. */
  evidenceRefRoots?: readonly string[] | null;
  /** P21 §4 era-stamp: the route passes `transport:v1` (fromSession derived from the transport
   *  header chokepoint). Threaded onto both the source-close and new-item transitions. */
  identityProvenance?: string | null;
  /** With `principal:v1`: the caller the local MCP adapter named (resolveRecordedIdentity). */
  identityPrincipal?: string | null;
  writerRuntime?: string;
  /** As on create: a handoff to a person lands on Steering, and true also sends one Slack alert. */
  humanAlert?: boolean;
  /** Internal: a blocked source's wait goes on at the successor, in this handoff's own transaction. The successor is made
   *  blocked on the source's blocker, with this note, and the source's live park wake goes with it, never fewer than it had
   *  (keptWakePlan): its blocker's wake; an owed one-shot re-armed for it at the same deadline, as a seat move re-arms one;
   *  or, for any other live wake, an ordinary one-shot for the new owner due when that wake was. It gets no handoff wake
   *  then: its blocker's close or its timer wakes it. A source that isn't blocked, whose blocker row has closed, or that
   *  waits on a person (whose ask and answer are the source's: a row moved in place keeps them) is handed off as without
   *  it. Set only by OpenRig's own moves (a network binding's carry), never taken from a request. */
  keepWait?: { transitionNote: string };
}

/**
 * Like {@link QueueHandoffInput} but the source qitem is closed as `done`
 * (terminal) instead of `handed-off` (intermediate). Use when the source seat
 * is fully complete with the work and the new qitem is the canonical
 * follow-on. Closure_reason is recorded as `handed_off_to` and the new qitem
 * is created in the same atomic transaction.
 */
export interface QueueHandoffAndCompleteInput extends QueueHandoffInput {
  resolution?: string;
}

export interface QueueClaimInput {
  qitemId: string;
  destinationSession: string;
  /** P21 §4 era-stamp: the route passes `transport:v1` (destinationSession derived from the
   *  transport header chokepoint). Threaded onto the claim transition; absence = claimed-era. */
  identityProvenance?: string | null;
  /** With `principal:v1`: the caller the local MCP adapter named (resolveRecordedIdentity). */
  identityPrincipal?: string | null;
  writerRuntime?: string;
}

/** A row as a handoff successor shows it (QueueRepository.handoffSuccessorReads). */
export interface HandoffSuccessorRow { qitemId: string; destinationSession: string; state: QueueState; tsCreated: string }

export interface QueueListOptions {
  /** One legacy exact tag or repeated exact tags, all of which must match before the result bound. */
  tag?: string | string[];
  destinationSession?: string;
  sourceSession?: string;
  state?: QueueState | QueueState[];
  /** PL-007 — filter qitems by target_repo. Exact match. */
  targetRepo?: string;
  /** Only items of this tier (for example human-gate), applied before the result bound. Exact match. */
  tier?: string;
  limit?: number;
  asSession?: string;
  compact?: boolean;
  rig?: string;
  activeOnly?: boolean;
  /** A handoff's successor: items whose handed_off_from is this qitem id. Exact match. */
  handedOffFrom?: string;
  /** Items updated at or after this time: an ISO-8601 UTC timestamp in the stored form (toISOString). */
  updatedSince?: string;
  /** Pick and order rows by their latest update instead of their creation, so a bounded window of closed items holds
   *  the ones closed most recently. */
  sortByUpdated?: boolean;
  /** Only items one of these seats sent or is sent (a network member's room), each by its current addresses. Applied
   *  with the other filters, before the result bound, so other seats' items never fill it. */
  parties?: readonly string[];
}

/** A tag filter's values, each once; a blank one is refused. */
function exactTagValues(tag: string | string[] | undefined): string[] {
  if (tag === undefined) return [];
  const values = [...new Set(Array.isArray(tag) ? tag : [tag])];
  if (values.some((value) => value.trim().length === 0)) {
    throw new TypeError("tag filters cannot be blank");
  }
  return values;
}

/** Adds the exact, conjunctive tag predicates shared by the bounded list paths. With the tag table (migration 231), a
 *  read takes the rows carrying the tag from it; a walk along a timestamp index (`walk`, a dense tag's list) instead
 *  looks up each row it visits by its own id, so it can stop at the limit. Neither reads a row's tags as JSON. A database
 *  without that table (one migrated short of it) matches as before. */
function pushExactTagFilters(tag: string | string[] | undefined, conditions: string[], params: unknown[], tagTable: boolean,
  walk = false): void {
  for (const value of exactTagValues(tag)) {
    conditions.push(!tagTable ? "EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value = ?)"
      : walk ? "EXISTS (SELECT 1 FROM queue_item_tags WHERE tag = ? AND qitem_id = queue_items.qitem_id)"
      : "qitem_id IN (SELECT qitem_id FROM queue_item_tags WHERE tag = ?)");
    params.push(value);
  }
}

/** Adds the handoff-successor and updated-since filters both list paths share. */
function pushFollowThroughFilters(
  opts: { handedOffFrom?: string; updatedSince?: string } | undefined,
  conditions: string[],
  params: unknown[],
): void {
  if (opts?.handedOffFrom) {
    conditions.push("handed_off_from = ?");
    params.push(opts.handedOffFrom);
  }
  if (opts?.updatedSince) {
    conditions.push("ts_updated >= ?");
    params.push(opts.updatedSince);
  }
}

/** The message a `--wake-after` park timer carries when its owner gives none. */
export function defaultParkWakeMessage(qitemId: string): string {
  return `Wake timer fired for parked qitem ${qitemId}. Resume the recorded continuation and update the row.`;
}

/** A hosted member's trigger, from the authored rosters (`<workspace.root>/rosters`) on this host. Null when it declares
 *  none, or when the rosters or this host's id can't be read: the member then stays unroutable, and its person is told. */
function defaultHostedWake(destination: string): RosterWake | null {
  try {
    const root = new SettingsStore().resolveOne("workspace.root").value;
    return typeof root === "string" && root ? hostedWakeFor(destination, join(root, "rosters"), getSelfHostId()) : null;
  } catch {
    return null;
  }
}

/** Whether the authored rosters on this host list this address as a hosted member, trigger or not. False when they
 *  can't be read: the address then gets the general unroutable teaching. */
function defaultIsHostedMember(destination: string): boolean {
  try {
    const root = new SettingsStore().resolveOne("workspace.root").value;
    return typeof root === "string" && !!root && isHostedMemberAt(destination, join(root, "rosters"), getSelfHostId());
  } catch {
    return false;
  }
}

/** The hosted members the authored rosters list on this host. Empty when the rosters or this host's id can't be read. */
function defaultHostedMembers(): RosterMember[] {
  try {
    const root = new SettingsStore().resolveOne("workspace.root").value;
    return typeof root === "string" && root ? hostedMembersAt(join(root, "rosters"), getSelfHostId()) : [];
  } catch {
    return [];
  }
}

/** A session's latest read of its own pending inbox: when it was seen, never seen, or unknown (the record can't be read). */
export type InboxCheckIn = { state: "seen"; at: string } | { state: "never" } | { state: "unknown" };

export class QueueRepositoryError extends Error {
  readonly code: string;
  readonly meta: Record<string, unknown> | undefined;
  constructor(code: string, message: string, meta?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.meta = meta;
  }
}

/** OPR.0.4.6.WF5 (guard-named fix shape): exported so the workflow
 *  domain can PREALLOCATE a gate packet's id — the class-(c) exception
 *  identity tags need occurrence:<gatePacketId> ON the packet at create
 *  (one item, tagged in its own create — never a second item, never a
 *  post-create tag rewrite). The queue still mints ids for every caller
 *  that does not preallocate. */
export function newQitemId(): string {
  const ts = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  // The suffix is the row's identity, and a gate packet's id is preallocated before its row exists.
  // Draw it from a CSPRNG rather than Math.random() so the value is not derived from predictable
  // engine state; an id is an identifier, not a secret, and knowing one does not grant access to the
  // row. Same 8-hex shape as before.
  const hex = randomBytes(4).toString("hex");
  return `qitem-${ts}-${hex}`;
}

/**
 * OPR.0.4.6.MH3 Q-a: is this the SQLite PRIMARY KEY conflict on
 * queue_items.qitem_id? better-sqlite3 sets `.code` on its SqliteError; the
 * message check is a defensive twin so a driver-name change never silently
 * turns an idempotent absorb into a 500.
 */
export function isQitemPrimaryKeyConflict(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: string }).code ?? "";
  if (code === "SQLITE_CONSTRAINT_PRIMARYKEY" || code === "SQLITE_CONSTRAINT_UNIQUE") return true;
  return /UNIQUE constraint failed: queue_items\.qitem_id/.test(err.message);
}

/**
 * OPR.0.4.6.MH3 D-1 (FR-4/FR-5): the deterministic cross-host SUCCESSOR id.
 *
 * A cross-host handoff exposes no caller `--id`, so the successor's dedup
 * identity must come from the operation itself: the id is a PURE, STATELESS
 * function of (source qitemId, destination session, destination host). Same
 * arguments → same id on every re-drive, across daemon restarts, with zero
 * local state — so the origin-side PRIMARY KEY absorb (Q-a) converges every
 * interrupted-close re-drive. Source→successor is 1:1 by construction (a
 * closed source is terminal; nothing re-opens it). The `qitem-xh-` namespace
 * makes collision with organic `qitem-<ts>-<hex>` ids structurally impossible
 * (plan R-2). The compound key is JSON-encoded — no hand-rolled separators.
 *
 * n1 residual (arch-named, inherent to the ratified at-least-once/no-2PC
 * fence — NOT a dedup bug): a re-drive naming a DIFFERENT destination before
 * the source close lands is a NEW handoff decision and derives a DIFFERENT
 * id, so it cannot absorb the earlier successor — that earlier successor can
 * remain live on the target host. The chain_of_record + cross-host provenance
 * tags keep such an orphan visible/traceable; the source-close conflict check
 * surfaces the disagreement rather than overwriting it.
 */
/** The shape of every id deriveCrossHostSuccessorId gives (#3269). */
export const CROSS_HOST_SUCCESSOR_ID = /^qitem-xh-[0-9a-f]{16}$/;

export function deriveCrossHostSuccessorId(
  sourceQitemId: string,
  destinationSession: string,
  hostId: string,
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([sourceQitemId, destinationSession, hostId]))
    .digest("hex")
    .slice(0, 16);
  return `qitem-xh-${digest}`;
}

/** Where a row is filed: its project, mission and slice tags, as the rows made from it carry them, highest level first. */
const PLACE_TAG = /^(project|mission|slice):/;
const PLACE_LEVELS = ["project", "mission", "slice"];

/** A place tag's level (0 project, 1 mission, 2 slice), or -1 for any other tag. */
function placeLevel(tag: string): number {
  const match = PLACE_TAG.exec(tag);
  return match ? PLACE_LEVELS.indexOf(match[1]!) : -1;
}

/** The source's place tags a handoff with these tags keeps: those at levels above the highest level the tags name (all of
 *  them when they name none), each once, where it last appears, so the newest place (placeTagOf) stays the source's.
 *  Every mission of a row filed under two is kept when missions are.
 *  A row filed under two missions or more (a mission and the service carrying it out, as the workshapes contract allows) keeps them
 *  all when the caller names a mission too: a tag doesn't say which of them the new one replaces, so none is dropped, and the scope
 *  check names the kept ones so a wrong home can be removed. A row in one mission has it replaced, as before. */
export function inheritedPlaceTags(given: readonly string[], sourceTags: readonly string[] | null): string[] {
  const named = given.map(placeLevel).filter((level) => level >= 0);
  const highest = named.length > 0 ? Math.min(...named) : PLACE_LEVELS.length;
  // Its missions counted as the mission reader counts them (missionsOfTags): each value once, and a bare "mission:" not at all.
  const keepMissions = highest === 1 && missionsOfTags(JSON.stringify(sourceTags ?? [])).missions.length > 1;
  return (sourceTags ?? []).filter((tag, index, all) => {
    const level = placeLevel(tag);
    return level >= 0 && (level < highest || (keepMissions && level === 1)) && all.lastIndexOf(tag) === index && !given.includes(tag);
  });
}

/** Whether these tags name a project, mission or slice, read as the scope check reads them (current-work.ts
 *  parseCreateScopeTags): an entry with commas is several tags, and each is trimmed. */
export function namesPlace(tags: readonly string[] | null | undefined): boolean {
  return !!tags?.some((tag) => tag.split(",").some((part) => PLACE_TAG.test(part.trim())));
}

/** The tag a forward from another host stamps with the forwarding host's own name (routes/queue.ts crossHostProvenanceTags). */
const FROM_HOST_TAG_PREFIX = "from-host:";

/** A handoff successor's tags, for both handoff verbs and a handoff to another host. With no tags from the caller, the
 *  source's are copied whole. With tags, the caller's are kept as given, and they replace the source's other tags, while
 *  the work stays where it was filed: a project, mission or slice the caller names replaces that level and the ones under
 *  it, and the source's place tags above it are kept (inheritedPlaceTags). So a new mission keeps the project and never
 *  sits beside an old slice, a new slice keeps the project and every mission, and a row in two missions keeps both beside a
 *  new one (inheritedPlaceTags says why). A kept place also keeps the source's
 *  from-host: tags, which say which host it was filed on; its cross-host tag, which marks a row that arrived, isn't kept.
 *  The kept tags come first and the caller's after them, as if added later: a reader takes the newest place (placeTagOf),
 *  so a mission the caller names is the row's mission even beside two kept ones. */
export function handoffSuccessorTags(given: string[] | null | undefined, sourceTags: string[] | null): string[] | null {
  if (given == null) return sourceTags;
  const place = inheritedPlaceTags(given, sourceTags);
  const filedOn = place.length === 0 ? [] : (sourceTags ?? [])
    .filter((tag, index, all) => tag.startsWith(FROM_HOST_TAG_PREFIX) && all.indexOf(tag) === index && !given.includes(tag));
  return [...place, ...filedOn, ...given];
}

/** The retained next owner must describe this closure, not a handoff before a reopen. */
export function matchesRecordedHandoffTarget(
  qitemId: string, handedOffTo: string | null, closureTarget: string | null,
): boolean {
  if (!handedOffTo || !closureTarget) return false;
  if (closureTarget === handedOffTo) return true;
  // Cross-host re-drives preserve the pre-convention member@rig@host target.
  const legacy = /^(.+)@([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(closureTarget);
  if (legacy?.[1] === handedOffTo) return true;
  const foreign = /^(qitem-[^@]+)@([^@]+)$/.exec(closureTarget);
  return foreign !== null && foreign[1] === deriveCrossHostSuccessorId(qitemId, handedOffTo, foreign[2]!);
}

/**
 * Shared read-only lineage helper for handoff advisory and stuck sweep.
 * Checks whether a local successor item exists matching target (by qitem_id or destination_session)
 * linked to sourceQitemId (via handed_off_from or chain_of_record membership).
 *
 * Excludes source row itself (s.qitem_id != sourceQitemId). Guards chain_of_record with json_valid.
 * Throws on database/query errors so callers can handle lookup failures with their own policies.
 */
export function hasLinkedSuccessor(
  db: Database.Database,
  sourceQitemId: string,
  target: string,
): boolean {
  if (successorScope?.db === db && successorScope.covers(sourceQitemId, target)) return successorScope.has(sourceQitemId, target);
  return queryLinkedSuccessor(db, sourceQitemId, target);
}

/** hasLinkedSuccessor's own query, for one source and target, through the primary key and the destination index. */
function queryLinkedSuccessor(db: Database.Database, sourceQitemId: string, target: string): boolean {
  const successor = db
    .prepare(
      `SELECT 1 FROM queue_items s
        WHERE (s.qitem_id = ? OR s.destination_session = ?) AND s.qitem_id != ?
          AND (s.handed_off_from = ? OR (
            s.chain_of_record IS NOT NULL
            AND json_valid(s.chain_of_record)
            AND EXISTS (
              SELECT 1 FROM json_each(s.chain_of_record) WHERE value = ?
            )
          )) LIMIT 1`,
    )
    .get(target, target, sourceQitemId, sourceQitemId, sourceQitemId);
  return Boolean(successor);
}

/** The linked-successor index lent to hasLinkedSuccessor by createLinkedSuccessorLookup's run(), for one synchronous call. */
let successorScope: { db: Database.Database; covers: (source: string, target: string) => boolean; has: (source: string, target: string) => boolean } | null = null;

/** How far before its oldest seat-naming source createLinkedSuccessorLookup still reads a seat's chained rows: a clock step. */
const SUCCESSOR_CLOCK_SLACK_MS = 24 * 3_600_000;
/** How old a source may be for its seat targets to be read in the batch; an older one's take the per-row query. */
const SUCCESSOR_RECENT_BOUND_MS = 7 * 24 * 3_600_000;
/** A target that can only be a row's id: a session name always carries `@` or the legacy `r<nn>-` form. */
const BARE_QITEM_ID = /^qitem-[^@]*$/;

/** hasLinkedSuccessor for a whole set of sources in one read, for a pass that asks it once per row (the stuck sweep's
 *  custody loop, and the handoff advisory of each row it reads). The read keeps the per-row query's own predicates: a
 *  successor is a row whose handed_off_from is the source, or whose chain_of_record is valid JSON with the source among
 *  its json_each values (compared as `value IN (...)` compares, like `value = ?`: a number or a nested value never
 *  equals a text id); has() then checks qitem_id or destination_session against the target and that the successor is
 *  not the source itself. The index covers the targets each source's own row names (its closure_target, each
 *  comma-separated part of it, and its handed_off_to), the ones the sweep and the row's handoff advisory ask about, so the
 *  chain_of_record arm reads only successors whose id or destination is one of them, through the primary key and the
 *  destination index, instead of every row's chain. A seat target's chained rows are read through the creation index,
 *  only from a day before the oldest source that names a seat: no writer chains a row that didn't exist yet, though a
 *  caller's own chainOfRecord on create can name an id before it exists. So for a covered seat target, a "yes" is the
 *  per-row query's and a "no" is a candidate the caller confirms live before acting on it (the stuck sweep does, before
 *  it creates or keeps a custody finding). A source more than a week old (or undated) leaves its seat targets
 *  uncovered, so one old source can't widen that read for the rest. Any other source or target keeps the per-row query.
 *  For a covered source and
 *  target, a snapshot from its first has() until invalidate(): the caller
 *  invalidates it whenever other code could have run. Any other target is read as it is now. run(fn) lends it, for the synchronous fn only, to the hasLinkedSuccessor calls made inside fn for a
 *  covered source and target. builtMs() is how long the build of the index as it is now took (0 while it is not built),
 *  so a caller can tell when rebuilding after each invalidate() costs more than it saves. */
export function createLinkedSuccessorLookup(db: Database.Database, sourceQitemIds: readonly string[]): {
  has: (sourceQitemId: string, target: string) => boolean;
  run: <T>(fn: () => T) => T;
  invalidate: () => void;
  builtMs: () => number;
} {
  const sources = new Set(sourceQitemIds);
  type Index = { bySource: Map<string, Array<{ qitemId: string; destination: string | null }>>; targetsOf: Map<string, Set<string>> };
  let index: Index | null = null;
  let buildMs = 0;
  const build = (): Index => {
    const startedAt = performance.now();
    const bySource: Index["bySource"] = new Map();
    const targetsOf: Index["targetsOf"] = new Map();
    const ids = JSON.stringify([...sources]);
    runSyncSite("queue.linked_successors.build", () => {
      const named = db.prepare(`SELECT qitem_id, closure_target, handed_off_to, ts_created FROM queue_items WHERE qitem_id IN (SELECT value FROM json_each(?))`)
        .all(ids) as Array<{ qitem_id: string; closure_target: string | null; handed_off_to: string | null; ts_created: string }>;
      // A seat target's chained rows are read only from the oldest seat-naming source's creation, less a clock step:
      // every writer stamps ts_created at insert and chains rows that already exist. A source whose targets are all row
      // ids doesn't set that bound (the id arm reads them unbounded), and an old or undated source's seat targets are
      // left to the per-row query, so the range read through idx_queue_items_created stays recent.
      const recentFrom = Date.now() - SUCCESSOR_RECENT_BOUND_MS;
      const seatTargets = new Set<string>();
      let oldest = Infinity;
      for (const r of named) {
        const own = new Set<string>();
        for (const target of [r.closure_target, ...(r.closure_target ?? "").split(",").map((part) => part.trim()), r.handed_off_to]) if (target) own.add(target);
        const created = Date.parse(r.ts_created);
        for (const target of [...own]) {
          if (BARE_QITEM_ID.test(target)) continue;
          if (created >= recentFrom) { seatTargets.add(target); oldest = Math.min(oldest, created); } else own.delete(target);
        }
        targetsOf.set(r.qitem_id, own);
      }
      const targets = JSON.stringify([...new Set([...targetsOf.values()].flatMap((own) => [...own]))]);
      // INDEXED BY holds the seat arm to the creation-time range. Left to choose, the daemon's SQLite walked the whole
      // table in primary-key order to feed the UNION's merge, and the destination index holds each seat's whole
      // history; with the index named, a plan that can't use it fails to prepare instead of scanning.
      const seatArm = seatTargets.size === 0 ? "" : `
         UNION
         SELECT s.qitem_id, s.destination_session, j.value AS source FROM queue_items s INDEXED BY idx_queue_items_created, json_each(s.chain_of_record) j
          WHERE s.destination_session IN (SELECT value FROM json_each(?)) AND s.ts_created >= ?
            AND s.chain_of_record IS NOT NULL AND json_valid(s.chain_of_record)
            AND j.value IN (SELECT value FROM json_each(?))`;
      const rows = db.prepare(
        `SELECT s.qitem_id, s.destination_session, s.handed_off_from AS source FROM queue_items s
          WHERE s.handed_off_from IN (SELECT value FROM json_each(?))
         UNION
         SELECT s.qitem_id, s.destination_session, j.value AS source FROM queue_items s, json_each(s.chain_of_record) j
          WHERE s.qitem_id IN (SELECT value FROM json_each(?))
            AND s.chain_of_record IS NOT NULL AND json_valid(s.chain_of_record)
            AND j.value IN (SELECT value FROM json_each(?))${seatArm}`,
      ).all(ids, targets, ids, ...(seatArm ? [JSON.stringify([...seatTargets]), new Date(oldest - SUCCESSOR_CLOCK_SLACK_MS).toISOString(), ids] : []),
      ) as Array<{ qitem_id: string; destination_session: string | null; source: string }>;
      for (const r of rows) {
        const list = bySource.get(r.source);
        const entry = { qitemId: r.qitem_id, destination: r.destination_session };
        if (list) list.push(entry); else bySource.set(r.source, [entry]);
      }
    });
    buildMs = performance.now() - startedAt;
    return { bySource, targetsOf };
  };
  const covers = (sourceQitemId: string, target: string): boolean =>
    sources.has(sourceQitemId) && ((index ??= build()).targetsOf.get(sourceQitemId)?.has(target) ?? false);
  const indexed = (sourceQitemId: string, target: string): boolean => (index ??= build()).bySource.get(sourceQitemId)?.some(
    (s) => s.qitemId !== sourceQitemId && (s.qitemId === target || s.destination === target)) ?? false;
  const has = (sourceQitemId: string, target: string): boolean =>
    covers(sourceQitemId, target) ? indexed(sourceQitemId, target) : queryLinkedSuccessor(db, sourceQitemId, target);
  const own = { db, covers, has: indexed };
  return {
    has,
    run: (fn) => {
      if (successorScope?.db === db) return fn();
      const previous = successorScope;
      successorScope = own;
      try { return fn(); } finally { successorScope = previous; }
    },
    invalidate: () => { index = null; buildMs = 0; },
    builtMs: () => buildMs,
  };
}

/** The final states a close's own evidence is kept for (close_evidence_ref, migration 239): those a network answer reports. */
const CLOSE_EVIDENCE_STATES: ReadonlySet<string> = new Set(["done", "failed", "canceled", "denied"]);

/** PL-007 — defensive column probe. Older test fixtures bypass the
 *  canonical migration list, so target_repo may be absent. Mirrors
 *  the `hasNodeColumn` pattern in rig-repository.ts. */
function detectQueueColumn(db: Database.Database, columnName: string): boolean {
  try {
    return db.prepare("PRAGMA table_info(queue_items)").all()
      .some((row) => (row as { name?: string }).name === columnName);
  } catch {
    return false;
  }
}

/** A recorded evidence_ref_roots value. One that can't be read is a scoped writer whose roots are unknown: no roots,
 *  never a writer without a grant. */
function evidenceRefRootsOf(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((root): root is string => typeof root === "string") : [];
  } catch {
    return [];
  }
}

export function detectTable(db: Database.Database, tableName: string): boolean {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
  } catch {
    return false;
  }
}

/**
 * L3 — Queue repository. Owns CRUD over `queue_items` plus the wired-in
 * append-only transition log and hot-potato strict-rejection contract.
 *
 * Pattern mirrors `chat-repository.ts` (single class, atomic transactions,
 * persist-event-then-notify). Cross-rig validation hook is `validateRig` —
 * Phase A wires no-op; Phase B can plug in the rig registry to reject
 * phantom-rig destinations. POC compatibility: `qitem_id` shape preserved.
 */
// Reduced column set for compact rows. `list`, `findOverdue` and `findUndelivered` select it plus
// the authored summary and a bounded body prefix (compactColumns), then pass each row through compactRow, so
// the compact projection is one thing: present text is shown, and what isn't selected is left out
// and named in fieldsElided, never backfilled as empty.
const COMPACT_ELIDED_FIELDS = [
  "body", "evidenceRef", "humanDetail", "waiting", "chainOfRecord", "replyTo", "humanQuestions", "humanAnswers", "delegatedDecision",
] as const;

/** A compact listing row: the elided fields are absent, not empty, and `fieldsElided` names them. */
export type CompactQueueItem = Omit<QueueItem, (typeof COMPACT_ELIDED_FIELDS)[number] | "fieldsElided"> & {
  fieldsElided: Array<(typeof COMPACT_ELIDED_FIELDS)[number]>;
  /** Derived one-line preview; summary and elided content retain their own meaning. */
  displayText: string;
};

/** `qitemId` narrows either finder to one row, so a caller can ask again whether that row still qualifies. */
/** waiting: false skips the waiting view of each row (the stuck sweep's own reads); the default builds it. */
type FindOverdueOptions = { now?: string; rig?: string; limit?: number; compact?: boolean; qitemId?: string; waiting?: boolean };
type FindUndeliveredOptions = { rig?: string; limit?: number; compact?: boolean; qitemId?: string; waiting?: boolean };

function compactRow(item: QueueItem): CompactQueueItem {
  const row: Record<string, unknown> = { ...item, displayText: queueDisplayText(item.summary, item.body, item.qitemId), fieldsElided: [...COMPACT_ELIDED_FIELDS] };
  for (const field of COMPACT_ELIDED_FIELDS) delete row[field];
  return row as unknown as CompactQueueItem;
}

const COMPACT_QUEUE_COLUMN_NAMES = [
  "qitem_id", "ts_created", "ts_updated", "source_session", "destination_session", "state", "priority", "tier", "tags",
  "blocked_on", "handed_off_to", "handed_off_from", "expires_at", "closure_reason", "closure_target", "closure_required_at",
  "claimed_at", "last_nudge_attempt", "last_nudge_result", "last_heartbeat", "resolution", "target_repo",
] as const;
const COMPACT_QUEUE_COLUMNS = COMPACT_QUEUE_COLUMN_NAMES.join(", ");

/** The row fields a delivery ledger reads. A compact listing selects only COMPACT_QUEUE_COLUMN_NAMES, so each must be
 *  one of them: dropping one from that list leaves its field off this type, and its read fails to compile. */
type LedgerRow = Pick<QueueItemRow, Extract<(typeof COMPACT_QUEUE_COLUMN_NAMES)[number],
  "qitem_id" | "state" | "blocked_on" | "destination_session" | "ts_created" | "last_nudge_result" | "claimed_at">>;

/**
 * Stamp-at-FORWARD only (founder root invariant 2026-08-27, superseding 51-09 incr 4
 * stamp-at-write): a LOCAL write never calls this — local rows store the bare
 * member@rig. The cross-host forwarding routes (routes/queue.ts) call it so the
 * forwarding daemon stamps ITS OWN id as the origin before the remote create; the
 * remote's not-bare guard then stores the received triple verbatim (origin never
 * forged). FAIL-OPEN: no reconciled self-id, or a value that is not a bare
 * member@rig (already a triple / malformed), passes through unchanged.
 */
export function stampSelfHostSuffix(session: string): string;
export function stampSelfHostSuffix(session: undefined): undefined;
export function stampSelfHostSuffix(session: string | undefined): string | undefined;
export function stampSelfHostSuffix(session: string | undefined): string | undefined {
  if (session === undefined) return undefined;
  const selfId = getSelfHostId();
  if (!selfId) return session;
  if (session.split("@").length !== 2) return session; // not a bare member@rig — untouched
  return `${session}@${selfId}`;
}

/**
 * 51-09 increment 4b — additive TEACHING for the unknown_destination_rig refusal
 * (arch ruling c9964404, mechanism ii). 3-part destinations ALREADY refuse (BR-1:
 * member@rig@host greedy-folds to rig "rig@host", misses, rejects) — the code is
 * UNCHANGED (C1). When the rejected destination's greedy-parsed rig token CONTAINS
 * '@', return ADDITIVE structured fields (FR-7 precedent) teaching the out-of-band
 * path: the split echo + a hint naming `--host`. C4: a SELF-suffixed destination
 * names the self case and is NEVER auto-stripped/routed home (self-strip is option
 * (i), routed to arch). Returns undefined for 2-part / non-canonical tokens (the
 * refusal is byte-unchanged there). One helper, all four refusal sites (C2). Reads
 * the FR-8 parse contract; the parse family stays byte-identical (C3).
 */
export function destinationRigTeaching(session: string): Record<string, unknown> | undefined {
  const parsed = parseSessionName(session);
  if (parsed.kind !== "canonical" || !parsed.rig.includes("@")) return undefined;
  const at = parsed.rig.lastIndexOf("@");
  const rig = parsed.rig.slice(0, at);
  const host = parsed.rig.slice(at + 1);
  const bare = `${parsed.member}@${rig}`;
  const selfId = getSelfHostId();
  const selfHost = !!selfId && host === selfId;
  return {
    destinationSplit: { member: parsed.member, rig, host },
    selfHost,
    hint: selfHost
      ? `the host suffix '@${host}' is THIS host — the host never rides in the session string; resend the destination as ${bare}`
      : `host does not ride in the session string; use --host ${host} with destination ${bare}`,
  };
}

/**
 * M1 A4b — entity-level teaching for an UNREGISTERED <local>@external destination (the
 * ENTITY half of proof-2; the DOMAIN half is the closed-set fall-through to
 * unknown_destination_rig, A1/A2). A row addressed to a valid @external domain whose
 * entity is not in the registry refuses LOUDLY with the structured teaching from the
 * gateway resolver (how to register + "not an agent seat"). Loads the registry only for
 * the (rare) @external refusal path. Undefined for non-@external / registered / scheme.
 */
/** Refusal teachings issued because nobody is registered yet (the load result's `noHumans`), so the refusal's
 *  wording can say so. Kept off the teaching object itself, whose fields are unchanged. */
const NOBODY_REGISTERED_TEACHINGS = new WeakSet<object>();

export function externalAdmissionTeaching(
  session: string,
  loadRegistry: () => LoadResult = loadHumanRegistry,
): Record<string, unknown> | undefined {
  const parsed = parseSessionName(session);
  if (parsed.kind !== "external") return undefined;
  if (resolveExternal(parsed.local, []).kind === "scheme") return undefined;
  const reg = loadRegistry();
  if (!reg.ok && reg.noHumans) {
    // Nobody registered yet: not a broken registry. Same fields as below; the hint names the registration verb.
    const teaching = {
      externalDomain: parsed.domain,
      registryLoadError: true,
      registryError: reg.error,
      hint:
        `human registry admission is unavailable because no human is registered yet: ${reg.error}. ` +
        "Register the person with rig gateway human add; do not downgrade the destination to an agent seat.",
    };
    NOBODY_REGISTERED_TEACHINGS.add(teaching);
    return teaching;
  }
  if (!reg.ok) {
    return {
      externalDomain: parsed.domain,
      registryLoadError: true,
      registryError: reg.error,
      ...(/projection/i.test(reg.error) ? { registryProjectionError: true } : {}),
      hint:
        `human registry admission is unavailable because the registry/projection failed to load: ${reg.error}. ` +
        "Repair the existing registry projection from its fragments; do not re-add the human or downgrade the destination to an agent seat.",
    };
  }
  const entities = reg.entities.map((e) => ({ entityId: e.entityId, address: e.address }));
  const res = resolveExternal(parsed.local, entities);
  if (res.kind !== "unregistered") return undefined; // registered/scheme were admitted upstream
  return { externalDomain: parsed.domain, unregisteredEntity: parsed.local, hint: res.error };
}

/** The refusal teaching for ANY rejected destination: the @external entity teaching
 *  (A4b) OR the host-suffix teaching (4b). One helper, all four refusal sites. */
export function destinationRefusalTeaching(
  session: string,
  loadRegistry: () => LoadResult = loadHumanRegistry,
): Record<string, unknown> | undefined {
  return externalAdmissionTeaching(session, loadRegistry) ?? destinationRigTeaching(session);
}

function destinationValidationError(
  field: "destination_session" | "to_session",
  session: string,
  loadRegistry: () => LoadResult,
): QueueRepositoryError {
  const teaching = destinationRefusalTeaching(session, loadRegistry);
  if (teaching?.registryLoadError === true) {
    return new QueueRepositoryError(
      "human_registry_unavailable",
      NOBODY_REGISTERED_TEACHINGS.has(teaching)
        ? `${field} ${session} cannot be admitted because no human is registered yet: ${String(teaching.registryError)}`
        : `${field} ${session} cannot be admitted because the human registry failed to load: ${String(teaching.registryError)}`,
      teaching,
    );
  }
  return new QueueRepositoryError(
    "unknown_destination_rig",
    `${field} ${session} references an unknown rig`,
    teaching,
  );
}

/**
 * MF6: does a transport error/reason string denote a TIMEOUT (ambiguous — the
 * send may have landed) rather than a definite failure? Used to classify a wake
 * delivery as `indeterminate` vs `failed`.
 */
function isWakeTimeoutSignal(s: string | undefined): boolean {
  return !!s && /timeout|timed\s*out|etimedout/i.test(s);
}

export interface QueueDestinationAdvisory {
  code: "unmatched_destination_seat" | "destination_status";
  /** `conversation`: an address OpenRig issued to a person's own conversation, which reads its queue; not a seat. */
  status?: "missing" | "archived" | "hosted" | "conversation" | "unknown";
  destinationSession: string;
  availableDestinations: string[];
  message: string;
}

/** Who asks for a destination advisory. `fromAnotherHost`: a send that came from another machine (`rig send --host`, or a
 *  relay), whose caller already chose this machine, so the advisory doesn't tell it to pass --host. */
export interface QueueDestinationAdvisoryContext { fromAnotherHost?: boolean }

export { buildQueueTransfer } from "./queue-transfer-export.js";

/** The tags that say where a row is filed, the only ones a correction can remove (addTags with remove). */
const FILING_TAG = /^(project|mission|slice):/;

/** Live: a created request's project, mission and slice, from its place tags, so the board places it without a read per event. A
 *  service is a mission whose records say so (workshape: service), never a tag. Each is null when untagged. */
export function workOfTags(tags: string | null | undefined): { project: string | null; mission: string | null; slice: string | null } {
  // Always present (null when untagged), so an event without them is from an older daemon. The NEWEST place tag of each kind wins: tags
  // are add-only, so a re-file from mission A to B leaves both tags and the one added last says where the row is now.
  let list: unknown; try { list = tags ? JSON.parse(tags) : null; } catch { return { project: null, mission: null, slice: null }; }
  const strings = Array.isArray(list) ? (list as unknown[]).filter((x): x is string => typeof x === "string") : [];
  return { project: placeTagOf(strings, "project:"), mission: placeTagOf(strings, "mission:"), slice: placeTagOf(strings, "slice:") };
}
/** Live: every mission a row is in now, from its mission: tags in the order they were added (de-duplicated). A row a service carries out
 *  has both homes, its own mission and the service (the workshapes contract: Studio shows it in both, totals count it once), and a re-file
 *  leaves both tags too, so a reader takes every one, as Work's own mission lists do (tag=mission:<id>). Always present ([] when none). */
export function missionsOfTags(tags: string | null | undefined): { missions: string[] } {
  let list: unknown; try { list = tags ? JSON.parse(tags) : null; } catch { return { missions: [] }; }
  const out: string[] = [];
  for (const t of Array.isArray(list) ? list : []) if (typeof t === "string" && t.startsWith("mission:") && t.length > 8 && !out.includes(t.slice(8))) out.push(t.slice(8));
  return { missions: out };
}
/** The value of the newest `<prefix><value>` tag (tags are add-only, in the order they were added), or null. The one reading of where a row
 *  is now, for queue events and Studio's open snapshot alike. */
export function placeTagOf(tags: readonly string[], prefix: string): string | null {
  for (let i = tags.length - 1; i >= 0; i--) { const t = tags[i]; if (t !== undefined && t.startsWith(prefix) && t.length > prefix.length) return t.slice(prefix.length); }
  return null;
}

/** A request's gate roles from its tags (gate-predicate's gateRolesOf: the one gate parser), for queue.created and for a tag-add that adds
 *  a gate: a reader that replays the log (Studio's Live) can date a review or QA step instead of reading today's tags into the past.
 *  Always present (`gates: []` when it has none), so an event without the field is from an older daemon: unknown, not ungated. */
export function gatesOfTags(tags: string | null | undefined): { gates: string[] } {
  let list: unknown; try { list = tags ? JSON.parse(tags) : null; } catch { return { gates: [] }; }
  return { gates: Array.isArray(list) ? gateRolesOf((list as unknown[]).filter((x): x is string => typeof x === "string")) : [] };
}

export class QueueRepository {
  readonly db: Database.Database;
  readonly deliveryDrains: RigDeliveryDrainStore;
  /** What this daemon last read of each `host:` blocker it checks, by reference (remote-blocker.ts). Memory only. */
  readonly remoteBlockerObservations = new Map<string, RemoteBlockerObservation>();
  /** A host those checks couldn't reach: its consecutive failures and when it is read again (ms). Memory only. */
  readonly remoteBlockerHostBackoff = new Map<string, { failures: number; dueAt: number }>();
  readonly transitionLog: QueueTransitionLog;
  private readonly eventBus: EventBus;
  readonly destinationAdvisory: (sessionRef: string, context?: QueueDestinationAdvisoryContext) => QueueDestinationAdvisory | null;
  private readonly validateRig: (sessionRef: string) => boolean;
  private readonly canRecordDestination: (sessionRef: string) => boolean;
  private readonly hasLateAnswers: boolean;
  private readonly hasAnswerConversations: boolean;
  /** Whether migration 226's owed held-sender notice index exists here; read once, on the first owed-notice page. */
  private owedHeldNoticeIndexed: boolean | undefined;
  private wakeDrainIndexed: boolean | undefined;
  private transport: QueueNudgeTransport | undefined;
  /** W1 (transactional closure): the durable wake-intent store. A terminal act
   *  (handoff / handoff-and-complete) stages an outbox intent row INSIDE its
   *  db.transaction so close + transition + intent commit as one act or none;
   *  the delivery drains from that committed intent afterward. Wired post-
   *  construction by startup (dep-graph ordering, like transport).
   *
   *  ABSENT = the test/bootstrap path, and what that means differs by caller —
   *  it is NOT a blanket best-effort fallback:
   *   • a nudge-intended TERMINAL close+successor act FAILS CLOSED (MF2):
   *     {@link assertTerminalClosureHasIntent} throws `wake_intent_store_unavailable`
   *     rather than produce an executed-but-unwoken item (pass `nudge:false` for a
   *     wake-less close);
   *   • {@link deliverWakeForSuccessor} — and only it — falls back to the pre-W1
   *     best-effort {@link maybeNudge} when no store is attached (P34 made that
   *     fallback real code rather than a promise in a comment). */
  private outbox: OutboxHandler | undefined;
  private readonly hasTransferFence: boolean;
  /** #2829 slice 1 — cold-start notifier, late-wired by startup after the restore orchestrator exists. */
  private wakeWithoutReceiverNotifier: ((destinationSession: string, drainPass?: object) => void) | undefined;
  private standbyWake?: (destination: string, owed: () => boolean) => Promise<boolean> | undefined;
  // A first clear may recover durable refusals observed before startup. Later clears need
  // a new positive refusal/attention episode, so a returning prompt cannot spin retries.
  private readonly promptRecoveryState = new Map<string, boolean>();
  private readonly promptClearRetries = new Map<string, number>();
  private resolveOccupantGeneration?: (sessionName: string) => string | null;
  private isSenderSendable?: (sender: string) => boolean;
  private readonly resolveSessionAddresses: (name: string) => string[];
  private readonly hasPendingPostCompactStage?: (sessionName: string) => boolean;
  private readonly wakeRepo: QueueWakeRepository;
  private watchdogJobsRepo: WatchdogJobsRepository | undefined;
  /** PL-007 Workspace Primitive — true when migration 038 has applied the
   *  queue_items.target_repo column. Older test fixtures that bypass the
   *  canonical migration list don't have the column; INSERTs degrade to
   *  the pre-PL-007 statement and target_repo input is silently dropped.
   *  Production daemons always have the column (migration is in startup.ts). */
  private readonly hasTargetRepoColumn: boolean;
  /** queue_item_tags (migration 231), which tag filters read. */
  private readonly hasQueueItemTagsTable: boolean;
  private readonly hasSummaryColumn: boolean;
  private readonly hasHumanIntentColumn: boolean;
  private readonly hasReplyToColumn: boolean;
  private readonly hasNetworkWaitColumn: boolean;
  private readonly hasReturnRouteColumn: boolean;
  private readonly hasHumanQuestionsColumn: boolean;
  private readonly hasDelegatedDecisionColumn: boolean;
  private readonly hasEvidenceRefColumn: boolean;
  private readonly hasEvidenceRefRootsColumn: boolean;
  private readonly hasCloseEvidenceColumns: boolean;
  /** Migration 241: the transition that last changed the row's filing (filingTransitionId). */
  private readonly hasFilingTransitionColumn: boolean;
  private readonly hasMintingGenColumn: boolean;
  private readonly hasClaimedGenColumn: boolean;
  private readonly hasQueueTransitionsTable: boolean;
  private readonly hasErasedIdsTable: boolean;
  private readonly hasTransitionProvenanceColumn: boolean;
  private readonly hasOwnerNotificationColumns: boolean;
  private readonly loadHumanRegistryFn: () => LoadResult;
  private readonly humanRegistryMemo = new AsyncLocalStorage<{
    closed: boolean;
    loaded?: { ok: true; result: LoadResult } | { ok: false; error: unknown };
  }>();
  /** Registered shared channels (0.7.3): `<id>@external` participants whose rows post to their Slack channel. */
  private readonly sharedChannelsFn: () => ReadonlyArray<{ address: string }>;
  private readonly readSharedChannelsFn: () => ReadonlyArray<{ entityId: string; address: string }> | null;
  /** A hosted member's trigger, from the authored rosters on this host. */
  private readonly hostedWakeFn: (destination: string) => RosterWake | null;
  /** Whether the rosters list an address as a hosted member, trigger or not. */
  private readonly hostedMemberFn: (destination: string) => boolean;
  /** Whether the hosted rosters can't be read, so a hosted member can't be ruled out. */
  private readonly hostedRosterUnavailableFn: () => boolean;
  private readonly hostedMembersFn: () => RosterMember[];
  private readonly permissionDecider?: (ask: QueueItem, requester: string) => { session: string; describe?: string } | null;
  private readonly hostedWakeFetch: typeof fetch | undefined;
  /** When this process last wrote each session's inbox check-in, so a seat that polls often writes at most once a minute. */
  private readonly inboxCheckInWrittenAt = new Map<string, number>();
  private inboxCheckInWriteFailed = false;
  /** OPR.0.4.6.WF3 FR-6 — injected by startup (never imported): the
   *  workflow domain's is-live-frontier-packet predicate. */
  private readonly workflowFrontierPredicate:
    | ((qitemId: string) => { instanceId: string; workflowName: string } | null)
    | undefined;

  constructor(
    db: Database.Database,
    eventBus: EventBus,
    opts?: {
      validateRig?: (sessionRef: string) => boolean;
      /** Write admission may keep a destination that receiver selection cannot yet use. Defaults to validateRig. */
      canRecordDestination?: (sessionRef: string) => boolean;
      destinationAdvisory?: (sessionRef: string, context?: QueueDestinationAdvisoryContext) => QueueDestinationAdvisory | null;
      /**
       * R1 fix (PL-004 Phase A revision): durable+waking-by-default transport
       * for create / handoff / handoff-and-complete. When provided, the
       * repository nudges the destination after the corresponding transaction
       * commits and records last_nudge_attempt + last_nudge_result via
       * recordNudgeAttempt(). When absent, no nudge is issued (caller is in
       * a test or daemon-bootstrap path where transport is not yet wired).
       */
      transport?: QueueNudgeTransport;
      /**
       * OPR.0.4.6.WF3 FR-6 — the frontier close-path guard's INJECTED
       * predicate (the validateRig injection precedent: the queue is
       * the lower primitive and NEVER imports the workflow domain;
       * startup wires the workflow domain's exported predicate in).
       * Absent (tests, bootstrap, pre-workflow schemas) = zero new
       * behavior.
       */
      workflowFrontierPredicate?: (qitemId: string) => { instanceId: string; workflowName: string } | null;
      /**
       * GHOST-STAGE (h): resolve the SOURCE seat's atom-B occupant generation-uuid so a handoff
       * nudge carries the composing generation on its Sent: line (the injected-predicate precedent —
       * the queue is the lower primitive and never imports the session domain; startup wires
       * SessionRegistry.currentOccupantGenerationForSession in). Absent ⇒ UNKNOWN ⇒ the gen suffix
       * is omitted (never forged).
       */
      resolveOccupantGeneration?: (sessionName: string) => string | null;
      /** #2895 (a): whether `rig send <sender>` can reach this sender (startup wires SessionRegistry.senderIsSendable,
       *  the same injected-predicate layering). Absent ⇒ the envelope keeps today's reply line. */
      isSenderSendable?: (sender: string) => boolean;
      resolveSessionAddresses?: (name: string) => string[];
      /** True while a managed compaction still owes this seat a post-compaction step (turn boundary, restore or audit). */
      hasPendingPostCompactStage?: (sessionName: string) => boolean;
      loadHumanRegistry?: () => LoadResult;
      sharedChannels?: () => ReadonlyArray<{ address: string }>;
      /** #3268: the registered shared channels, or null when the participant file can't be read. Absent ⇒ read it from
       *  the OpenRig home. */
      readSharedChannels?: () => ReadonlyArray<{ entityId: string; address: string }> | null;
      hostedWake?: (destination: string) => RosterWake | null;
      isHostedMember?: (destination: string) => boolean;
      /** Absent ⇒ the rosters read as available. */
      hostedRosterUnavailable?: () => boolean;
      hostedMembers?: () => RosterMember[];
      hostedWakeFetch?: typeof fetch;
      /** Who decides a runner's permission ask after its person answers, while the runner waits (startup wires the
       *  receiving-agent order, `permissionDeciderFor`). Absent, or null for an ask: the ask closes with the answer, as
       *  before, and the runner reads it there. */
      permissionDecider?: (ask: QueueItem, requester: string) => { session: string; describe?: string } | null;
    }
  ) {
    this.db = db;
    this.hasTransferFence = detectTable(db, "queue_transfer_relinquished");
    this.deliveryDrains = new RigDeliveryDrainStore(db);
    this.eventBus = eventBus;
    this.transitionLog = new QueueTransitionLog(db);
    this.wakeRepo = new QueueWakeRepository(db, (value) => this.isPersonAddress(value));
    this.validateRig = opts?.validateRig ?? (() => true);
    this.canRecordDestination = opts?.canRecordDestination ?? this.validateRig;
    this.hasLateAnswers = detectTable(db, "queue_late_answers");
    this.hasAnswerConversations = detectTable(db, "queue_answer_questions");
    this.destinationAdvisory = opts?.destinationAdvisory ?? (() => null);
    if (opts?.transport) this.attachTransport(opts.transport);
    this.workflowFrontierPredicate = opts?.workflowFrontierPredicate;
    this.resolveOccupantGeneration = opts?.resolveOccupantGeneration;
    this.isSenderSendable = opts?.isSenderSendable;
    this.resolveSessionAddresses = opts?.resolveSessionAddresses ?? ((name) => [name]);
    this.hasPendingPostCompactStage = opts?.hasPendingPostCompactStage;
    this.loadHumanRegistryFn = opts?.loadHumanRegistry ?? (() => loadHumanRegistry());
    this.sharedChannelsFn = opts?.sharedChannels ?? (() => sharedChannelAddresses());
    this.readSharedChannelsFn = opts?.readSharedChannels ?? (() => readSharedChannelAddresses());
    this.hostedWakeFn = opts?.hostedWake ?? defaultHostedWake;
    this.hostedMemberFn = opts?.isHostedMember ?? defaultIsHostedMember;
    this.hostedRosterUnavailableFn = opts?.hostedRosterUnavailable ?? (() => false);
    this.hostedMembersFn = opts?.hostedMembers ?? defaultHostedMembers;
    this.permissionDecider = opts?.permissionDecider;
    this.hostedWakeFetch = opts?.hostedWakeFetch;
    this.hasTargetRepoColumn = detectQueueColumn(db, "target_repo");
    this.hasQueueItemTagsTable = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_item_tags'").get();
    this.hasSummaryColumn = detectQueueColumn(db, "summary");
    this.hasHumanIntentColumn = detectQueueColumn(db, "human_intent");
    this.hasReplyToColumn = detectQueueColumn(db, "reply_to");
    this.hasNetworkWaitColumn = !!db.prepare("SELECT 1 FROM pragma_table_info('network_requests') WHERE name = 'remote_wait'").get();
    this.hasReturnRouteColumn = detectQueueColumn(db, "return_route");
    this.hasHumanQuestionsColumn = detectQueueColumn(db, "human_questions");
    this.hasDelegatedDecisionColumn = detectQueueColumn(db, "delegated_decision");
    this.hasEvidenceRefColumn = detectQueueColumn(db, "evidence_ref");
    this.hasEvidenceRefRootsColumn = detectQueueColumn(db, "evidence_ref_roots");
    this.hasCloseEvidenceColumns = detectQueueColumn(db, "close_evidence_ref") && detectQueueColumn(db, "close_evidence_ref_roots");
    this.hasFilingTransitionColumn = detectQueueColumn(db, "filing_transition_id");
    this.hasQueueTransitionsTable = detectTable(db, "queue_transitions");
    this.hasErasedIdsTable = detectTable(db, "queue_erased_ids");
    const transitionColumns = this.hasQueueTransitionsTable
      ? new Set((db.prepare("PRAGMA table_info(queue_transitions)").all() as Array<{ name: string }>).map((column) => column.name))
      : new Set<string>();
    this.hasTransitionProvenanceColumn = transitionColumns.has("identity_provenance");
    this.hasOwnerNotificationColumns = transitionColumns.has("owner_notification_kind")
      && transitionColumns.has("owner_notification_level");
    // GHOST-STAGE (e/Class-B): generation stamps (migration 063). Defensive detect so a pre-063
    // harness degrades (writers skip the columns; the release predicate never matches unstamped rows).
    this.hasMintingGenColumn = detectQueueColumn(db, "minting_generation_uuid");
    this.hasClaimedGenColumn = detectQueueColumn(db, "claimed_by_generation_uuid");

    // OPR.0.3.2.20 — register the EXACT human-seat regex predicate as
    // a SQLite function so the attention query can apply the strict
    // check BEFORE LIMIT. LIKE / GLOB patterns are supersets that
    // would let malformed rows (e.g., 'human-@kernel' — empty name
    // segment) occupy the LIMIT window and hide valid attention items
    // behind them (guard re-verify-3 BLOCKER 1).
    // better-sqlite3 db.function is idempotent; safe to call once at
    // construction.
    // OPR.0.4.4.19: single-source regex — the SQL function delegates to the
    // session-name's canonical predicate (legacy and external) so SQL-side and TS-side
    // checks cannot drift.
    db.function("is_human_seat_session", { deterministic: true }, (value: unknown) =>
      typeof value === "string" && isHumanSeatSessionRef(value) ? 1 : 0
    );
  }

  /** Startup attaches the generation-aware shared repository. Isolated domain
   *  fixtures fall back to a repository on this same SQLite connection. */
  attachWatchdogJobsRepository(repo: WatchdogJobsRepository): void {
    this.watchdogJobsRepo = repo;
  }

  /** #4903: told of each row that left its claim with no queue event of its own (see `claimReleased`). It must not throw. */
  onClaimReleased?: (qitemId: string) => void;

  /** Says a row's claim was released, for a writer that publishes no queue event. The word goes out once the caller's
   *  transaction is over, since a transaction here never spans a microtask; it may have rolled back, so read the row. */
  claimReleased(qitemId: string): void {
    queueMicrotask(() => this.onClaimReleased?.(qitemId));
  }

  /** Startup wires this after queue/watchdog composition. Tests may also call
   * it after reconstruction; it only reconciles queue-owned repeating timers. */
  reconcileWaitReminders(changedQitem?: string, proofChanged = false): void {
    refreshQueueWaits(this.db, this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db), changedQitem, proofChanged, id => this.isPersonAddress(id));
  }

  /** Observe committed queue changes; callbacks should schedule work, not perform it inline. */
  subscribeChanges(onChange: (qitemId: string) => void): () => void {
    return this.eventBus.subscribe((event) => {
      if (event.type.startsWith("queue.") && "qitemId" in event && typeof event.qitemId === "string") onChange(event.qitemId);
    });
  }

  startWaitReminders(): () => void {
    this.reconcileWaitReminders();
    return this.eventBus.subscribe((event) => {
      if (event.type.startsWith("queue.") && "qitemId" in event && typeof event.qitemId === "string") {
        this.reconcileWaitReminders(event.qitemId);
      } else if (event.type === "proof.judged" || event.type === "proof.sources_changed") {
        this.reconcileWaitReminders(undefined, true);
      }
    });
  }

  /**
   * Attach the wake-path transport AFTER construction. Used by daemon
   * startup, where SessionTransport is constructed later in the dep graph
   * than QueueRepository (because SessionTransport needs agentActivityStore
   * which itself needs eventBus). Calling this is safe at any time; create /
   * handoff / handoff-and-complete will start nudging on the next call.
   */
  attachTransport(transport: QueueNudgeTransport): void {
    this.transport = transport;
    transport.configureGuardedWakes?.(entries => entries.every(entry => this.wakeStillApplicable(entry)), qitemId => !!this.transferFence(qitemId));
    // A retry the bridge already has was admitted by its pass, so only a drain or a restore holds it now, as the bridge's
    // own waiter would; the pass's own admission (draft-aware mode too) is in deliverDraftHeldMessagesOnIdle.
    transport.configureHeldRetryAdmission?.(sessionName => !this.draftHeldPaused(sessionName));
  }

  /** The one rule for whether a queue wake still applies: its row is there, at the same seat, not fenced by a transfer, and either (a stored
   *  wake) still the current intent or (a nudge) still live. The transport asks it before it writes and when it records a hold (#4419). */
  private wakeStillApplicable(entry: QueueWakeFacts): boolean {
    const row = entry.auditPointer ? this.getById(entry.auditPointer) : null;
    if (!row || this.transferFence(row.qitemId) || row.destinationSession !== entry.destinationSession) return false;
    return entry.outboxId.startsWith(WAKE_INTENT_PREFIX) ? this.currentWakeIntent(entry) && !this.keptNoticeScrubbedSinceClaim(entry.outboxId)
      : isBlockerLive(row.state);
  }

  /** A handoff's notice that a scrub blanked while it waited (the scrub clears every copy's text) is written again before it is sent, from
   *  the record alone: the destination, the host and the successor id, which the scrub keeps. A notice that isn't current is left blank. */
  private restoreScrubbedKeptNotice(outboxId: string): void {
    if (!outboxId.startsWith(CLAIM_OVERRIDDEN_WAKE_PREFIX)) return;
    const entry = this.outbox?.getById(outboxId);
    // Not while another delivery holds it: that delivery's final check must still find the blank the scrub left and refuse its old text.
    if (!entry || entry.body !== "" || entry.deliveryState === "sending" || !entry.auditPointer || !this.currentWakeIntent(entry)) return;
    const row = this.getById(entry.auditPointer);
    const id = Number(outboxId.slice(CLAIM_OVERRIDDEN_WAKE_PREFIX.length));
    const record = row && this.keptHandoffRecords(row).find((r) => r.transitionId === id);
    if (!row || !record) return;
    const body = wrapPaneEnvelope(entry.senderSession, entry.destinationSession, keptHandoffNoticeBody(row.qitemId, row.state, record),
      { stampISO: new Date().toISOString(), genUuid: this.resolveOccupantGeneration?.(entry.senderSession) ?? undefined, replyToQitem: row.qitemId, ...this.senderReach(entry.senderSession) });
    // The scrub cleared the entry's tags with its text. A notice is OpenRig's own send, so the system-owned trigger tag goes back with the body,
    // and only that tag: the others, and the old text, are not the record's to restore.
    this.db.prepare("UPDATE outbox_entries SET body = ?, tags = ? WHERE outbox_id = ? AND body = ''").run(body, JSON.stringify([WAKE_TRIGGER_OPENRIG_TAG]), outboxId);
  }

  /** #4419: a handoff's notice to the holder that a scrub blanked after a delivery claimed it. The text that delivery holds may name what the
   *  scrub removed, so it isn't sent; the entry goes back, and the next pass writes it again from the record (restoreScrubbedKeptNotice). */
  private keptNoticeScrubbedSinceClaim(outboxId: string): boolean {
    if (!outboxId.startsWith(CLAIM_OVERRIDDEN_WAKE_PREFIX)) return false;
    // An entry an erasure deleted since the claim is refused too: the text the delivery holds is no longer the record's to send.
    const entry = this.outbox?.getById(outboxId);
    return !entry || entry.body === "";
  }

  /** #4419: a holder's notice a scrub blanked that no record can write again (an ordinary close's notice, or one that is no longer current) is
   *  retired, so its old text is never sent and a drain doesn't pick it up again. True when it was retired. */
  private retireUnrebuildableNotice(outboxId: string): boolean {
    if (!outboxId.startsWith(CLAIM_OVERRIDDEN_WAKE_PREFIX)) return false;
    const entry = this.outbox?.getById(outboxId);
    if (!entry || entry.body !== "" || !["pending", "failed", "indeterminate", "retained"].includes(entry.deliveryState)) return false;
    const row = entry.auditPointer ? this.getById(entry.auditPointer) : null;
    const id = Number(outboxId.slice(CLAIM_OVERRIDDEN_WAKE_PREFIX.length));
    if (row && this.currentWakeIntent(entry) && this.keptHandoffRecords(row).some((r) => r.transitionId === id)) return false;
    // The record is there but can't be read: that is not a missing record, so the notice is left as it is (see unreadableNoticeRecord).
    if (this.unreadableNoticeRecord(outboxId)) return false;
    this.db.prepare(`UPDATE outbox_entries SET delivery_state = 'retired', retired_at = ?, retired_by = ?, retirement_reason = ?
      WHERE outbox_id = ? AND delivery_state = ?`)
      .run(new Date().toISOString(), FALLBACK_ACTOR, "a scrub removed this notice's text, and no record can write it again", outboxId, entry.deliveryState);
    return true;
  }

  /** #4691: whether a blank holder notice's delivery record is there but can't be read, while its source still keeps its state at the notice's
   *  seat. That is not a missing record: the notice is left exactly as it is (held if it was held, pending if it was not) until the record is
   *  repaired, when a pass writes it again, or someone retires it by hand. A source that was reopened, moved or redirected, and a note the
   *  daemon did not write, are not this case. */
  private unreadableNoticeRecord(outboxId: string): boolean {
    if (!outboxId.startsWith(CLAIM_OVERRIDDEN_WAKE_PREFIX)) return false;
    const entry = this.outbox?.getById(outboxId);
    if (!entry || entry.body !== "" || !["pending", "failed", "indeterminate", "retained"].includes(entry.deliveryState)) return false;
    const row = entry.auditPointer ? this.getById(entry.auditPointer) : null;
    const id = Number(outboxId.slice(CLAIM_OVERRIDDEN_WAKE_PREFIX.length));
    return !!row && row.destinationSession === entry.destinationSession && this.keptHandoffUnreadable(row).includes(id);
  }

  private reportUnreadableNotice(outboxId: string): void {
    const entry = this.outbox?.getById(outboxId);
    const held = entry?.deliveryState === "retained";
    console.warn(`[queue] the notice ${outboxId} for ${entry?.auditPointer ?? "its row"} is left ${held ? "held and blank" : "as it is"}: its delivery record can't be read. It is written again once the record is repaired${held ? ", or retired with 'rig seat retire-held-message'" : ""}.`);
  }

  private currentWakeIntent(entry: QueueWakeFacts): boolean {
    const row = entry.auditPointer ? this.db.prepare("SELECT state, destination_session FROM queue_items WHERE qitem_id=?").get(entry.auditPointer) as { state: string; destination_session: string } | undefined : undefined;
    // That notice stays current while the row stays closed by the close that made it; every other wake, while its row
    // waits on its destination. A reopen and another close end it: its text names the earlier successor.
    if (entry.outboxId.startsWith(CLAIM_OVERRIDDEN_WAKE_PREFIX)) {
      if (row !== undefined && row.destination_session === entry.destinationSession && isHandoffKeptState(row.state)) {
        // #4345: the notice for a source that kept its canceled, failed or denied state stays current while its record is the source's.
        const id = Number(entry.outboxId.slice(CLAIM_OVERRIDDEN_WAKE_PREFIX.length));
        return this.keptHandoffRecords({ qitemId: entry.auditPointer!, state: row.state }).some((r) => r.transitionId === id);
      }
      if (row === undefined || !isTerminalState(row.state) || row.destination_session !== entry.destinationSession) return false;
      const closed = TERMINAL_QUEUE_STATES.map(() => "?").join(",");
      const close = this.db.prepare(`SELECT transition_id FROM (
        SELECT transition_id, state, LAG(state) OVER (ORDER BY transition_id) AS previous_state
        FROM queue_transitions WHERE qitem_id=?)
        WHERE state IN (${closed}) AND (previous_state IS NULL OR previous_state NOT IN (${closed})) ORDER BY transition_id DESC LIMIT 1`)
        .get(entry.auditPointer, ...TERMINAL_QUEUE_STATES, ...TERMINAL_QUEUE_STATES) as { transition_id: number } | undefined;
      return Number(entry.outboxId.slice(CLAIM_OVERRIDDEN_WAKE_PREFIX.length)) === close?.transition_id;
    }
    if (row?.state !== "pending" || row.destination_session !== entry.destinationSession) return false;
    // A reroute that stages a wake replaces the row's earlier wakes for that seat: its create wake, an earlier reroute's
    // wake and an earlier unpark's wake. Without this, a row that comes back to a seat it was rerouted away from would
    // get the old wake again beside the new one.
    if (this.wakeReplacedByReroute(entry)) return false;
    const prefix = `${WAKE_INTENT_PREFIX}blocker-`;
    if (!entry.outboxId.startsWith(prefix)) return true;
    const expected = Number(entry.outboxId.slice(prefix.length));
    const latest = this.db.prepare(`SELECT transition_id FROM (
      SELECT transition_id, state, LAG(state) OVER (ORDER BY transition_id) AS previous_state
      FROM queue_transitions WHERE qitem_id=?)
      WHERE state='pending' AND previous_state IS NOT 'pending' ORDER BY transition_id DESC LIMIT 1`)
      .get(entry.auditPointer) as { transition_id: number } | undefined;
    return expected === latest?.transition_id;
  }

  /** Whether a wake's outcome no longer belongs on its row, so the row's last wake result is left as it is (the wake's
   *  own outbox entry is still settled). Only once the row has been rerouted: the row now waits on another seat, or a
   *  later reroute's wake has replaced this one. Any reroute counts for the first, one that staged no wake included, so
   *  a send for the seat the row left does not overwrite what the move recorded (a wake that was not retained, for one).
   *  A row that was never rerouted keeps today's bookkeeping. */
  private wakeOutcomeStale(entry: Pick<OutboxEntry, "outboxId" | "auditPointer" | "destinationSession">): boolean {
    // A holder's notice stops being current when its row is reopened or closed another way (no reroute needed): its completion settles its
    // own entry and never replaces the row's newer wake result (#4419).
    if (entry.outboxId.startsWith(CLAIM_OVERRIDDEN_WAKE_PREFIX)) return !this.currentWakeIntent(entry);
    if (!entry.auditPointer || !this.wasRerouted(entry.auditPointer)) return false;
    const row = this.db.prepare("SELECT destination_session FROM queue_items WHERE qitem_id = ?")
      .get(entry.auditPointer) as { destination_session: string } | undefined;
    if (!row || row.destination_session !== entry.destinationSession) return true;
    return this.wakeReplacedByReroute(entry);
  }

  /** Whether a reroute has replaced this wake: a reroute staged a wake for the same seat after this wake was staged.
   *  Only the create's wake and the wakes keyed on a transition (a reroute's, an unpark's) are ordered this way. Once
   *  replaced, a wake stays replaced, whatever moves follow. A move that staged no wake (no `wake` option, or a full
   *  held-message quota) replaces nothing, so a row it brings back to a seat finds that seat's wakes as they were. */
  private wakeReplacedByReroute(entry: Pick<OutboxEntry, "outboxId" | "auditPointer" | "destinationSession">): boolean {
    const qitemId = entry.auditPointer;
    if (!qitemId) return false;
    // The create's wake comes before any transition of its row; the others carry the transition they are keyed on.
    const createWake = `${WAKE_INTENT_PREFIX}${qitemId}`;
    let staged: number;
    if (entry.outboxId === createWake) staged = 0;
    else if (entry.outboxId.startsWith(FALLBACK_WAKE_PREFIX)) staged = fallbackWakeTransition(entry.outboxId);
    else if (entry.outboxId.startsWith(BLOCKER_WAKE_PREFIX)) staged = Number(entry.outboxId.slice(BLOCKER_WAKE_PREFIX.length));
    else return false;
    if (!Number.isInteger(staged)) return false;
    const reroutes = this.db.prepare(
      "SELECT outbox_id FROM outbox_entries WHERE audit_pointer = ? AND destination_session = ? AND substr(outbox_id, 1, ?) = ?",
    ).all(qitemId, entry.destinationSession, FALLBACK_WAKE_PREFIX.length, FALLBACK_WAKE_PREFIX) as Array<{ outbox_id: string }>;
    return reroutes.some(({ outbox_id }) => {
      if (outbox_id === createWake) return false; // the row's own create wake, whatever its id
      const transition = fallbackWakeTransition(outbox_id);
      return Number.isInteger(transition) && transition > staged;
    });
  }

  /** Whether the row has been rerouted, from its transitions: every routeToFallback move writes one, with a wake or
   *  not. A reroute's transition is written in-process, so it has no identity provenance; a transition the update route
   *  wrote with the same actor and note is not a reroute. The live log is read, then the archive the retention sweep
   *  moves an aged closed row's transitions to, so a reopened archived row reads as rerouted too (the tables and the
   *  rule fallbackLineStart uses). */
  private wasRerouted(qitemId: string): boolean {
    if (!this.hasQueueTransitionsTable) return false;
    for (const table of ["queue_transitions", ...(detectTable(this.db, "queue_transitions_archive") ? ["queue_transitions_archive"] : [])]) {
      const stamped = table === "queue_transitions"
        ? this.hasTransitionProvenanceColumn
        : (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === "identity_provenance");
      if (this.db.prepare(
        `SELECT 1 FROM ${table} WHERE qitem_id = ? AND actor_session = ? AND substr(transition_note, 1, ?) = ?
          ${stamped ? "AND identity_provenance IS NULL" : ""} LIMIT 1`,
      ).get(qitemId, FALLBACK_ACTOR, "fallback-routed: ".length, "fallback-routed: ") !== undefined) return true;
    }
    return false;
  }

  /** A wake's source and urgency at the seat's level: the trigger decides the source; the row's priority (urgent or
   *  critical) makes it urgent, marked by whoever created the row. */
  private wakeAdmission(qitemId: string, trigger: WakeTrigger): import("./seat-delivery-guard.js").AdmissionInput & { urgentBy?: string } {
    const row = this.getById(qitemId);
    const urgent = row?.priority === "urgent" || row?.priority === "critical";
    // OpenRig's own row is marked urgent by OpenRig, not by the person whose obligation it's about.
    return { source: trigger, urgent, ...(urgent && row ? { urgentBy: trigger === "openrig" ? "OpenRig" : row.sourceSession } : {}) };
  }

  private classifyWakeResult(res: Awaited<ReturnType<QueueNudgeTransport["send"]>>, destinationSession?: string): WakeAttemptOutcome {
    // Held by the seat's hold or interruption level (on purpose; a retry is held again) is the typing guard's; any other
    // retention is the draft-aware delivery's (a draft, an unreadable input, a native prompt), which can clear.
    if (res.outcome === "retained") return { classified: "retained", nudgeResult: res.reason === "typing_guard_enabled"
      ? "retained:typing_guard" : "retained:draft_aware", ...(res.outboxIds ? { heldOutboxIds: res.outboxIds } : {}) };
    // Queued for the seat's hook bridge: it reaches the seat's context at the next turn boundary, which isn't a claim.
    // The bridge owns the row now (handed to the hook, typed by its fallback, or named uncertain), so it isn't finalized.
    if (res.outcome === "bridged") return { classified: "bridged", nudgeResult: "bridged:queued" };
    // The nudge result keeps its words; a wake that reached a seat at its usage limit, or may have, also gets a note on the row.
    const usageLimit = res.usageLimit ? { usageLimit: { asOf: res.usageLimit.asOf, resetsAt: res.usageLimit.resetsAt,
      ...(res.sessionName ? { sessionName: res.sessionName } : {}) } } : {};
    if (res.ok) return res.verified ? { classified: "verified", nudgeResult: "verified", ...usageLimit } : { classified: "indeterminate", nudgeResult: "delivered-ack-pending", ...usageLimit };
    const detail = res.error ?? res.reason ?? "unknown";
    // Input evidence survives receipt removal: an issued paste or uncertain Enter is never an unsent failure.
    const inputUncertain = res.sent === true || res.inputPhase === "attempted" || res.inputPhase === "written"
      || (res.sent !== false && res.inputPhase !== "not_reached" && (res.reason === "delivery_indeterminate" || res.reason === "submit_failed"));
    if (inputUncertain || isWakeTimeoutSignal(res.reason) || isWakeTimeoutSignal(res.error)) {
      return { classified: "indeterminate", nudgeResult: `indeterminate:${detail}`, ...usageLimit };
    }
    const outcome: WakeAttemptOutcome = { classified: "failed", nudgeResult: `failed:${detail}`, preInputFailure: res.inputPhase === "not_reached" && res.sent !== true };
    // #2829 slice 1 — positive no-receiver evidence rides the shared send path: a send
    // that never reached the input phase means the seat was gone before the wake could be
    // typed. Best-effort; it can never change this classification.
    if (outcome.preInputFailure === true && destinationSession !== undefined) {
      try { this.wakeHasNoReceiver(destinationSession); } catch { /* never changes the outcome */ }
    }
    return outcome;
  }

  /**
   * W1 (transactional closure): attach the durable wake-intent store AFTER
   * construction (same dep-graph reason as {@link attachTransport}). Once
   * attached, handoff / handoff-and-complete stage an outbox intent row inside
   * their terminal transaction, so the close and its wake intent are one commit.
   */
  attachOutbox(outbox: OutboxHandler): void {
    // MF2: the wake intent must commit INSIDE the terminal transaction, which is
    // only true when the outbox writes on the SAME connection. An outbox backed by
    // a different DB would let the intent survive a rolled-back close (or vice
    // versa) — "neither one act nor none". Reject a split-DB outbox at wire time.
    if (outbox.db !== this.db) {
      throw new QueueRepositoryError(
        "outbox_db_mismatch",
        "attachOutbox requires an OutboxHandler bound to the SAME database connection as the queue repository — a split DB breaks the atomic close+intent seam",
      );
    }
    this.outbox = outbox;
  }

  /** #2829 slice 1 — late-wired cold-start notifier. Fired (fire-and-forget, never
   * awaited, never throwing) whenever a wake's destination provably has no receiver:
   * the drain's skip branch and the unroutable send classification both land here. */
  attachWakeWithoutReceiverNotifier(notifier: (destinationSession: string, drainPass?: object) => void): void {
    this.wakeWithoutReceiverNotifier = notifier;
  }

  attachStandbyWake(wake: NonNullable<QueueRepository["standbyWake"]>): void {
    this.standbyWake = wake;
  }

  /** The one transition-write classifier. It consumes structured state/action facts only. */
  private classifyOwnerNotification(input: {
    action: "create" | "update";
    destinationSession: string;
    previousState?: QueueState;
    previousBlockedOn?: string | null;
    nextState: QueueState;
    nextBlockedOn?: string | null;
    explicitKind?: QueueUpdateInput["ownerNotificationKind"];
    humanIntent?: "decision" | "update" | null;
    humanAlert?: boolean;
    gatewayInbound?: boolean;
  }): { kind: string; level: OwnerNotificationLevel } | null {
    if (input.explicitKind === "human-decision-resolved") {
      return { kind: input.explicitKind, level: "NOTICE" };
    }
    // Nobody registered yet isn't a broken registry: a row to a registered shared channel still posts (0.7.3).
    const people = registeredPeople(this.readHumanRegistry());
    if (!people) return null;
    const blockedHuman = resolveRegisteredHumanAddress(input.nextBlockedOn, people);
    const previousBlockedHuman = resolveRegisteredHumanAddress(input.previousBlockedOn, people);
    const enteredHumanPark = input.nextState === "blocked" && blockedHuman !== null &&
      (input.previousState !== "blocked" || previousBlockedHuman !== blockedHuman);
    if (enteredHumanPark) return { kind: "human-required", level: "ALERT" };

    const destinationHuman = resolveRegisteredHumanAddress(input.destinationSession, people);
    if (input.action === "create" && destinationHuman !== null) {
      // A person's Slack message routed to a person is already in Slack: as it arrived, it's on Steering and the TUI and
      // isn't echoed back. A later park of it on a person is a new ask, classified (and posted) on that update.
      if (input.gatewayInbound) return { kind: "human-required", level: "RECORD" };
      // Slack subscription filters only apply when Slack is the primary connector. When a person's primary connector
      // is relay (or by default when no Slack subscription restricts it), plain asks post by default (`every-ask`),
      // so ordinary relay asks post (ALERT) independently of any retained Slack-specific subscription.
      const person = people.find((entity) => entity.address === destinationHuman);
      const primaryBinding = person?.connectorBindings.find((b) => b.role === "primary");
      const posts = input.humanAlert === true
        || (primaryBinding?.kind === "relay"
          ? true
          : slackSubscriptionFor(person).preset === "every-ask");
      return input.humanIntent === "update"
        ? { kind: "human-update", level: "NOTICE" }
        : { kind: "human-required", level: posts ? "ALERT" : "RECORD" };
    }
    // A row to a registered shared channel posts there as a notice, whatever its intent: a channel takes correspondence,
    // so nothing it says can answer, approve or escalate (0.7.3).
    if (input.action === "create" && input.destinationSession?.endsWith("@external") && this.sharedChannelsFn().some((channel) => channel.address === input.destinationSession)) {
      return { kind: "human-update", level: "NOTICE" };
    }
    return null;
  }

  /**
   * W1 (transactional closure) — the PUBLIC composable primitive (stage half).
   * Stage the durable WAKE INTENT for a successor qitem from INSIDE a terminal
   * act's `db.transaction` (the queue's own connection), so the intent commits
   * atomically with the close + transition. Public + composable so any
   * close+successor writer — handoff / handoff-and-complete today, Mission Control
   * / Workflow via the P34 follow-on — can call it within its own transaction (the
   * `createWithinTransaction` precedent), making that wiring pure EXTENSION, not
   * rework. Pair with {@link assertTerminalClosureHasIntent}, run as the LAST
   * statement of the same transaction.
   *
   * The pane nudge itself is a post-commit side effect (reversed-never — a pane
   * write inside the txn would make the transaction lie); what is durable is this
   * intent row, which the delivery drains afterward. Freezes the emitting envelope
   * (MF4); idempotent by a deterministic outbox id keyed on the successor.
   * `nudge:false` intends no wake ⇒ no intent. A missing outbox is enforced by the
   * guard (fail-closed, MF2), not silently skipped here.
   */
  stageWakeIntent(
    successorQitemId: string,
    fromSession: string,
    toSession: string,
    identityProvenance: string | null,
    nudge: boolean | undefined,
    trigger: WakeTrigger = "agent",
  ): void {
    // No wake intended (nudge:false) ⇒ no durable intent to make durable. The
    // W1-c guard is nudge-aware for the same reason: absence of an intent is a
    // defect only when a wake WAS intended.
    if (nudge === false) return;
    // The successor row is already written in this txn, so its stored summary is
    // read here rather than threaded through every staging caller.
    const successor = this.getById(successorQitemId);
    this.recordWakeIntent({
      outboxId: `${WAKE_INTENT_PREFIX}${successorQitemId}`,
      auditPointer: successorQitemId,
      qitemId: successorQitemId,
      fromSession,
      toSession,
      identityProvenance,
      bareBody: renderQueueHandoffNudge(successorQitemId, successor?.summary),
      tags: successor?.handedOffFrom || trigger === "openrig"
        ? [...(successor?.handedOffFrom ? [`queue:return:${successor.handedOffFrom}`] : []), ...(trigger === "openrig" ? [WAKE_TRIGGER_OPENRIG_TAG] : [])]
        : undefined,
    });
  }

  /** A handoff's wake, staged as create stages one: a recipient whose held-message quota is full still gets the row,
   *  which records its wake as not retained, so work keeps moving between other seats (#2430). Any other staging
   *  failure rolls the act back. Every close-and-successor writer (queue handoffs, mission control, workflow steps)
   *  stages through it. */
  stageHandoffWake(successorQitemId: string, fromSession: string, toSession: string, identityProvenance: string | null, nudge: boolean | undefined, trigger: WakeTrigger = "agent"): void {
    try {
      this.db.transaction(() => this.stageWakeIntent(successorQitemId, fromSession, toSession, identityProvenance, nudge, trigger))();
    } catch (err) {
      if ((err as { code?: string }).code !== "retained_quota_full") throw err;
      this.recordNudgeAttempt(successorQitemId, `${WAKE_NOT_RETAINED}${(err as Error).message}`);
    }
  }

  /** #2895 (a): the envelope meta for a sender `rig send` can't reach; empty (today's bytes) otherwise or when unwired. */
  private senderReach(sender: string | undefined): { senderReachable?: false; senderRegistered?: false; senderIssuedConversation?: true; personDiscovery?: PersonDiscovery } {
    if (sender && this.isIssuedConversation(sender)) return { senderIssuedConversation: true };
    // #3268: an @external sender's reply is a queue row to it, so name that command only when the queue would accept it.
    if (sender?.endsWith("@external") && this.knownUnregistered(sender)) return { senderRegistered: false };
    if (!sender || !this.isSenderSendable || this.isSenderSendable(sender)) return {};
    const personDiscovery = this.personDiscovery();
    return personDiscovery ? { senderReachable: false, personDiscovery } : { senderReachable: false };
  }

  /** Who the person registry offers, for teaching text only: the default person's address (resolveDefaultPerson, the
   *  rule escalations use), "none-registered" when nobody is, undefined when the registry can't be read or several people
   *  have no default. It never reroutes work or registers anyone. */
  private personDiscovery(): PersonDiscovery | undefined {
    try {
      const loaded = this.readHumanRegistry();
      if (!loaded.ok) return loaded.noHumans === true ? "none-registered" : undefined;
      if (loaded.entities.length === 0) return "none-registered";
      const person = resolveDefaultPerson(loaded.entities).person;
      return person ? { defaultAddress: person.address } : undefined;
    } catch {
      return undefined;
    }
  }

  /** #3268: true only when one read of the person registry and one of the participant file both succeeded, that
   *  snapshot names no such @external address, and the queue's admission refuses it too. Absence comes from that
   *  snapshot, so admission's own later read collapsing to an empty list can't turn "unknown" into "absent". A read
   *  that fails or throws proves nothing, so the caller keeps today's reply line and the notification still goes out. */
  private knownUnregistered(sender: string): boolean {
    try {
      const parsed = parseSessionName(sender);
      if (parsed.kind !== "external") return false;
      const people = registeredPeople(this.readHumanRegistry());
      if (people === null) return false;
      const channels = this.readSharedChannelsFn();
      if (channels === null) return false;
      const entities = [...people.map((p) => ({ entityId: p.entityId, address: p.address })), ...channels];
      return resolveExternal(parsed.local, entities).kind === "unregistered" && !this.canRecordDestination(sender);
    } catch {
      return false;
    }
  }

  private networkRequesterFor(qitemId: string): string | undefined {
    const row = this.db.prepare("SELECT source_session, tags FROM queue_items WHERE qitem_id=?").get(qitemId) as
      { source_session: string; tags: string | null } | undefined;
    return row?.source_session === OPENRIG_SENDER && row.tags ? networkRequester(JSON.parse(row.tags)) : undefined;
  }

  private recordWakeIntent(input: {
    outboxId: string;
    auditPointer: string;
    /** The row this wake delivers, for the reply hint (see EnvelopeMeta.replyToQitem). */
    qitemId?: string;
    fromSession: string;
    toSession: string;
    identityProvenance: string | null;
    bareBody: string;
    tags?: string[];
  }): string | null {
    if (!this.outbox) return null;
    // MF4: freeze the emitting envelope at stage time. Delivery and crash
    // recovery replay these exact bytes without re-resolving the occupant.
    const stampISO = new Date().toISOString();
    const genUuid = this.resolveOccupantGeneration?.(input.fromSession) ?? undefined;
    const frozenEnvelope = wrapPaneEnvelope(
      input.fromSession,
      input.toSession,
      input.bareBody,
      { stampISO, genUuid, ...(input.qitemId ? { replyToQitem: input.qitemId,
        networkRequester: this.networkRequesterFor(input.qitemId) } : {}), ...this.senderReach(input.fromSession) },
    );
    const admission = this.wakeAdmission(input.auditPointer, input.tags?.includes(WAKE_TRIGGER_OPENRIG_TAG) ? "openrig" : "agent");
    // An urgent wake's frozen body carries the line naming who marked it, so a person reading it held sees it too; the
    // transport won't add it a second time when it's delivered.
    const record = {
      outboxId: input.outboxId, senderSession: input.fromSession, destinationSession: input.toSession,
      body: admission.urgentBy ? withUrgentLine(frozenEnvelope, admission.urgentBy) : frozenEnvelope, tags: input.tags, auditPointer: input.auditPointer, identityProvenance: input.identityProvenance,
      ...(admission.urgent ? { urgency: "urgent" } : {}),
    };
    const target = this.transport?.retentionTarget?.(input.toSession, admission);
    if (target) this.outbox.retain(record, target);
    else {
      // Draft-aware wakes remain pending until the transport owns their bounded
      // retry. Manual retention is deliberately never drained.
      const draftTarget = this.transport?.draftAwareTarget?.(input.toSession);
      // The same rule as a held message (#2430): the sender's own held messages there count as room, since this wake
      // coalesces them if it settles as held.
      if (draftTarget) this.outbox.assertRetentionCapacity(draftTarget.nodeId, frozenEnvelope, input.fromSession, [input.outboxId]);
      this.outbox.record(record);
      const binding = this.transport?.deliveryTarget?.(input.toSession);
      if (binding) {
        const standby = readStandbyStop(this.db, binding.nodeId);
        const bindingHasReceiver = standby?.session !== binding.session || standby.pane !== binding.pane;
        const target = bindingHasReceiver ? binding : { ...binding, pane: null };
        this.db.prepare("UPDATE outbox_entries SET guard_binding=? WHERE outbox_id=? AND guard_binding IS NULL")
          .run(JSON.stringify(target), input.outboxId);
      }
    }
    return input.outboxId;
  }

  private stageAutoUnparkWakeIntent(input: {
    qitemId: string;
    destinationSession: string;
    fromSession: string;
    identityProvenance: string | null;
    blockerQitemId: string;
    resumeTransitionId: number;
  }): string | null {
    try {
      // As with a handoff, lack of room for a wake must not undo the result or the released work.
      // Roll back only partial staging; the existing undelivered-work recovery sees the failed nudge.
      return this.db.transaction(() => this.recordWakeIntent({
        outboxId: `${WAKE_INTENT_PREFIX}blocker-${input.resumeTransitionId}`,
        auditPointer: input.qitemId,
        fromSession: input.fromSession,
        toSession: input.destinationSession,
        identityProvenance: input.identityProvenance,
        bareBody: autoUnparkLine(input.blockerQitemId, input.qitemId),
        tags: [AUTO_UNPARK_WAKE_TAG, WAKE_TRIGGER_OPENRIG_TAG, `${AUTO_UNPARK_BLOCKER_TAG_PREFIX}${input.blockerQitemId}`, `queue:return:${input.blockerQitemId}`],
      }))();
    } catch (err) {
      if ((err as { code?: string }).code !== "retained_quota_full") throw err;
      this.recordNudgeAttempt(input.qitemId, `${WAKE_NOT_RETAINED}${(err as Error).message}`);
      return null;
    }
  }

  get hasWakeIntentStore(): boolean {
    return this.outbox !== undefined;
  }

  transferFence(qitemId: string) {
    if (!this.hasTransferFence) return undefined;
    const fence = this.db.prepare<[string], { destinationHostId: string; archiveDigest: string; reconciledAt: string | null }>(`SELECT destination_host_id AS destinationHostId,
      archive_digest AS archiveDigest, reconciled_at AS reconciledAt FROM queue_transfer_relinquished WHERE qitem_id = ?`).get(qitemId);
    return fence && { fenced: true as const, ...fence };
  }

  assertNotFenced(qitemId: string): void {
    const fence = this.transferFence(qitemId);
    if (fence) throw new QueueRepositoryError("qitem_fenced", `fenced: ${fence.reconciledAt ? "retained after reconciliation" : "awaiting reconciliation"} (transfer ${fence.archiveDigest.slice(0, 12)})`, fence);
  }

  private dispatchableTransferRow(): string {
    return this.hasTransferFence ? "queue_items.qitem_id NOT IN (SELECT qitem_id FROM queue_transfer_relinquished)" : "1";
  }

  deliverWakeIntentsAfterCommit(ids: readonly string[]): void {
    for (const id of ids) this.deliverWakeIntentAfterCommit(id);
  }

  /** `coalesce`: the wake of an agent's own row, created or handed off through the queue routes (`wakeWindow`), which may
   *  join or open its seat's wake window (#4490). Every other wake (answers, permission prompts, OpenRig's own rows,
   *  late answers, overrides, unparks, reroutes) goes now, as before. */
  private deliverWakeIntentAfterCommit(outboxId: string, coalesce = false): void {
    queueMicrotask(() => this.humanRegistryMemo.exit(() => {
      if (coalesce && this.holdForWakeWindow(outboxId)) return;
      void this.deliverWakeIntent(outboxId).catch((err) => {
        console.error(`Queue wake delivery failed for ${outboxId}:`, err);
      });
    }));
  }

  /** #4490: the open wake windows, in memory only, keyed by the seat's node: rows sent to two addresses of one seat
   *  wait in one window (each address's rows are still sent apart, as a send names one address). Their members are committed `pending` wake intents, so a daemon that stops with a window open loses
   *  nothing: startup recovery delivers them as it delivers any pending wake. `liveWakeWindows` holds every window whose
   *  timer hasn't fired, including a full one a newer window replaced in `wakeWindows`. */
  private readonly wakeWindows = new Map<string, WakeWindow>();
  private readonly liveWakeWindows = new Set<WakeWindow>();
  /** The sends of windows whose timer fired, until each settles: the daemon's stop waits for them. */
  private readonly activeWakeWindowSends = new Set<Promise<void>>();
  /** Set once the daemon starts stopping: no new window opens after that. */
  private wakeWindowsStopping = false;
  /** The wakes kept for the next start once stopping began: those that would have opened a window then, and the members
   *  of the windows the stop cancelled. A recovery pass leaves them, as it leaves an open window's members, so none goes
   *  out while the daemon stops. The next start's recovery wakes them. */
  private readonly wakeWindowsDeferred = new Set<string>();

  /** Whether this routine wake waits in its seat's wake window instead of going now. It joins a window already open for
   *  its seat, without extending it, when the seat's window is still set and the open one has room. Otherwise it opens one
   *  only when the seat has a window set and is observed idle at its prompt; an unreadable activity, a busy seat or one
   *  waiting on input is woken now, as with the window off. An urgent
   *  or critical row, a row from a registered person and OpenRig's own rows go now and alone; an open window keeps its
   *  members and its close time. */
  private holdForWakeWindow(outboxId: string): boolean {
    const entry = this.outbox?.getById(outboxId);
    if (!entry || !this.transport || entry.deliveryState !== "pending" || !entry.auditPointer) return false;
    if (entry.tags?.includes(WAKE_TRIGGER_OPENRIG_TAG)) return false;
    // One cheap read first: on a daemon where no seat has a window set, nothing more is read per wake.
    if (!anyWakeWindowSet(this.db)) return false;
    if (this.wakeAdmission(entry.auditPointer, "agent").urgent) return false;
    const row = this.getById(entry.auditPointer);
    if (!row) return false;
    // A person's row wakes at once, however it was created (`rig queue create` with a person's source included).
    if (this.mayBePersonSource(row.sourceSession)) return false;
    const seat = entry.destinationSession;
    let nodeId: string | undefined;
    let windowMs = 0;
    try {
      nodeId = resolveGuardTarget(this.db, seat)?.nodeId;
      windowMs = nodeId ? readWakeWindowMs(this.db, nodeId) : 0;
    } catch { windowMs = 0; }
    // Read before joining: a window turned off stops taking rows at once, though the one open still closes on time.
    if (!nodeId || windowMs <= 0) return false;
    const open = this.wakeWindows.get(nodeId);
    if (open && open.members.length < WAKE_WINDOW_MAX_MEMBERS) {
      open.members.push(outboxId);
      return true;
    }
    // No window open, or a full one: this wake opens the next window if the seat is idle. A full window keeps its members
    // and closes on its own timer.
    const activity = this.ownerActivity(seat);
    if (activity?.activity !== "idle-at-prompt" || activity.needsInput.count > 0) return false;
    // The daemon is stopping: no window opens, and the wake stays pending for the next start's recovery.
    if (this.wakeWindowsStopping) {
      this.wakeWindowsDeferred.add(outboxId);
      return true;
    }
    const window: WakeWindow = { members: [outboxId] };
    this.wakeWindows.set(nodeId, window);
    this.liveWakeWindows.add(window);
    // A fixed timer: never extended, cancelled only when the daemon stops, and unref'd so an open window never holds the
    // daemon up.
    window.timer = setTimeout(() => this.humanRegistryMemo.exit(() => {
      this.liveWakeWindows.delete(window);
      if (this.wakeWindows.get(nodeId) === window) this.wakeWindows.delete(nodeId);
      const send = this.deliverWakeWindow(window.members)
        .catch((err) => console.error(`Queue wake window delivery failed for ${seat}:`, err))
        .finally(() => this.activeWakeWindowSends.delete(send));
      this.activeWakeWindowSends.add(send);
    }), windowMs);
    window.timer.unref?.();
    return true;
  }

  /** Whether a row's source is, or may be, a registered person. Nobody registered yet means no person; a registry that
   *  can't be read can't prove the source is an agent, so it reads as a possible person. */
  private mayBePersonSource(source: string): boolean {
    try {
      return this.isHumanDestination(source);
    } catch {
      try {
        const registry = this.readHumanRegistry();
        return registry.ok || registry.noHumans !== true;
      } catch { return true; }
    }
  }

  /** Whether this wake intent waits in an open wake window, or was kept for the next start because the daemon is stopping:
   *  a recovery pass leaves it to the window's own send or to that start. */
  private heldInWakeWindow(outboxId: string): boolean {
    if (this.wakeWindowsDeferred.has(outboxId)) return true;
    for (const window of this.liveWakeWindows) if (window.members.includes(outboxId)) return true;
    return false;
  }

  /** The daemon has started stopping: from now on no new window opens, and a wake that would have opened one stays
   *  `pending` for the next start's recovery. Open windows keep their timers until `stopWakeWindows`. */
  beginStoppingWakeWindows(): void {
    this.wakeWindowsStopping = true;
  }

  /** Offers the pending wakes `eligible` picks (after a hold lifts, say) in a pass the daemon's stop ends: none starts once
   *  stopping began, none is sent after it begins, and the stop waits for a send already under way, as it does a window's.
   *  What's left stays `pending` for the next start's recovery. */
  offerPendingWakes(eligible: (entry: OutboxEntry) => boolean): Promise<void> {
    if (this.wakeWindowsStopping) return Promise.resolve();
    const pass: Promise<void> = this.drainPendingWakeIntents({ eligible, stopRequested: () => this.wakeWindowsStopping })
      .then(() => undefined)
      .finally(() => this.activeWakeWindowSends.delete(pass));
    this.activeWakeWindowSends.add(pass);
    return pass;
  }

  /** The daemon is stopping: the open windows' timers are cancelled before the transport goes, so no window sends into a
   *  closing daemon, and no new window opens. Their members, and the wakes that would have opened one, stay `pending`,
   *  a recovery pass during the stop leaves them, and the next start's recovery wakes them like any pending wake. A
   *  window's send already under way is awaited. */
  async stopWakeWindows(): Promise<void> {
    this.beginStoppingWakeWindows();
    for (const window of this.liveWakeWindows) {
      if (window.timer) clearTimeout(window.timer);
      for (const member of window.members) this.wakeWindowsDeferred.add(member);
    }
    this.liveWakeWindows.clear();
    this.wakeWindows.clear();
    await Promise.all([...this.activeWakeWindowSends]);
  }

  /** A closed window's members share one wake through the existing delivery: the first still-current member leads and the
   *  rest join its send. A member whose row was claimed, closed or moved meanwhile is left out (superseded), one held at
   *  a different level than the lead goes on its own, and each member's outcome is recorded on its own row. */
  private async deliverWakeWindow(members: readonly string[]): Promise<void> {
    const attempted = new Set<string>();
    for (let i = 0; i < members.length; i++) {
      // A member already claimed into an earlier send (or settled elsewhere) is skipped by deliverWakeIntent itself.
      await this.deliverWakeIntent(members[i]!, attempted, undefined, undefined, members.slice(i + 1));
    }
  }

  /**
   * W1-c (transactional closure): the runtime SEAM GUARD. Called as the LAST
   * statement inside a terminal act's db.transaction, it makes an
   * executed-but-unwoken close UNWRITABLE: if this transaction wrote a terminal
   * close AND a wake was intended, a durable wake intent for the successor MUST
   * exist in the same transaction. If it does not, throw — the whole act rolls
   * back at the seam, not at review.
   *
   * Nudge-aware: nudge:false intends no wake, so no intent is required. MF2:
   * fail-closed when a wake IS intended but no intent store is attached (the
   * guarantee is then impossible). PUBLIC composable primitive (guard half): any
   * close+successor writer runs this as the LAST statement of its own transaction
   * — handoff / handoff-and-complete today, Mission Control / Workflow via P34.
   */
  assertTerminalClosureHasIntent(
    sourceQitemId: string,
    successorQitemId: string,
    nudge: boolean | undefined,
  ): void {
    if (nudge === false) return; // no wake intended ⇒ no intent required
    // MF2: fail CLOSED. A nudge-intended terminal act with no intent store cannot
    // make its wake durable, so the guarantee is impossible — refuse the close
    // rather than silently produce an executed-but-unwoken item (the exact class
    // W1 makes unwritable). Production always attaches an outbox at startup.
    if (!this.outbox) {
      throw new QueueRepositoryError(
        "wake_intent_store_unavailable",
        "a nudge-intended terminal act requires an attached wake-intent store to make its wake durable — none attached (pass nudge:false for a wake-less close, or attach an outbox)",
      );
    }
    // Reads the txn-visible (uncommitted) state on this connection.
    const src = this.getById(sourceQitemId);
    if (!src || !isTerminalState(src.state)) return; // not a terminal close
    const intent = this.outbox.getById(`${WAKE_INTENT_PREFIX}${successorQitemId}`);
    // A successor whose wake a full held-message quota refused records that instead, and stands (#2430).
    if (!intent && !this.getById(successorQitemId)?.lastNudgeResult?.startsWith(WAKE_NOT_RETAINED)) {
      throw new QueueRepositoryError(
        "terminal_close_without_wake_intent",
        `terminal closure of ${sourceQitemId} committed without staging its wake intent for ${successorQitemId} — one act or none is violated`,
      );
    }
  }

  /**
   * Attempt a current committed notification. A live claim, known success or manual
   * hold is left alone; failed/uncertain history permits another attempt. A recovery
   * pass tracks its coalesced members only in memory so each is attempted once per pass.
   */
  /** #2789: a wake committed while its seat had no pane froze a binding that can never match once the seat is bound, so
   *  the delivery guard refused it on every retry. Such an intent takes its first live binding, on the same node and
   *  canonical session, only when it is known to have written no input (pending, or failed, which a send records only
   *  without a write) and carries no expected identity of its own. A wake still pending was never sent at all, so the
   *  same holds for one frozen with a pane: a wake held while its seat's terminal server was gone, whose seat a restore
   *  then relaunched as a new occupant, goes to that occupant (the row is the seat's). Other previously pane-bound intents
   *  use the separate, proof-only reconciliation at claim below; the guard's write-time check against the selected
   *  binding still holds. `entry` is the intent as read before its claim. Called inside the claim's transaction. */
  private bindFirstTarget(entry: OutboxEntry): void {
    const frozen = entry.guardBinding;
    if (!frozen || (frozen.pane !== null && entry.deliveryState !== "pending")
      || (entry.deliveryState !== "pending" && entry.deliveryState !== "failed")) return;
    if (this.outbox!.expectedIdentity(entry.outboxId)) return;
    const live = this.transport?.deliveryTarget?.(entry.destinationSession);
    if (!live?.pane || live.nodeId !== frozen.nodeId || live.session !== frozen.session) return;
    this.db.prepare("UPDATE outbox_entries SET guard_binding = ? WHERE outbox_id = ?").run(JSON.stringify(live), entry.outboxId);
  }

  private setWakePreInputFailure(outboxId: string, proved: boolean): void {
    const entry = this.outbox!.getById(outboxId);
    if (!entry || (!proved && !entry.tags?.includes(WAKE_PRE_INPUT_FAILURE_TAG))) return;
    const tags = (entry.tags ?? []).filter(tag => tag !== WAKE_PRE_INPUT_FAILURE_TAG);
    if (proved) tags.push(WAKE_PRE_INPUT_FAILURE_TAG);
    this.db.prepare("UPDATE outbox_entries SET tags = ? WHERE outbox_id = ?").run(JSON.stringify(tags), outboxId);
  }

  /** The wake intents a delivery has claimed and has not finished settling (#4419): a drain's repair of a scrubbed notice leaves these alone,
   *  since the send that holds one still decides, from its blank body, whether the notice goes back. */
  private readonly wakeSendsInFlight = new Set<string>();

  private async deliverWakeIntent(
    outboxId: string,
    attempted: Set<string> = new Set(), // this pass's attempt history, inherited by any release it delivers
    eligible: (entry: OutboxEntry) => boolean = () => true,
    mayWake: (entry: OutboxEntry) => boolean = eligible,
    windowPeers: readonly string[] = [], // #4490: the rest of a closed wake window, offered to this send
  ): Promise<"delivered" | "indeterminate" | "failed" | "skipped" | "retained"> {
    const claimed: string[] = [];
    try {
      return await this.deliverWakeIntentRun(claimed, outboxId, attempted, eligible, mayWake, windowPeers);
    } finally {
      for (const id of claimed) this.wakeSendsInFlight.delete(id);
    }
  }

  private async deliverWakeIntentRun(
    claimed: string[], // filled with each intent this delivery claims, so deliverWakeIntent can release them when it ends
    outboxId: string,
    attempted: Set<string>,
    eligible: (entry: OutboxEntry) => boolean,
    mayWake: (entry: OutboxEntry) => boolean,
    windowPeers: readonly string[],
  ): Promise<"delivered" | "indeterminate" | "failed" | "skipped" | "retained"> {
    if (!this.outbox) return "skipped";
    if (!this.transport) return "skipped"; // no transport → stays pending for a later drain
    if (attempted.has(outboxId)) return "skipped";
    const alreadyHeld = this.outbox.getById(outboxId);
    if (alreadyHeld?.auditPointer && this.transferFence(alreadyHeld.auditPointer)) return "skipped";
    if (alreadyHeld?.auditPointer && this.informationOnly(alreadyHeld.auditPointer)) return "skipped";
    if (alreadyHeld?.deliveryState === "retained" || alreadyHeld?.deliveryState === "retired") {
      if (this.deliveryDrains.holds(alreadyHeld.destinationSession)) return "retained";
      if (alreadyHeld.auditPointer && !this.wakeOutcomeStale(alreadyHeld)) this.recordNudgeAttempt(alreadyHeld.auditPointer, "retained:typing_guard");
      return "retained";
    }
    const standbyWorkId = alreadyHeld?.auditPointer;
    if (standbyWorkId && (alreadyHeld.deliveryState === "pending" || alreadyHeld.deliveryState === "failed")) {
      const owed = () => {
        const entry = this.outbox?.getById(outboxId);
        const row = this.getById(standbyWorkId);
        return !!entry && entry.deliveryState === alreadyHeld.deliveryState && !!row && isBlockerLive(row.state)
          && row.destinationSession === entry.destinationSession && !this.deliveryDrains.holds(entry.destinationSession)
          && this.currentWakeIntent(entry) && mayWake(entry);
      };
      const starting = this.standbyWake?.(alreadyHeld.destinationSession, owed);
      if (starting && (!await starting || !owed())) return "skipped";
    }
    const claim = (entry: OutboxEntry): boolean => {
      if (entry.auditPointer && this.transferFence(entry.auditPointer)) return false;
      if (this.deliveryDrains.holds(entry.destinationSession) || !eligible(entry) || attempted.has(entry.outboxId)) return false;
      let rebound: NonNullable<OutboxEntry["guardBinding"]> | undefined;
      const frozen = entry.guardBinding;
      if (entry.deliveryState === "failed" && entry.tags?.includes(WAKE_PRE_INPUT_FAILURE_TAG) && frozen?.pane) {
        const live = this.transport?.deliveryTarget?.(entry.destinationSession);
        if (!live || live.nodeId !== frozen.nodeId || live.session !== frozen.session
          || live.occupant !== frozen.occupant || live.pane !== frozen.pane) {
          const row = entry.auditPointer ? this.getById(entry.auditPointer) : undefined;
          // A proved-unsent queue notification follows its existing seat's current binding. Startup draining shares
          // this claim, so check current work and restore custody before consuming the failed attempt's proof.
          if (!entry.outboxId.startsWith(WAKE_INTENT_PREFIX) || !live?.pane || live.nodeId !== frozen.nodeId
            || this.outbox!.expectedIdentity(entry.outboxId) || !row || row.state !== "pending" || row.handedOffFrom
            || !this.currentWakeIntent(entry) || !this.reachableWakeRetryable(row, new Date())
            || [entry.destinationSession, ...this.resolveSessionAddresses(entry.destinationSession), live.session]
              .some(address => this.hasPendingPostCompactStage?.(address))) return false;
          rebound = live;
        }
      }
      if (!this.outbox!.claimForDelivery(entry.outboxId)) return false;
      if (rebound) {
        this.db.prepare("UPDATE outbox_entries SET guard_binding = ? WHERE outbox_id = ?").run(JSON.stringify(rebound), entry.outboxId);
        this.transitionLog.append({
          qitemId: entry.auditPointer!, state: "pending", actorSession: "queue@system",
          transitionNote: `queue wake binding reconciled ${JSON.stringify({ outboxId: entry.outboxId, from: frozen, to: rebound })}`,
        });
      }
      if (entry.tags?.includes(WAKE_PRE_INPUT_FAILURE_TAG)) this.setWakePreInputFailure(entry.outboxId, false);
      this.bindFirstTarget(entry);
      attempted.add(entry.outboxId);
      return true;
    };
    let superseded = false;
    const actionable = (entry: import("./outbox-handler.js").OutboxEntry): boolean => {
      if (!eligible(entry)) return false;
      const current = this.currentWakeIntent(entry);
      if (!current) {
        // Existing failed state means the requested old delivery was refused;
        // the explicit tag distinguishes supersession from a transport attempt.
        // Do not stamp last_nudge_result or delivered_at: neither happened.
        const changed = this.db.prepare("UPDATE outbox_entries SET delivery_state = 'failed', tags = ? WHERE outbox_id = ? AND delivery_state = 'pending'")
          .run(JSON.stringify([...(entry.tags ?? []), "queue:wake-superseded"]), entry.outboxId);
        superseded ||= changed.changes > 0;
      }
      return current;
    };
    const group = this.db.transaction(() => {
      this.restoreScrubbedKeptNotice(outboxId);
      if (this.retireUnrebuildableNotice(outboxId)) return [];
      // A blank notice whose record is there but can't be read is not a notice that no record can write: it waits as it is, unmarked.
      if (this.unreadableNoticeRecord(outboxId)) { this.reportUnreadableNotice(outboxId); return []; }
      const candidate = this.outbox!.getById(outboxId);
      if (!candidate || !["pending", "failed", "indeterminate"].includes(candidate.deliveryState) || !actionable(candidate)) return [];
      if (!claim(candidate)) return [];
      const first = candidate; // Keep each member's pre-claim uncertainty.
      const intents = [first];
      // The recipient this send goes to: the first member's binding after its claim (a never-sent wake takes the seat's
      // current occupant there). The transport refuses a whole send if any member's binding differs, so each other member
      // joins only when its own binding after its claim is the same. Otherwise its claim is undone (a savepoint) and it goes
      // in its own send, as it was: a never-sent wake still goes once, and an attempted one keeps its own recipient.
      const bindingOf = (id: string) => JSON.stringify(this.outbox!.getById(id)?.guardBinding ?? null);
      const recipient = bindingOf(first.outboxId);
      const mismatch = Symbol("binding differs");
      const join = (entry: OutboxEntry): boolean => {
        try {
          this.db.transaction(() => {
            if (!claim(entry)) throw mismatch;
            if (bindingOf(entry.outboxId) !== recipient) { attempted.delete(entry.outboxId); throw mismatch; }
          })();
          return true;
        } catch (error) {
          if (error === mismatch) return false;
          throw error;
        }
      };
      const correlation = first.tags?.find(tag => tag.startsWith("queue:return:"));
      // Group by outcome at the seat's current level: each member is admitted with its own source and urgency, and only
      // members with the first one's outcome (typed or held) go together. With no level (off, draft-aware), everything is
      // admitted, so a returned result and its resume still go as one send. At a level, a routine wake never rides in on
      // an urgent one, nor an urgent one under a routine one's hold; any other member waits for its own delivery.
      const outcome = (entry: OutboxEntry) => {
        const trigger: WakeTrigger = entry.tags?.includes(WAKE_TRIGGER_OPENRIG_TAG) ? "openrig" : "agent";
        const admission = entry.auditPointer ? this.wakeAdmission(entry.auditPointer, trigger) : { source: trigger, urgent: false };
        return this.transport?.retentionTarget?.(entry.destinationSession, { source: admission.source, urgent: admission.urgent }) ? "held" : "typed";
      };
      const firstOutcome = outcome(first);
      if (correlation) {
        const peers = this.db.prepare(WAKE_INTENT_GROUP_PEERS_SQL).all(first.destinationSession, correlation) as Array<{ outbox_id: string }>;
        for (const peer of peers) {
          const entry = this.outbox!.getById(peer.outbox_id)!;
          // Only a wake for the same recipient, as with a window's members below: decided after its claim (join).
          if (outcome(entry) !== firstOutcome) continue;
          if (actionable(entry) && join(entry)) intents.push(entry);
        }
      }
      // A wake window's other members join on the same terms: current, unclaimed, for the same recipient binding, and with
      // the first one's outcome.
      for (const peerId of windowPeers) {
        if (intents.some(member => member.outboxId === peerId)) continue;
        const entry = this.outbox!.getById(peerId);
        if (!entry || entry.destinationSession !== first.destinationSession
          || !["pending", "failed", "indeterminate"].includes(entry.deliveryState)) continue;
        // Only a wake for the same recipient: the transport refuses a whole send if any member's recorded binding isn't
        // the live one, so a member for another occupant goes in its own send, with its own outcome (join decides it
        // after the member's claim, when a never-sent wake has taken the current occupant).
        if (!actionable(entry) || outcome(entry) !== firstOutcome) continue;
        if (join(entry)) intents.push(entry);
      }
      return intents;
    })();
    const intent = group[0];
    for (const member of group) { claimed.push(member.outboxId); this.wakeSendsInFlight.add(member.outboxId); }
    if (!intent) return superseded ? "failed" : "skipped";
    // Only deliver a wake for a qitem that actually exists. A wake intent whose
    // target qitem is missing — a caller-recorded id under this prefix (the route
    // no longer refuses those), or a successor already swept — is finalized
    // `failed`, never sent as a real wake.
    if (!intent.auditPointer || !this.getById(intent.auditPointer)) {
      this.outbox.finalizeDelivery(outboxId, "failed");
      return "failed";
    }
    const qitemId = intent.auditPointer ?? outboxId;
    // Preserve the original envelope/source generation; add context without rewriting its stored bytes.
    const recoveryNotice = (members: OutboxEntry[]): string => {
      const recovered = members.filter(entry => entry.deliveryState !== "pending");
      if (!recovered.length) return "";
      return recovered.every(entry => entry.deliveryState === "failed" && entry.tags?.includes(WAKE_PRE_INPUT_FAILURE_TAG))
        ? "Recovered queue notification: a wake that failed before input is retried once when the current binding is reachable again.\n"
        : "Recovered queue notification: delivery may repeat after an earlier unconfirmed attempt.\n";
    };
    // The group was formed on the first member's outcome, so its own source and urgency reach that same outcome at the
    // send; the other members' bodies keep their own frozen urgent lines.
    const trigger: WakeTrigger = group[0]!.tags?.includes(WAKE_TRIGGER_OPENRIG_TAG) ? "openrig" : "agent";
    // The level can change while this send waits for the seat's lease. Under the lease, each member is admitted again with
    // its own source and urgency; only those with the first member's outcome go with this send, and the others go back
    // to their state before this claim (never marked delivered, held or failed) for their own delivery.
    // A hosted member's trigger already accepted the ring for exactly these intents, or may have before it stopped
    // answering (tagged below): recovery doesn't ring it again, since each ring can start a run. Any other wake rings: a new intent, or one claimed but never sent.
    if (group.every((entry) => entry.tags?.includes(HOSTED_WAKE_ACCEPTED_TAG))) {
      for (const entry of group) this.outbox.finalizeDelivery(entry.outboxId, "indeterminate");
      return "indeterminate";
    }
    const released: OutboxEntry[] = [];
    // Splitting members by level is the recheck's job; a single member has no peer to split from and already
    // carries its own source. The send's notificationCurrent checks its fence and intent after waiting for the seat.
    const recheckMembers: NonNullable<import("./session-transport.js").SendOpts["recheckMembers"]> | undefined = group.length < 2 ? undefined : (holds, held) => {
      const current = (entry: OutboxEntry) => entry.auditPointer && !this.transferFence(entry.auditPointer) && this.currentWakeIntent(entry)
        && !this.keptNoticeScrubbedSinceClaim(entry.outboxId);
      // Without the lead, let surviving members retry under their own admission instead of borrowing the lead's.
      const keep = !current(intent) ? [] : group.filter((entry, i) => {
        if (i === 0) return true;
        if (!current(entry) || !entry.auditPointer) return false;
        const memberTrigger: WakeTrigger = entry.tags?.includes(WAKE_TRIGGER_OPENRIG_TAG) ? "openrig" : "agent";
        const admission = this.wakeAdmission(entry.auditPointer, memberTrigger);
        return holds({ source: admission.source, urgent: admission.urgent }) === held;
      });
      for (const entry of group) {
        if (keep.includes(entry)) continue;
        this.db.transaction(() => {
          const restored = this.db.prepare("UPDATE outbox_entries SET delivery_state = ? WHERE outbox_id = ? AND delivery_state = 'sending'").run(entry.deliveryState, entry.outboxId);
          // This member never reached transport input, so its earlier failed-attempt proof still applies.
          if (restored.changes && entry.tags?.includes(WAKE_PRE_INPUT_FAILURE_TAG)) this.setWakePreInputFailure(entry.outboxId, true);
        })();
        released.push(entry);
      }
      return keep.length > 0 && { text: recoveryNotice(keep) + joinWakeBodies(keep), outboxIds: keep.map(entry => entry.outboxId) };
    };
    const outcome = await this.performWakeSend(
      qitemId, intent.destinationSession, intent.senderSession, undefined, recoveryNotice(group) + joinWakeBodies(group), group.map(entry => entry.outboxId),
      trigger, recheckMembers,
    );
    // A lone member whose row was fenced while it waited for the seat: the transport wrote nothing (its
    // notificationCurrent check refused), so the entry goes back exactly as it was for the transfer to settle.
    // That is not a refusal to record — only a closed or transferred row ends a wake, never a park that moved.
    if (group.length === 1 && outcome.preInputFailure === true && intent.auditPointer && this.transferFence(intent.auditPointer)) {
      for (const entry of group) {
        this.db.transaction(() => {
          const restored = this.db.prepare("UPDATE outbox_entries SET delivery_state = ? WHERE outbox_id = ? AND delivery_state = 'sending'")
            .run(entry.deliveryState, entry.outboxId);
          // The claim cleared the earlier failed attempt's proof that nothing was written; this attempt wrote nothing either.
          if (restored.changes && entry.tags?.includes(WAKE_PRE_INPUT_FAILURE_TAG)) this.setWakePreInputFailure(entry.outboxId, true);
        })();
      }
      return "skipped";
    }
    // A holder's notice a scrub blanked while it waited, when the send's own result shows nothing was written (refused before input, or
    // held by draft-aware delivery): it goes back as it was and leaves the draft holds, to be written again from the record on the next
    // pass. A send that wrote or may have written keeps its result, so a typed notice is never typed again (#4419).
    if (group.length === 1 && (outcome.preInputFailure === true || outcome.classified === "retained") && this.keptNoticeScrubbedSinceClaim(intent.outboxId)
      && ["sending", "retained"].includes(this.outbox.getById(intent.outboxId)?.deliveryState ?? "")) {
      this.db.transaction(() => {
        this.outbox!.withdrawDraftHeld(intent.outboxId);
        this.db.prepare("UPDATE outbox_entries SET delivery_state = ? WHERE outbox_id = ? AND delivery_state IN ('sending', 'retained')")
          .run(intent.deliveryState, intent.outboxId);
      })();
      return "skipped";
    }
    // A bridged wake isn't confirmed, so the pass counts it as unconfirmed; its row is the bridge's to settle.
    let reportedState: "delivered" | "indeterminate" | "failed" | "retained" = outcome.classified === "verified" ? "delivered"
      : outcome.classified === "bridged" ? "indeterminate" : outcome.classified;
    for (const intent of group) {
      if (released.includes(intent)) continue;
      // A member whose copy an erasure removed while the send was in flight has nothing left to settle; the others still do.
      if (!this.outbox.getById(intent.outboxId)) continue;
      // A no-write retry cannot settle whether an earlier attempt landed.
      const earlierUnknown = intent.deliveryState === "indeterminate" && outcome.classified === "failed";
      const finalState = earlierUnknown ? "indeterminate" : outcome.classified === "verified" ? "delivered" : outcome.classified === "bridged" ? null : outcome.classified;
      const nudgeResult = earlierUnknown ? `indeterminate:earlier delivery unconfirmed; retry ${outcome.nudgeResult}` : outcome.nudgeResult;
      if (earlierUnknown) reportedState = "indeterminate";
      const qitemId = intent.auditPointer!;
      const blockerRef = intent.tags?.includes(AUTO_UNPARK_WAKE_TAG)
        ? intent.tags
            .find((tag) => tag.startsWith(AUTO_UNPARK_BLOCKER_TAG_PREFIX))
            ?.slice(AUTO_UNPARK_BLOCKER_TAG_PREFIX.length)
        : undefined;
      // A wake the guard ended as superseded was not held, so its row does not report a held wake, whatever the row is by now (#4419).
      const endedByGuard = outcome.classified === "retained" && (() => {
        const now = this.outbox!.getById(intent.outboxId);
        return now?.deliveryState === "failed" && !!now.tags?.includes("queue:wake-superseded");
      })();
      const wakeEvent = this.db.transaction(() => {
        if (!endedByGuard && !this.wakeOutcomeStale(intent)) this.recordNudgeAttempt(qitemId, nudgeResult, outcome.usageLimit);
        if (finalState) this.outbox!.finalizeDelivery(intent.outboxId, finalState);
        // Only a first attempt creates proof: an actual retry consumes it even if it again fails before input.
        if (intent.deliveryState === "pending" && finalState === "failed" && outcome.preInputFailure === true) {
          this.setWakePreInputFailure(intent.outboxId, true);
        }
        // The acceptance (or a ring that may have arrived) belongs to this intent, so recovery can tell this wake already rang.
        if (hostedRingMayHaveArrived(outcome.nudgeResult)) {
          this.db.prepare(`UPDATE outbox_entries SET tags = json_insert(COALESCE(tags, '[]'), '$[#]', ?)
            WHERE outbox_id = ? AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(outbox_entries.tags, '[]')) WHERE value = ?)`)
            .run(HOSTED_WAKE_ACCEPTED_TAG, intent.outboxId, HOSTED_WAKE_ACCEPTED_TAG);
        }
        // A blocker wake the guard ended as superseded was not held: it leaves no held delivery in the transition or the park status.
        if (!blockerRef || endedByGuard) return null;

        // A row erased while its wake was sent has nothing left to record the blocker's attempt on.
        const item = this.getById(qitemId);
        if (!item) return null;
        const transition = this.transitionLog.append({
          qitemId,
          state: item.state,
          actorSession: "queue@system",
          transitionNote: `blocker ${blockerRef} wake attempted; delivery=${nudgeResult}`,
        });
        this.wakeRepo.record({
          transitionId: transition.transitionId,
          qitemId,
          phase: "fired",
          kind: "blocker",
          ref: blockerRef,
          deliveryStatus: nudgeResult,
        });
        return this.eventBus.persistWithinTransaction({
          type: "queue.updated",
          qitemId,
          fromState: item.state,
          toState: item.state,
          closureReason: null,
          closureTarget: null,
          actorSession: "queue@system",
          summary: item.summary ?? null,
        });
      })();
      if (wakeEvent) this.eventBus.notifySubscribers(wakeEvent);
    }
    // Each released member is delivered on its own now, so this drain finishes only once every member has its outcome.
    // One attempt per member for the whole pass: they inherit this pass's history, less themselves (released before any
    // send, so never attempted), so nothing already sent here is regrouped, and each released member gets one attempt.
    for (const entry of released) attempted.delete(entry.outboxId);
    for (const entry of released) {
      await this.deliverWakeIntent(entry.outboxId, attempted, eligible).catch((err) => console.error(`Queue wake delivery failed for ${entry.outboxId}:`, err));
    }
    // Every member the transport ended as superseded: the drain counts the wake as failed, not as held.
    const left = group.filter((m) => !released.includes(m)).map((m) => this.outbox!.getById(m.outboxId)).filter((e): e is NonNullable<typeof e> => !!e);
    if (outcome.classified === "retained" && left.length > 0 && left.every((e) => e.deliveryState === "failed" && e.tags?.includes("queue:wake-superseded"))) return "failed";
    return released.length === group.length ? "skipped" : reportedState;
  }

  /** Deliver after the queue transaction commits, never from inside it. The shared
   * intent path owns claims and outcomes; without an intent store use the legacy nudge. */
  async deliverWakeForSuccessor(
    successorQitemId: string,
    destinationSession: string,
    nudge: boolean | undefined,
    sourceSession?: string,
  ): Promise<void> {
    if (nudge === false) return;
    // No durable intent store ⇒ there is no intent to claim/finalize. Fall back to
    // the pre-W1 best-effort nudge so the wake still happens (the documented
    // contract), rather than silently skipping it.
    if (!this.outbox) {
      await this.maybeNudge(successorQitemId, destinationSession, nudge, sourceSession);
      return;
    }
    await this.deliverWakeIntent(`${WAKE_INTENT_PREFIX}${successorQitemId}`);
  }

  /** Once at startup, mark abandoned live claims unknown before recovery makes a
   * new attempt. Never run inside a drain: another drain may still own a live send. */
  reconcileAbandonedWakeIntents(): number {
    if (!this.outbox) return 0;
    return this.outbox.reconcileAbandonedSending(WAKE_INTENT_PREFIX);
  }

  /** Recover current notifications once per pass. A snapshot horizon and seek cursor
   * prevent new arrivals or persistent failures from making this pass unbounded. `stopRequested` is checked before
   * each delivery: a stopped pass leaves the notifications it has not attempted as they are, for the next start.
   * A notification already tried for a seat that still has no session or transport, or that is a bound terminal seat,
   * would only fail again, so it isn't claimed, alone or in a group: it stays as it is, its row stays owed, and the
   * pass reports it as waiting. The receiver is read at each claim, so a seat that starts during the pass gets its
   * later notifications. */
  async drainPendingWakeIntents(opts?: { stopRequested?: () => boolean; eligible?: (entry: OutboxEntry) => boolean;
    /** Read only these destinations' rows (one seat's addresses): a scoped drain then reads its own rows, not every pending
     *  row's wake on the machine. `eligible` still decides each one. */
    destinations?: readonly string[] }): Promise<{ delivered: number; indeterminate: number; failed: number; retained: number;
    /** Present only when a notification waits for a seat with no receiver (no session or transport, or a terminal). */
    waiting?: { notifications: number; seats: string[] } }> {
    const tally: { delivered: number; indeterminate: number; failed: number; retained: number;
      waiting?: { notifications: number; seats: string[] } } = { delivered: 0, indeterminate: 0, failed: 0, retained: 0 };
    if (!this.outbox || !this.transport) return tally;
    const attempted = new Set<string>();
    const coldStartPass = {};
    // Notifications left alone for want of a receiver; one a later claim in this pass attempted isn't waiting.
    const skipped = new Map<string, string>();
    const result = () => {
      const waitingBySeat = new Map<string, number>();
      for (const [outboxId, seat] of skipped) if (!attempted.has(outboxId)) waitingBySeat.set(seat, (waitingBySeat.get(seat) ?? 0) + 1);
      if (waitingBySeat.size) tally.waiting = { notifications: [...waitingBySeat.values()].reduce((a, b) => a + b, 0), seats: [...waitingBySeat.keys()] };
      return tally;
    };
    const BATCH = 200;
    const horizon = (this.db.prepare("SELECT COALESCE(MAX(rowid),0) AS id FROM outbox_entries").get() as { id: number }).id;
    // A handoff notice a scrub blanked after the guard held it is folded by no send (the guard keeps it apart), so it would stay held and blank
    // and use the seat's quota. An unscoped drain (a scoped one, such as a rig's, leaves held messages as they are) writes it again in place
    // from its record, or retires it when no record can. A notice a transfer fenced is the transfer's, and one a delivery is still settling is
    // that delivery's (#4419).
    if (!opts?.eligible) {
      for (const { outbox_id: blank, audit_pointer: blankRow } of this.db.prepare(`SELECT outbox_id, audit_pointer FROM outbox_entries
        WHERE delivery_state = 'retained' AND body = '' AND substr(outbox_id, 1, ?) = ?`)
        .all(CLAIM_OVERRIDDEN_WAKE_PREFIX.length, CLAIM_OVERRIDDEN_WAKE_PREFIX) as Array<{ outbox_id: string; audit_pointer: string | null }>) {
        if (this.wakeSendsInFlight.has(blank) || (blankRow && this.transferFence(blankRow))) continue;
        this.restoreScrubbedKeptNotice(blank);
        if (!this.retireUnrebuildableNotice(blank) && this.unreadableNoticeRecord(blank)) this.reportUnreadableNotice(blank);
      }
    }
    // Retire never-attempted obsolete notifications without materializing historical intents.
    const indexed = this.wakeDrainIndexed ??= WAKE_DRAIN_INDEXES.every((name) =>
      !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name));
    if (!opts?.eligible) tally.failed += this.db.prepare(`UPDATE outbox_entries AS o${indexed ? " INDEXED BY idx_outbox_entries_pending_wake_intent" : ""}
      SET delivery_state = 'failed', tags = json_insert(COALESCE(tags, '[]'), '$[#]', 'queue:wake-superseded')
      WHERE ${PENDING_WAKE_INTENT} AND rowid <= ? AND substr(outbox_id, 1, ?) = ?
        AND substr(outbox_id, 1, ?) != ?
        AND NOT EXISTS (SELECT 1 FROM queue_items q WHERE q.qitem_id = o.audit_pointer
          AND q.state = 'pending' AND q.destination_session = o.destination_session)`)
      .run(horizon, WAKE_INTENT_PREFIX.length, WAKE_INTENT_PREFIX, CLAIM_OVERRIDDEN_WAKE_PREFIX.length, CLAIM_OVERRIDDEN_WAKE_PREFIX).changes;
    // A stop also refuses every later claim inside a delivery: coalesced peers and members it releases for their own send.
    // So does a missing receiver, for a notification already tried. One never tried still gets its attempt, so its row
    // records why it didn't land.
    // A wake waiting in an open wake window (#4490) is left to the window's own send, which comes within its fixed time.
    const mayWake = (entry: OutboxEntry): boolean => !opts?.stopRequested?.() && !this.heldInWakeWindow(entry.outboxId)
      && (!opts?.eligible || opts.eligible(entry));
    const eligible = (entry: OutboxEntry): boolean => {
      if (!mayWake(entry)) return false;
      if (entry.deliveryState === "pending" || !this.wakeHasNoReceiver(entry.destinationSession, coldStartPass)) return true;
      skipped.set(entry.outboxId, entry.destinationSession);
      return false;
    };
    let cursor = 0;
    const scope = opts?.destinations?.length ? opts.destinations : null;
    const seatIn = scope ? ` AND q.destination_session IN (${scope.map(() => "?").join(",")})` : "";
    const seat = scope ?? [];
    for (;;) {
      // The open wake intents of pending queue rows, and the open claim-override wakes of rows in any state: the two
      // halves of one condition. With migration 240 each half is read from its own small side (the pending rows; the
      // claim-override index), held there by CROSS JOIN and INDEXED BY because, left to choose, SQLite walks every open
      // outbox entry through the delivery-state index. Without it, the one unindexed read as before.
      const pending = (indexed
        ? this.db.prepare(`SELECT id, outbox_id FROM (
            SELECT o.rowid AS id, o.outbox_id FROM queue_items q INDEXED BY ${scope ? "idx_queue_items_destination_state" : "idx_queue_items_state"}
              CROSS JOIN outbox_entries o INDEXED BY idx_outbox_entries_audit_pointer
                ON o.audit_pointer = q.qitem_id AND o.destination_session = q.destination_session
            WHERE q.state = 'pending'${seatIn} AND ${OPEN_WAKE_INTENT_PAGE}
            UNION
            SELECT o.rowid AS id, o.outbox_id FROM outbox_entries o INDEXED BY idx_outbox_entries_open_claim_overridden_wake
              CROSS JOIN queue_items q ON q.qitem_id = o.audit_pointer AND q.destination_session = o.destination_session
            WHERE ${OPEN_CLAIM_OVERRIDDEN_WAKE.replace(/\b(delivery_state|outbox_id)\b/g, "o.$1")} AND ${OPEN_WAKE_INTENT_PAGE}${seatIn}
          ) ORDER BY id LIMIT ?`).all(...seat, cursor, horizon, WAKE_INTENT_PREFIX.length, WAKE_INTENT_PREFIX,
            cursor, horizon, WAKE_INTENT_PREFIX.length, WAKE_INTENT_PREFIX, ...seat, BATCH)
        : this.db.prepare(`SELECT o.rowid AS id, o.outbox_id FROM outbox_entries o
            JOIN queue_items q ON q.qitem_id = o.audit_pointer AND (q.state = 'pending' OR substr(o.outbox_id, 1, ?) = ?)
              AND q.destination_session = o.destination_session${seatIn}
            WHERE ${OPEN_WAKE_INTENT_PAGE} ORDER BY o.rowid LIMIT ?`)
          .all(CLAIM_OVERRIDDEN_WAKE_PREFIX.length, CLAIM_OVERRIDDEN_WAKE_PREFIX, ...seat, cursor, horizon, WAKE_INTENT_PREFIX.length,
            WAKE_INTENT_PREFIX, BATCH)) as Array<{ id: number; outbox_id: string }>;
      if (pending.length === 0) break;
      for (const intent of pending) {
        if (opts?.stopRequested?.()) return result();
        cursor = intent.id;
        const outcome = await this.deliverWakeIntent(intent.outbox_id, attempted, eligible, mayWake);
        if (outcome !== "skipped") tally[outcome]++;
      }
      if (pending.length < BATCH) break; // served short batch ⇒ drained
    }
    return result();
  }

  /** Positive evidence only that a wake can't land now: no transport can hold the address, the address is a bound
   * terminal seat (a shell or a TUI: performWakeSend types nothing there, so a retry can only fail the same way and
   * move the row's last nudge time, which the stuck sweep reads as new evidence; #2939), or the newest session under
   * the name the transport sends to has stopped (exited, or detached because its tmux session is gone, or still recorded
   * running while the transport's current verdict says its session or pane is gone: a crash the daemon never recorded). A canonical
   * address resolves to its current physical session first. Anything unknown may have a receiver. */
  private wakeHasNoReceiver(destinationSession: string, drainPass?: object): boolean {
    const missing = this.wakeReceiverMissing(destinationSession);
    if (missing === null) return false;
    return missing === "terminal-seat" ? true : this.noteWakeWithoutReceiver(destinationSession, drainPass);
  }

  /** The queue wake's own receiver check for another sender of wakes (a watchdog reminder): why nothing can hear `destination`
   *  now (unroutable, a terminal seat, or stopped, crashed included), asking the cold starter as a queue wake does, where the
   *  seat allows one; null when something may hear it. One receiver rule for both. */
  wakeReceiverFor(destinationSession: string): "unroutable" | "terminal-seat" | "stopped" | null {
    const missing = this.wakeReceiverMissing(destinationSession);
    if (missing !== null && missing !== "terminal-seat") this.noteWakeWithoutReceiver(destinationSession);
    return missing;
  }

  /** The same positive evidence as `wakeHasNoReceiver`, without its cold-start notice: for reporting whether anything can
   *  hear a row now (a create's receipt, a pending row's show). Anything unknown may have a receiver. */
  noWakeReceiverNow(destinationSession: string): boolean {
    return this.wakeReceiverMissing(destinationSession) !== null;
  }

  private wakeReceiverMissing(destinationSession: string): "unroutable" | "terminal-seat" | "stopped" | null {
    try {
      const destClass = this.classifyDestinationOf(destinationSession).class;
      if (destClass === "unroutable") return "unroutable";
      if (destClass !== "pane-bound") return null;
      const physical = physicalSessionName(this.db, destinationSession);
      if (isBoundTerminalSeat(this.db, destinationSession) || isBoundTerminalSeat(this.db, physical)) return "terminal-seat";
      const newest = this.db.prepare("SELECT status FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1")
        .get(physical) as { status: string } | undefined;
      if (newest?.status === "exited" || newest?.status === "detached") return "stopped";
      // A crash the daemon never recorded leaves the row running, bound to a pane that's gone. The transport's own verdict
      // that the session or its pane is gone (gated to this session, binding and occupant) is the same evidence, so the
      // seat reaches the cold starter without a `rig seat clean` first.
      const nodeId = resolveSessionNodeId(this.db, physical);
      return nodeId && nodeExecutorStoppedReason(this.db, nodeId) !== null ? "stopped" : null;
    } catch {
      return null;
    }
  }

  /** #2829 slice 1 — positive no-receiver evidence is the cold-start trigger. The notifier is
   * fire-and-forget and can never change the predicate's value or throw into its caller. */
  private noteWakeWithoutReceiver(destinationSession: string, drainPass?: object): boolean {
    try {
      this.wakeWithoutReceiverNotifier?.(destinationSession, drainPass);
    } catch {
      /* a notifier failure must never change delivery semantics */
    }
    return true;
  }

  /**
   * Issue a default nudge to the destination after a create / handoff /
   * handoff-and-complete commit. Records the result via recordNudgeAttempt.
   * Errors are caught and surfaced as nudge_result strings — they do not
   * unwind the underlying queue mutation.
   *
   * Phase D extension point (orch-ratified): public so workflow-projector
   * can invoke after its outer transaction commits, completing the
   * createWithinTransaction()'s deferred post-commit side effects.
   *
   * V0.3.1 slice 23 queue-handoff-envelope: the nudge body
   * is now wrapped with the same From/To/---/body/---/↩ Reply envelope
   * that `rig send` uses. `sourceSession` is the seat that triggered
   * the create/handoff so the recipient pane shows where the nudge
   * came from + a reply hint. A queue nudge is the ONE non-refusable
   * sender — it has no seat to send an error back to — so when
   * `sourceSession` is undefined `wrapPaneEnvelope` applies its own
   * `<unknown sender>` fallback internally (`pane-envelope.ts`). After
   * A1 that is the SOLE definition of the marker in the tree (the CLI
   * copies were deleted, refused at the seat boundary instead); this
   * site holds no copy of its own.
   */
  async maybeNudge(
    qitemId: string,
    destinationSession: string,
    nudgeOpt: boolean | undefined,
    sourceSession?: string,
    bodyOverride?: string,
    trigger: WakeTrigger = "agent",
    opts?: { explicit?: boolean },
  ): Promise<void> {
    if (nudgeOpt === false) return;
    // A relinquished row's ownership moved to the destination; its fence stops this legacy
    // dispatch path too, not only the durable wake-intent drain that checks it at claim.
    if (this.transferFence(qitemId)) return;
    if (this.informationOnly(qitemId)) return;
    if (!opts?.explicit && this.deliveryDrains.holds(destinationSession)) return;
    if (!this.transport) return;
    const outcome = await this.performWakeSend(qitemId, destinationSession, sourceSession, bodyOverride, undefined, undefined, trigger, undefined, opts?.explicit === true);
    if (this.transferFence(qitemId)) return;
    // A nudge the guard ended as superseded was not held, so the row does not report a held wake (#4419).
    const ended = outcome.classified === "retained" && (outcome.heldOutboxIds ?? []).map((id) => this.outbox?.getById(id)).filter((e) => !!e);
    if (ended && ended.length > 0 && ended.every((e) => e!.deliveryState === "failed" && e!.tags?.includes("queue:wake-superseded"))) return;
    // #2829 slice 1 — `preInputFailure` is the honest no-receiver shape: the input phase
    // was never reached and nothing was sent, meaning the seat was gone before the wake
    // could be typed. The positive-evidence check itself rides the shared send path
    // (performWakeSend / classifyWakeResult) and covers this caller.
    this.recordNudgeAttempt(qitemId, outcome.nudgeResult, outcome.usageLimit);
  }

  /** After the daemon put a seat to sleep (a standby stop): work that arrived while the stop was under way had its wake
   *  typed, if at all, into the pane being stopped, so nothing would wake the seat for it. Each pending row for the seat is
   *  woken again now, through the ordinary nudge, which resumes the seat from its standby stop. The row carries the work
   *  exactly once; the wake is at-least-once. Returns the rows nudged. */
  async rewakeAfterStandbyStop(sessionName: string): Promise<string[]> {
    const addresses = this.resolveSessionAddresses(sessionName);
    if (!addresses.length) return [];
    const rows = this.db.prepare(`SELECT qitem_id AS id, destination_session AS destination FROM queue_items WHERE state = 'pending'
      AND destination_session IN (${addresses.map(() => "?").join(",")}) ORDER BY ts_created, qitem_id`)
      .all(...addresses) as Array<{ id: string; destination: string }>;
    const nudged: string[] = [];
    for (const row of rows) {
      if (this.informationOnly(row.id)) continue;
      await this.maybeNudge(row.id, row.destination, true, OPENRIG_SENDER, undefined, "openrig");
      nudged.push(row.id);
    }
    return nudged;
  }

  /** An information-only row (OpenRig's roster-ready notice) is never typed into its seat, by any wake path: it waits for the
   *  seat's next natural turn, as it was created to. Both wake paths check it here, so no retry, recovery or drain can. */
  private informationOnly(qitemId: string): boolean {
    try {
      const row = this.db.prepare("SELECT qitem_id, source_session FROM queue_items WHERE qitem_id = ?").get(qitemId) as { qitem_id: string; source_session: string } | undefined;
      return !!row && isRosterReadyNotice(row);
    } catch { return false; }
  }

  /** The following startup intent drain owns durable pending wakes. Legacy packets
   * and overdue claimed work (not eligible for that drain) still use the nudge path. */
  // Held workflow boot packets remain owed: their keepalive resumes after END; the sweep reports unclaimed work.
  async recoverLostNudge(qitemId: string, destinationSession: string, sourceSession?: string): Promise<void> {
    const outboxId = `${WAKE_INTENT_PREFIX}${qitemId}`;
    if (this.outbox?.getById(outboxId) && this.getById(qitemId)?.state === "pending") return;
    // Boot recovery is OpenRig's own scheduling, whoever created the row.
    await this.maybeNudge(qitemId, destinationSession, undefined, sourceSession, undefined, "openrig");
  }

  /** One recovery pass on a positive attention-clear transition; the existing sweep remains the backstop. */
  async retryPromptWakesOnClear(sessionName: string, state: AgentActivity["state"] | undefined, paneNeedsInput = false): Promise<void> {
    const addresses = this.resolveSessionAddresses(sessionName);
    if (!addresses.length) return;
    // A fresh idle hook must not hide the pane's positive attention observation here.
    // Inventory keeps its own precedence; this only arms recovery, never admits a send.
    if (paneNeedsInput || state === "needs_input") {
      for (const address of addresses) this.promptRecoveryState.set(address, true);
      return;
    }
    if (state !== "running" && state !== "idle") return;
    if (addresses.some(address => this.deliveryDrains.holds(address))) return;
    if (addresses.every(address => this.promptRecoveryState.get(address) === false)) return;
    // A compaction's "Compacted" is also a clear. While its turn boundary, restore or audit is still owed, a retried wake
    // would reach the agent before its restore (#2575): stay armed, and the next clear after those steps retries it.
    if ([sessionName, ...addresses].some(address => this.hasPendingPostCompactStage?.(address))) return;
    for (const address of addresses) this.promptRecoveryState.set(address, false);
    // Correlation may expand the group or release members for separate sends. Each claim must
    // independently qualify for this clear-triggered pass; general recovery keeps its broader policy.
    const eligible = (entry: OutboxEntry): boolean => {
      if (entry.deliveryState !== "failed" || !entry.auditPointer) return false;
      const current = this.getById(entry.auditPointer), refusal = current?.lastNudgeWireResult;
      const notice = entry.outboxId.startsWith(CLAIM_OVERRIDDEN_WAKE_PREFIX);
      return (current?.state === "pending" || notice) && addresses.includes(current?.destinationSession ?? "")
        && isPromptOwnedWakeRefusal(refusal);
    };
    const seats = addresses.map(() => "?").join(",");
    const refused = (q: string) => `(${q}last_nudge_result LIKE 'failed:Refused:%interactive prompt%' OR ${q}last_nudge_result = 'failed:target_needs_input')`;
    // A closed row is here only for a failed override notice, found from the notice by its id range, so this never
    // reads the host's other failed history.
    const rows = this.db.prepare(`SELECT qitem_id, destination_session, source_session, last_nudge_result
      FROM queue_items WHERE state = 'pending' AND destination_session IN (${seats}) AND ${refused("")}
      UNION
      SELECT q.qitem_id, q.destination_session, q.source_session, q.last_nudge_result
      FROM outbox_entries o JOIN queue_items q ON q.qitem_id = o.audit_pointer AND q.destination_session = o.destination_session
      WHERE o.outbox_id >= ? AND o.outbox_id < ? AND +o.delivery_state = 'failed' AND +o.destination_session IN (${seats})
        AND ${refused("q.")}`)
      .all(...addresses, CLAIM_OVERRIDDEN_WAKE_PREFIX, CLAIM_OVERRIDDEN_WAKE_END, ...addresses) as Array<{ qitem_id: string; destination_session: string; source_session: string }>;
    const attempted = new Set<string>();
    // Reserve the whole selection before awaiting: a correlated send can include several rows.
    // Its refusal stays durable, but must not re-arm this same clear-triggered pass.
    for (const row of rows) this.promptClearRetries.set(row.qitem_id, (this.promptClearRetries.get(row.qitem_id) ?? 0) + 1);
    try {
      for (const row of rows) {
        const intents = this.outbox ? this.db.prepare(`SELECT outbox_id, delivery_state FROM outbox_entries
          WHERE audit_pointer = ? AND substr(outbox_id, 1, ?) = ?`).all(row.qitem_id, WAKE_INTENT_PREFIX.length, WAKE_INTENT_PREFIX) as Array<{ outbox_id: string; delivery_state: string }> : [];
        if (intents.length) {
          // Claims, known delivery, uncertainty and deliberate holds are not a prompt-refused wake.
          for (const intent of intents) if (intent.delivery_state === "failed") await this.deliverWakeIntent(intent.outbox_id, attempted, eligible);
        } else if (this.getById(row.qitem_id)?.state === "pending") {
          // Older/non-precommitted nudges retain the existing best-effort path.
          await this.maybeNudge(row.qitem_id, row.destination_session, undefined, row.source_session);
        }
      }
    } finally {
      for (const row of rows) {
        const remaining = this.promptClearRetries.get(row.qitem_id)! - 1;
        if (remaining) this.promptClearRetries.set(row.qitem_id, remaining);
        else this.promptClearRetries.delete(row.qitem_id);
      }
    }
  }

  /** The rule for re-sending a wake recorded unroutable once its seat may be back, shared by the stuck sweep and
   *  {@link retryUnroutableWakesOnReachable}: unclaimed, not a person's notice, not a local human decision with no
   *  gateway, not held or released for quiet hours, and its seat now pane-bound. A handoff's retry ladder is the
   *  caller's to check: the sweep defers to a live ladder, the reachable-seat retry leaves every handed-off row to it. */
  unroutableWakeRetryable(row: QueueItem, now: Date = new Date()): boolean {
    return recordsNoWakeRoute(row.lastNudgeResult) && this.reachableWakeRetryable(row, now);
  }

  private reachableWakeRetryable(row: QueueItem, now: Date): boolean {
    return !row.claimedAt
      && !isPromptOwnedWakeRefusal(row.lastNudgeResult)
      && row.deliveryOutcome !== "never-posted" && row.deliveryOutcome !== "transport-failed"
      && !this.isLocalHumanDecisionWithoutGateway(row)
      && !["held", "released"].includes(quietHoldCustody(this.db, row.qitemId, now)?.state ?? "")
      && this.classifyDestinationOf(row.destinationSession).class === "pane-bound";
  }

  /** Re-send an unroutable wake, or the same failed intent with typed proof that its latest attempt never reached input,
   *  when its seat returns running/idle. Unknown delivery stays unknown; deliberate quiet and compaction keep custody.
   *  A wake still pending for the seat, never sent, goes too: one held while its terminal server was gone whose hold
   *  ended while a restore was still relaunching the seat, so the server's return found the seat unbound and passed it. */
  async retryUnroutableWakesOnReachable(sessionName: string, state: AgentActivity["state"] | undefined): Promise<void> {
    if (state !== "running" && state !== "idle") return;
    const addresses = this.resolveSessionAddresses(sessionName);
    if (!addresses.length) return;
    if (addresses.some(address => this.deliveryDrains.holds(address))) return;
    // As for a prompt clear (#2575): while a compaction's restore is owed, the wake would reach the agent before it.
    if ([sessionName, ...addresses].some(address => this.hasPendingPostCompactStage?.(address))) return;
    const provedFailure = this.outbox ? `OR EXISTS (
      SELECT 1 FROM outbox_entries o WHERE o.audit_pointer = q.qitem_id
        AND substr(o.outbox_id, 1, ?) = ? AND o.delivery_state = 'failed'
        AND EXISTS (SELECT 1 FROM json_each(o.tags) WHERE value = ?)
    )` : "";
    const rows = this.db.prepare(`SELECT q.qitem_id FROM queue_items q
      WHERE q.destination_session IN (${addresses.map(() => "?").join(",")}) AND q.state = 'pending'
        AND q.handed_off_from IS NULL AND (q.last_nudge_result LIKE 'unroutable:%' OR q.last_nudge_result LIKE 'awaiting-pickup:%' ${provedFailure})
      ORDER BY q.ts_created, q.qitem_id`)
      .all(...addresses, ...(this.outbox ? [WAKE_INTENT_PREFIX.length, WAKE_INTENT_PREFIX, WAKE_PRE_INPUT_FAILURE_TAG] : [])) as Array<{ qitem_id: string }>;
    const now = new Date();
    // One attempt per intent for the pass: a returned result and its resume go as one send, so the second row's turn
    // mustn't send them again after a refusal.
    const attempted = new Set<string>();
    // Correlation can add peers to a send. Each claim must qualify for this retry on its own: a failed wake of this
    // seat's pending row that the shared rule admits. A peer that may already have been written (indeterminate), or
    // failed for another reason, isn't claimed here.
    const eligible = (entry: OutboxEntry): boolean => {
      if (entry.deliveryState !== "failed" || !entry.auditPointer) return false;
      // An earlier member's awaited send may have started restore custody before this claim.
      if ([sessionName, ...addresses].some(address => this.hasPendingPostCompactStage?.(address))) return false;
      const current = this.getById(entry.auditPointer);
      return current?.state === "pending" && addresses.includes(current.destinationSession) && !current.handedOffFrom
        && this.reachableWakeRetryable(current, now)
        && (this.unroutableWakeRetryable(current, now) || entry.tags?.includes(WAKE_PRE_INPUT_FAILURE_TAG) === true);
    };
    for (const { qitem_id } of rows) {
      const row = this.getById(qitem_id);
      if (!row || row.state !== "pending" || !this.reachableWakeRetryable(row, now)) continue;
      // The failed wake may be the row's own intent or an un-park's blocker intent: re-send whichever failed.
      // One in flight or delivered is never sent again; only a row with no intent at all takes the plain nudge.
      const intents = this.wakeIntentsOf(qitem_id);
      if (intents.length) {
        for (const intent of intents) if (intent.delivery_state === "failed") await this.deliverWakeIntent(intent.outbox_id, attempted, eligible);
      } else if (this.unroutableWakeRetryable(row, now)) await this.maybeNudge(qitem_id, row.destinationSession, undefined, row.sourceSession);
    }
    // The seat's own wakes still pending, never sent: through the same claim as any drain, which checks every hold again.
    // One cheap read first, so a seat with none (the usual case) does nothing more on each activity change.
    // The drain reads only this seat's rows (destinations), so a wake that stays held (a wake window, restore custody) costs
    // one seat's read at each reading, not the machine's.
    if (this.outbox && this.transport && this.db.prepare(seatPendingWakeCheckSql(addresses.length))
      .get(...addresses, WAKE_INTENT_PREFIX.length, WAKE_INTENT_PREFIX)) {
      // Restore custody is checked again at each claim, as for a failed wake above: an earlier wake's send waits for the
      // seat's lease, and a compaction's restore can begin meanwhile. Only that evidence holds a wake; it goes after.
      await this.drainPendingWakeIntents({ destinations: addresses,
        eligible: (entry) => entry.deliveryState === "pending" && addresses.includes(entry.destinationSession)
          && ![sessionName, ...addresses].some(address => this.hasPendingPostCompactStage?.(address)) });
    }
  }

  /** #48: a queue wake the draft-aware guard held is tried again when its seat reports idle, through the same guarded
   *  delivery, which re-checks the input and holds it again if it still can't go. Only while the seat is still in
   *  draft-aware mode: switching modes alone replays nothing, and a retry already admitted goes once. A row created to
   *  the seat and a `rig queue handoff` successor alike (#4041): the wake ladder doesn't retry these on its timer
   *  (idleRetriedDraftHold), so each has one retry owner. A hold-mode wake is never retried. Each try is one of the
   *  ladder's attempts, so the existing wake retry cap bounds them; the ladder's one held notice comes past that cap or
   *  the unconfirmed window. */
  async retryDraftHeldWakesOnIdle(sessionName: string, state: AgentActivity["state"] | undefined): Promise<DraftHeldPassEnd> {
    if (state !== "idle" || !this.outbox || !this.transport?.draftAwareTarget?.(sessionName)) return "skipped";
    const addresses = this.resolveSessionAddresses(sessionName);
    if (!addresses.length) return "skipped";
    if (addresses.some(address => this.deliveryDrains.holds(address))) return "paused";
    // As for a prompt clear (#2575): while a compaction's restore is owed, the wake would reach the agent before it.
    if ([sessionName, ...addresses].some(address => this.hasPendingPostCompactStage?.(address))) return "paused";
    const rows = this.db.prepare(`SELECT qitem_id FROM queue_items WHERE state = 'pending' AND claimed_at IS NULL
      AND destination_session IN (${addresses.map(() => "?").join(",")})
      AND last_nudge_result = ? ORDER BY ts_created, qitem_id`).all(...addresses, DRAFT_HELD_WAKE_RESULT) as Array<{ qitem_id: string }>;
    const cap = resolveWakeRetryCap();
    let held = false;
    let paused = false;
    rowsLoop: for (const { qitem_id } of rows) {
      if (this.transferFence(qitem_id)) continue;
      // A drain or a restore that started while an earlier row's delivery awaited stops the pass before this row is
      // reopened: no try, and the offer is kept.
      if (this.draftHeldPaused(sessionName, addresses)) { paused = true; break; }
      const after = lastMeaningfulTransition(this.db, qitem_id)?.id ?? 0;
      const tries = (this.db.prepare(`SELECT COUNT(*) AS n FROM queue_transitions WHERE qitem_id = ? AND transition_id > ?
        AND transition_note LIKE '${LADDER_ATTEMPT_PREFIX}%'`).get(qitem_id, after) as { n: number }).n;
      if (tries >= cap) { held = true; continue; }
      // The row's held wake, whichever intent holds it: its own, an unpark's or a reroute's, as the ladder's retry selects.
      const intents = this.db.prepare(`SELECT outbox_id FROM outbox_entries WHERE audit_pointer = ? AND substr(outbox_id, 1, ?) = ?
        AND delivery_state = 'retained' ORDER BY rowid`).all(qitem_id, WAKE_INTENT_PREFIX.length, WAKE_INTENT_PREFIX) as Array<{ outbox_id: string }>;
      for (const { outbox_id: intent } of intents) {
        if (!this.outbox.reopenHeld(intent)) continue;
        const outcome = await this.deliverWakeIntent(intent);
        // Not sent: a drain or a restore met it at its claim. No try is recorded, and the offer is kept. The entry stays
        // owed as pending, which the drain's end (or wake recovery) sends again.
        if (outcome === "skipped") { paused = true; continue; }
        const row = this.getById(qitem_id);
        if (!row) continue rowsLoop;
        const result = row.lastNudgeResult ?? outcome;
        if (result === DRAFT_HELD_WAKE_RESULT) {
          held = true;
          // One burst of observations is one try: the observations around a single Enter (the agent's Stop, a pane change)
          // can arrive inside the guard's quiet window together. A hold within that window of this row's previous held try
          // records nothing, so it doesn't spend the cap that #48's escalation counts.
          const last = this.db.prepare(`SELECT ts, transition_note AS note FROM queue_transitions WHERE qitem_id = ? AND transition_id > ?
            AND transition_note LIKE '${LADDER_ATTEMPT_PREFIX}%' ORDER BY transition_id DESC LIMIT 1`).get(qitem_id, after) as { ts: string; note: string } | undefined;
          if (last && last.note.includes(`outcome=${DRAFT_HELD_WAKE_RESULT}`) && Date.now() - Date.parse(last.ts) < DRAFT_HELD_REOFFER_MS) continue;
        }
        this.transitionLog.append({ qitemId: qitem_id, state: row.state, actorSession: "wake-ladder@system",
          transitionNote: `${LADDER_ATTEMPT_PREFIX} ${tries + 1}/${cap} outcome=${result} trigger=seat-idle` });
      }
    }
    return paused ? "paused" : held ? "draft" : "done";
  }

  /** Whether this seat's idle report and the periodic offer can retry its draft-held queue wakes: it's in draft-aware
   *  mode. While it is, a draft-held handoff successor's retries are theirs; otherwise the wake ladder keeps them (#344). */
  draftHeldIdleRetryOwns(sessionName: string): boolean {
    return !!this.outbox && !!this.transport?.draftAwareTarget?.(sessionName);
  }

  /** Seats with draft-held queue wakes, each with its newest try's time, or for a wake not tried yet the time it was held:
   *  the periodic offer gives each such time one offer after the quiet interval (createDraftHeldReoffer). So a held wake
   *  whose draft is cleared with no activity report is still tried. Reads pending rows by state. */
  draftHeldWakeSeats(): Array<{ session: string; lastTry: string }> {
    const rows = this.db.prepare(`SELECT qitem_id AS qitemId, destination_session AS session, last_nudge_attempt AS heldAt
      FROM queue_items WHERE state = 'pending' AND claimed_at IS NULL AND last_nudge_result = ?`)
      .all(DRAFT_HELD_WAKE_RESULT) as Array<{ qitemId: string; session: string; heldAt: string | null }>;
    // Only this wake's tries count, those after the row's last meaningful transition, as the pass counts them: a try from
    // an earlier wake of the same row doesn't stand for a new hold that has had none.
    const since = lastMeaningfulTransitionMany(this.db, rows.map(row => row.qitemId));
    const lastTry = new Map<string, string>();
    for (const row of rows) {
      const tried = (this.db.prepare(`SELECT MAX(ts) AS ts FROM queue_transitions WHERE qitem_id = ? AND transition_id > ?
        AND transition_note LIKE '${LADDER_ATTEMPT_PREFIX}%'`).get(row.qitemId, since.get(row.qitemId)?.id ?? 0) as { ts: string | null }).ts;
      const at = tried ?? row.heldAt;
      if (at !== null && at > (lastTry.get(row.session) ?? "")) lastTry.set(row.session, at);
    }
    return [...lastTry].map(([session, at]) => ({ session, lastTry: at }));
  }

  /** Seats with a draft-held delivery pass running, so overlapping idle observations don't race each other. */
  private readonly draftHeldPasses = new Set<string>();

  /** Whether a drain or a pending restore stops draft-held delivery to this seat now, at any of its addresses (#3991). */
  private draftHeldPaused(sessionName: string, addresses: readonly string[] = this.resolveSessionAddresses(sessionName)): boolean {
    return addresses.some(address => this.deliveryDrains.holds(address))
      || [sessionName, ...addresses].some(address => this.hasPendingPostCompactStage?.(address));
  }

  /** The seats holding draft-held messages, for the periodic offer (createDraftHeldReoffer); none without an outbox. */
  draftHeldSeats(): Array<{ session: string; newest: string }> {
    return this.outbox?.draftHeldSeats() ?? [];
  }

  /** Messages held only for a draft in the seat's input (tagged {@link DRAFT_HELD_ELIGIBLE_TAG} when first held) go once the
   *  seat is idle under the draft-aware guard, oldest first, each through the existing guarded delivery: it reads the
   *  input again and holds the message again if the input still isn't clear, and every other delivery condition applies.
   *  Each message keeps its own outcome, and the pass stops at the first that isn't delivered, so order holds; one whose own
   *  paste was refused is withdrawn and no longer holds the rest, so the pass goes on past it. One the seat's level now
   *  holds (it changed since) stays held with its sender's later ones, and the pass goes on to other senders'. Only a held
   *  entry is reopened (compare-and-set), so a delivered, in-flight or uncertain one is never sent again. Messages held
   *  before this behaviour, hold-mode messages and other held reasons carry no tag and stay held.
   *
   *  The list is read again before each message, so one held while the pass runs (a later message behind an earlier one
   *  from its sender) goes in its turn. Each send re-reads the pass's own conditions (draft-aware mode, drain, restore)
   *  under its delivery lease (`retryAdmission`), so a change that took effect while it waited keeps it held. The result
   *  says how the pass ended, for the periodic offer (DraftHeldReoffer). */
  async deliverDraftHeldMessagesOnIdle(sessionName: string, state: AgentActivity["state"] | undefined): Promise<DraftHeldPassEnd> {
    return await this.deliverHeldPass(sessionName, "draft", state) as DraftHeldPassEnd;
  }

  /** Wake on a send: the messages kept for a seat while it slept (`STANDBY_WAKE_HELD_TAG`), typed once it's awake, by the
   *  same held-message pass as draft-held ones. Each goes oldest first, after any queue notification owed to the seat from
   *  before it, and follows the seat to its woken pane. A seat still asleep keeps them. */
  async deliverStandbyKeptMessages(sessionName: string): Promise<HeldPassEnd> {
    return this.deliverHeldPass(sessionName, "standby", undefined);
  }

  /** The one held-message pass. `draft`: messages held only for a draft, typed when the seat is idle and draft-aware.
   *  `standby`: messages kept while the seat slept, typed once it runs. Both: oldest first, reopened then claimed (compare-
   *  and-set), sent through the guarded transport with their urgency, settled by the same outcome rules, and a message
   *  that stays held keeps the ones after it (its sender's, for draft) in order. */
  private async deliverHeldPass(sessionName: string, mode: "draft" | "standby", state: AgentActivity["state"] | undefined): Promise<HeldPassEnd> {
    const standby = mode === "standby";
    // Wherever a held message is typed draft-aware: the mode, or a middle level that admits it as draft-aware (an urgent
    // one only, at the urgent levels), which promised it's typed once the input is clear.
    const admission = (urgent: boolean) => ({ source: "agent" as const, urgent });
    const draftAware = () => !!this.transport?.draftAwareTarget?.(sessionName, admission(false)) || !!this.transport?.draftAwareTarget?.(sessionName, admission(true));
    if (!this.outbox || !this.transport) return "skipped";
    if (!standby && (state !== "idle" || !draftAware())) return "skipped";
    const addresses = this.resolveSessionAddresses(sessionName);
    if (!addresses.length) return "skipped";
    const nodeId = standby ? this.nodeForAddresses(addresses) : null;
    if (standby && !nodeId) return "skipped";
    if (nodeId && readStandbyStop(this.db, nodeId)) return "asleep";
    const paused = () => !standby && this.draftHeldPaused(sessionName, addresses);
    if (paused()) return "paused";
    // One pass per seat, whatever its mode: a message can be both draft-held and kept for a wake, and kept messages go
    // in order across passes as well as within one.
    const key = addresses[0]!;
    if (this.draftHeldPasses.has(key)) return "skipped";
    this.draftHeldPasses.add(key);
    // Entries this pass has already taken or left (another occupant's custody), so a re-read never takes one twice.
    const seen = new Set<string>();
    // Senders with a message the seat's level now holds: it stays held, and so does each later one of theirs, in order.
    const levelHeld = new Set<string>();
    try {
      for (;;) {
        // Draft-held: by the seat's addresses. Kept for a wake: by the seat itself, as the quota counts them.
        const next = (standby
          ? this.db.prepare(`SELECT outbox_id FROM outbox_entries WHERE delivery_state = 'retained'
            AND json_extract(guard_binding, '$.nodeId') = ?
            AND EXISTS (SELECT 1 FROM json_each(COALESCE(outbox_entries.tags,'[]')) WHERE value = ?)
            ORDER BY ts_dispatched, rowid`).all(nodeId, STANDBY_WAKE_HELD_TAG) as Array<{ outbox_id: string }>
          : this.db.prepare(`SELECT outbox_id FROM outbox_entries WHERE delivery_state = 'retained'
          AND destination_session IN (${addresses.map(() => "?").join(",")})
          AND EXISTS (SELECT 1 FROM json_each(COALESCE(outbox_entries.tags,'[]')) WHERE value = ?)
          ORDER BY ts_dispatched, rowid`).all(...addresses, DRAFT_HELD_ELIGIBLE_TAG) as Array<{ outbox_id: string }>)
          .find(row => !seen.has(row.outbox_id));
        // Only messages the level holds are left: they wait for it, offered again as a paused pass is.
        if (!next) return levelHeld.size ? "paused" : "done";
        const { outbox_id } = next;
        seen.add(outbox_id);
        // A restore or drain can start while the preceding send awaited its delivery lease.
        if (paused()) return "paused";
        const entry = this.outbox.getById(outbox_id);
        if (!entry?.guardBinding) continue;
        if (levelHeld.has(entry.senderSession)) continue;
        // Retried as it was admitted: an urgent message as urgent, under the mark its body already carries. A kept message
        // was never typed, so its body carries no mark: its sender marked it (only the transport-derived sender can).
        const urgentBy = entry.urgency !== "urgent" ? null : standby ? entry.senderSession : urgentLineBy(entry.body);
        if (standby) {
          // A queue notification owed to the seat from before this message goes first: the pass ends here, and the
          // seat's next activity reading (that notification's own turn) offers it again.
          if (this.queueWakeOwedBefore(addresses, entry.tsDispatched)) return "behind_queue";
          // An earlier kept message still being sent (claimed, its outcome not settled) goes first, too.
          if (this.keptInFlightBefore(nodeId!, entry)) return "held";
          // The woken seat is the same seat in a new pane: the message follows it, never another seat.
          const live = this.transport.deliveryTarget?.(entry.destinationSession) ?? null;
          if (live && live.nodeId === nodeId && JSON.stringify(live) !== JSON.stringify(entry.guardBinding)) this.outbox.rebindHeld(outbox_id, live);
          // Only into a live pane: a failed wake leaves the seat's old pane dead, and a message typed there is lost. No
          // target, or a dead or missing pane: the message stays kept, and so do the ones after it. The send reads it again
          // under its delivery lease (below), since a stop can finish while it waits.
          if (this.transport.deliveryTargetLive && !await this.transport.deliveryTargetLive(entry.destinationSession)) return "held";
        }
        const input = admission(urgentBy !== null);
        if (!standby) {
          const target = this.transport.draftAwareTarget?.(sessionName, input);
          // Match the same complete binding as the transport guard, first: earlier-occupant custody remains held and listed,
          // without being claimed or holding back a message for the current occupant.
          const current = target ?? this.transport.deliveryTarget?.(sessionName) ?? null;
          if (current && JSON.stringify(entry.guardBinding) !== JSON.stringify(current)) continue;
          // Its admission no longer types it draft-aware (the level changed): it stays held, and so do its sender's later
          // ones. Other senders' messages the level admits still go.
          if (!target) { levelHeld.add(entry.senderSession); continue; }
        }
        if (!this.outbox.reopenHeld(outbox_id)) { if (standby) continue; return "done"; }
        if (!this.outbox.claimForDelivery(outbox_id)) { if (standby) continue; return "done"; }
        let heldFor: string | undefined;
        try {
          const result = await this.transport.send(entry.destinationSession, entry.body, {
            committedOutboxIds: [outbox_id], actorSession: entry.senderSession,
            ...(entry.auditPointer ? { auditPointer: entry.auditPointer } : {}),
            ...(urgentBy !== null ? { urgent: { by: urgentBy } } : {}),
            // A kept message is its sender's explicit message, recorded when it was kept: this is that message's delivery
            // attempt, under the same wake identity and joined by its entry.
            ...(standby ? { wake: keptMessageWake(entry.senderSession, outbox_id) } : {}),
            // A kept message reads again, under the delivery lease, that its seat is still awake with a live pane: a stop
            // that finished while the send waited keeps it (and the ones after it) kept, nothing written.
            ...(standby ? { retryAdmission: () => !readStandbyStop(this.db, nodeId!),
              ...(this.transport.deliveryTargetLive ? { retryAdmissionAsync: async () => !!await this.transport?.deliveryTargetLive?.(entry.destinationSession) } : {}) }
              : { retryAdmission: () => !paused() && !!this.transport?.draftAwareTarget?.(sessionName, input) }),
          });
          heldFor = result.reason;
          if ((result.reason === "guard_target_changed" || result.reason === HELD_RETRY_NOT_ADMITTED) && result.sent !== true
            && (result.sent === false || result.inputPhase === "not_reached")
            && result.inputPhase !== "attempted" && result.inputPhase !== "written") {
            // Custody, the mode, a drain or a restore can change while the transport waits for the lease. This positive
            // no-write result returns the already-held message to its list, even if a conditional transport finalized its
            // refusal first. A changed occupant leaves later messages for the current one free to go; the others stop.
            this.outbox.retainUnwritten(outbox_id);
            if (result.reason === HELD_RETRY_NOT_ADMITTED) return "paused";
            // A kept message is the seat's own (it follows the seat to its woken pane, above): one that didn't go holds the
            // ones after it, so they're typed in send order; the next pass binds it to the seat's pane again.
            if (standby) return "held";
            continue;
          }
          // A kept message the transport positively didn't write (refused before input: the seat not running yet, say)
          // goes back to kept, so a later pass types it; one attempted or uncertain is never typed again.
          // (retainUnwritten moves only a claimed or failed entry, never a delivered or uncertain one.)
          // One whose paste the guard refuses for good (its tag withdrawn) stays held and readable, and the rest go on.
          if (standby && result.sent === false && (result.inputPhase === "not_reached" || result.inputPhase === undefined)
            && this.outbox.retainUnwritten(outbox_id)) {
            if (!this.outbox.getById(outbox_id)?.tags?.includes(STANDBY_WAKE_HELD_TAG)) continue;
            return "held";
          }
          if (this.outbox.getById(outbox_id)?.deliveryState === "sending") {
            // An early guard refusal can precede the transport's receipt handling. Settle this claim by the existing
            // outcome rules, without a destination: a plain message must never tell cold start to start its seat.
            const outcome = this.classifyWakeResult(result);
            if (outcome.classified !== "bridged") this.outbox.finalizeDelivery(outbox_id,
              outcome.classified === "verified" ? "delivered" : outcome.classified);
          }
        } catch (error) {
          // A thrown send has no positive no-write result. Keep its uncertainty, never an in-flight or retryable claim.
          this.outbox.finalizeDelivery(outbox_id, "indeterminate");
          throw error;
        }
        const settled = this.outbox.getById(outbox_id);
        const after = settled?.deliveryState;
        // Its own paste was refused before anything was written, which withdrew it from automatic retry (it stays held,
        // with its result). It no longer holds later messages back, so the pass goes on to them rather than ending as a draft.
        if (after === "retained" && !settled?.tags?.includes(standby ? STANDBY_WAKE_HELD_TAG : DRAFT_HELD_ELIGIBLE_TAG)) continue;
        // A kept message the guard held again (or refused before input) stays kept, and so do the ones after it.
        if (standby && after !== "delivered") return after === "retained" ? "held" : "done";
        // Held again because the guard couldn't read the input or its clients' activity, or the seat's tmux server didn't
        // answer: uncertainty, not a draft seen, so the periodic offer keeps trying (DraftHeldReoffer) while the guard still
        // decides each delivery.
        if (after !== "delivered") return after === "retained"
          ? heldFor === "draft_input_unknown" || heldFor === "tmux_unavailable" ? "unknown" : "draft" : "done";
      }
    } finally {
      this.draftHeldPasses.delete(key);
    }
  }

  /** Seats with messages kept from their sleep, for the periodic offer: a pass that ended behind a queue notice is offered
   *  again even when the seat's activity reading doesn't change. */
  standbyKeptSeats(): string[] {
    return (this.db.prepare(`SELECT DISTINCT destination_session AS session FROM outbox_entries WHERE delivery_state = 'retained'
      AND EXISTS (SELECT 1 FROM json_each(COALESCE(outbox_entries.tags,'[]')) WHERE value = ?)`).all(STANDBY_WAKE_HELD_TAG) as Array<{ session: string }>)
      .map(row => row.session);
  }

  /** The seat these addresses reach, by its newest session row. */
  private nodeForAddresses(addresses: readonly string[]): string | null {
    const row = this.db.prepare(`SELECT node_id FROM sessions WHERE session_name IN (${addresses.map(() => "?").join(",")})
      ORDER BY created_at DESC, id DESC LIMIT 1`).get(...addresses) as { node_id: string | null } | undefined;
    return row?.node_id ?? null;
  }

  /** A kept message for this seat, earlier than `entry`, that a send has claimed and not settled yet. */
  private keptInFlightBefore(nodeId: string, entry: OutboxEntry): boolean {
    return this.db.prepare(`SELECT 1 FROM outbox_entries WHERE delivery_state = 'sending' AND outbox_id != ?
      AND json_extract(guard_binding, '$.nodeId') = ?
      AND EXISTS (SELECT 1 FROM json_each(COALESCE(outbox_entries.tags,'[]')) WHERE value = ?)
      AND (ts_dispatched, rowid) < (SELECT ts_dispatched, rowid FROM outbox_entries WHERE outbox_id = ?) LIMIT 1`)
      .get(entry.outboxId, nodeId, STANDBY_WAKE_HELD_TAG, entry.outboxId) !== undefined;
  }

  /** A queue notification still owed to these addresses (pending or being sent) from before `before`. */
  private queueWakeOwedBefore(addresses: readonly string[], before: string): boolean {
    return this.db.prepare(`SELECT 1 FROM outbox_entries WHERE outbox_id LIKE ? AND delivery_state IN ('pending','sending')
      AND ts_dispatched <= ? AND destination_session IN (${addresses.map(() => "?").join(",")}) LIMIT 1`)
      .get(`${WAKE_INTENT_PREFIX}%`, before, ...addresses) !== undefined;
  }

  /** The seats where the draft-aware guard holds OpenRig's own paste left unsubmitted, with when it went in, for the
   *  bounded follow-up (DraftHeldReoffer). */
  withheldPasteSeats(): Array<{ session: string; since: number; tries: number }> {
    return (this.transport?.withheldPasteRecords?.() ?? []).filter(record => !record.disowned && !!record.admission)
      .map(record => ({ session: record.session, since: record.pastedAt ?? Date.parse(record.withheld?.recordedAt ?? ""), tries: record.tries }))
      .filter(seat => Number.isFinite(seat.since));
  }

  /** One try of the bounded follow-up for OpenRig's own paste the draft-aware guard left in a seat's input with its Enter
   *  withheld (DraftHeldReoffer gives a paste at most the wake ladder's retry cap of tries, its retry interval apart): the
   *  transport presses Enter only while the input reads exactly that paste as OpenRig's (submitWithheldPaste). A drain
   *  or an owed restore pauses it, as it pauses the held-message pass: read here, then again under the try's lease and
   *  right before its Enter, as a held message's retry reads it (`retryAdmission`), so one that began while the try
   *  waited presses nothing. `tried` counts toward the cap; `skipped` made no try (held by the seat's level, nothing to
   *  try); `done`: nothing stands any more. */
  async retryWithheldPaste(sessionName: string): Promise<"tried" | "paused" | "skipped" | "done"> {
    if (!this.transport?.submitWithheldPaste || !this.transport.withheldPasteRecord?.(sessionName)) return "done";
    if (this.draftHeldPaused(sessionName)) return "paused";
    // A wake whose paste the seat took stops saying, on its row, that its input holds it (DraftAwareDelivery.settleWithheld).
    const tried = await this.transport.submitWithheldPaste(sessionName, () => !this.draftHeldPaused(sessionName));
    if (tried.outcome === "paused") return "paused";
    if (tried.outcome === "clear" || tried.outcome === "none") return "done";
    return tried.outcome === "held" || tried.outcome === "not_admitted" || tried.outcome === "unsupported" ? "skipped" : "tried";
  }

  /** What the stuck sweep's finding and the wake ladder's escalation say about OpenRig's own paste left in a seat's input
   *  with its Enter withheld, while it stands there (standingWithheldPaste); null when none does. `live`: the guard still
   *  holds its record (a daemon restart forgets it); `heldBehind`: later deliveries held before any paste. Nothing in it
   *  is the paste's text. */
  withheldPasteFinding(destinationSession: string): { text: string; standing: StandingWithheldPaste; live: boolean } | null {
    const target = this.transport?.deliveryTarget?.(destinationSession) ?? null;
    const nodeId = target?.nodeId ?? resolveSessionNodeId(this.db, destinationSession);
    const record = this.transport?.withheldPasteRecord?.(destinationSession) ?? null;
    const standing = nodeId ? standingWithheldPaste(this.db, nodeId, [destinationSession, target?.session, record?.session], target) : null;
    if (!standing) return null;
    const live = !!record && record.withheld?.attemptId === standing.withheld.attemptId;
    const { withheld } = standing;
    const why = withheld.reason === "draft_input_changed" ? "the input didn't hold only that text"
      : withheld.reason === "draft_wake_superseded" ? "its queue row moved on between the paste and the Enter"
      : withheld.reason === "target_needs_input" ? "a prompt opened there before it was submitted"
      : withheld.reading ? "OpenRig couldn't confirm the input held only that text" : "the input couldn't be read";
    const words: Record<LeftoverReading, string> = { own: "only OpenRig's message", mixed: "OpenRig's message beside other input",
      other: "input OpenRig can't show is only its message", unreadable: "unreadable" };
    const lastRead = live && record!.lastRead ? `Its input last read as ${words[record!.lastRead.reading]} at ${record!.lastRead.at}.`
      : `Its input last read as ${withheld.reading ? words.other : words.unreadable} at ${withheld.recordedAt}`
        + (live ? "." : ", and OpenRig no longer holds its record of the paste (a daemon restart forgets it), so it can't show the paste is its own.");
    const kind = standing.outboxIds.some(id => id.startsWith(WAKE_INTENT_PREFIX)) || standing.auditPointer ? "wake" : "message";
    const held = standing.heldBehind.length
      ? `${standing.heldBehind.length} deliver${standing.heldBehind.length === 1 ? "y has" : "ies have"} been held behind it since, before any paste (${standing.heldBehind.join(", ")}).`
      : "No delivery has been held behind it yet.";
    // An Enter of OpenRig's on it went in later, and no read showed whether the seat took it; or its key reported a
    // failure, so it may or may not have gone in. The guard's record says which, and so does the receipt once a restart
    // has forgotten the record.
    const pressedAt = (live ? record!.pressedAt : undefined) ?? withheld.pressedAt;
    const enterFailedAt = (live ? record!.enterFailedAt : undefined) ?? withheld.enterFailedAt;
    const pressed = pressedAt
      ? `OpenRig pressed Enter on it at ${pressedAt} but couldn't see whether the seat took it, so it won't press Enter on it again. OpenRig deleted nothing.`
      : enterFailedAt
      ? `OpenRig's Enter on it at ${enterFailedAt} reported a failure, so it may or may not have gone in; it won't press Enter on it again. OpenRig deleted nothing.`
      : "OpenRig submitted nothing and deleted nothing.";
    const text = [`OpenRig pasted ${kind} ${standing.outboxId} (attempt ${withheld.attemptId}, ${withheld.bytes} bytes, sha256 ${withheld.sha256.slice(0, 16)})`
      + ` into ${destinationSession}'s input at ${standing.since} and withheld Enter because ${why}.`,
      lastRead, held, pressed,
      `Look at the seat (rig capture ${destinationSession}). If it shows only OpenRig's message, it can be submitted there; otherwise leave the person's text alone.`].join(" ");
    return { text, standing, live };
  }

  /** #48: the wake ladder's one notice to a held row's sender in one held episode, recorded in the outbox before the ladder
   *  marks the owner's rung, so a restart before it's sent, or a send that definitely wrote nothing, leaves it owed rather
   *  than lost. Recording it again in the same episode returns the same entry. Null with no outbox: the ladder then sends
   *  it at once with noticeHeldSender, as before, with no custody. */
  stageHeldSenderNotice(qitemId: string, episode: number, sender: string, body: string): string | null {
    if (!this.outbox) return null;
    const outboxId = `${HELD_SENDER_NOTICE_PREFIX}${qitemId}-${episode}`;
    this.outbox.record({ outboxId, senderSession: OPENRIG_SENDER, destinationSession: sender, body, auditPointer: qitemId });
    return outboxId;
  }

  /** #48: send a recorded sender notice, as noticeHeldSender does. Only one never tried, or one whose last try definitely
   *  wrote nothing, is sent; delivered, uncertain, held or in-flight ones aren't sent again. The entry keeps the actual
   *  outcome (delivered, failed, indeterminate or retained), and the returned string is the ladder's record. */
  async deliverHeldSenderNotice(outboxId: string): Promise<string> {
    if (!this.outbox || !this.transport) return "skipped:no transport";
    const entry = this.outbox.getById(outboxId);
    if (!entry) return "skipped:no notice";
    const notificationCurrent = () => !entry.auditPointer || !this.transferFence(entry.auditPointer);
    if (!notificationCurrent()) return "skipped:transfer fence";
    if (!this.outbox.claimUnsent(outboxId)) return `skipped:${entry.deliveryState}`;
    let outcome: WakeAttemptOutcome;
    try {
      const result = await this.transport.send(entry.destinationSession, wrapPaneEnvelope(OPENRIG_SENDER, entry.destinationSession, entry.body),
        { verify: true, actorSession: OPENRIG_SENDER, openrigNotice: true, auditPointer: entry.auditPointer ?? undefined, notificationCurrent,
          wake: { decider: "held-sender-notice", kind: "notice", subject: entry.auditPointer ?? outboxId, evidenceKey: outboxId } });
      if (result.reason === "draft_wake_superseded" && !notificationCurrent()) {
        this.db.prepare("UPDATE outbox_entries SET delivery_state = ? WHERE outbox_id = ? AND delivery_state = 'sending'")
          .run(entry.deliveryState, outboxId);
        return "skipped:transfer fence";
      }
      outcome = this.classifyWakeResult(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      outcome = isWakeTimeoutSignal(message) ? { classified: "indeterminate", nudgeResult: `indeterminate:${message}` }
        : { classified: "failed", nudgeResult: `failed:${message}` };
    }
    // Only a definite no-write stays retryable; anything that may have reached the sender is never sent again.
    this.outbox.finalizeDelivery(outboxId, outcome.classified === "verified" ? "delivered" : outcome.classified === "failed" ? "failed"
      : outcome.classified === "retained" ? "retained" : "indeterminate");
    return outcome.nudgeResult;
  }

  /** #48: recorded sender notices still owed (never tried, or definitely not written), oldest first. */
  listOwedHeldSenderNotices(limit = 50, after?: OwedNoticeCursor): Array<{ outboxId: string; sender: string; qitemId: string | null;
    state: "pending" | "failed"; cursor: OwedNoticeCursor }> {
    if (!this.outbox) return [];
    // A page starts after `after` in the same order, so a caller can go past entries it can't act on yet.
    const ts = after?.ts ?? null;
    this.owedHeldNoticeIndexed ??= !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(OWED_HELD_SENDER_NOTICE_INDEX);
    return (this.db.prepare(this.owedHeldNoticeIndexed ? OWED_HELD_SENDER_NOTICES_SQL : OWED_HELD_SENDER_NOTICES_UNINDEXED_SQL)
      .all(ts, ts, ts, after?.rowid ?? 0, limit) as Array<{ rowid: number;
        outbox_id: string; destination_session: string; audit_pointer: string | null; delivery_state: "pending" | "failed"; ts_dispatched: string }>)
      .map((row) => ({ outboxId: row.outbox_id, sender: row.destination_session, qitemId: row.audit_pointer, state: row.delivery_state,
        cursor: { ts: row.ts_dispatched, rowid: row.rowid } }));
  }

  /** #48: a recorded sender notice whose row is no longer held in that episode isn't sent; it's retired with the reason. */
  retireHeldSenderNotice(outboxId: string, actor: string, reason: string): boolean {
    return this.outbox?.retireUnsent(outboxId, actor, reason) ?? false;
  }

  /** #48: the wake ladder's one notice to a held row's sender, sent as OpenRig through the same guarded transport (the
   *  sender's own guard applies), with no custody: the path for a repository with no outbox. Returns the outcome for the
   *  ladder's record. */
  async noticeHeldSender(sender: string, body: string, qitemId: string): Promise<string> {
    if (!this.transport) return "skipped:no transport";
    const notificationCurrent = () => !this.transferFence(qitemId);
    if (!notificationCurrent()) return "skipped:transfer fence";
    try {
      const res = await this.transport.send(sender, wrapPaneEnvelope(OPENRIG_SENDER, sender, body),
        { verify: true, actorSession: OPENRIG_SENDER, openrigNotice: true, auditPointer: qitemId, notificationCurrent,
          wake: { decider: "held-sender-notice", kind: "notice", subject: qitemId, evidenceKey: "held" } });
      if (res.reason === "draft_wake_superseded" && !notificationCurrent()) return "skipped:transfer fence";
      return res.verified ? "verified" : !res.ok ? `failed:${res.reason ?? res.error ?? "unknown"}` : res.outcome ?? "sent-unverified";
    } catch (error) {
      return `failed:${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /**
   * W1 (transactional closure): the shared wake-send CORE. Builds the pane
   * envelope, sends with verify, and CLASSIFIES the transport result into the W1
   * delivery vocabulary (verified | indeterminate | failed). It touches NO
   * persistence — callers decide what to record: {@link maybeNudge} records the
   * nudge attempt; {@link deliverWakeIntent} additionally CAS-marks the durable
   * intent row. Only ever called when `this.transport` is set (callers guard).
   *
   * The `indeterminate` classification is the ambiguous face: `res.ok && !res.verified`
   * — the delivery LANDED on the wire but its render could not be confirmed
   * (the "delivered-ack-pending" nudge literal). It is never promoted to
   * delivered nor demoted to failed.
   */
  /** The one wake decision's gate (wake-gate.ts), attached at startup; absent in a bare repository. */
  private wakeGate?: import("./wake-gate.js").WakeGate;
  attachWakeGate(gate: import("./wake-gate.js").WakeGate): void {
    this.wakeGate = gate;
  }

  /** Every queue wake's send, asked of the one wake decision first and recorded as an attempt with what the route said. */
  private performWakeSend(
    qitemId: string,
    destinationSession: string,
    sourceSession?: string,
    bodyOverride?: string,
    prebuiltText?: string,
    committedOutboxIds?: string[],
    trigger: WakeTrigger = "agent",
    recheckMembers?: import("./session-transport.js").SendOpts["recheckMembers"],
    explicit = false,
  ): Promise<WakeAttemptOutcome> {
    const gate = this.wakeGate;
    const asked = gate?.consider({
      sessionName: destinationSession,
      decider: "queue",
      kind: trigger === "openrig" ? "notice" : "work-wake",
      subject: qitemId,
      evidenceKey: committedOutboxIds && committedOutboxIds.length > 0 ? `intent:${[...committedOutboxIds].sort().join(",")}`
        : `nudge:${createHash("sha256").update(JSON.stringify([sourceSession ?? null, bodyOverride ?? null, trigger])).digest("hex").slice(0, 16)}`,
      explicit,
    });
    const attemptId = asked?.attemptId;
    // Without an attempt to complete, the route's own promise is returned as is: the record adds no turn to a wake.
    if (!gate || !attemptId) {
      return this.performWakeSendRoute(qitemId, destinationSession, sourceSession, bodyOverride, prebuiltText,
        committedOutboxIds, trigger, recheckMembers, explicit);
    }
    let transportAttemptId: string | null = null;
    let inputRouteCalled = false;
    const sent: { result: Awaited<ReturnType<QueueNudgeTransport["send"]>> | null } = { result: null };
    return this.performWakeSendRoute(qitemId, destinationSession, sourceSession, bodyOverride, prebuiltText,
      committedOutboxIds, trigger, recheckMembers, explicit, (id) => { transportAttemptId = id; }, (res) => { sent.result = res; },
      () => { inputRouteCalled = true; }).then((outcome) => {
      // The entry the bridge holds, when the caller didn't name one (a plain nudge): the one the send itself returned, so
      // the bridge's end joins this attempt. A grouped deposit is named by its first entry.
      const outboxId = committedOutboxIds?.[0] ?? sent.result?.outboxIds?.[0] ?? null;
      // A terminal send's own result is what the transport established (whether input was written, attempted or
      // submitted), read in the transport's words before the queue folds it into its nudge text; a route with no such
      // result (a hosted trigger, the gateway, a refusal before the send) reads from that text.
      const transportRead = sent.result ? gate.readSend(sent.result as never) : null;
      if (transportRead) {
        gate.complete(attemptId, { ...transportRead, outboxId, transportAttemptId });
        return outcome;
      }
      const read = readWakeOutcome(outcome.nudgeResult);
      if (read) {
        // A terminal send that threw after the input route was called left no result of its own, and the route folds the
        // error into `failed:`: input may still have been written, so the attempt is uncertain, never not delivered.
        const threwAfterInput = inputRouteCalled && read.route === "terminal" && read.fact === "not-delivered";
        gate.complete(attemptId, { fact: threwAfterInput ? "failed-effect-unknown" : read.fact, reporter: read.reporter, renderVerified: read.renderVerified,
          outboxId, transportAttemptId,
          route: outcome.classified === "bridged" ? "hook-bridge" : read.route === "none" ? null : read.route });
      }
      return outcome;
    }, (err: unknown) => {
      // The route threw (a standby preflight's read, for one) instead of returning an outcome. Before any input route was
      // called nothing can have reached the seat: that is a positive not-delivered, so the wake is owed again. Once one
      // was called the attempt is uncertain, never not delivered. The original error goes on to the caller either way.
      gate.complete(attemptId, { fact: inputRouteCalled ? "failed-effect-unknown" : "not-delivered", reporter: "openrig-observed",
        outboxId: committedOutboxIds?.[0] ?? null, transportAttemptId });
      throw err;
    });
  }

  private async performWakeSendRoute(
    qitemId: string,
    destinationSession: string,
    sourceSession?: string,
    bodyOverride?: string,
    prebuiltText?: string,
    committedOutboxIds?: string[],
    trigger: WakeTrigger = "agent",
    recheckMembers?: import("./session-transport.js").SendOpts["recheckMembers"],
    /** An explicit notification, which passes a rig's delivery drain (here, and if a hook bridge queues it). */
    explicit = false,
    onDeliveryEvidence?: (attemptId: string) => void,
    /** Told the terminal send's own result, before the queue classifies it. */
    onSendResult?: (result: Awaited<ReturnType<QueueNudgeTransport["send"]>>) => void,
    /** Told just before a route that can put input into the seat is called (the terminal send, a hosted trigger). */
    onInputRoute?: () => void,
  ): Promise<WakeAttemptOutcome> {
    const owed = () => {
      const row = this.getById(qitemId);
      return !!row && isBlockerLive(row.state) && row.destinationSession === destinationSession;
    };
    const starting = committedOutboxIds ? undefined : this.standbyWake?.(destinationSession, owed);
    if (starting) {
      if (!await starting) return { classified: "failed", nudgeResult: "failed:standby-resume-not-confirmed" };
      if (!owed()) return { classified: "failed", nudgeResult: "failed:queue-work-no-longer-owed" };
    }
    // DEFECT FIX (S1-class, 3 live specimens): a virtual
    // @external destination has NO pane — the queue row ITSELF is the gateway
    // subsystem's input (the Slack connector polls human-destined rows and its own
    // ledger is the delivery record). Falling through to tmux here recorded
    // "failed: … tmux reports no session" while the founder verifiably received the
    // message, and that failed: literal poisoned the undelivered surface.
    // OPR.0.5.6.14 — the inline @external branch became THE ONE RESOLVER SEAM
    // (gateway/destination-resolver.ts): pane-bound keeps terminal transport;
    // gateway-routable (@external AND registry-resolved aliases like the
    // paneless human-*@kernel virtual identities — the live 4-row specimen
    // class) is GATEWAY-OWNED (tmux never consulted; the connector's row-poll
    // is the dispatch and its ledger the delivery record); neither is an
    // honest structured teaching refusal (tmux is not consulted for an
    // address it can never hold). Classified indeterminate for gateway
    // (landed with the owning subsystem; render unconfirmable here) — never
    // verified, never failed.
    const destClass = this.classifyDestinationOf(destinationSession);
    if (destClass.class === "gateway-routable") {
      const resolvedNote = destClass.via === "registry-alias" && destClass.resolvedHuman
        ? ` — the human registry resolves it to registered human '${destClass.resolvedHuman}'`
        : "";
      // A person whose primary binding is a relay is reached through that relay's bridge, so the result names both.
      const connector = destClass.primary?.kind === "relay"
        ? `relay connector '${destClass.primary.connectorRef}', which hands it to that relay's bridge`
        : "Slack connector";
      return {
        classified: "indeterminate",
        nudgeResult:
          `gateway-owned: '${destinationSession}' is a virtual ${destClass.via === "registry-alias" ? "paneless human" : "@external"} destination${resolvedNote} — delivery rides the gateway subsystem (${connector}), whose own ledger is the delivery record; tmux was not consulted (it can never hold this address class)`,
      };
    }
    if (destClass.class === "unroutable") {
      // #2829 slice 1 — positive no-receiver evidence: the queue's cold-start
      // trigger. Fire-and-forget; it can never change this classification.
      this.noteWakeWithoutReceiver(destinationSession);
      return { classified: "failed", nudgeResult: destClass.teaching };
    }
    // A hosted member with a trigger: ring it. Accepted is indeterminate, never verified: pickup is its claim.
    if (destClass.class === "hosted") {
      const row = this.getById(qitemId);
      onInputRoute?.();
      return ringHostedWake({ qitemId, destination: destinationSession, summary: row?.summary ?? null, source: sourceSession ?? row?.sourceSession ?? null },
        destClass.wake, { fetchImpl: this.hostedWakeFetch });
    }
    // A terminal seat runs a shell or a TUI, not an agent. Typed wake text would run there as a
    // command line (it carries the row's summary), and nothing there can claim the row. So nothing
    // is typed; the row stays queued and visible. `failed:` keeps it on the wake ladder, whose
    // retries come back here and type nothing before it escalates.
    if (isBoundTerminalSeat(this.db, destinationSession) || isBoundTerminalSeat(this.db, physicalSessionName(this.db, destinationSession))) {
      return {
        classified: "failed",
        nudgeResult: `failed:terminal-seat: '${destinationSession}' is a terminal seat (runtime: terminal), not an agent, so no wake was typed into it and nothing there can claim this row. The row stays queued; route it to an agent seat.`,
      };
    }
    const stampISO = new Date().toISOString();
    let text: string;
    if (prebuiltText !== undefined) {
      // MF4: a durable wake intent carries its FROZEN envelope (generation resolved
      // at STAGE time). Deliver it verbatim — never rebuild — so a crash-recovery
      // after a tenure swap replays the emitting generation, not the current one.
      text = prebuiltText;
    } else {
      // OPR.0.4.4.19 FR-7: bodyOverride lets the resolve verb carry the
      // decision text to the parked owner; default stays the handoff nudge.
      const bareBody = bodyOverride ?? renderQueueHandoffNudge(qitemId, null);
      // GHOST-STAGE (h): the single HG-5 baseline change deferred from g — the handoff nudge now carries
      // a Sent: stamp (so it renders byte-parically with a rig send) plus the SOURCE seat's occupant
      // generation (g's already-wired render, resolved here; absent=UNKNOWN=omit, never forged). The
      // stampISO also feeds the transport's delivered-latency flag so a nudge that waited on a busy /
      // mid-handover successor shows ' · delivered +Ns' for free.
      const genUuid = sourceSession
        ? (this.resolveOccupantGeneration?.(sourceSession) ?? undefined)
        : undefined;
      text = wrapPaneEnvelope(sourceSession, destinationSession, bareBody, { stampISO, genUuid, replyToQitem: qitemId, networkRequester: this.networkRequesterFor(qitemId), ...this.senderReach(sourceSession) });
    }
    const deliveryId = `guard-nudge-${qitemId}-${createHash("sha256").update(JSON.stringify([sourceSession, destinationSession, bodyOverride ?? null])).digest("hex")}`;
    const held = !committedOutboxIds ? this.outbox?.getById(deliveryId) : null;
    if (held?.guardBinding) {
      // Same logical nudge reuses its original frozen envelope, not a new timestamp.
      text = held.body;
    }
    try {
      const admission = this.wakeAdmission(qitemId, trigger);
      const intentId = committedOutboxIds?.[0];
      // A holder's notice is checked once more at the write itself (every input route calls beforeWrite there): a scrub that blanked it after
      // the claim keeps its old text out of the pane, wherever the send waited (#4419).
      const noticeIds = (committedOutboxIds ?? []).filter((id) => id.startsWith(CLAIM_OVERRIDDEN_WAKE_PREFIX));
      onInputRoute?.();
      const res = await this.transport!.send(destinationSession, text, { verify: true, stampISO, actorSession: sourceSession, committedOutboxIds,
        ...(onDeliveryEvidence ? { onDeliveryEvidence } : {}),
        ...(noticeIds.length > 0 ? { beforeWrite: () => {
          if (noticeIds.some((id) => this.keptNoticeScrubbedSinceClaim(id))) {
            throw new DeliveryGuardError("draft_wake_superseded", "A scrub blanked this holder notice after it was claimed; its old text was not written.");
          }
        } } : {}),
        deliveryId: committedOutboxIds ? undefined : deliveryId, auditPointer: qitemId, queueWake: true,
        ...(trigger === "openrig" ? { openrigNotice: true as const } : {}), ...(admission.urgentBy ? { urgent: { by: admission.urgentBy } } : {}),
        // A nudge, like a stored wake, is checked by the one applicability rule, so a hold-mode seat does not keep an obsolete one and fold the
        // sender's other held messages into it (#4419).
        ...(recheckMembers ? { recheckMembers } : { notificationCurrent: () => this.wakeStillApplicable({ outboxId: intentId ?? deliveryId, auditPointer: qitemId, destinationSession }) }),
        ...(explicit ? { drainExempt: true as const } : {}) });
      try { onSendResult?.(res); } catch { /* recording never changes the wake */ }
      // OPR.0.3.2.21.FR-4(c) — wording rename: the prior literal
      // "sent-unverified" read as a failure even in the common case
      // (delivery confirmed but the synchronous ack window expired,
      // which is normal for codex seats mid-task). The new literal
      // "delivered-ack-pending" reads as healthy. The old "verified"
      // case is unchanged for backward-compat with any tooling that
      // already consumed the positive literal.
      // MF6: a TIMEOUT is ambiguous — the send may have landed but the ack window
      // expired — so it records `indeterminate` (never silently delivered, never a
      // hard `failed`). A definite non-timeout failure (unreachable, unknown
      // session) stays `failed`.
      return this.classifyWakeResult(res, destinationSession);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // A thrown timeout is equally ambiguous (see above).
      if (isWakeTimeoutSignal(msg)) {
        return { classified: "indeterminate", nudgeResult: `indeterminate:${msg}` };
      }
      // #2829 slice 1 — a thrown send is still an attempted send: the same positive
      // no-receiver evidence check rides here (best-effort, never changes the outcome).
      try { this.wakeHasNoReceiver(destinationSession); } catch { /* never changes the outcome */ }
      return { classified: "failed", nudgeResult: `failed:${msg}` };
    }
  }

  /** Historical spelling is insufficient once the asker explicitly released it. Closed answers keep their text;
   * their recorded owner, or the legacy Slack conversation pin, identifies whom they answered. */
  private answerReturnsTo(ask: QueueItem, answerId: string): boolean {
    const answer = this.getById(answerId);
    if (!answer) return false;
    const asker = slackSeatAddress(this.db, "source", ask.qitemId, ask.sourceSession);
    const nodeId = slackSeatNode(this.db, "source", ask.qitemId);
    const slackOwner = slackSeatNode(this.db, "source", answerId);
    const owner = (detectTable(this.db, "queue_seat_owners") ? this.db.prepare(
      "SELECT destination_node_id AS nodeId FROM queue_seat_owners WHERE qitem_id=?").get(answerId) as
      { nodeId: string | null } | undefined : undefined) ?? (slackOwner ? { nodeId: slackOwner } : undefined);
    const recorded = recordedSeatAddress(this.db, answer.destinationSession, owner);
    // A replacement can inherit a closed answer by name. Its conversation pin records that inheritance at rename;
    // a predecessor's explicit release still wins, and a later holder's reply has a different conversation pin.
    const isInherited = recorded === answer.destinationSession && nodeId !== null && slackOwner === nodeId;
    const inherited = isInherited ? recordedSeatAddress(this.db, answer.destinationSession, { nodeId }) : recorded;
    return asker !== null ? inherited === asker : nodeId !== null && (owner?.nodeId === nodeId || isInherited);
  }

  /** First committed return of a direct ask, including pre-shared-ID Slack replies. `primaryUser`: the actor is the
   *  primary user, who may answer anyone's ask. A shared channel's rows are correspondence, never an answer. */
  getHumanAnswer(qitemId: string, actorSession: string, opts: { primaryUser?: boolean } = {}): QueueItem | null {
    const ask = this.getById(qitemId);
    if (!this.hasReplyToColumn || !ask || this.isSharedChannel(actorSession) || (!this.answersAsk(ask, actorSession) && !opts.primaryUser)
      || ask.humanIntent === "update" || !this.isPersonAddress(ask.destinationSession)) return null;
    const row = (this.db.prepare(`SELECT qitem_id FROM queue_items
      WHERE reply_to = ? AND source_session = ?
        AND (EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value = 'human-answer')
          OR (qitem_id LIKE 'qitem-slack-inbound-%' AND COALESCE(summary, '') NOT LIKE '[Recovered after gap] %'))
      ORDER BY ts_created, rowid`).all(qitemId, actorSession) as Array<{ qitem_id: string }>)
      .find(row => this.answerReturnsTo(ask, row.qitem_id));
    return row ? this.getById(row.qitem_id) : null;
  }

  /** The lookup and create's insert run synchronously before its first delivery await.
   * Every new surface uses the same ID; old IDs and their original bodies remain intact. An answer to a decision parked
   * on the person it asked belongs to that park's question (`episodeKey`): its ID includes it, and only that ID counts. */
  async createHumanAnswer(input: QueueCreateInput & { inboundReplyTo: string; episodeKey?: string;
    /** In-process guard, evaluated inside the first reply write transaction. Never a wire field. */
    verifyBeforeCreate?: () => void }): Promise<QueueItem> {
    const { episodeKey, verifyBeforeCreate, ...create } = input;
    // A runner's permission request is answered in its ask, and the runner reads the answer back. No reply row: it
    // would wake the runner's terminal, where typed text reads as a prompt to its agent. A host pairing request is
    // answered in its ask too: the pairing poll reads it there, and nothing reads a reply.
    const ask = this.getById(input.inboundReplyTo);
    if (ask && (runnerPermissionOrigin(ask) || isHostPairingAsk(ask))) return ask;
    // A kept answer is already committed, even if its source rig has become known since the interrupted close.
    // For a park, only that park's kept answer: an earlier park's stays in the history, and doesn't answer this one.
    if (ask && this.keptAnswer(ask.qitemId, episodeKey)) return ask;
    const qitemId = humanAnswerId(input.inboundReplyTo, episodeKey);
    const existing = episodeKey ? this.getById(qitemId) : this.getHumanAnswer(input.inboundReplyTo, input.sourceSession);
    if (existing) return existing;
    // One reply per ask: another person's answer already returned is the answer, so it comes back, and the caller says so.
    const answered = this.getById(qitemId);
    if (answered) return answered;
    try {
      if (ask) {
        const destination = slackSeatAddress(this.db, "source", ask.qitemId, ask.sourceSession);
        if (destination === null) throw new QueueRepositoryError("unknown_destination_rig", "The asker's recorded seat is no longer available.");
        create.destinationSession = destination;
      }
      // A person's answer wakes the seat that asked at once, never in its wake window (#4490).
      return await this.create({ ...create, wakeWindow: false, qitemId, tags: [...new Set([...(input.tags ?? []), "human-answer"])] }, verifyBeforeCreate);
    } catch (error) {
      // `rig queue create --source` takes any source, so an ask can name a rig this daemon doesn't know, with no queue
      // here for the answer to go back to. The person's answer still counts: it's kept on the ask, as a runner's or a
      // pairing ask's is, and the ask's history says once why it didn't go back.
      if (!ask || !(error instanceof QueueRepositoryError) || error.code !== "unknown_destination_rig") throw error;
      // The answer itself, with who gave it, is written here before anything says it's kept. Only the first is: a retry
      // or another person's answer then consumes it, as they would a returned answer's row (keptAnswer).
      const note = `${ANSWER_NOT_RETURNED_PREFIX} ${create.destinationSession} references an unknown rig, so the answer is kept on ${ask.qitemId}`
        + (episodeKey ? keptForPark(episodeKey) : "")
        + `\n${KEPT_ANSWER_FROM}${create.sourceSession}\n${humanAnswerText(create.body)}`;
      this.db.transaction(() => {
        verifyBeforeCreate?.();
        if (!this.answerNotReturned(ask.qitemId, episodeKey)) {
          this.transitionLog.append({ qitemId: ask.qitemId, state: this.getById(ask.qitemId)?.state ?? ask.state, actorSession: "daemon@system", transitionNote: note });
        }
      })();
      return ask;
    }
  }

  /** Why an ask's answer was kept on it instead of going back to its source (createHumanAnswer), or null. Only the daemon's
   *  own in-process note counts, with the same trust rule as replyToChoiceFor: a queue note anyone adds can carry the same
   *  words, and it isn't a person's answer. With `park` (a park's key), only the note kept for that park: an earlier park's
   *  kept answer isn't a later park's. Without it, the ask's first kept answer, whichever park it answered. */
  answerNotReturned(qitemId: string, park?: string): string | null {
    return this.transitionLog.listForQitem(qitemId).find((t) => t.actorSession === "daemon@system" && t.identityProvenance === null
      && t.transitionNote?.startsWith(ANSWER_NOT_RETURNED_PREFIX)
      && (park === undefined || t.transitionNote.split("\n", 1)[0]!.endsWith(keptForPark(park))))?.transitionNote ?? null;
  }

  /** The answer kept on an ask whose source's rig isn't known here: who gave it and their words. It's the ask's committed
   *  answer, as a returned answer's row is for a known source. Null when none is kept. For a park, its own (answerNotReturned). */
  keptAnswer(qitemId: string, park?: string): { actorSession: string; words: string } | null {
    const lines = this.answerNotReturned(qitemId, park)?.split("\n");
    if (!lines?.[1]?.startsWith(KEPT_ANSWER_FROM)) return null;
    return { actorSession: lines[1].slice(KEPT_ANSWER_FROM.length), words: lines.slice(2).join("\n") };
  }

  /** Every answer this person returned to the ask (one per park), oldest first: after close, a replay finds the one its
   *  event returned or was absorbed into, whichever park it answered. */
  listHumanAnswers(qitemId: string, actorSession: string): Array<{ qitemId: string; body: string }> {
    const ask = this.getById(qitemId);
    if (!this.hasReplyToColumn || !ask || ask.destinationSession !== actorSession) return [];
    return (this.db.prepare(`SELECT qitem_id, body FROM queue_items
      WHERE reply_to = ? AND source_session = ?
        AND EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value = 'human-answer')
      ORDER BY ts_created, rowid`).all(qitemId, actorSession) as Array<{ qitem_id: string; body: string | null }>)
      .filter(row => this.answerReturnsTo(ask, row.qitem_id))
      .map((row) => ({ qitemId: row.qitem_id, body: row.body ?? "" }));
  }

  /** Every answer returned to this ask, oldest first, under getHumanAnswer's rule for whoever answered: an ask to a person
   *  (never an update), a row back to the asker linked by reply_to, from someone who may answer it (never a shared
   *  channel). An answer row carries the human-answer tag; the unnamed primary user's own is one. An untagged Slack reply
   *  (from before that tag) counts only when it came before the ask's first tagged answer (in this read's order) and no
   *  later than the ask's first close, even if it was reopened since, and only each person's first: after an answer or a
   *  close, a reply on the thread is correspondence. Each gives who, when,
   *  their words without the footer, the park it answered (null for the ask itself or an older Slack reply), and the
   *  identity recorded when the answer row was created. An ask answered in place (a runner's permission request, a host
   *  pairing request) has no answer row: its answer is on the ask. */
  answersForAsk(askId: string): Array<ReturnedRelayAnswer | { qitemId: string; by: string; at: string; text: string; episode: string | null;
    recordedIdentity: { provenance: string | null; principal: string | null } | null }> {
    const ask = this.getById(askId);
    if (!this.hasReplyToColumn || !ask || ask.humanIntent === "update" || !this.isPersonAddress(ask.destinationSession)) return [];
    if (ask.relayedAnswers) {
      const { relays, corrections, directAnswers = [], unplacedReplies = [], returnId } = ask.relayedAnswers;
      return [...[...directAnswers, ...relays].map(answer => ({ ...answer, qitemId: returnId })), ...corrections, ...unplacedReplies].sort((a, b) => a.at.localeCompare(b.at));
    }
    const candidates = (this.db.prepare(`SELECT qitem_id, source_session, ts_created,
        EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value = 'human-answer') AS tagged
      FROM queue_items
      WHERE reply_to = ?
        AND (EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value = 'human-answer')
          ${this.hasSummaryColumn ? "OR (qitem_id LIKE 'qitem-slack-inbound-%' AND COALESCE(summary, '') NOT LIKE '[Recovered after gap] %')" : ""})
      ORDER BY ts_created, rowid`).all(askId) as Array<{ qitem_id: string; source_session: string; ts_created: string; tagged: number }>)
      .filter((row) => this.answerReturnsTo(ask, row.qitem_id) && !this.isSharedChannel(row.source_session)
        && (this.answersAsk(ask, row.source_session) || (row.tagged === 1 && row.source_session === UNATTRIBUTED_ACTOR)
          // A member's agent's recorded answer stays in the history after its binding ends: admission is for a new answer.
          || (row.tagged === 1 && this.heldNetworkBinding(row.source_session))));
    const firstTagged = candidates.findIndex((row) => row.tagged === 1);
    const history = this.transitionLog.listForQitem(askId);
    // The ask's first close, whatever its state now: a reopen doesn't make later thread replies its answers.
    const firstClose = history.find((transition) => !isBlockerLive(transition.state))?.ts;
    const legacyFirst = new Set<string>();
    const rows = candidates.filter((row, index) => row.tagged === 1 || ((firstTagged < 0 || index < firstTagged)
      && (!firstClose || row.ts_created <= firstClose) && !legacyFirst.has(row.source_session) && !!legacyFirst.add(row.source_session)));
    if (rows.length === 0) return [];
    // An answer to a park's question has the ID made from that park's episode, so the episode is read back from the ID.
    const episodes = new Map(history
      .filter((transition) => transition.ownerNotificationKind === "human-required")
      .map((transition) => `${askId}:${transition.transitionId}`)
      .map((key) => [humanAnswerId(askId, key), key] as const));
    return rows.flatMap(({ qitem_id }) => {
      const row = this.getById(qitem_id);
      if (!row) return [];
      const created = this.transitionLog.listForQitem(qitem_id)[0];
      return [{ qitemId: row.qitemId, by: row.sourceSession, at: row.tsCreated, text: humanAnswerText(row.body),
        episode: episodes.get(row.qitemId) ?? null,
        recordedIdentity: created ? { provenance: created.identityProvenance, principal: created.identityPrincipal } : null }];
    });
  }

  /** This person's answer to the current question of a decision parked on them (or to the park `episodeKey` names), if one
   *  was returned. */
  currentEpisodeAnswer(qitemId: string, actorSession: string, episodeKey?: string): QueueItem | null {
    const key = episodeKey ?? this.currentHumanRequiredEpisode(qitemId)?.key;
    const row = key ? this.getById(humanAnswerId(qitemId, key)) : null;
    return row?.sourceSession === actorSession ? row : null;
  }

  /** Whether an ask is the kind that takes a relayed answer: an ordinary ask from an agent, not an update, a delegated decision,
   *  a runner's permission request, a host pairing request or a prompt alert. A network mirror of a card uses the same rule, so a
   *  card it copies is one whose answer can land. (Its destination is checked on its own.) */
  takesRelayedAnswers(ask: QueueItem): boolean {
    return !(this.isPersonAddress(ask.sourceSession)
      || ask.humanIntent === "update" || ask.delegatedDecision || runnerPermissionOrigin(ask)
      || isHostPairingAsk(ask) || ask.tags?.includes("runner-permission") || ask.tags?.includes(PROMPT_ALERT_TAG));
  }

  /** Several answer writes as one: they commit together or not at all, and their events and wakes go out only after that commit
   *  (the envelope each write takes; mission control's answers use the same one). */
  withAnswerEnvelope<T>(write: (envelope: { readonly register: NotifyRegister; readonly afterCommit: (wake: () => void) => void }) => T): T {
    const wakes: Array<() => void> = [];
    const result = this.eventBus.withNotifyEnvelope(register => write({ register, afterCommit: wake => { wakes.push(wake); } }));
    for (const wake of wakes) wake();
    return result;
  }

  /** The history, linked return, close and wake intent commit together. */
  writeRelayedAnswer(input: RelayAnswerWrite, envelope?: {
    readonly register: NotifyRegister;
    readonly afterCommit: (wake: () => void) => void;
  }): RelayedAnswerReceipt {
    const events: PersistedEvent[] = [];
    const wakes: QueueCreateInput[] = [];
    const result = this.db.transaction(() => {
      const ask = this.getByIdOrThrow(input.qitemId);
      const refuse = (message: string): never => { throw new QueueRepositoryError("relayed_answer_refused", message); };
      if (!this.takesRelayedAnswers(ask)) refuse("Only ordinary asks to a person take relayed answers, not permission requests or host pairing.");
      // An ordinary ask to an address that isn't a registered person takes no relayed answer. At a conversation's address
      // (the ones returnConversationClose returns a close from), that conversation's agent closes it with the person's
      // words, so the refusal names that close, last and unpunctuated so a copy keeps their words exact. The kinds above
      // keep their own message first: a permission ask there is decided, not closed.
      if (!this.isPersonAddress(ask.destinationSession)) {
        const at = ask.destinationSession;
        const refusal = `This ask is addressed to ${at}, not to a registered person, so it takes no relayed answer.`;
        if (this.isIssuedConversation(at) || this.isSelfRoutedConversation(at)) {
          refuse(`${refusal} If you aren't the agent at that address, give the person's words to that agent. If you are, record `
            + `their answer by closing it: OPENRIG_SESSION_NAME=${shellQuote(at)} rig queue update ${shellQuote(ask.qitemId)} `
            + `--state done --closure-reason no-follow-on --resolution-file <a file holding their words>`);
        }
        refuse(refusal);
      }
      // The caller said what it saw (expect): an ask reworded since is refused, inside this write, so the answer never lands on a question
      // its person didn't see. Nothing is written; the caller keeps the answer where it was given.
      if (input.expect && !askStillAsks(ask, input.expect)) {
        throw new QueueRepositoryError("subject_changed", "This ask was reworded after the answer's question was read, so the answer isn't recorded on it.");
      }
      const fenced = !!this.transferFence(ask.qitemId);
      const questions = ask.humanQuestions ?? [];
      const submission = "relay" in input ? input.relay : input.direct;
      const named = questions.find(q => q.id === submission.questionId);
      const option = named?.options.find(option => option.id === submission.optionId);
      if (("relay" in input && (questions.length ? !named : submission.questionId !== undefined))
        || (submission.optionId !== undefined && !option)) {
        refuse("Name the exact question and, for a choice, a valid option on that question.");
      }
      let journal: RelayJournal = ask.relayedAnswers ?? { relays: [], corrections: [], returnId: null };
      const directAnswersAtEntry = journal.directAnswers?.length ?? 0;
      let direct = ask.humanAnswers ?? {};
      const relayedQuestions = () => questions.filter(q => journal.relays.some(answer => answer.questionId === q.id));
      const openQuestions = () => unansweredQuestions(questions.filter(q => !journal.relays.some(r => r.questionId === q.id)), direct);
      const unanswered = () => ask.state === "pending" ? openQuestions().map(q => q.id) : [];
      // Send and close (#3556): the person's own words close the whole ask, whatever is still open. The relays stay in history.
      let closedByWords: { text: string; open: string[] } | null = null;
      const receipt = (replyQitemId = journal.returnId, disposition?: "corrected" | "unplaced"): RelayedAnswerReceipt => ({
        item: this.getByIdOrThrow(input.qitemId), replyQitemId: fenced ? null : replyQitemId, unanswered: closedByWords ? [] : unanswered(),
        ...(fenced ? { historyOnly: true } : disposition ? { [disposition]: true } : {}),
      });
      const at = new Date().toISOString();
      const identity = { identityProvenance: input.identityProvenance, identityPrincipal: input.identityPrincipal, writerRuntime: input.writerRuntime };
      const deliver = (qitemId: string, summary: string, body: string, tag: string) => {
        if (fenced) return;
        const destinationSession = slackSeatAddress(this.db, "source", ask.qitemId, ask.sourceSession);
        if (destinationSession === null) return refuse("The asker's recorded seat is no longer available; no reply was sent.");
        const create = { qitemId, sourceSession: input.actorSession, destinationSession, summary, body,
          tags: [tag, ...(ask.tags ?? []).filter(t => /^(project|mission|slice):/.test(t))], inboundReplyTo: ask.qitemId,
          nudge: input.nudge, ...identity };
        events.push(this.createWithinTransaction(create).persistedEvent);
        if (this.outbox) this.stageHandoffWake(qitemId, create.sourceSession, create.destinationSession, sideEffectProvenance(input.identityProvenance), input.nudge);
        wakes.push(create);
      };
      let correctionId: string | undefined;
      let unplacedId: string | undefined;
      if ("relay" in input) {
        const relay = input.relay;
        const questionId = named?.id ?? null;
        const prior = journal.relays.find(answer => answer.questionId === questionId);
        // Core's network record goes only with the channel "network"; a relayer's channel is its own label.
        if (relay.network !== undefined && relay.channel.trim().toLowerCase() !== "network") {
          refuse("OpenRig's network record of an answer goes only with the channel \"network\".");
        }
        // A network answer from someone who isn't a person registered here is recorded as the seat that recorded it, with the
        // network's name for who answered beside it: never credited to the asked person.
        const seatForNetwork = relay.network !== undefined && relay.attributedTo === input.actorSession;
        if (parseSessionName(input.actorSession).kind !== "canonical" || (!seatForNetwork && (!this.answersAsk(ask, relay.attributedTo)
          || !this.isPersonAddress(relay.attributedTo) || this.isSharedChannel(relay.attributedTo)))) {
          refuse("Record as an agent seat and attribute the answer to a person's address (a human seat or @external person), never a shared channel.");
        }
        if (prior) {
          if (prior.recordedBy === input.actorSession && prior.by === relay.attributedTo && prior.text === relay.text
            && prior.channel === relay.channel && prior.optionId === relay.optionId && prior.answeredAt === relay.answeredAt
            && JSON.stringify(prior.network ?? null) === JSON.stringify(relay.network ?? null)) return receipt();
          refuse("This question already has a relay; a direct answer can correct it.");
        }
        // A kept answer (its source's rig wasn't known) is the ask's committed answer, as a returned answer's row is.
        if (!fenced && (ask.state !== "pending" || ask.blockedOn || (named && Object.hasOwn(direct, named.id))
          || this.getById(humanAnswerId(ask.qitemId)) || (!ask.relayedAnswers && this.answersForAsk(ask.qitemId).length > 0)
          || this.keptAnswer(ask.qitemId))) {
          refuse("This question is not waiting for a relayed answer.");
        }
        if (!ask.relayedAnswers && Object.keys(direct).length) {
          // Partial clicks predate the journal. Recover their real actor and time from the click transitions.
          const choices = new Map<string, Omit<DirectAnswer, "by" | "at">>(questions.flatMap(q => q.options.map(o => [
            `human-answer-recorded: ${JSON.stringify({ questionId: q.id, optionId: o.id })}`,
            { kind: "direct-answer" as const, questionId: q.id, optionId: o.id, text: o.label },
          ] as const)));
          // Typed partial answers (#3556) keep their words on the ask, and their transition says who typed them and when.
          // Only a question's last typed transition matches the words the ask still holds.
          const typedNote = (questionId: string) => `human-answer-recorded: ${JSON.stringify({ questionId, typed: true })}`;
          const typedAnswers = new Map<string, Omit<DirectAnswer, "by" | "at">>(questions.flatMap(q => {
            const answer = direct[q.id];
            return answer && typeof answer === "object"
              ? [[typedNote(q.id), { kind: "direct-answer" as const, questionId: q.id, text: answer.text, placement: answer.placement }] as const] : [];
          }));
          const transitions = this.transitionLog.listForQitem(ask.qitemId);
          journal = { ...journal, directAnswers: transitions.flatMap((transition, index) => {
            const note = transition.transitionNote ?? "";
            const answer = choices.get(note)
              ?? (transitions.slice(index + 1).some(later => later.transitionNote === note) ? undefined : typedAnswers.get(note));
            return answer ? [{ ...answer, by: transition.actorSession, at: transition.ts }] : [];
          }) };
        }
        journal = { ...journal, relays: [...journal.relays, { kind: "relayed-answer", by: relay.attributedTo, at,
          recordedBy: input.actorSession, questionId, channel: relay.channel, text: relay.text,
          ...(relay.optionId !== undefined ? { optionId: relay.optionId } : {}), ...(relay.answeredAt ? { answeredAt: relay.answeredAt } : {}),
          ...(relay.network ? { network: { hubQitemId: relay.network.hubQitemId, answeredByName: relay.network.answeredByName } } : {}) }] };
      } else {
        if (!ask.relayedAnswers || this.isSharedChannel(input.actorSession)
          || (!input.direct.primaryUser && !this.answersAsk(ask, input.actorSession))) refuse("Only a direct human answer can correct a relay.");
        const text = input.direct.text ?? option?.label ?? "";
        if (!text.trim()) refuse("Supply the direct answer's words or option.");
        const { eventId, optionId, attachments, recovering, closeAsk } = input.direct;
        const closing = closeAsk === true && optionId === undefined && !recovering && questions.length > 0;
        const history = [...journal.corrections, ...(journal.directAnswers ?? []), ...(journal.unplacedReplies ?? [])];
        // A close's retry matches the same person's same words: the words that closed the ask (a direct answer under no
        // question), or, once the ask can't close, the unplaced reply an earlier close attempt became. Matching the words first
        // keeps a later, different reply from hiding the close. While the ask waits, earlier unplaced words never stop a close.
        const canClose = ask.state === "pending" && !ask.blockedOn;
        const sameWords = (answer: { by: string; text: string; optionId?: string }) =>
          answer.by === input.actorSession && answer.text === text && answer.optionId === optionId;
        const replay = eventId ? history.find(answer => answer.eventId === eventId)
          : history.filter(answer => closing ? sameWords(answer)
            && ((answer.kind === "direct-answer" && answer.questionId === null) || (!canClose && answer.kind === "unplaced-reply"))
            : named ? answer.questionId === named.id
            : answer.questionId === null || (submission.questionId === undefined && "placement" in answer && answer.placement === "first-unanswered"))
            .sort((a, b) => a.at.localeCompare(b.at)).at(-1);
        if (replay && (closing || !named || replay.questionId === named.id || (eventId && replay.kind === "unplaced-reply"))
          && replay.by === input.actorSession && replay.text === text && replay.optionId === optionId) {
          if (replay.kind === "direct-correction") return receipt(replay.qitemId, "corrected");
          if (replay.kind === "unplaced-reply") return receipt(replay.qitemId, "unplaced");
          return receipt();
        }
        if (eventId && replay) refuse("This event was already recorded with a different answer.");
        const waiting = ask.state === "pending" && !ask.blockedOn;
        const closedByRelay = ask.state === "done" && ask.closureReason === "relayed-answer";
        const candidates = waiting ? openQuestions() : closedByRelay ? unansweredQuestions(relayedQuestions(), direct) : [];
        const question = closing ? undefined
          : named ?? (!recovering && submission.questionId === undefined && candidates.length === 1 ? candidates[0] : undefined);
        const questionId = question?.id ?? null;
        const prior = journal.relays.find(answer => answer.questionId === questionId);
        if (closing && waiting) closedByWords = { text, open: openQuestions().map(q => q.id) };
        const canPlace = closedByWords !== null || ((waiting || (closedByRelay && prior !== undefined))
          && (question !== undefined || (questions.length === 0 && submission.questionId === undefined)));
        if (!canPlace && optionId !== undefined && !recovering) {
          refuse("This ask is not waiting for an answer or a correction to that question.");
        }
        const typedReply: TypedHumanReply = { kind: "typed-reply", text, placement: named ? "explicit" : "first-unanswered",
          unansweredCount: Math.max(0, openQuestions().length - (prior ? 0 : 1)) };
        const answer = { by: input.actorSession, at, text, questionId,
          ...(optionId === undefined ? {} : { optionId }), ...(eventId ? { eventId } : {}) };
        const placedAnswer = { ...answer, ...(question && optionId === undefined ? { placement: typedReply.placement } : {}) };
        if (!canPlace || recovering) {
          unplacedId = humanAnswerId(ask.qitemId, `relay-unplaced:${journal.unplacedReplies?.length ?? 0}`);
          journal = { ...journal, unplacedReplies: [...(journal.unplacedReplies ?? []),
            { kind: "unplaced-reply", qitemId: unplacedId, ...answer, questionId: null }] };
          const describe = (items: HumanQuestion[]) => items.map(q => `${q.id}: ${q.question}`).join("; ") || "none";
          deliver(unplacedId, `Direct reply (not placed): ${ask.summary ?? ask.qitemId}`,
            `Direct reply from ${input.actorSession} on ${ask.qitemId}; no answer was changed.${named ? ` Selected question: ${named.id}.` : ""}\nOpen questions: ${describe(waiting ? openQuestions() : [])}\nQuestions with a relay: ${describe(relayedQuestions())}\n\n${text}`, "human-reply-unplaced");
        } else if (question) {
          direct = { ...direct, [question.id]: optionId ?? typedReply };
        }
        if (!unplacedId && prior) {
          correctionId = humanAnswerId(ask.qitemId, `relay-correction:${journal.corrections.length}`);
          journal = { ...journal, corrections: [...journal.corrections, { kind: "direct-correction", qitemId: correctionId, ...placedAnswer }] };
          deliver(correctionId, `Direct correction to a RELAYED answer: ${ask.summary ?? ask.qitemId}`,
            `Direct correction from ${input.actorSession} to the RELAYED answer on ${ask.qitemId}${question ? `, question ${question.id}${optionId ? `, option ${optionId}` : ""}` : ""}. The relay stays in history. Do not repeat work already performed.\n\n${question && !named ? `${describeTypedReplyPlacement(question, typedReply)}:\n` : ""}${text}`, "human-answer-correction");
        } else if (!unplacedId) {
          journal = { ...journal, directAnswers: [...(journal.directAnswers ?? []), { kind: "direct-answer", ...placedAnswer }] };
        }
        if (eventId && attachments) {
          deliver(humanAnswerId(ask.qitemId, `relay-attachments:${eventId}`), `Attachments to a direct answer on ${ask.qitemId}`,
            attachments.body, attachments.tag);
        }
      }
      const completed = !fenced && !unplacedId && ask.state === "pending" && (unanswered().length === 0 || closedByWords !== null);
      const closingWords = closedByWords === null ? "" : `Whole reply from ${input.actorSession}, closing the ask${closedByWords.open.length
        ? ` with ${closedByWords.open.length} question${closedByWords.open.length === 1 ? "" : "s"} unanswered (${closedByWords.open.join(", ")})` : ""}:\n${closedByWords.text}\n\n`;
      if (completed) {
        if (!journal.returnId) {
          // First completion only. After a deliberate reopen, the journal still names the
          // original return row; re-inserting the same deterministic id would roll back the
          // correction and its linked reply on a duplicate primary key, so reuse that row.
          const returnId = humanAnswerId(ask.qitemId, "relayed-answer");
          deliver(returnId, `Answers recorded with a RELAY: ${ask.summary ?? ask.qitemId}`,
            `${closingWords}${renderRelayedAnswers(journal, questions, direct)}\n\nIn reply to: ${ask.qitemId} (see its answer history).`, "relayed-answer");
          journal = { ...journal, returnId };
        } else if ((journal.directAnswers?.length ?? 0) > directAnswersAtEntry) {
          // A reopened ask whose direct answer changed: the stored return keeps its first
          // words, so the changed answer must still reach the asker as a linked correction.
          // An exact retry returns at the replay check above and never reaches this branch.
          // The id derives from the cumulative direct-answer count: it only grows across
          // reopens, so B and C never collide on the deterministic id (a corrections+added
          // sum would repeat for a direct-only second question).
          const added = (journal.directAnswers ?? []).slice(directAnswersAtEntry);
          const updateId = humanAnswerId(ask.qitemId, `relay-return-update:${(journal.directAnswers ?? []).length}`);
          deliver(updateId, `Direct answer changed on a reopened ask: ${ask.summary ?? ask.qitemId}`,
            `Direct answer from ${input.actorSession} on ${ask.qitemId} changed after reopen. The stored return keeps its id and history; the words now stand as:\n\n${added.map(a => `${a.questionId ?? "general"}: ${a.text}`).join("\n")}\n\nIn reply to: ${ask.qitemId}.`, "human-answer-correction");
        }
      }
      this.db.prepare("UPDATE queue_items SET relayed_answers = ?, human_answers = ?, ts_updated = ? WHERE qitem_id = ?")
        .run(JSON.stringify(journal), Object.keys(direct).length ? JSON.stringify(direct) : null, at, ask.qitemId);
      events.push(...this.updateInTransactionalContext({ qitemId: ask.qitemId, actorSession: input.actorSession, ...identity,
        transitionNote: fenced ? `Late ${"relay" in input ? `relay attributed to ${input.relay.attributedTo}` : "direct answer"}${named ? ` (${named.id})` : ""}: ${submission.text ?? option?.label ?? ""}`
          : completed ? "RELAYED answer set returned to the asking seat" : correctionId ? "Direct correction to a RELAYED answer" : unplacedId ? "Direct reply returned without placing it" : "relay" in input ? "RELAYED answer recorded" : "Direct answer recorded",
        ...(completed ? { state: "done", closureReason: "relayed-answer", resolution: `${closingWords}${renderRelayedAnswers(journal, questions, direct)}` } : {}),
      }, completed ? "complete" : "record").persistedEvents);
      if (completed && (closedByWords || journal.wholeReplyClose)) {
        const { wholeReplyClose: _priorClose, ...answers } = journal;
        const closing = closedByWords ? this.closingTransition(ask.qitemId, "done") : null;
        journal = closing ? { ...answers, wholeReplyClose: { transitionId: closing.transitionId,
          directAnswerIndex: (journal.directAnswers?.length ?? 0) - 1, correctionsAtClose: journal.corrections.length } } : answers;
        this.db.prepare("UPDATE queue_items SET relayed_answers = ? WHERE qitem_id = ?").run(JSON.stringify(journal), ask.qitemId);
      }
      return unplacedId ? receipt(unplacedId, "unplaced") : correctionId ? receipt(correctionId, "corrected") : receipt();
    })();
    this.announceAnswerRows(events, wakes, envelope);
    return result;
  }

  /** After an answer write commits: its events (under the caller's envelope when it has one), then each row's wake. */
  private announceAnswerRows(events: readonly PersistedEvent[], wakes: readonly QueueCreateInput[], envelope?: {
    readonly register: NotifyRegister;
    readonly afterCommit: (wake: () => void) => void;
  }): void {
    const deliverWakes = () => {
      for (const wake of wakes) {
        if (wake.nudge === false || !wake.qitemId) continue;
        if (this.outbox) this.deliverWakeIntentAfterCommit(`${WAKE_INTENT_PREFIX}${wake.qitemId}`);
        else void this.maybeNudge(wake.qitemId, wake.destinationSession, wake.nudge, wake.sourceSession)
          .catch(error => console.warn(`[queue] answer ${wake.qitemId} retained; wake failed`, error));
      }
    };
    if (envelope) {
      for (const event of events) envelope.register(event);
      envelope.afterCommit(deliverWakes);
    } else {
      for (const event of events) this.eventBus.notifySubscribers(event);
      deliverWakes();
    }
  }

  /**
   * One step of an ask marked done (an ask filed as steps: each question offers an option with id "done"), while others are still
   * open: the asker hears at once, in one progress reply that wakes it and leaves the ask open. The same person's same step is one reply,
   * so a retry, or the step answered done again after a change, sends nothing twice. The last step's answer is the ordinary full answer.
   */
  returnStepProgress(input: { qitemId: string; actorSession: string; questionId: string; nudge?: boolean; identityProvenance?: string;
    identityPrincipal?: string }, envelope?: { readonly register: NotifyRegister; readonly afterCommit: (wake: () => void) => void }): { qitemId: string; created: boolean } {
    const events: PersistedEvent[] = [];
    const wakes: QueueCreateInput[] = [];
    const result = this.db.transaction((): { qitemId: string; created: boolean } => {
      const ask = this.getByIdOrThrow(input.qitemId);
      const qitemId = humanAnswerId(ask.qitemId, `progress:${JSON.stringify([input.actorSession, input.questionId, "done"])}`);
      if (this.getById(qitemId)) return { qitemId, created: false };
      const steps = (ask.humanQuestions ?? []).filter(isStepQuestion), answers = ask.humanAnswers ?? {};
      const step = steps.find(q => q.id === input.questionId);
      if (!step || answers[input.questionId] !== "done") return { qitemId, created: false };
      const done = steps.filter(q => answers[q.id] === "done").length, left = steps.length - done;
      const open = unansweredQuestions(ask.humanQuestions ?? [], answers);
      const identity = { identityProvenance: input.identityProvenance, identityPrincipal: input.identityPrincipal };
      const create = { qitemId, sourceSession: input.actorSession, destinationSession: ask.sourceSession,
        summary: `Step done: ${ask.summary ?? ask.qitemId}`,
        body: `${this.personNameOf(input.actorSession)} marked ${JSON.stringify(step.question)} done: ${done} of ${steps.length} done, ${left} to go.`
          + `

---
In reply to: ${ask.qitemId}, still open (its humanAnswers field holds each answer). Still open: ${open.map(q => `${q.id}: ${q.question}`).join("; ") || "none"}.`
          + " Check that the step is really done before you build on it; the full answer comes when the last one is.",
        tags: ["human-answer-progress", ...(ask.tags ?? []).filter(t => /^(project|mission|slice):/.test(t))],
        inboundReplyTo: ask.qitemId, nudge: input.nudge, ...identity };
      let created: ReturnType<QueueRepository["createWithinTransaction"]>;
      try {
        const destination = slackSeatAddress(this.db, "source", ask.qitemId, ask.sourceSession);
        if (destination === null) return { qitemId, created: false };
        create.destinationSession = destination;
        created = this.createWithinTransaction(create);
      } catch (error) {
        // The asker's rig isn't known here: no progress line can go back, and the step stays recorded on the ask (the full answer is kept
        // when the set completes, as createHumanAnswer keeps it).
        if (error instanceof QueueRepositoryError && error.code === "unknown_destination_rig") return { qitemId, created: false };
        throw error;
      }
      events.push(created.persistedEvent);
      if (this.outbox) this.stageHandoffWake(qitemId, create.sourceSession, create.destinationSession, sideEffectProvenance(input.identityProvenance), input.nudge);
      wakes.push(create);
      events.push(...this.updateInTransactionalContext({ qitemId: ask.qitemId, actorSession: input.actorSession, ...identity,
        transitionNote: `Step ${input.questionId} done; told the asker as ${qitemId}` }).persistedEvents);
      return { qitemId, created: true };
    })();
    this.announceAnswerRows(events, wakes, envelope);
    return result;
  }

  /**
   * A person's typed words that can't go under a question of the ask (#3556): it has no question by the id they named, or
   * none is left to take them, or every question already has an answer and the words differ from it. They go back to the
   * asker verbatim as an unplaced reply, in the shape a relayed ask's unplaced reply has, and no answer changes. The same
   * words from the same person for the same question are one reply: a retry returns the first, and nothing is sent twice.
   */
  returnUnplacedReply(input: { qitemId: string; actorSession: string; questionId: string | null; text: string; why: string;
    nudge?: boolean; identityProvenance?: string; identityPrincipal?: string }, envelope?: {
    readonly register: NotifyRegister;
    readonly afterCommit: (wake: () => void) => void;
  }): { qitemId: string; created: boolean; kept?: true } {
    const events: PersistedEvent[] = [];
    const wakes: QueueCreateInput[] = [];
    const result = this.db.transaction((): { qitemId: string; created: boolean; kept?: true } => {
      const ask = this.getByIdOrThrow(input.qitemId);
      const qitemId = humanAnswerId(ask.qitemId, `unplaced:${JSON.stringify([input.actorSession, input.questionId, input.text])}`);
      if (this.getById(qitemId)) return { qitemId, created: false };
      // Only the daemon's own note counts, with the trust rule answerNotReturned uses.
      const keptNote = `${UNPLACED_REPLY_KEPT_PREFIX} ${qitemId}`;
      if (this.transitionLog.listForQitem(ask.qitemId).some(t => t.actorSession === "daemon@system" && t.identityProvenance === null
        && t.transitionNote?.startsWith(`${keptNote}:`))) return { qitemId, created: false, kept: true };
      const open = ask.state === "pending" ? unansweredQuestions(ask.humanQuestions ?? [], ask.humanAnswers ?? {}) : [];
      const identity = { identityProvenance: input.identityProvenance, identityPrincipal: input.identityPrincipal };
      const create = { qitemId, sourceSession: input.actorSession, destinationSession: ask.sourceSession,
        summary: `Direct reply (not placed): ${ask.summary ?? ask.qitemId}`,
        body: `Direct reply from ${input.actorSession} on ${ask.qitemId}; no answer was changed. ${input.why}`
          + `${input.questionId ? ` Selected question: ${input.questionId}.` : ""}`
          + `\nOpen questions: ${open.map(q => `${q.id}: ${q.question}`).join("; ") || "none"}\n\n${input.text}`,
        tags: ["human-reply-unplaced", ...(ask.tags ?? []).filter(t => /^(project|mission|slice):/.test(t))],
        inboundReplyTo: ask.qitemId, nudge: input.nudge, ...identity };
      let created: ReturnType<QueueRepository["createWithinTransaction"]>;
      try {
        const destination = slackSeatAddress(this.db, "source", ask.qitemId, ask.sourceSession);
        if (destination === null) throw new QueueRepositoryError("unknown_destination_rig", "The asker's recorded seat is no longer available.");
        create.destinationSession = destination;
        // It refuses an unknown destination before writing anything, so nothing needs undoing here.
        created = this.createWithinTransaction(create);
      } catch (error) {
        if (!(error instanceof QueueRepositoryError) || error.code !== "unknown_destination_rig") throw error;
        // The asker's rig isn't known here, so nothing can go back to it. The words are kept on the ask, written once, with
        // who sent them, the named question and the ask's context, as createHumanAnswer keeps a returned answer. They aren't
        // that kept answer: they don't complete the set, and later answers aren't held back by them.
        this.transitionLog.append({ qitemId: ask.qitemId, state: ask.state, actorSession: "daemon@system",
          transitionNote: `${keptNote}: ${ask.sourceSession} references an unknown rig, so these words are kept on ${ask.qitemId}, not delivered`
            + `\nfrom: ${input.actorSession}\n${create.body}` });
        return { qitemId, created: false, kept: true };
      }
      events.push(created.persistedEvent);
      if (this.outbox) this.stageHandoffWake(qitemId, create.sourceSession, create.destinationSession, sideEffectProvenance(input.identityProvenance), input.nudge);
      wakes.push(create);
      events.push(...this.updateInTransactionalContext({ qitemId: ask.qitemId, actorSession: input.actorSession, ...identity,
        transitionNote: `Typed reply returned without placing it, as ${qitemId}` }).persistedEvents);
      return { qitemId, created: true };
    })();
    this.announceAnswerRows(events, wakes, envelope);
    return result;
  }

  async create(
    input: QueueCreateInput & QueueCreateParkInput,
    verifyBeforeCreate?: () => void | "retry-scrubbed-local",
    onCreateOutcome?: (created: boolean) => void,
  ): Promise<QueueItem & {
    /** Response-only: the retry's changed body was not written. Never stored on the row. */
    createWarning?: { code: "qitem_body_not_saved"; message: string };
    /** Response-only: an absorbed create cannot prove that the stored park matches this retry. */
    parkWarning?: { code: "qitem_park_not_confirmed"; message: string };
  }> {
    // FOUNDER ROOT INVARIANT (2026-08-27, supersedes 51-09 incr 4 / ruling cb19867f Q2):
    // a LOCAL write stores the bare transport identity — no self-host suffix inside one
    // instance. Host identity is added only at the cross-host forwarding boundary
    // (routes/queue.ts stamp-at-FORWARD), and a genuine origin triple arriving from a
    // forward is stored verbatim (never re-stamped, never stripped).
    if (!this.canRecordDestination(input.destinationSession)) {
      throw destinationValidationError("destination_session", input.destinationSession, () => this.readHumanRegistry());
    }

    let wakeStaged = false;
    let retryScrubbedLocal = false;
    const startsBlocked = input.blockedOn != null || input.wakeAfterSeconds != null;
    // A row OpenRig creates itself (a sweep finding, an escalation, a health or mode notice) keeps its source for the
    // record, but its wake comes from OpenRig: the seat named as source didn't send it.
    const wakeFrom = input.wakeTrigger === "openrig" && !isOpenRigSender(input.sourceSession) ? OPENRIG_SENDER : input.sourceSession;
    const txn = this.db.transaction(() => {
      retryScrubbedLocal = verifyBeforeCreate?.() === "retry-scrubbed-local";
      const late = input.qitemId ? this.lateAnswerForDelivery(input.qitemId) : undefined;
      if (late && (input.identityProvenance !== "transport:v1" && input.identityProvenance !== "principal:v1"
        || input.sourceSession !== this.lateAnswerLead(late) || input.destinationSession !== late.recipient || input.humanIntent !== "update"
        || late.queued && !this.getById(late.delivery_id))) {
        throw new QueueRepositoryError("late_answer_refused", "Use this delivery id from the selected lead as an update to the recorded person.");
      }
      const created = this.createInTransactionalContext(input);
      const parkEvents = startsBlocked
        ? this.updateInTransactionalContext({
            qitemId: created.qitemId,
            actorSession: input.sourceSession,
            state: "blocked",
            blockedOn: input.blockedOn,
            wakeAfterSeconds: input.wakeAfterSeconds,
            transitionNote: "created blocked",
            identityProvenance: input.identityProvenance,
            identityPrincipal: input.identityPrincipal,
            writerRuntime: input.writerRuntime,
          }).persistedEvents
        : [];
      const committedParkItem = startsBlocked ? this.getById(created.qitemId) : null;
      if (startsBlocked && !committedParkItem) {
        throw new QueueRepositoryError("qitem_not_found", "The created park row could not be read inside its transaction.");
      }
      let followUpEvents: PersistedEvent[] = [];
      if (late) {
        this.markLateAnswerQueued(late);
        followUpEvents = this.reconcileLateAnswerFollowUp(this.getByIdOrThrow(late.question_id), { ...late, queued: 1 }, true);
      }
      const stoppedQuestion = input.answerConversation ? this.lateAnswerRecord("question_id", created.qitemId) : undefined;
      if (stoppedQuestion?.stopped) {
        followUpEvents.push(...this.reconcileLateAnswer(this.getByIdOrThrow(created.qitemId), stoppedQuestion, true).followUpEvents);
      }
      if (this.outbox && input.nudge !== false && !startsBlocked) {
        try {
          // A savepoint removes any partial intent when staging fails, while
          // preserving ordinary create's existing acceptance of the task.
          this.db.transaction(() => this.stageWakeIntent(created.qitemId, wakeFrom, input.destinationSession, sideEffectProvenance(input.identityProvenance), input.nudge, input.wakeTrigger))();
          wakeStaged = true;
        } catch (err) {
          this.recordNudgeAttempt(created.qitemId, `${WAKE_NOT_RETAINED}${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // The envelope delivers every event after commit: the create, its park and a late answer's follow-up.
      return { ...created, committedParkItem, persistedEvents: [created.persistedEvent, ...parkEvents, ...followUpEvents] };
    });
    let id: string;
    let committedParkItem: QueueItem | null;
    try {
      ({ qitemId: id, committedParkItem } = this.eventBus.withNotifyEnvelope((register) => {
        const result = this.eventBus.discardOnThrow(() => txn());
        for (const event of result.persistedEvents) register(event);
        return result;
      }));
    } catch (err) {
      // OPR.0.4.6.MH3 Q-a (FR-5): at-least-once cross-host forwards retry with
      // the SAME minted qitemId, so a PK conflict on an EXISTING row is an
      // idempotent RE-DELIVERY when the identity fields match — return the
      // stored row (no second insert, no second event/nudge). A conflict whose
      // identity fields DIFFER (same id, different destination/source) is a
      // caller id-reuse bug — a structured error, never a silent overwrite.
      // Local (non-forwarded) creates that pass an explicit --id keep the same
      // safety for free.
      // The route verified the local retry inside the transaction. Keep the erasure refusal
      // in the write path and use the same endpoint check for the readback.
      const scrubbedReadback = retryScrubbedLocal && err instanceof QueueRepositoryError && err.code === "qitem_erased";
      if (input.qitemId && (isQitemPrimaryKeyConflict(err) || scrubbedReadback)) {
        const existing = this.getById(input.qitemId);
        if (existing && (!scrubbedReadback || existing.contentErasedAt)) {
          // The shared rule for a create that repeats an id: the same source and destination get the stored row (with a
          // warning when the body differs), and any other party is refused. Decided at the actual key conflict, rather
          // than by comparing a fresh create's post-nudge readback.
          const retrySource = existing.sourceSession === input.admittedSourceSession ? existing.sourceSession : input.sourceSession;
          const repeat = decideCreate({ id: input.qitemId, body: input.body, existing: workItemOf(existing), retired: false,
            sameRequest: (stored) => stored.destination === input.destinationSession && stored.source === retrySource });
          if (repeat.kind === "refused" && repeat.refusal) {
            throw new QueueRepositoryError(repeat.refusal.code, repeat.refusal.message, {
              qitemId: input.qitemId,
              existingDestination: existing.destinationSession,
              existingSource: existing.sourceSession,
            });
          }
          if (repeat.kind === "existing") {
            checkAnswerQuestionRetry(this.db, existing.qitemId, { ...input, sourceSession: retrySource });
            const late = this.lateAnswerRecord("question_id", existing.qitemId);
            if (input.lateAnswerRecipient !== undefined && (late?.principal !== input.identityPrincipal
              || late?.recipient !== input.lateAnswerRecipient)) {
              throw new QueueRepositoryError("late_answer_refused", "An existing question keeps its original follow-up choice and recipient.");
            }
            onCreateOutcome?.(false);
            return {
              ...existing,
              ...(repeat.warning ? { createWarning: { code: "qitem_body_not_saved" as const, message: repeat.warning.message } } : {}),
              ...(input.blockedOn != null || input.wakeAfterSeconds != null ? {
                parkWarning: {
                  code: "qitem_park_not_confirmed" as const,
                  message: `qitem ${input.qitemId} already exists. The existing row is returned unchanged; this retry cannot confirm that its original blocker or timer matches the supplied park options. No second timer or delivery was created.`,
                },
              } : {}),
            };
          }
        }
      }
      throw err;
    }
    // The receipt acknowledges persistence, not terminal delivery. The intent
    // survives a crash before the scheduled wake if staging succeeded. A staging
    // failure is recorded on the row; callers without an outbox retain their
    // existing best-effort path without claiming durability.
    if (this.outbox) {
      if (wakeStaged) this.deliverWakeIntentAfterCommit(`${WAKE_INTENT_PREFIX}${id}`, input.wakeWindow === true);
    } else if (!startsBlocked) {
      await this.maybeNudge(id, input.destinationSession, input.nudge, wakeFrom, undefined, input.wakeTrigger);
    }
    onCreateOutcome?.(true);
    try {
      return this.getByIdOrThrow(id);
    } catch (err) {
      if (startsBlocked && committedParkItem) {
        return {
          ...committedParkItem,
          parkWarning: {
            code: "qitem_park_not_confirmed",
            message: "The row was saved, but the daemon could not confirm its current park status after saving it. Check the row and live timer before relying on the schedule.",
          },
        };
      }
      throw err;
    }
  }

  /**
   * PL-004 Phase D extension point (orch-ratified per slice IMPL §
   * Driver Handoff Contract). Creates a queue item using the SAME
   * caller-managed db.transaction for transactional-scribe semantics
   * (workflow-projector folds step closure + next-qitem creation into
   * one atomic unit). Returns the persisted event AND qitem id so the
   * caller can defer notifySubscribers/maybeNudge until AFTER its
   * outer transaction commits.
   *
   * Caller MUST:
   *   1. Invoke this from inside a `db.transaction(() => {...})` block.
   *   2. After the outer txn commits, call:
   *        - eventBus.notifySubscribers(persistedEvent)
   *        - this.maybeNudge(qitemId, destinationSession, input.nudge)
   *   3. NOT call this from outside a transaction (will produce a
   *      half-state if the caller errors before committing).
   *
   * The split exists ONLY because notifySubscribers + maybeNudge are
   * post-commit side effects (subscribers should not see events for
   * data that may roll back; nudges should not fire for handoffs that
   * may roll back). For independent create()s that don't need to
   * compose with an outer transaction, use create() instead.
   */
  createWithinTransaction(input: QueueCreateInput): {
    qitemId: string;
    persistedEvent: PersistedEvent;
    destinationSession: string;
    nudge: boolean | undefined;
  } {
    if (!this.canRecordDestination(input.destinationSession)) {
      throw destinationValidationError("destination_session", input.destinationSession, () => this.readHumanRegistry());
    }
    const result = this.createInTransactionalContext(input);
    return {
      qitemId: result.qitemId,
      persistedEvent: result.persistedEvent,
      destinationSession: input.destinationSession,
      nudge: input.nudge,
    };
  }

  /**
   * Internal: insert + transition + emit event. Caller is responsible
   * for transaction wrapping (the public create() wraps; the public
   * createWithinTransaction() does not — caller's outer transaction
   * provides the atomic boundary).
   */
  private createInTransactionalContext(input: QueueCreateInput): {
    qitemId: string;
    persistedEvent: PersistedEvent;
  } {
    // OPR.0.4.4.19 FR-4/FR-5 — human-routed items require summary +
    // evidence_ref at the domain write path (the validateClosure pattern).
    // The validator is a no-op for non-human-routed items (BR-1).
    const humanRoute = validateHumanRoute({
      tier: input.tier ?? null,
      destinationSession: input.destinationSession,
      summary: input.summary ?? null,
      evidenceRef: input.evidenceRef ?? null,
    });
    if (!humanRoute.ok) {
      throw new QueueRepositoryError(humanRoute.code, humanRoute.message, {
        missingFields: humanRoute.missingFields,
      });
    }
    if (input.humanIntent != null && input.humanIntent !== "decision" && input.humanIntent !== "update") {
      throw new QueueRepositoryError("invalid_human_notification", "humanIntent must be decision or update; omission retains legacy decision behavior.");
    }
    if (input.humanDetail != null && (typeof input.humanDetail !== "string" || !input.humanDetail.trim())) {
      throw new QueueRepositoryError("invalid_human_notification", "humanDetail must be nonempty supplemental text or omitted.");
    }
    // A question for the person sent to their own conversation is marked as theirs (`humanIntent: "decision"`, with its
    // questions if it has them), so it's also in their Needs you. Anything else sent there, a result included, stays a
    // plain row.
    const conversationQuestion = input.humanIntent === "decision" && input.humanDetail == null
      && !isHumanSeatSessionRef(input.destinationSession) && this.isConversationAddress(input.destinationSession);
    if (input.humanIntent != null || input.humanDetail != null) {
      if (!isHumanSeatSessionRef(input.destinationSession) && !conversationQuestion) {
        throw new QueueRepositoryError("invalid_human_notification", "humanIntent/humanDetail require a human destination; agent continuation belongs in its own qitem. A person's own conversation takes humanIntent decision alone, for a question to them.");
      }
      if (!this.hasHumanIntentColumn) throw new QueueRepositoryError("invalid_human_notification", "Human notification fields require the current queue schema; they were not saved.");
    }
    if (input.replyTo != null) this.validateReplyTo(input.replyTo, input.humanIntent);
    let humanQuestions: HumanQuestion[] | null = null;
    if (input.humanQuestions != null) {
      if (!isHumanSeatSessionRef(input.destinationSession) && !conversationQuestion) {
        throw new QueueRepositoryError("invalid_human_questions", "humanQuestions require a human destination: only a human can click the options.");
      }
      // Omitted intent is a decision (legacy behavior), so it may carry questions too.
      if (input.humanIntent === "update") {
        throw new QueueRepositoryError("invalid_human_questions", "humanQuestions are refused on an update: they ask the human to decide. Use humanIntent decision.");
      }
      const parsed = parseHumanQuestions(input.humanQuestions);
      if (!parsed.ok) throw new QueueRepositoryError("invalid_human_questions", parsed.error);
      if (!this.hasHumanQuestionsColumn) throw new QueueRepositoryError("invalid_human_questions", "humanQuestions require the current queue schema; they were not saved.");
      humanQuestions = parsed.questions;
    }
    this.assertHumanAlert(input.humanAlert, input.destinationSession, input.humanIntent);
    const id = input.qitemId ?? newQitemId();
    if (input.qitemId && this.hasErasedIdsTable) {
      const kind = erasedIdKind(this.db, id);
      // A stage's marker does not replace the usual id check against a queue row that still exists.
      if (kind === "staged-pull") {
        if (!this.db.prepare("SELECT 1 FROM queue_items WHERE qitem_id = ?").get(id)) {
          throw new QueueRepositoryError("qitem_erased", erasedStagedCreateMessage(id));
        }
      } else if (kind !== undefined) {
        throw new QueueRepositoryError("qitem_erased", `qitem ${id} was erased; its id can't be used again.`);
      }
    }
    const ts = new Date().toISOString();
    const priority = input.priority ?? "routine";
    const tier = input.tier ?? null;
    const taggedAsk = withHumanAlertTag(input.tags, input.humanAlert);
    const tags = taggedAsk ? JSON.stringify(taggedAsk) : null;
    const chain = input.chainOfRecord ? JSON.stringify(input.chainOfRecord) : null;
    const expiresAt = input.expiresAt ?? null;
    const targetRepo = input.targetRepo ?? null;
    // 0.5.1-53 Atom 2b — supersession back-link (successor -> the row it replaced). Absent for a normal create.
    const handedOffFrom = input.handedOffFrom ?? null;

    if (this.hasTargetRepoColumn) {
      this.db
        .prepare(
          `INSERT INTO queue_items (
            qitem_id, ts_created, ts_updated, source_session, destination_session,
            state, priority, tier, tags, expires_at, chain_of_record, handed_off_from, body, target_repo
          ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(id, ts, ts, input.sourceSession, input.destinationSession, priority, tier, tags, expiresAt, chain, handedOffFrom, input.body, targetRepo);
    } else {
      this.db
        .prepare(
          `INSERT INTO queue_items (
            qitem_id, ts_created, ts_updated, source_session, destination_session,
            state, priority, tier, tags, expires_at, chain_of_record, handed_off_from, body
          ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(id, ts, ts, input.sourceSession, input.destinationSession, priority, tier, tags, expiresAt, chain, handedOffFrom, input.body);
    }
    this.persistSummary(id, input.summary ?? null);
    this.persistEvidenceRef(id, input.evidenceRef ?? null, input.evidenceRefRoots);
    if (this.hasHumanIntentColumn) {
      this.db.prepare("UPDATE queue_items SET human_intent = ?, human_detail = ? WHERE qitem_id = ?")
        .run(input.humanIntent ?? null, input.humanDetail ?? null, id);
    }
    const replyTo = input.replyTo
      ?? (input.inboundReplyTo != null && this.hasReplyToColumn && this.getById(input.inboundReplyTo) ? input.inboundReplyTo : null);
    if (replyTo != null) {
      this.db.prepare("UPDATE queue_items SET reply_to = ? WHERE qitem_id = ?").run(replyTo, id);
    }
    if (humanQuestions) {
      this.db.prepare("UPDATE queue_items SET human_questions = ? WHERE qitem_id = ?").run(JSON.stringify(humanQuestions), id);
    }
    const replaced = input.returnRoute == null && handedOffFrom ? this.getById(handedOffFrom) : null;
    this.persistReturnRoute(id, input.returnRoute ?? (replaced ? this.inheritedReturnRoute(replaced) : null),
      input.returnRoute ? input.returnRouteBasis ?? null : replaced?.returnRouteBasis ?? null);
    if (input.lateAnswerRecipient !== undefined) this.registerLateAnswer(id, input, input.lateAnswerRecipient);
    registerAnswerQuestion(this.db, id, input);
    this.persistMintingGeneration(id, input.sourceSession, input.creatorQitemId);
    const notification = this.classifyOwnerNotification({
      action: "create",
      humanIntent: input.humanIntent,
      humanAlert: input.humanAlert,
      gatewayInbound: input.gatewayInbound,
      destinationSession: input.destinationSession,
      nextState: "pending",
    });
    this.transitionLog.append({
      qitemId: id,
      state: "pending",
      actorSession: input.sourceSession,
      transitionNote: "created",
      identityProvenance: input.identityProvenance ?? null, // P21 §4 era-stamp
      identityPrincipal: input.identityPrincipal ?? null,
      writerRuntime: input.writerRuntime,
      ownerNotificationKind: notification?.kind,
      ownerNotificationLevel: notification?.level,
    });
    const persistedEvent = this.eventBus.persistWithinTransaction({
      type: "queue.created",
      qitemId: id,
      sourceSession: input.sourceSession,
      destinationSession: input.destinationSession,
      priority,
      tier,
      summary: input.summary ?? null,
      ...workOfTags(tags), ...missionsOfTags(tags),
      ...gatesOfTags(tags),
    });
    return { qitemId: id, persistedEvent };
  }

  private lateAnswerRecord(key: "question_id" | "delivery_id", id: string): LateAnswerRecord | undefined {
    if (!this.hasLateAnswers) return undefined;
    return this.db.prepare<[string], LateAnswerRecord>(`SELECT * FROM queue_late_answers WHERE ${key} = ?`).get(id);
  }

  /** The question's recorded destination owns follow-ups, including after a staged delivery or a historical close. */
  private lateAnswerLead(late: LateAnswerRecord): string | null {
    const owner = detectTable(this.db, "queue_seat_owners") ? this.db.prepare(
      "SELECT destination_node_id AS nodeId FROM queue_seat_owners WHERE qitem_id=?").get(late.question_id) as
      { nodeId: string | null } | undefined : undefined;
    return recordedSeatAddress(this.db, late.lead, owner);
  }

  private lateAnswerForDelivery(id: string): LateAnswerRecord | undefined {
    return id.startsWith(LATE_ANSWER_PREFIX) ? this.lateAnswerRecord("delivery_id", id) : undefined;
  }

  /** A late answer is addressed to one person, even if a shared channel later takes that address. */
  isBoundLateAnswerDelivery(id: string): boolean {
    return this.lateAnswerForDelivery(id) !== undefined;
  }

  private registerLateAnswer(id: string, input: QueueCreateInput, recipient: string): void {
    if (!this.hasLateAnswers || input.identityProvenance !== "principal:v1" || !input.identityPrincipal
      || parseSessionName(input.destinationSession).kind !== "canonical" || input.destinationSession.split("@").length !== 2
      || this.isPersonAddress(input.destinationSession)
      || this.lateAnswerRecipientStatus(recipient).status === "ineligible") {
      throw new QueueRepositoryError("late_answer_refused", "A late answer needs an authenticated caller, a selected local lead, and the grant's registered person.");
    }
    const deliveryId = LATE_ANSWER_PREFIX + createHash("sha256").update(id).digest("hex");
    if (this.getById(deliveryId)) {
      throw new QueueRepositoryError("late_answer_refused", "The delivery id for this question is already in use. Choose a new question id.");
    }
    this.db.prepare("INSERT INTO queue_late_answers (question_id, delivery_id, principal, lead, recipient) VALUES (?, ?, ?, ?, ?)")
      .run(id, deliveryId, input.identityPrincipal, input.destinationSession, recipient);
  }

  private lateAnswerRecipientStatus(recipient: string): { status: LateAnswerRecipientStatus; registry: LoadResult } {
    let registry: LoadResult;
    try {
      registry = this.loadHumanRegistryFn();
    } catch (error) {
      if (!(error instanceof Error && "code" in error && typeof error.code === "string" && Object.hasOwn(constants.errno, error.code))) throw error;
      registry = { ok: false, error: error.message };
    }
    if (this.isSharedChannel(recipient)) return { status: "ineligible", registry };
    if (!registry.ok) return { status: registry.noHumans ? "ineligible" : registry, registry };
    const matches = resolveRegisteredHumanAddress(recipient, registry.entities) === recipient;
    return { status: matches ? "registered" : "ineligible", registry };
  }

  /** The late-answer path already read this registry. Its lead follow-up uses the same result. */
  private withLateAnswerRegistry<T>(registry: LoadResult, run: () => T): T {
    const store = { closed: false, loaded: { ok: true as const, result: registry } };
    try { return this.humanRegistryMemo.run(store, run); }
    finally { store.closed = true; }
  }

  private originalLateAnswerClose(qitemId: string, transitionId: number): boolean {
    const history = this.transitionLog.listForQitem(qitemId);
    const firstClose = history.findIndex(t => !isBlockerLive(t.state));
    return history[firstClose]?.transitionId === transitionId && history.slice(firstClose).every(t => t.state === "done");
  }

  /** The resolution belongs to the selected lead's recorded closing transition in the original episode. */
  private authorizedLateAnswer(item: QueueItem, late: LateAnswerRecord): string | null {
    return item.state === "done" && late.answer_transition_id !== null
      && this.originalLateAnswerClose(item.qitemId, late.answer_transition_id) ? item.resolution : null;
  }

  /** Read only words supplied by this close, checking lead provenance for late answers. No answer text is copied. */
  conversationAnswerResolution(item: QueueItem, closing: QueueTransition): string | null {
    const late = this.lateAnswerRecord("question_id", item.qitemId);
    const recordedLead = late?.answer_transition_id === closing.transitionId ? item.destinationSession : late?.lead;
    if (late && (item.destinationSession !== recordedLead || closing.actorSession !== recordedLead
      || (closing.identityProvenance !== "transport:v1" && closing.identityProvenance !== "principal:v1"))) return null;
    const answer = this.db.prepare<[string, number], { answer_resolution_start: number; answer_resolution_end: number }>(`SELECT answer_resolution_start, answer_resolution_end
      FROM queue_answer_questions WHERE question_id = ? AND answer_transition_id = ?`).get(item.qitemId, closing.transitionId);
    return answer && item.resolution !== null ? item.resolution.slice(answer.answer_resolution_start, answer.answer_resolution_end) : null;
  }

  private lateAnswerDelivery(late: LateAnswerRecord, answer: string | null, recipient: LateAnswerRecipientStatus) {
    const id = late.delivery_id;
    if (!late.queued || answer === null || this.getById(id, { waiting: false })?.body !== answer) {
      return { queued: false, outcome: null };
    }
    // The original update's receipts survive registry changes and later notification episodes.
    const [created] = this.transitionLog.listForQitem(id);
    if (created?.ownerNotificationKind === "human-update") {
      const key = `${id}:${created.transitionId}`;
      if (this.transitionLog.getOwnerNotificationReceipt(id, key)) return { queued: true, outcome: "posted" as const };
      if (this.transitionLog.hasRelayOwnerNotificationReceipt(id, key)) return { queued: true, outcome: "accepted" as const };
    }
    // An unreadable registry cannot revoke a matching update that is already in the queue.
    return { queued: recipient !== "ineligible", outcome: recipient === "registered" ? this.deliveryOutcomeFor(id)?.outcome ?? null : null };
  }

  lateAnswerStatus(item: QueueItem) {
    const late = this.lateAnswerRecord("question_id", item.qitemId);
    if (!late) return undefined;
    const { status, registry } = this.lateAnswerRecipientStatus(late.recipient);
    return this.withLateAnswerRegistry(registry, () => this.projectLateAnswerStatus(item, late, status));
  }

  private projectLateAnswerStatus(item: QueueItem, late: LateAnswerRecord, recipient: LateAnswerRecipientStatus) {
    const answer = this.authorizedLateAnswer(item, late);
    const { queued, outcome } = this.lateAnswerDelivery(late, answer, recipient);
    const manual = (late.queued && (item.resolution !== null || !isBlockerLive(item.state)))
      || recipient !== "registered"
      || (late.stopped && (!isBlockerLive(item.state) || item.destinationSession !== this.lateAnswerLead(late)));
    const state = queued ? "queued" : manual ? "manual-required" : late.stopped ? "waiting-for-answer" : "waiting";
    const followUp = this.lateAnswerFollowUp(late);
    return { deliveryId: late.delivery_id, recipient: late.recipient, state, hasAnswer: answer !== null,
      ...(followUp ? { followUpId: followUp.qitemId } : {}),
      deliveryOutcome: outcome };
  }

  /** A stop is a write by the question's caller. A read alone never registers it. */
  stopLateAnswerWait(qitemId: string, caller: string, principal: string, recipient: string) {
    const { item, staged, followUpEvents } = this.db.transaction(() => {
      const late = this.lateAnswerRecord("question_id", qitemId);
      const item = late && late.principal === principal && late.recipient === recipient ? this.getById(qitemId) : null;
      if (!late || !item || item.sourceSession !== caller) {
        throw new QueueRepositoryError("qitem_not_found", "No opted-in question for this caller.");
      }
      this.db.prepare("UPDATE queue_late_answers SET stopped = 1 WHERE question_id = ? AND stopped = 0").run(qitemId);
      return { item, ...this.reconcileLateAnswer(item, { ...late, stopped: 1 }, true) };
    })();
    this.notifyCommitted(followUpEvents);
    this.notifyLateAnswer(staged);
    return this.lateAnswerStatus(item);
  }

  /** Internal wakeup only; callers publish after committing the change readers will observe. */
  notifyAnswerConversationChanged(key: string): void {
    this.eventBus.publishTransient({ type: "queue.answer_conversation_changed", conversationKey: key, summary: null });
  }

  /** One durable stop contains every eligible member's recovery intent before any subscriber or transport sees it. */
  stopAnswerConversation(key: string, owner: AnswerConversationCaller, recipient: string | undefined,
    confirmWithinTransaction: () => void): AnswerConversationFollowUp[] {
    const result = this.db.transaction(() => {
      const conversation = this.db.prepare("SELECT 1 FROM queue_answer_conversations WHERE conversation_key = ? AND principal = ? AND caller = ?")
        .get(key, owner.principal, owner.caller);
      if (!conversation) throw new QueueRepositoryError("qitem_not_found", "No answer conversation for this caller.");
      confirmWithinTransaction();
      const remaining = this.db.prepare<[string], LateAnswerRecord>(`SELECT l.* FROM queue_answer_questions q
        JOIN queue_late_answers l ON l.question_id = q.question_id
        WHERE q.conversation_key = ? AND q.confirmed_answer_id IS NULL AND q.confirmed_attention_id IS NULL ORDER BY q.position`).all(key);
      const eligible = remaining.filter(late => late.principal === owner.principal
        && this.getById(late.question_id)?.sourceSession === owner.caller);
      if (recipient !== undefined && eligible.some(late => late.recipient !== recipient)) {
        throw new QueueRepositoryError("answer_conversation_refused", "The recipient must match each opted-in question.");
      }
      this.db.prepare("UPDATE queue_answer_conversations SET stopped = 1 WHERE conversation_key = ?").run(key);
      const events: PersistedEvent[] = [];
      const staged: Array<ReturnType<QueueRepository["stageLateAnswer"]>> = [];
      const followUps: AnswerConversationFollowUp[] = [];
      for (const late of eligible) {
        this.db.prepare("UPDATE queue_late_answers SET stopped = 1 WHERE question_id = ?").run(late.question_id);
        try {
          const recovery = this.reconcileLateAnswer(this.getByIdOrThrow(late.question_id), { ...late, stopped: 1 }, true);
          events.push(...recovery.followUpEvents);
          staged.push(recovery.staged);
          followUps.push({ qitemId: late.question_id, followUp: "recorded" });
        } catch (error) {
          // Retention may erase this member's earlier follow-up. Preserve that tombstone without losing other members.
          if (!(error instanceof QueueRepositoryError) || error.code !== "qitem_erased"
            || erasedIdKind(this.db, `${late.delivery_id}-follow-up`) === undefined) throw error;
          followUps.push({ qitemId: late.question_id, followUp: "unconfirmed" });
        }
      }
      return { followUps, events, staged };
    })();
    this.notifyCommitted(result.events);
    for (const update of result.staged) this.notifyLateAnswer(update);
    this.notifyAnswerConversationChanged(key);
    return result.followUps;
  }

  private lateAnswerFollowUp(late: LateAnswerRecord): QueueItem | null {
    const followUp = this.getById(`${late.delivery_id}-follow-up`);
    if (followUp?.sourceSession !== OPENRIG_SENDER) return null;
    const ownerOf = (id: string) => detectTable(this.db, "queue_seat_owners") ? this.db.prepare(
      "SELECT destination_node_id AS nodeId FROM queue_seat_owners WHERE qitem_id=?").get(id) as { nodeId: string | null } | undefined : undefined;
    const owner = ownerOf(followUp.qitemId), leadOwner = ownerOf(late.question_id);
    const lead = this.lateAnswerLead(late);
    return (lead !== null ? recordedSeatAddress(this.db, followUp.destinationSession, owner) === lead
      : !!leadOwner?.nodeId && owner?.nodeId === leadOwner.nodeId) ? followUp : null;
  }

  private createLateAnswerFollowUp(late: LateAnswerRecord): PersistedEvent | undefined {
    const id = `${late.delivery_id}-follow-up`;
    const lead = this.lateAnswerLead(late);
    if (this.getById(id) || lead === null || !this.canRecordDestination(lead)) return undefined;
    return this.createWithinTransaction({ qitemId: id, sourceSession: OPENRIG_SENDER, destinationSession: lead,
      summary: "Follow up on a question after its caller stopped waiting",
      body: `Check the answer and delivery status for ${late.question_id}. Record an answer on the question as usual. To send its first update manually, use ${late.delivery_id}. If that update already holds earlier or different text, check its receipt before deciding how to send a correction.`,
      chainOfRecord: [late.question_id], nudge: false }).persistedEvent;
  }

  private markLateAnswerQueued(late: LateAnswerRecord): void {
    this.db.prepare("UPDATE queue_late_answers SET queued = 1 WHERE question_id = ?").run(late.question_id);
  }

  /** The undelivered sweep returns a staged update with no available recipient to its lead. */
  recoverLateAnswerDelivery(qitemId: string): boolean {
    const late = this.lateAnswerForDelivery(qitemId);
    if (!late?.queued) return false;
    const read = this.lateAnswerRecipientStatus(late.recipient);
    const recipient = read.status;
    if (recipient === "registered") return false;
    if (recipient !== "ineligible") return true; // Defer this update until a readable registry confirms its recipient.
    const events = this.db.transaction(() =>
      this.reconcileLateAnswerFollowUp(this.getByIdOrThrow(late.question_id), late, true, read))();
    this.notifyCommitted(events);
    return true;
  }

  private reconcileLateAnswerFollowUp(item: QueueItem, late: LateAnswerRecord, reopenSettled = false,
    read = this.lateAnswerRecipientStatus(late.recipient)): PersistedEvent[] {
    return this.withLateAnswerRegistry(read.registry, () => this.updateLateAnswerFollowUp(item, late, reopenSettled, read.status));
  }

  private updateLateAnswerFollowUp(item: QueueItem, late: LateAnswerRecord, reopenSettled: boolean,
    recipient: LateAnswerRecipientStatus): PersistedEvent[] {
    const followUp = this.lateAnswerFollowUp(late);
    if (this.lateAnswerDelivery(late, this.authorizedLateAnswer(item, late), recipient).queued) {
      return followUp && isBlockerLive(followUp.state) ? this.updateInTransactionalContext({ qitemId: followUp.qitemId,
        actorSession: OPENRIG_SENDER, state: "done", closureReason: "no-follow-on",
        transitionNote: `Gateway update ${late.delivery_id} is queued. See its delivery record for later outcomes.` }).persistedEvents : [];
    }
    if (!late.stopped && !(late.queued && (item.resolution !== null || !isBlockerLive(item.state)))) return [];
    if (!followUp) {
      const event = this.createLateAnswerFollowUp(late);
      return event ? [event] : [];
    }
    if (!reopenSettled || !late.queued || followUp.state !== "done") return [];
    if (this.lateAnswerLead(late) === null) return []; // Absence is normal for automatic recovery; never reactivate a missing owner.
    // Recovery can reopen our own automatic close. A lead who later finished the manual follow-up owns that decision.
    if (recipient !== "registered" && this.closingTransition(followUp.qitemId, "done")?.actorSession !== OPENRIG_SENDER) return [];
    return this.updateInTransactionalContext({ qitemId: followUp.qitemId, actorSession: OPENRIG_SENDER,
      state: "pending", reopen: true, transitionNote: "Check the gateway receipt and the current recipient before sending the answer or a correction." }).persistedEvents;
  }

  private reconcileLateAnswer(item: QueueItem, late: LateAnswerRecord, reopenSettled = false) {
    const read = this.lateAnswerRecipientStatus(late.recipient);
    const recipient = read.status;
    let staged: ReturnType<QueueRepository["stageLateAnswer"]>;
    if (typeof recipient === "object" && late.stopped && !late.queued) {
      this.recordNudgeAttempt(item.qitemId, `${WAKE_NOT_RETAINED}${recipient.error}`);
    }
    if (recipient === "registered") {
      try {
        staged = this.stageLateAnswer(item, late);
      } catch (error) {
        // An optional gateway update must not roll back the caller's stop or the lead's answer.
        this.recordNudgeAttempt(item.qitemId, `${WAKE_NOT_RETAINED}${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const followUpEvents = this.reconcileLateAnswerFollowUp(item, staged ? { ...late, queued: 1 } : late, reopenSettled, read);
    return { staged, followUpEvents };
  }

  /** Only the selected lead's explicit close can supply the words. The queue row owns those words. The close id
   *  fences a reopening or a later episode, whose resolution may append unrelated text. */
  private stageLateAnswer(item: QueueItem, late: LateAnswerRecord) {
    if (!late.stopped || late.queued || !this.outbox) return undefined;
    const answer = this.authorizedLateAnswer(item, late);
    if (answer === null) return undefined;
    return this.db.transaction(() => {
      const lead = this.lateAnswerLead(late);
      if (lead === null) return undefined;
      const staged = this.createWithinTransaction({ qitemId: late.delivery_id, sourceSession: lead,
        destinationSession: late.recipient, humanIntent: "update", body: answer, summary: "Answer to your question",
        chainOfRecord: [item.qitemId] });
      this.stageWakeIntent(staged.qitemId, lead, late.recipient, null, undefined);
      this.markLateAnswerQueued(late);
      return staged;
    })();
  }

  private notifyLateAnswer(staged: ReturnType<QueueRepository["stageLateAnswer"]>): void {
    if (!staged) return;
    this.eventBus.notifySubscribers(staged.persistedEvent);
    this.deliverWakeIntentAfterCommit(`${WAKE_INTENT_PREFIX}${staged.qitemId}`);
  }

  /** humanAlert marks an ask to a person: a person by address or by the registry (a registered person may be addressed as
   *  their seat), as the classifier reads it, and never an update. */
  private assertHumanAlert(humanAlert: unknown, destination: string, humanIntent?: QueueCreateInput["humanIntent"]): void {
    if (humanAlert != null && typeof humanAlert !== "boolean") {
      throw new QueueRepositoryError("invalid_human_notification", "humanAlert is true or false.");
    }
    if (humanAlert !== true) return;
    if (!this.isPersonAddress(destination)) {
      throw new QueueRepositoryError("invalid_human_notification", "humanAlert marks an ask to a person as alert-worthy: it needs a human destination.");
    }
    if (humanIntent === "update") {
      throw new QueueRepositoryError("invalid_human_notification", "humanAlert marks an ask to a person as alert-worthy, and an update isn't an ask: send it without --alert; updates are notices; delivery depends on the person's connector and settings.");
    }
  }

  /** Where a runner permission ask's seat stands, read once from the live tenure ledger. Only `replaced` (a later occupant holds
   *  the seat) and `absent` (the node itself is gone) are positive evidence that the ask can never be answered. `no-tenure`
   *  (the node exists but its ledger has no tenure) and `unreadable` (the read threw) prove neither that the ask is current
   *  nor that it is stale: they are unknown. */
  runnerPermissionAuthority(origin: { nodeId: string; generation: string }): "current" | "replaced" | "absent" | "no-tenure" | "unreadable" {
    try {
      // A runtime switch's staged successor holds the seat's asks with the occupant until the switch commits or ends.
      if (stagedSuccessorGeneration(this.db, origin.nodeId) === origin.generation) return "current";
      const tenure = new SessionRegistry(this.db).currentOccupantTenure(origin.nodeId);
      if (tenure) return tenure.generationUuid === origin.generation ? "current" : "replaced";
      return this.db.prepare("SELECT 1 FROM nodes WHERE id = ?").get(origin.nodeId) ? "no-tenure" : "absent";
    } catch {
      return "unreadable";
    }
  }

  /** A runner's permission ask whose seat has since been relaunched (or gone) can't be answered: its request died with the
   *  occupant. Close it (canceled), so the person sees it isn't waiting, and return true. Authority that is merely unknown
   *  (no tenure yet, or an unreadable ledger) closes nothing. */
  private closeStaleRunnerPermission(qitemId: string): boolean {
    const item = this.getById(qitemId);
    const origin = item?.state === "pending" ? runnerPermissionOrigin(item) : null;
    if (!item || !origin) return false;
    // A seat's own native prompt past its window: its hook no longer takes an answer, so one given now would reach no one.
    if (nativeAskPastWindow(item)) {
      this.update({ qitemId, actorSession: item.sourceSession, state: "canceled", transitionNote: nativeWindowEndedNote(item) });
      return true;
    }
    const authority = this.runnerPermissionAuthority(origin);
    if (authority !== "replaced" && authority !== "absent") return false;
    this.update({ qitemId, actorSession: item.sourceSession, state: "canceled",
      transitionNote: "runner-permission-stale reason=relaunched: a later occupant holds this seat, so any answer here is not sent." });
    return true;
  }

  private readHumanRegistry(): LoadResult {
    const store = this.humanRegistryMemo.getStore();
    if (!store || store.closed) return this.loadHumanRegistryFn();
    if (!store.loaded) {
      try {
        store.loaded = { ok: true, result: this.loadHumanRegistryFn() };
      } catch (error) {
        store.loaded = { ok: false, error };
      }
    }
    if (!store.loaded.ok) throw store.loaded.error;
    return store.loaded.result;
  }

  /** Run `fn` with the human registry read at most once on this repository for that async execution context. */
  async withMemoizedHumanRegistry<T>(fn: () => Promise<T>): Promise<T> {
    const current = this.humanRegistryMemo.getStore();
    if (current && !current.closed) return fn();
    const store: { closed: boolean; loaded?: { ok: true; result: LoadResult } | { ok: false; error: unknown } } = { closed: false };
    try { return await this.humanRegistryMemo.run(store, fn); }
    finally { store.closed = true; }
  }

  /** A person by address or by the registry: a registered person may be addressed as their seat or an alias. */
  isPersonAddress(destination: string): boolean {
    if (!destination.includes("@")) return false;
    if (isHumanSeatSessionRef(destination)) return true;
    const registry = this.readHumanRegistry();
    return registry.ok && resolveRegisteredHumanAddress(destination, registry.entities) !== null;
  }

  /** A person as the asker reads them: the registry's display name for a registered person, else the address itself. */
  private personNameOf(address: string): string {
    const registry = this.readHumanRegistry();
    if (!registry.ok) return address;
    const canonical = resolveRegisteredHumanAddress(address, registry.entities);
    const name = canonical ? registry.entities.find((e) => e.address === canonical)?.displayName : undefined;
    return typeof name === "string" && name.trim() ? name.trim() : address;
  }

  /** The registered person an address names, so an ask back reaches them; null for anyone else, the unattributed
   *  terminal actor included (a person address, but a row there asks no one; it waits on Steering and in the Feed, and OpenRig reports it as undeliverable). */
  reachablePerson(address: string | null | undefined): string | null {
    if (!address || address === UNATTRIBUTED_ACTOR) return null;
    const registry = this.readHumanRegistry();
    return registry.ok ? resolveRegisteredHumanAddress(address, registry.entities) : null;
  }

  /** Who may answer an ask: the asked person, any other registered person in this workspace, and a network member's
   *  agent in its room (the asking seat's binding is in the same room, see boundRooms), each recorded as themselves with
   *  the asked person kept (one trusted workspace, equal authority). An agent's answer isn't a person's consent, so a
   *  runner's permission request and a host pairing request stay a person's. A shared channel never answers. */
  answersAsk(item: QueueItem, actorSession: string): boolean {
    if (item.destinationSession === actorSession) return true;
    if (this.isSharedChannel(actorSession)) return false;
    const registry = this.readHumanRegistry();
    if (registry.ok && resolveRegisteredHumanAddress(actorSession, registry.entities) !== null) return true;
    // A team's question in the person's own conversation is answered from Needs you by the person who owns this OpenRig,
    // registered or not (a local install's "you" has no registered identity).
    if (isHumanSeatSessionRef(actorSession) && this.isConversationQuestion(item)) return true;
    if (runnerPermissionOrigin(item) || isHostPairingAsk(item)) return false;
    return this.sharesNetworkRoom(actorSession, item.sourceSession);
  }

  /** A seat here with an active network binding: a network member's agent, which answers a person's question in its
   *  room as itself, never as a person. A revoked or removed binding isn't one. */
  isNetworkMember(actorSession: string): boolean {
    return this.boundRooms(actorSession).size > 0;
  }

  /** Whether `session` is in a network room `actorSession` is in now: both seats hold an active binding in the same room
   *  (boundRooms). A network member's answer, and its request at commit, are admitted by it. */
  sharesNetworkRoom(actorSession: string, session: string): boolean {
    const mine = this.boundRooms(actorSession);
    return mine.size > 0 && [...this.boundRooms(session)].some((room) => mine.has(room));
  }

  /** The network rooms a seat here is in: one for each active binding of the node its address names now, as a member
   *  grant's room is read. A binding made through an enrollment is in that enrollment's room: the hub URL it stores is
   *  the account's front for the network's handle, which a rename changes, so it doesn't name the room. A binding made
   *  with a hub URL is in the room of that hub and the network the hub said it's on (the binding's network id, never read
   *  from its address); one whose network the hub hasn't said yet is in no room. Two hubs' networks with the same id are
   *  two rooms. The two kinds never share a room. The address is the node's current session, or the queue address that node is known by now
   *  (pod-member@rig, whoami's senderAddress); an address the node had before, or one that names two seats, names none. */
  private boundRooms(address: string): Set<string> {
    return new Set(this.activeBindingsOf(address).flatMap(({ enrollment, hubUrl, network }) => enrollment !== null
      ? [JSON.stringify(["enrollment", enrollment])] : network !== null ? [JSON.stringify(["hub", hubUrl, network])] : []));
  }

  /** Whether a seat here, by its current address, holds an active network binding to this participant's connection now
   *  (the hub's id for it, which its address can move away from): the participant a network member's request was admitted
   *  as, checked again when it's recorded. With `binding`, it must be that same binding (its id), still made through the
   *  same enrollment or, for one made with a hub URL, still to that URL: a binding ended and made again for the same
   *  connection through another enrollment or hub is another binding. */
  holdsNetworkBinding(session: string, connection: string, binding?: { id: string; enrollment?: string; hubUrl?: string }): boolean {
    return this.activeBindingsOf(session).some((held) => held.connection === connection && (!binding || (held.id === binding.id
      && (binding.enrollment !== undefined ? held.enrollment === binding.enrollment : held.enrollment === null && held.hubUrl === binding.hubUrl))));
  }

  /** The active network bindings of the node an address names now, with the enrollment each was made through (null for
   *  one made with a hub URL): its current session, or its current queue address (see boundRooms). */
  private activeBindingsOf(address: string): Array<{ id: string; enrollment: string | null; hubUrl: string; connection: string | null; network: string | null }> {
    try {
      const bound = (where: string, value: string) => this.db.prepare(`SELECT b.id AS id, b.installation_id AS enrollment, b.hub_url AS hubUrl,
        b.connection_id AS connection, b.network_id AS network FROM network_bindings b WHERE b.state = 'active' AND ${where}`).all(value) as Array<{ id: string; enrollment: string | null; hubUrl: string; connection: string | null; network: string | null }>;
      const rows = bound("(SELECT s.session_name FROM sessions s WHERE s.node_id = b.node_id ORDER BY s.id DESC LIMIT 1) = ?", address);
      if (rows.length > 0) return rows;
      const current = resolveCurrentSessionAddress(this.db, address);
      return current && current.senderAddress === address ? bound("b.node_id = ?", current.nodeId) : [];
    } catch {
      return []; // a database from before the network has no bindings
    }
  }

  /** Whether a seat ever held a network binding here, in any state: an answer it recorded then was a network member's
   *  agent's, and stays its answer after the binding ends. */
  private heldNetworkBinding(session: string): boolean {
    try {
      return this.db.prepare(`SELECT 1 FROM network_bindings b WHERE
        EXISTS (SELECT 1 FROM sessions s WHERE s.node_id = b.node_id AND s.session_name = @session)
        ${detectTable(this.db, "seat_address_releases") ? "OR EXISTS (SELECT 1 FROM seat_address_releases h WHERE h.node_id = b.node_id AND h.address = @session)" : ""}
        LIMIT 1`).get({ session }) !== undefined;
    } catch {
      return false;
    }
  }

  /** A registered shared channel. It takes correspondence, so it never answers, approves, resolves or denies (0.7.3). */
  isSharedChannel(address: string | null | undefined): boolean {
    return !!address && this.sharedChannelsFn().some((channel) => channel.address === address);
  }

  /** The registered people this queue resolves addresses against. */
  humanRegistry(): LoadResult {
    return this.readHumanRegistry();
  }

  /** The asked person, when a different registered person is acting on what was asked of them, so the record names both;
   *  else null. An agent, the asked person under another spelling, and an ask to no registered person aren't someone else. */
  askedSomeoneElse(actorSession: string, askedSession: string | null | undefined): string | null {
    const registry = this.readHumanRegistry();
    if (!registry.ok) return null;
    const asked = resolveRegisteredHumanAddress(askedSession, registry.entities);
    const actor = resolveRegisteredHumanAddress(actorSession, registry.entities);
    return asked && actor && actor !== asked ? asked : null;
  }

  private validateReplyTo(replyTo: string, humanIntent: QueueCreateInput["humanIntent"]): void {
    if (humanIntent !== "update") {
      throw new QueueRepositoryError("reply_to_requires_update", "replyTo is accepted only with humanIntent update; a decision keeps its own thread so its reply stays unambiguous.");
    }
    if (!this.hasReplyToColumn) throw new QueueRepositoryError("invalid_human_notification", "replyTo requires the current queue schema; it was not saved.");
    if (!this.getById(replyTo)) throw new QueueRepositoryError("reply_to_not_found", `replyTo names no qitem on this host: ${replyTo}.`);
    // An item with a live human gate or no usable root is not refused here: delivery posts
    // the update top-level and records why (deriveReplyToChoice in slack-subsystem).
  }

  /**
   * Transactional handoff: close the source qitem (state=done,
   * closure_reason=handed_off_to) and create a new qitem owned by `toSession`,
   * with `handed_off_from` recording the chain. One atomic transaction.
   */
  async handoff(input: QueueHandoffInput): Promise<{ closed: QueueItem; created: QueueItem }> {
    return this.handoffNow(input);
  }

  /** {@link handoff}'s whole act, synchronously: its transaction commits before this returns, and the wake is delivered
   *  after commit without being awaited, so a synchronous caller (an answer's close path) can hand a row on. Named in
   *  the slow-operation log, so a stall during a handoff is attributed to it. */
  private handoffNow(input: QueueHandoffInput): { closed: QueueItem; created: QueueItem } {
    return runSyncSite("queue.handoff", () => {
      const done = this.handoffWithin(input);
      // Inside a caller's notify envelope (an answer's close path), the events join it; otherwise they're notified now.
      for (const event of done.events) {
        if (!this.eventBus.registerPersistedWithinActiveEnvelope(event)) this.eventBus.notifySubscribers(event);
      }
      // Closure and successor are persisted. Delivery is separate and recoverable
      // from the committed intent; a slow terminal must not hold the receipt.
      if (done.wakeId) this.deliverWakeIntentAfterCommit(done.wakeId, input.wakeWindow === true);
      return { closed: this.getByIdOrThrow(input.qitemId), created: this.getByIdOrThrow(done.createdId) };
    });
  }

  /** {@link handoff} inside the caller's own `db.transaction`, as updateWithinTransaction is: nothing is published here.
   *  The caller notifies `persistedEvents` (notifyCommitted) and delivers `wakeIds` (deliverWakeIntentsAfterCommit) once its
   *  transaction commits, so a handoff that is one write among several (a network binding's carry, which moves the work's
   *  links with it) shows nothing until all of them have. `keptWake`: what the source's park wake became at the successor,
   *  when `keepWait` kept its wait there. */
  handoffWithinTransaction(input: QueueHandoffInput): { closed: QueueItem; created: QueueItem; persistedEvents: PersistedEvent[]; wakeIds: string[];
    keptWake: KeptWake | null } {
    return runSyncSite("queue.handoff", () => {
      const done = this.handoffWithin(input);
      return { closed: this.getByIdOrThrow(input.qitemId), created: this.getByIdOrThrow(done.createdId),
        persistedEvents: done.events, wakeIds: done.wakeId ? [done.wakeId] : [], keptWake: done.keptWake };
    });
  }

  /** The handoff's checks and its one transaction. What it publishes is its caller's: the events, and the successor's wake
   *  when one was staged. */
  private handoffWithin(input: QueueHandoffInput): { createdId: string; events: PersistedEvent[]; wakeId: string | null; keptWake: KeptWake | null } {
    this.assertNotFenced(input.qitemId);
    const source = this.getById(input.qitemId);
    if (!source) {
      throw new QueueRepositoryError(
        "qitem_not_found",
        `qitem ${input.qitemId} not found`
      );
    }
    if (isTerminalState(source.state)) {
      throw new QueueRepositoryError(
        "qitem_already_terminal",
        `qitem ${input.qitemId} is already in terminal state ${source.state}`
      );
    }
    if (!this.canRecordDestination(input.toSession)) {
      throw destinationValidationError("to_session", input.toSession, () => this.readHumanRegistry());
    }
    this.assertHumanAlert(input.humanAlert, input.toSession);

    const newId = newQitemId();
    const ts = new Date().toISOString();
    const body = input.body ?? source.body;
    const priority = input.priority ?? source.priority;
    const tier = input.tier ?? source.tier;
    const handedTags = withHumanAlertTag(handoffSuccessorTags(input.tags, source.tags), input.humanAlert);
    const tags = handedTags ? JSON.stringify(handedTags) : null;
    const chain = JSON.stringify([...(source.chainOfRecord ?? []), source.qitemId]);
    const targetRepo = input.targetRepo === undefined ? source.targetRepo : input.targetRepo;

    // OPR.0.4.4.19 FR-4/FR-5 — the handoff authors a NEW qitem; when that
    // new item is human-routed it requires its OWN summary + evidence_ref
    // (neither is inherited from the source — 044 semantics preserved).
    const humanRoute = validateHumanRoute({
      tier,
      destinationSession: input.toSession,
      summary: input.summary ?? null,
      evidenceRef: input.evidenceRef ?? null,
    });
    if (!humanRoute.ok) {
      throw new QueueRepositoryError(humanRoute.code, humanRoute.message, {
        missingFields: humanRoute.missingFields,
      });
    }

    const events: Array<{ name: string; payload: import("./types.js").RigEvent }> = [];
    // A kept wait (keepWait) stages no wake: its own wake goes with it (keptWakePlan).
    let nudge = input.nudge;
    let keptWake: KeptWake | null = null;

    const txn = this.db.transaction(() => {
      // keepWait: the source's wait, read before the source leaves its park (which ends its timer below). A wait on a row
      // that has closed is over, so the successor is pending then, as that row's close would have left it. So is one on a
      // person: its ask, and the person's answer to it, are the source's (move such a row in place to keep them).
      // A typed gate is never an item, even one whose id spells it, as update() reads it.
      const blocker = input.keepWait && source.state === "blocked" && source.blockedOn && !isTypedGateBlocker(source.blockedOn)
        ? this.getById(source.blockedOn) : undefined;
      const kept: { blockedOn: string; plan: KeptWakePlan } | null =
        input.keepWait && source.state === "blocked" && source.blockedOn && (!blocker || isBlockerLive(blocker.state))
          && !this.isPersonAddress(source.blockedOn)
          ? { blockedOn: source.blockedOn, plan: this.keptWakePlan(source.qitemId, input.toSession, newId, false) }
          : null;
      if (kept) nudge = false;
      this.db
        .prepare(
          `UPDATE queue_items
             SET state = 'handed-off',
                 ts_updated = ?,
                 handed_off_to = ?,
                 closure_reason = 'handed_off_to',
                 closure_target = ?
           WHERE qitem_id = ?`
        )
        .run(ts, input.toSession, input.toSession, source.qitemId);

      this.transitionLog.append({
        qitemId: source.qitemId,
        state: "handed-off",
        actorSession: input.fromSession,
        transitionNote: input.transitionNote ?? `handed off to ${input.toSession}`,
        closureReason: "handed_off_to",
        closureTarget: input.toSession,
        identityProvenance: input.identityProvenance ?? null, // P21 §4 era-stamp
        identityPrincipal: input.identityPrincipal ?? null,
        writerRuntime: input.writerRuntime,
      });

      // OPR.0.5.8.1 S1b — THE ROUTE THE FOUNDING SPECIMEN TOOK. Row b7a70333 went
      // handed-off at 10:02:03Z and its timer still fired at 10:18:07Z, because
      // handoff() is its own transaction and never passes through update().
      this.retireParkGeneratedTimer(source.qitemId, "park_ended:handed-off");

      if (this.hasTargetRepoColumn) {
        this.db
          .prepare(
            `INSERT INTO queue_items (
              qitem_id, ts_created, ts_updated, source_session, destination_session,
              state, priority, tier, tags, handed_off_from, chain_of_record, body, target_repo
            ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(newId, ts, ts, input.fromSession, input.toSession, priority, tier, tags, source.qitemId, chain, body, targetRepo);
      } else {
        this.db
          .prepare(
            `INSERT INTO queue_items (
              qitem_id, ts_created, ts_updated, source_session, destination_session,
              state, priority, tier, tags, handed_off_from, chain_of_record, body
            ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`
          )
          .run(newId, ts, ts, input.fromSession, input.toSession, priority, tier, tags, source.qitemId, chain, body);
      }

      this.persistSummary(newId, input.summary ?? null);
      this.persistEvidenceRef(newId, input.evidenceRef ?? null, this.namedEvidenceRoots(source, input.evidenceRef, input.evidenceRefRoots));
      // The goal's return route goes with the work, as its body does.
      this.persistReturnRoute(newId, this.inheritedReturnRoute(source), source.returnRouteBasis ?? null);
      this.persistMintingGeneration(newId, input.fromSession);
      const carried = this.carryPermissionQuestion(source, newId, input.toSession);

      const successorNotification = this.classifyOwnerNotification({
        action: "create",
        destinationSession: input.toSession,
        humanAlert: input.humanAlert ?? (carried ? true : undefined), // a carried permission ask alerts, as Mission Control's does
        nextState: "pending",
      });
      this.transitionLog.append({
        qitemId: newId,
        state: "pending",
        actorSession: input.fromSession,
        transitionNote: `handoff from ${source.qitemId}`,
        identityProvenance: input.identityProvenance ?? null, // P21 §4 era-stamp
        identityPrincipal: input.identityPrincipal ?? null,
        writerRuntime: input.writerRuntime,
        ownerNotificationKind: successorNotification?.kind,
        ownerNotificationLevel: successorNotification?.level,
      });

      // The kept wait, on the successor: the same blocker, logged as a park logs the blocker it leaves in force, and the wake
      // that ends it (applyKeptWake): never fewer than the source's park had.
      if (kept) {
        this.db.prepare("UPDATE queue_items SET state = 'blocked', blocked_on = ?, ts_updated = ? WHERE qitem_id = ?").run(kept.blockedOn, ts, newId);
        const park = this.transitionLog.append({
          qitemId: newId,
          state: "blocked",
          actorSession: input.fromSession,
          transitionNote: input.keepWait!.transitionNote,
          closureTarget: kept.blockedOn,
          identityProvenance: input.identityProvenance ?? null,
          identityPrincipal: input.identityPrincipal ?? null,
          writerRuntime: input.writerRuntime,
        });
        keptWake = this.applyKeptWake(kept.plan, { qitemId: newId, blockedOn: kept.blockedOn, transitionId: park.transitionId,
          destination: input.toSession, actor: input.fromSession, retireReason: `handed off to ${newId}: the wake is re-armed for ${input.toSession}`, ts });
      }

      // W1-a: the durable wake intent joins the SAME transaction as the close +
      // successor create. If this (or anything above) throws, the whole act rolls
      // back — one act or none. A recipient's full held-message quota is the one
      // exception: the successor records its wake as not retained (#2430).
      this.stageHandoffWake(newId, input.fromSession, input.toSession, sideEffectProvenance(input.identityProvenance), nudge);

      const handoffEvent = this.eventBus.persistWithinTransaction({
        type: "queue.handed_off",
        qitemId: source.qitemId,
        fromSession: input.fromSession,
        toSession: input.toSession,
        closureReason: "handed_off_to",
        summary: source.summary ?? null,
      });
      events.push({ name: "queue.handed_off", payload: handoffEvent });

      // OPR.0.5.6.26 — a handed-off blocker actuates its attached rows through the one
      // propagation site, with the update path's exact effect set.
      for (const dependentEvent of this.propagateBlockerCompletion({
        qitemId: source.qitemId,
        terminalState: "handed-off",
        actorSession: input.fromSession,
        identityProvenance: sideEffectProvenance(input.identityProvenance),
        ts,
      })) {
        events.push({ name: "queue.updated", payload: dependentEvent });
      }

      const createdEvent = this.eventBus.persistWithinTransaction({
        type: "queue.created",
        qitemId: newId,
        sourceSession: input.fromSession,
        destinationSession: input.toSession,
        priority,
        tier,
        summary: input.summary ?? null,
        ...workOfTags(tags), ...missionsOfTags(tags),
        ...gatesOfTags(tags),
      });
      events.push({ name: "queue.created", payload: createdEvent });
      // The kept wait's event, stored after the creation as it's published, so a client replaying by sequence sees the
      // successor made, then waiting.
      if (kept) {
        events.push({ name: "queue.updated", payload: this.eventBus.persistWithinTransaction({ type: "queue.updated", qitemId: newId,
          fromState: "pending", toState: "blocked", closureReason: null, closureTarget: null, actorSession: input.fromSession, summary: input.summary ?? null }) });
      }

      // W1-c: the seam guard — the LAST statement in the terminal txn. A close
      // that intended a wake cannot commit without its durable intent; a throw
      // here rolls the whole act back at the seam.
      this.assertTerminalClosureHasIntent(source.qitemId, newId, nudge);
    });

    txn();
    return {
      createdId: newId,
      events: events.map((e) => e.payload as PersistedEvent),
      wakeId: nudge !== false ? `${WAKE_INTENT_PREFIX}${newId}` : null,
      keptWake,
    };
  }

  /**
   * Variant of {@link handoff} that closes the source qitem as `done`
   * (terminal closure) instead of `handed-off` (intermediate). Same atomic
   * close+create, same chain_of_record semantics, same default-nudge behavior.
   * Use when the source seat is fully complete with the work — no follow-up
   * tracking needed against the source qitem.
   */
  async handoffAndComplete(input: QueueHandoffAndCompleteInput): Promise<{ closed: QueueItem; created: QueueItem }> {
    this.assertNotFenced(input.qitemId);
    const source = this.getById(input.qitemId);
    if (!source) {
      throw new QueueRepositoryError(
        "qitem_not_found",
        `qitem ${input.qitemId} not found`
      );
    }
    if (isTerminalState(source.state)) {
      throw new QueueRepositoryError(
        "qitem_already_terminal",
        `qitem ${input.qitemId} is already in terminal state ${source.state}`
      );
    }
    if (!this.canRecordDestination(input.toSession)) {
      throw destinationValidationError("to_session", input.toSession, () => this.readHumanRegistry());
    }
    this.assertHumanAlert(input.humanAlert, input.toSession);

    const newId = newQitemId();
    const ts = new Date().toISOString();
    const body = input.body ?? source.body;
    const priority = input.priority ?? source.priority;
    const tier = input.tier ?? source.tier;
    const handedTags = withHumanAlertTag(handoffSuccessorTags(input.tags, source.tags), input.humanAlert);
    const tags = handedTags ? JSON.stringify(handedTags) : null;
    const chain = JSON.stringify([...(source.chainOfRecord ?? []), source.qitemId]);
    const targetRepo = input.targetRepo === undefined ? source.targetRepo : input.targetRepo;

    // OPR.0.4.4.19 FR-4/FR-5 — same new-item enforcement as handoff().
    const humanRoute = validateHumanRoute({
      tier,
      destinationSession: input.toSession,
      summary: input.summary ?? null,
      evidenceRef: input.evidenceRef ?? null,
    });
    if (!humanRoute.ok) {
      throw new QueueRepositoryError(humanRoute.code, humanRoute.message, {
        missingFields: humanRoute.missingFields,
      });
    }

    const events: Array<{ name: string; payload: import("./types.js").RigEvent }> = [];

    const txn = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE queue_items
             SET state = 'done',
                 ts_updated = ?,
                 handed_off_to = ?,
                 closure_reason = 'handed_off_to',
                 closure_target = ?,
                 resolution = ?
           WHERE qitem_id = ?`
        )
        .run(ts, input.toSession, input.toSession, this.handoffClosingResolution(source, input.resolution), source.qitemId);

      this.transitionLog.append({
        qitemId: source.qitemId,
        state: "done",
        actorSession: input.fromSession,
        transitionNote: input.transitionNote ?? `handoff-and-complete to ${input.toSession}`,
        closureReason: "handed_off_to",
        closureTarget: input.toSession,
        identityProvenance: input.identityProvenance ?? null, // P21 §4 era-stamp
        identityPrincipal: input.identityPrincipal ?? null,
        writerRuntime: input.writerRuntime,
      });

      // OPR.0.5.8.1 S1b — same structural bypass as handoff(): own transaction,
      // never routes through update().
      this.retireParkGeneratedTimer(source.qitemId, "park_ended:done");

      if (this.hasTargetRepoColumn) {
        this.db
          .prepare(
            `INSERT INTO queue_items (
              qitem_id, ts_created, ts_updated, source_session, destination_session,
              state, priority, tier, tags, handed_off_from, chain_of_record, body, target_repo
            ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(newId, ts, ts, input.fromSession, input.toSession, priority, tier, tags, source.qitemId, chain, body, targetRepo);
      } else {
        this.db
          .prepare(
            `INSERT INTO queue_items (
              qitem_id, ts_created, ts_updated, source_session, destination_session,
              state, priority, tier, tags, handed_off_from, chain_of_record, body
            ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`
          )
          .run(newId, ts, ts, input.fromSession, input.toSession, priority, tier, tags, source.qitemId, chain, body);
      }

      this.persistSummary(newId, input.summary ?? null);
      this.persistEvidenceRef(newId, input.evidenceRef ?? null, this.namedEvidenceRoots(source, input.evidenceRef, input.evidenceRefRoots));
      // The goal's return route goes with the work, as its body does.
      this.persistReturnRoute(newId, this.inheritedReturnRoute(source), source.returnRouteBasis ?? null);
      this.persistMintingGeneration(newId, input.fromSession);
      const carried = this.carryPermissionQuestion(source, newId, input.toSession);

      const successorNotification = this.classifyOwnerNotification({
        action: "create",
        destinationSession: input.toSession,
        humanAlert: input.humanAlert ?? (carried ? true : undefined), // a carried permission ask alerts, as Mission Control's does
        nextState: "pending",
      });
      this.transitionLog.append({
        qitemId: newId,
        state: "pending",
        actorSession: input.fromSession,
        transitionNote: `handoff-and-complete from ${source.qitemId}`,
        ownerNotificationKind: successorNotification?.kind,
        ownerNotificationLevel: successorNotification?.level,
      });

      // W1-a: the durable wake intent joins the SAME transaction as the close +
      // successor create — one act or none (symmetric with handoff(), including its full-quota exception).
      this.stageHandoffWake(newId, input.fromSession, input.toSession, sideEffectProvenance(input.identityProvenance), input.nudge);

      const handoffEvent = this.eventBus.persistWithinTransaction({
        type: "queue.handed_off",
        qitemId: source.qitemId,
        fromSession: input.fromSession,
        toSession: input.toSession,
        closureReason: "handed_off_to",
        summary: source.summary ?? null,
      });
      events.push({ name: "queue.handed_off", payload: handoffEvent });

      // OPR.0.5.6.26 — a done-via-handoff-and-complete blocker actuates its attached rows through the one
      // propagation site, with the update path's exact effect set (the confirmed R-2 prediction).
      for (const dependentEvent of this.propagateBlockerCompletion({
        qitemId: source.qitemId,
        terminalState: "done",
        actorSession: input.fromSession,
        identityProvenance: sideEffectProvenance(input.identityProvenance),
        ts,
      })) {
        events.push({ name: "queue.updated", payload: dependentEvent });
      }

      const createdEvent = this.eventBus.persistWithinTransaction({
        type: "queue.created",
        qitemId: newId,
        sourceSession: input.fromSession,
        destinationSession: input.toSession,
        priority,
        tier,
        summary: input.summary ?? null,
        ...workOfTags(tags), ...missionsOfTags(tags),
        ...gatesOfTags(tags),
      });
      events.push({ name: "queue.created", payload: createdEvent });

      // W1-c: the seam guard — the LAST statement in the terminal txn. A close
      // that intended a wake cannot commit without its durable intent; a throw
      // here rolls the whole act back at the seam.
      this.assertTerminalClosureHasIntent(source.qitemId, newId, input.nudge);
    });

    txn();
    for (const e of events) {
      this.eventBus.notifySubscribers(e.payload as import("./types.js").PersistedEvent);
    }

    // Return the persisted closure and successor without awaiting terminal delivery.
    if (input.nudge !== false) this.deliverWakeIntentAfterCommit(`${WAKE_INTENT_PREFIX}${newId}`, input.wakeWindow === true);

    return {
      closed: this.getByIdOrThrow(source.qitemId),
      created: this.getByIdOrThrow(newId),
    };
  }

  /**
   * #4345: the story of a source that kept its canceled, failed or denied state: the newest run of that state, or, for a source another
   * handoff has since closed (handed off or done), the run of that state the close came from and the closed run after it. Its `all` is
   * every delivery a cross-host handoff recorded in that story, oldest first, and its `records` are the ones that still count for a retry.
   * Each is a transition with no change of state, written under the daemon's own actor (the rule the reply-to-choice note keeps: an agent
   * can append any note), whose note is the fixed prefix and the record's fields as JSON, exactly as `keptHandoffNote` builds it; it has no
   * closure reason or target, so no reader takes it for a close or for a state change. A record counts while it stands: a reopen or a new
   * run of the state ends the story, and an explicit redirect of the source (a fallback reroute, which keeps the state and names a new
   * holder) ends every record before it, and a record written `late` (a redirect had come after its forward began) never counts. The
   * history keeps them all, and a report names them all. Only the order of the source's own transitions decides this, never a number a
   * record carries, so a transfer that renumbers them changes nothing. A scrub keeps a record's note (queue-erasure.ts), so a record
   * survives it, and the redirect is found by the reroute's own actor and no identity provenance, which a scrub leaves.
   * `startId` is the first transition of the kept run.
   */
  keptStory(qitemId: string): { state: string; startId: number; records: KeptHandoffRecord[]; all: KeptHandoffRecord[]; unreadable: number[] } | null {
    const runs = this.transitionLog.newestRuns(qitemId, 2);
    const newest = runs[0];
    if (!newest) return null;
    let kept = newest;
    let closed: QueueTransition[] = [];
    if (!isHandoffKeptState(newest[0]!.state)) {
      const previous = runs[1];
      if (!(newest[0]!.state === "handed-off" || newest[0]!.state === "done") || !previous || !isHandoffKeptState(previous[0]!.state)) return null;
      kept = previous;
      closed = newest;
    }
    let records: KeptHandoffRecord[] = [];
    // The daemon's own delivery records in this run that can't be read (keptHandoffRecordUnreadable): not counted, but not absent either.
    let unreadable: number[] = [];
    const all: KeptHandoffRecord[] = [];
    for (const t of [...[...kept].reverse(), ...[...closed].reverse()]) {
      if (isQueueRedirect(t)) { records = []; unreadable = []; continue; }
      const fields = keptHandoffRecordOf(t);
      if (!fields) { if (keptHandoffRecordUnreadable(t)) unreadable.push(t.transitionId); continue; }
      const record = { transitionId: t.transitionId, toSession: fields.toSession, hostId: fields.hostId, successorId: fields.successor, late: fields.late, receiver: fields.receiver };
      all.push(record);
      if (!fields.late) records.push(record);
    }
    return { state: kept[0]!.state, startId: kept[kept.length - 1]!.transitionId, records, all, unreadable };
  }

  /** #4691: the transitions of a source's kept run that are the daemon's own delivery records but can't be read (see `keptStory`). */
  private keptHandoffUnreadable(source: Pick<QueueItem, "qitemId" | "state">): number[] {
    if (!isHandoffKeptState(source.state)) return [];
    const story = this.keptStory(source.qitemId);
    return story && story.state === source.state ? story.unreadable : [];
  }

  /** #4345: what cross-host handoffs delivered for a source that is in a kept state now and still counts for a retry, oldest first (see `keptStory`). */
  keptHandoffRecords(source: Pick<QueueItem, "qitemId" | "state">): KeptHandoffRecord[] {
    if (!isHandoffKeptState(source.state)) return [];
    const story = this.keptStory(source.qitemId);
    return story && story.state === source.state ? story.records : [];
  }

  /** #4345: every delivery recorded in the kept run of a source in a kept state, including those a redirect ended, for a report (see `keptStory`). */
  keptHandoffHistory(source: Pick<QueueItem, "qitemId" | "state">): KeptHandoffRecord[] {
    if (!isHandoffKeptState(source.state)) return [];
    const story = this.keptStory(source.qitemId);
    return story && story.state === source.state ? story.all : [];
  }

  /** Whether the source was redirected inside its kept run after `boundary` (one of its transitions): a record whose forward began at that
   *  boundary is written `late` if so. A redirect from before the run began (a pending row rerouted, then canceled while the forward was out)
   *  ended nothing the run holds. `runStart` is the first transition of the kept run. */
  private redirectedAfter(qitemId: string, boundary: number, runStart: number): boolean {
    const from = Math.max(boundary, runStart);
    return this.listTransitions(qitemId).some((t) => t.transitionId > from && isQueueRedirect(t));
  }

  /**
   * Records what a cross-host handoff delivered for a source that kept its state, and tells the seat that holds the source. The first
   * record of a destination is never replaced: a second successor for it, or a successor for another destination, is another
   * record. `boundary` is the source's newest transition before the forward began; a record is `late` when the source was redirected after
   * it. Nothing is written for fields a record can't carry, or for what the source already records exactly. A record that is late is kept in
   * the history and doesn't count (`keptStory`), so it is no notice either. Returns the record when one was written, else null.
   */
  recordKeptHandoff(input: { source: QueueItem; fromSession: string; toSession: string; successorId: string; hostId: string; receiver: string; boundary: number; identityProvenance?: string | null }): KeptHandoffRecord | null {
    const { source } = input;
    if (!isHandoffKeptState(source.state)) return null;
    // The id and host as a record holds them (a digest for one a scrub wouldn't keep, so the delivery is still a record), and the
    // destination as a scrub leaves it when the source is already scrubbed: the raw name is never written to a scrubbed row or its notice.
    const held = keptSuccessorFields(input.successorId, input.hostId);
    if (keptHandoffNote({ toSession: input.toSession || "", hostId: held.hostId, successor: held.successor, late: false, receiver: input.receiver }) === null) return null;
    let wake: string | null = null;
    let record: KeptHandoffRecord | null = null;
    this.db.transaction(() => {
      const fresh = this.getById(source.qitemId) ?? source;
      const toSession = fresh.contentErasedAt ? keptDestination(input.toSession) : input.toSession;
      if (this.keptHandoffHistory(source).some((r) => sameKeptDestination(r.toSession, toSession) && r.hostId === held.hostId && r.successorId === held.successor && r.receiver === input.receiver)) return;
      const runStart = this.transitionLog.currentStateRunStart(source.qitemId, source.state) ?? 0;
      const late = this.redirectedAfter(source.qitemId, input.boundary, runStart);
      const recordNote = keptHandoffNote({ toSession, hostId: held.hostId, successor: held.successor, late, receiver: input.receiver });
      if (recordNote === null) return;
      const note = this.transitionLog.append({
        qitemId: source.qitemId, state: source.state, actorSession: REPLY_TO_CHOICE_ACTOR,
        transitionNote: recordNote,
      });
      record = { transitionId: note.transitionId, toSession, hostId: held.hostId, successorId: held.successor, late, receiver: input.receiver };
      // The seat that holds the row learns what the handoff left on the other host, by the notice a handoff already sends the holder
      // of a row it overrides, in words that don't say the work moved.
      if (source.destinationSession !== input.fromSession && this.keptHandoffRecords(source).some((r) => r.transitionId === note.transitionId)) {
        const noticeBody = keptHandoffNoticeBody(source.qitemId, source.state, record);
        try {
          // In a savepoint, as create stages its wake: a failure to stage the notice rolls back the notice only, never the delivery
          // record, since the successor already exists on the other host.
          wake = this.db.transaction(() => this.recordWakeIntent({
            outboxId: `${CLAIM_OVERRIDDEN_WAKE_PREFIX}${note.transitionId}`,
            auditPointer: source.qitemId,
            qitemId: source.qitemId,
            fromSession: input.fromSession,
            toSession: detectTable(this.db, "seat_address_releases") ? this.retainedSeatAddress(source.qitemId, fresh.destinationSession,
              this.db.prepare("SELECT destination_node_id AS nodeId FROM queue_seat_owners WHERE qitem_id=?").get(source.qitemId) as
                { nodeId: string | null } | undefined, "destination") : fresh.destinationSession,
            identityProvenance: sideEffectProvenance(input.identityProvenance),
            bareBody: noticeBody,
            tags: [WAKE_TRIGGER_OPENRIG_TAG],
          }))();
        } catch (err) {
          // As a handoff's own wake: a full held-message quota, or any other failure to stage the notice, doesn't undo what the handoff
          // already did. The failure is noted on the row.
          this.recordNudgeAttempt(source.qitemId, `${WAKE_NOT_RETAINED}${err instanceof Error ? err.message : String(err)}`);
        }
      }
    })();
    if (wake) this.deliverWakeIntentAfterCommit(wake);
    return record;
  }

  /**
   * #4345: a successor a handoff delivered after another handoff had already closed the source (a forward that began before the source
   * was set to its kept state, or one an older receiver answered twice). When the kept run the close came from was begun after this
   * forward did, or already holds a record, the successor is written as a record too, with the source's own state (a note, as every
   * record is; the close stays as it is), so every delivered id is in the history. Returns the story as it stands (`records`: every
   * delivery in it), `recorded` saying whether this call wrote the record, or null when there is no such story (an ordinary refused close,
   * as on main, writes nothing).
   */
  recordDeliveryAfterClose(input: { qitemId: string; toSession: string; hostId: string; successorId: string; receiver: string; boundary: number }):
    { recorded: boolean; state: string; records: KeptHandoffRecord[] } | null {
    const source = this.getById(input.qitemId);
    const story = this.keptStory(input.qitemId);
    if (!source || !story || !(story.startId > input.boundary || story.all.length > 0)) return null;
    const held = keptSuccessorFields(input.successorId, input.hostId);
    const toSession = source.contentErasedAt ? keptDestination(input.toSession) : input.toSession;
    const note = keptHandoffNote({ toSession, hostId: held.hostId, successor: held.successor, late: this.redirectedAfter(input.qitemId, input.boundary, story.startId), receiver: input.receiver });
    const heldAlready = story.all.some((r) => sameKeptDestination(r.toSession, toSession) && r.hostId === held.hostId && r.successorId === held.successor && r.receiver === input.receiver);
    if (note === null || heldAlready) return { recorded: heldAlready, state: story.state, records: story.all };
    this.transitionLog.append({ qitemId: input.qitemId, state: source.state, actorSession: REPLY_TO_CHOICE_ACTOR, transitionNote: note });
    return { recorded: true, state: story.state, records: this.keptStory(input.qitemId)?.all ?? story.all };
  }

  /** #4345: the source's newest transition, taken by a cross-host handoff before it sends. Held by the request only. */
  newestTransitionId(qitemId: string): number {
    return this.transitionLog.lastTransitionId(qitemId) ?? 0;
  }

  /**
   * #4345: the source, when it was set to canceled, failed or denied while a cross-host handoff's forward was out, or null: its
   * current state is one of those and a transition after `boundary` set it. A reopen, a claim or any other change is not this: the
   * close overwrites it as before.
   */
  sourceSetToKeptStateAfter(qitemId: string, boundary: number): QueueItem | null {
    const now = this.getById(qitemId);
    if (!now || !isHandoffKeptState(now.state)) return null;
    const setBy = this.transitionLog.currentStateRunStart(qitemId, now.state);
    return setBy !== null && setBy > boundary ? now : null;
  }

  /**
   * OPR.0.4.6.MH3 FR-4 (C2, arch Q-c): the LOCAL half of a cross-host
   * handoff — close the source row AFTER the successor-create was forwarded
   * to (and accepted by) the target host. The two sides live in two DBs, so
   * this is deliberately NOT the atomic close+create of {@link handoff}: the
   * boundary is bridged by message-passing (successor-create FIRST on the
   * origin host, this source-close SECOND — never the reverse, so a crash
   * between the two leaves a live duplicate the idempotent re-drive
   * converges, never a dropped potato).
   *
   * Re-drive semantics (FR-4/FR-5, the interrupted-close case):
   *   - source already terminal WITH a MATCHING closureTarget → idempotent
   *     absorb: return the stored row unchanged (`absorbed: true`) — no
   *     second close, no second event.
   *   - source already terminal with a MISMATCHED closureTarget → structured
   *     `cross_host_close_conflict` (someone else closed it meanwhile —
   *     surface, never overwrite).
   *   - otherwise → close exactly like the local handoff's close leg:
   *     `closure_reason=handed_off_to`; `closure_target` carries the
   *     host-qualified successor key `<qitem-id>@<host>` (custody metadata,
   *     never a local lookup key); `handed_off_to`
   *     stays the two-part `member@rig` (BR-1 — session-string carriers
   *     never gain `@host`).
   */
  closeCrossHostHandoffSource(input: {
    qitemId: string;
    fromSession: string;
    /** Two-part `member@rig` destination — the session-string carrier (BR-1). */
    toSession: string;
    /** Host-qualified successor `<qitem-id>@<host>` closure target. */
    closureTarget: string;
    /** `handed-off` for /handoff; `done` for /handoff-and-complete. */
    terminalState: "handed-off" | "done";
    transitionNote?: string;
    resolution?: string;
    /** The sender's recorded provenance, as the local handoff records it. Null only for an in-process caller. */
    identityProvenance?: string | null;
    writerRuntime?: string;
    /** The source's claim as the caller read it before forwarding. A claim made since then is overridden by this close,
     *  which still closes, because the successor already exists, and records the override and wakes the claimer (#2631). */
    claimedAtBeforeForward?: string | null;
    /** The successor the forward created, for that wake: its plain id, never the host-qualified key (BR-1). */
    successorQitemId?: string;
    /** #3269: a note recorded on the source with the close, before it, in the same transaction (the custody confirmation
     *  for a successor the target kept under its own id). */
    preCloseNote?: string;
  }): { item: QueueItem; absorbed: boolean } {
    const source = this.getById(input.qitemId);
    if (!source) {
      throw new QueueRepositoryError(
        "qitem_not_found",
        `qitem ${input.qitemId} not found`
      );
    }
    if (isTerminalState(source.state)) {
      if (source.closureTarget === input.closureTarget) {
        if (input.preCloseNote) {
          this.transitionLog.append({ qitemId: input.qitemId, state: source.state, actorSession: input.fromSession, transitionNote: input.preCloseNote });
          return { item: this.getByIdOrThrow(input.qitemId), absorbed: true };
        }
        return { item: source, absorbed: true };
      }
      throw new QueueRepositoryError(
        "cross_host_close_conflict",
        `qitem ${input.qitemId} is already closed toward ${source.closureTarget ?? "<no closure_target>"} — this re-drive names ${input.closureTarget}; surfacing the conflict, never overwriting`,
        {
          qitemId: input.qitemId,
          existingClosureTarget: source.closureTarget,
          attemptedClosureTarget: input.closureTarget,
        },
      );
    }

    const ts = new Date().toISOString();
    const events: Array<import("./types.js").RigEvent> = [];
    const overriddenClaim = input.claimedAtBeforeForward !== undefined && source.claimedAt != null
      && source.claimedAt !== input.claimedAtBeforeForward ? source.claimedAt : null;
    let overrideWake: string | null = null;

    const txn = this.db.transaction(() => {
      if (input.preCloseNote) {
        this.transitionLog.append({ qitemId: input.qitemId, state: source.state, actorSession: input.fromSession, transitionNote: input.preCloseNote });
      }
      this.db
        .prepare(
          `UPDATE queue_items
             SET state = ?,
                 ts_updated = ?,
                 handed_off_to = ?,
                 closure_reason = 'handed_off_to',
                 closure_target = ?,
                 resolution = ?
           WHERE qitem_id = ?`
        )
        .run(input.terminalState, ts, input.toSession, input.closureTarget, this.handoffClosingResolution(source, input.resolution), input.qitemId);

      const note = input.transitionNote ?? `cross-host handoff to ${input.toSession}`;
      const closeTransition = this.transitionLog.append({
        qitemId: input.qitemId,
        state: input.terminalState,
        actorSession: input.fromSession,
        // BR-1: the minted note carries the TWO-PART toSession only — the
        // host-qualified successor key is allowed in closure_target and nowhere
        // else, and transition_note is a durable carrier.
        transitionNote: overriddenClaim
          ? `${note} (this overrode ${source.destinationSession}'s claim made at ${overriddenClaim}, while the handoff was forwarded)`
          : note,
        closureReason: "handed_off_to",
        closureTarget: input.closureTarget,
        identityProvenance: input.identityProvenance ?? null,
        writerRuntime: input.writerRuntime,
      });
      if (overriddenClaim && source.destinationSession !== input.fromSession) {
        const successor = input.successorQitemId ? ` as ${input.successorQitemId}` : "";
        try {
          overrideWake = this.db.transaction(() => this.recordWakeIntent({
            outboxId: `${CLAIM_OVERRIDDEN_WAKE_PREFIX}${closeTransition.transitionId}`,
            auditPointer: input.qitemId,
            qitemId: input.qitemId,
            fromSession: input.fromSession,
            toSession: detectTable(this.db, "seat_address_releases") ? this.retainedSeatAddress(source.qitemId, source.destinationSession,
              this.db.prepare("SELECT destination_node_id AS nodeId FROM queue_seat_owners WHERE qitem_id=?").get(source.qitemId) as
                { nodeId: string | null } | undefined, "destination") : source.destinationSession,
            identityProvenance: sideEffectProvenance(input.identityProvenance),
            bareBody: `${input.qitemId} was handed off to ${input.toSession}${successor} while you claimed it, so your claim is superseded and that seat has the work. Stop work on ${input.qitemId}; to carry on with it, coordinate with ${input.toSession}.`,
            tags: [WAKE_TRIGGER_OPENRIG_TAG],
          }))();
        } catch (err) {
          // The remote successor already exists: no failure to place this notice can undo its local close.
          this.recordNudgeAttempt(input.qitemId, `${WAKE_NOT_RETAINED}${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // OPR.0.5.8.1 S1b — third member of the handoff family, same bypass.
      this.retireParkGeneratedTimer(input.qitemId, `park_ended:${input.terminalState}`);

      const handoffEvent = this.eventBus.persistWithinTransaction({
        type: "queue.handed_off",
        qitemId: input.qitemId,
        fromSession: input.fromSession,
        // The event body is a session-string carrier — two-part only (BR-1).
        toSession: input.toSession,
        closureReason: "handed_off_to",
        summary: source.summary ?? null,
      });
      events.push(handoffEvent);

      // OPR.0.5.6.26 (R2 B-1) — the cross-host terminal close is the third
      // handoff-family caller of the one propagation site: attached rows actuate
      // with the update path's exact effect set, at this close's actual terminal
      // state. Absorbed redrives return above this transaction and never re-run it.
      for (const dependentEvent of this.propagateBlockerCompletion({
        qitemId: input.qitemId,
        terminalState: input.terminalState,
        actorSession: input.fromSession,
        identityProvenance: sideEffectProvenance(input.identityProvenance),
        ts,
      })) {
        events.push(dependentEvent);
      }
    });

    txn();
    for (const e of events) {
      this.eventBus.notifySubscribers(e as PersistedEvent);
    }
    if (overrideWake) this.deliverWakeIntentAfterCommit(overrideWake);

    return { item: this.getByIdOrThrow(input.qitemId), absorbed: false };
  }

  /**
   * `whoami` — return the seat's queue position from the daemon's perspective.
   * Counts active qitems (pending + in-progress + blocked) destined for the
   * caller, lists the most recent active qitems, and reports counts for the
   * caller's outgoing source role too. Read-only; no mutations.
   *
   * Per PL-004 Phase A § Routes: GET /api/queue/whoami.
   */
  whoami(session: string, opts?: { recentLimit?: number }): {
    session: string;
    asDestination: { pending: number; inProgress: number; blocked: number; recent: QueueItem[] };
    asSource: { total: number };
  } {
    const addresses = this.resolveSessionAddresses(session);
    const slots = addresses.map(() => "?").join(",");
    const limit = Math.max(1, Math.min(opts?.recentLimit ?? 25, 200));
    const countByState = (state: string): number => {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM queue_items WHERE destination_session IN (${slots}) AND state = ?`
        )
        .get(...addresses, state) as { n: number };
      return row.n;
    };
    const recent = this.db
      .prepare(
        `SELECT * FROM queue_items
          WHERE destination_session IN (${slots})
            AND state IN ('pending','in-progress','blocked')
          ORDER BY ts_updated DESC
          LIMIT ?`
      )
      .all(...addresses, limit) as QueueItemRow[];
    const sourceTotalRow = this.db
      .prepare(`SELECT COUNT(*) AS n FROM queue_items WHERE source_session IN (${slots})`)
      .get(...addresses) as { n: number };
    return {
      session,
      asDestination: {
        pending: countByState("pending"),
        inProgress: countByState("in-progress"),
        blocked: countByState("blocked"),
        recent: recent.map((r) => this.rowToItem(r)),
      },
      asSource: { total: sourceTotalRow.n },
    };
  }

  /**
   * Every in-progress row destined for `session`, UNBOUNDED and single-state.
   *
   * `whoami`'s `recent` is a display projection: it is capped (default 25, max 200) and
   * mixes pending/in-progress/blocked. Anything that must reason about how many batons a
   * seat truly holds — in particular a refusal that fires on ambiguity — cannot read it,
   * because a second in-progress row sitting past the cap is invisible and the refusal
   * silently degrades into a confident answer. This is that authoritative input.
   */
  listInProgressForDestination(session: string): QueueItem[] {
    const addresses = this.resolveSessionAddresses(session);
    const slots = addresses.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT * FROM queue_items WHERE destination_session IN (${slots}) AND state = 'in-progress'`
      )
      .all(...addresses) as QueueItemRow[];
    return rows.map((r) => this.rowToItem(r));
  }

  /**
   * Mark a qitem `in-progress` (claim). Computes closure_required_at from tier.
   */
  claim(input: QueueClaimInput): QueueItem {
    this.assertNotFenced(input.qitemId);
    const qitem = this.getById(input.qitemId);
    if (!qitem) {
      throw new QueueRepositoryError(
        "qitem_not_found",
        `qitem ${input.qitemId} not found`
      );
    }
    // The shared claim rule with the daemon's policy: only the destination claims, from pending or a park. The write
    // below follows this read with nothing in between, so it needs no state guard of its own.
    const admission = decideClaim(workItemOf(qitem), input.destinationSession, { ...CORE_CLAIM_POLICY,
      isDestination: (item, claimant) => this.resolveSessionAddresses(claimant).includes(item.destination) });
    if (admission.kind === "refused" && admission.reason === "not-destination") {
      throw new QueueRepositoryError(
        "claim_destination_mismatch",
        `qitem ${input.qitemId} destination is ${qitem.destinationSession}, not ${input.destinationSession}`
      );
    }
    if (admission.kind !== "claim") {
      // A conversation's question the person already answered in Studio: say so, so it isn't asked again.
      const answered = this.alreadyAnsweredText(qitem);
      throw new QueueRepositoryError(
        "qitem_not_claimable",
        `qitem ${input.qitemId} is in state ${qitem.state}; only pending/blocked are claimable${answered ? `. ${answered} Don't ask the person again.` : ""}`
      );
    }

    const ts = new Date().toISOString();
    const closureRequiredAt = computeClosureRequiredAt(ts, qitem.tier);

    // GHOST-STAGE (e/Class-B): stamp the CLAIMANT's occupant generation. THIS is the ghost
    // discriminator — under a handover the successor reuses the seat name, so a name-scoped release
    // would neutralize the successor's own claims; the retiring generation's claims are released by gen.
    const claimedByGeneration = this.hasClaimedGenColumn
      ? (this.resolveOccupantGeneration?.(input.destinationSession) ?? null)
      : null;

    const txn = this.db.transaction(() => {
      if (this.hasClaimedGenColumn) {
        this.db
          .prepare(
            `UPDATE queue_items
               SET state = 'in-progress', ts_updated = ?, claimed_at = ?, closure_required_at = ?,
                   claimed_by_generation_uuid = ?, blocked_on = NULL
             WHERE qitem_id = ?`
          )
          .run(ts, ts, closureRequiredAt, claimedByGeneration, input.qitemId);
      } else {
        this.db
          .prepare(
            `UPDATE queue_items
               SET state = 'in-progress', ts_updated = ?, claimed_at = ?, closure_required_at = ?, blocked_on = NULL
             WHERE qitem_id = ?`
          )
          .run(ts, ts, closureRequiredAt, input.qitemId);
      }

      this.transitionLog.append({
        qitemId: input.qitemId,
        state: "in-progress",
        actorSession: input.destinationSession,
        transitionNote: "claimed",
        // Preserve the former gate as an audit pointer without marking a closure
        // or changing the note execution-view uses to exclude claim activity.
        closureTarget: qitem.state === "blocked" ? qitem.blockedOn ?? undefined : undefined,
        identityProvenance: input.identityProvenance ?? null, // P21 §4 era-stamp
        identityPrincipal: input.identityPrincipal ?? null,
        writerRuntime: input.writerRuntime,
      });

      this.recordRelayPickup(qitem, input.destinationSession);

      // OPR.0.5.8.1 S1b — CLAIM-RESUME. A blocked row is claimable ("only
      // pending/blocked are claimable"), so claiming is a real exit from a park
      // and it writes state directly rather than through update(). This is the
      // very transition the story contract named, and my first repair pinned it
      // through `update()` — a different spelling of the same outcome, which is
      // why it looked covered.
      this.retireParkGeneratedTimer(input.qitemId, "park_ended:claimed");

      return this.eventBus.persistWithinTransaction({
        type: "queue.claimed",
        qitemId: input.qitemId,
        destinationSession: input.destinationSession,
        claimedAt: ts,
        closureRequiredAt,
        summary: qitem.summary ?? null,
      });
    });

    const persistedEvent = txn();
    this.eventBus.notifySubscribers(persistedEvent);
    return this.getByIdOrThrow(input.qitemId);
  }

  unclaim(qitemId: string, destinationSession: string, reason: string, identityProvenance?: string | null, identityPrincipal?: string | null, writerRuntime?: string): QueueItem {
    this.assertNotFenced(qitemId);
    const qitem = this.getById(qitemId);
    if (!qitem) {
      throw new QueueRepositoryError("qitem_not_found", `qitem ${qitemId} not found`);
    }
    if (qitem.state !== "in-progress") {
      throw new QueueRepositoryError(
        "qitem_not_in_progress",
        `qitem ${qitemId} is in state ${qitem.state}; only in-progress can be unclaimed`
      );
    }
    const ts = new Date().toISOString();

    const txn = this.db.transaction(() => {
      // (e/Class-B): returning to pending releases the claim, so clear the claimant-generation stamp
      // (the item is now unclaimed; a fresh claimant will re-stamp its own generation).
      const clearGen = this.hasClaimedGenColumn ? ", claimed_by_generation_uuid = NULL" : "";
      this.db
        .prepare(
          `UPDATE queue_items
             SET state = 'pending',
                 ts_updated = ?,
                 claimed_at = NULL,
                 closure_required_at = NULL${clearGen}
           WHERE qitem_id = ?`
        )
        .run(ts, qitemId);

      this.transitionLog.append({
        qitemId,
        state: "pending",
        actorSession: destinationSession,
        transitionNote: `unclaimed: ${reason}`,
        identityProvenance: identityProvenance ?? null, // P21 §4 era-stamp
        identityPrincipal: identityPrincipal ?? null,
        writerRuntime,
      });

      return this.eventBus.persistWithinTransaction({
        type: "queue.unclaimed",
        qitemId,
        destinationSession,
        reason,
        summary: qitem.summary ?? null,
      });
    });

    const persistedEvent = txn();
    this.eventBus.notifySubscribers(persistedEvent);
    return this.getByIdOrThrow(qitemId);
  }

  /**
   * General state mutator. Routes through hot-potato strict-rejection on
   * `done` transitions. All transitions append to the log.
   *
   * Phase B R2: emits queue.updated event atomically with the UPDATE +
   * transition log append, so the view-event-bridge can wake SSE consumers
   * on /api/views/:name/sse for normal state transitions (pending → blocked,
   * in-progress → done, closure, escalation). Phase A write semantics are
   * UNCHANGED — only an additional event emission inside the existing
   * transaction. This is an explicit narrow event-only extension to a
   * Phase A write surface so update-path mutations are visible to the
   * view bridge.
   */
  update(input: QueueUpdateInput): QueueItem {
    // The writer is reserved before the first read (#4665's class): the lifecycle heartbeat writes on its own connection,
    // and one that commits between this read and the first write would fail the update with "database is locked".
    const { result, staged, followUpEvents } = this.db.transaction(() => {
      const result = this.updateInTransactionalContext(input);
      const late = input.state === "done" || input.reopen ? this.lateAnswerRecord("question_id", input.qitemId) : undefined;
      if (late) {
        const item = this.getByIdOrThrow(input.qitemId);
        try {
          return { result, ...this.reconcileLateAnswer(item, late, true) };
        } catch (error) {
          // Retention of the manual follow-up must not undo a verified lead answer when gateway staging fails.
          // Keep delivery manual-required and the tombstone intact. A stop still reports its missing follow-up.
          if (!(error instanceof QueueRepositoryError) || error.code !== "qitem_erased"
            || erasedIdKind(this.db, `${late.delivery_id}-follow-up`) === undefined
            || this.authorizedLateAnswer(item, late) === null) throw error;
          return { result, staged: undefined, followUpEvents: [] };
        }
      }
      const delivery = this.lateAnswerForDelivery(input.qitemId);
      const followUpEvents = delivery?.queued
        ? this.reconcileLateAnswerFollowUp(this.getByIdOrThrow(delivery.question_id), delivery, true) : [];
      return { result, staged: undefined, followUpEvents };
    }).immediate();
    for (const event of result.persistedEvents) this.eventBus.notifySubscribers(event);
    this.notifyCommitted(followUpEvents);
    this.notifyLateAnswer(staged);
    return this.getByIdOrThrow(input.qitemId);
  }

  /**
   * PL-004 Phase D extension point (orch-ratified per slice IMPL Driver
   * Handoff Contract / Guard R1 repair). Same closure validation +
   * UPDATE + transition log + queue.updated event as update(), but
   * runs inside the caller's outer db.transaction so it composes with
   * workflow-projector's transactional-scribe contract.
   *
   * Caller MUST:
   *   1. Invoke from inside a `db.transaction(() => {...})` block.
   *   2. After the outer txn commits, call:
   *        eventBus.notifySubscribers(persistedEvent)
   *   3. NOT call this from outside a transaction (will produce a
   *      half-state if the caller errors before committing).
   *
   * Closure validation runs at call time (before the UPDATE) so a
   * Phase A invariant violation (e.g., state=done without closure_reason)
   * throws before the workflow projector's outer transaction can commit
   * any partial state. The Phase A hot-potato strict-rejection rule
   * therefore applies to workflow projection unchanged.
   */
  updateWithinTransaction(input: QueueUpdateInput): {
    qitemId: string;
    persistedEvent: PersistedEvent;
    persistedEvents: PersistedEvent[];
  } {
    const result = this.updateInTransactionalContext(input);
    return { qitemId: input.qitemId, ...result };
  }

  /**
   * Add tags to a row in any state, and change nothing else: its existing tags stay, its state, claim and closure are
   * untouched, and a closed row isn't reopened. A tag the row already has adds nothing. The tags added are recorded as a
   * transition naming the actor, like a note; when every tag is already there, nothing is written.
   * With `remove`, the same write corrects where the row is filed: the named project:, mission: or slice: tags go and the
   * added ones come, together, on this same row (no other tag can be removed: system and routing tags stay add-only). A
   * removed tag the row doesn't have means the caller read an older filing: unless the whole change is already in place
   * (a retry), nothing is written and `tags_changed` says what the row has now, so a correction never overwrites a newer one.
   */
  /** The transition that last changed this row's filing (a project:, mission: or slice: tag added or removed through tag), or null
   *  when none has since it was created. The tag write records it on the row in the same transaction (migration 241), so it moves
   *  with every filing change, one back to the same tags included, and never with a note's text, a state change or another tag: the
   *  version a correction from an earlier view is checked against. A store without the column reads null. */
  filingTransitionId(qitemId: string): number | null {
    if (!this.hasFilingTransitionColumn) return null;
    const row = this.db.prepare("SELECT filing_transition_id FROM queue_items WHERE qitem_id = ?").get(qitemId) as { filing_transition_id: number | null } | undefined;
    return typeof row?.filing_transition_id === "number" ? row.filing_transition_id : null;
  }

  addTags(input: QueueTagAddInput): { item: QueueItem; added: string[]; removed: string[]; changed: boolean } {
    const result = this.db.transaction(() => this.addTagsWithinTransaction(input))();
    for (const event of result.persistedEvents) this.eventBus.notifySubscribers(event);
    return { item: this.getByIdOrThrow(input.qitemId), added: result.added, removed: result.removed, changed: result.added.length + result.removed.length > 0 };
  }

  /** addTags inside the caller's own `db.transaction`, as updateWithinTransaction is: the caller notifies the returned
   *  events (notifyCommitted) after its transaction commits. */
  addTagsWithinTransaction(input: QueueTagAddInput): { added: string[]; removed: string[]; persistedEvents: PersistedEvent[] } {
    this.assertNotFenced(input.qitemId);
    const qitem = this.getById(input.qitemId);
    if (!qitem) throw new QueueRepositoryError("qitem_not_found", `qitem ${input.qitemId} not found`);
    const existing = qitem.tags ?? [];
    const toRemove = [...new Set(input.remove ?? [])];
    const notFiling = toRemove.filter((tag) => !FILING_TAG.test(tag));
    if (notFiling.length > 0) {
      throw new QueueRepositoryError("tag_not_removable",
        `Only a filing tag (project:, mission:, slice:) can be removed; ${notFiling.join(", ")} can't. Nothing was written.`, { tags: notFiling });
    }
    const both = toRemove.filter((tag) => input.tags.includes(tag));
    if (both.length > 0) {
      throw new QueueRepositoryError("tag_add_and_remove", `${both.join(", ")} is named to add and to remove; nothing was written.`, { tags: both });
    }
    const missing = toRemove.filter((tag) => !existing.includes(tag));
    const added = [...new Set(input.tags)].filter((tag) => !existing.includes(tag));
    if (missing.length > 0) {
      // Every removed tag already gone and every added one there: this correction is in place already (a retry of it).
      if (missing.length === toRemove.length && added.length === 0) return { added: [], removed: [], persistedEvents: [] };
      throw new QueueRepositoryError("tags_changed",
        `${input.qitemId} doesn't have ${missing.join(", ")} now, so its filing changed since you read it; nothing was written. Its tags now: ${JSON.stringify(existing)}.`,
        { tags: existing, missing, filingTransitionId: this.filingTransitionId(input.qitemId) });
    }
    const removed = toRemove;
    if (added.length === 0 && removed.length === 0) return { added, removed, persistedEvents: [] };
    // From an earlier view: a correction (it removes a filing tag) after any filing change since that view, one back to the same
    // tags included, is stale. An addition removes nothing, so it isn't checked; it still moves the version.
    const filingChange = removed.length > 0 || added.some((tag) => FILING_TAG.test(tag));
    if (input.expectFilingTransitionId !== undefined && removed.length > 0) {
      const now = this.filingTransitionId(input.qitemId);
      if (now !== input.expectFilingTransitionId) {
        throw new QueueRepositoryError("tags_changed",
          `${input.qitemId}'s filing changed since the view you read (filingTransitionId ${input.expectFilingTransitionId ?? "none"}, now ${now ?? "none"}); nothing was written. Its tags now: ${JSON.stringify(existing)}.`,
          { tags: existing, filingTransitionId: now });
      }
    }
    const after = [...existing.filter((tag) => !removed.includes(tag)), ...added];
    this.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(after), input.qitemId);
    const transition = this.transitionLog.append({
      qitemId: input.qitemId,
      state: qitem.state,
      actorSession: input.actorSession,
      // The values as a JSON array, so a tag holding a comma reads apart from two tags.
      transitionNote: removed.length === 0 ? `tags added: ${JSON.stringify(added)}`
        : `tags changed: removed ${JSON.stringify(removed)}; added ${JSON.stringify(added)}`,
      // Like a note append, this keeps a claim's retained park gate for a later state write to end.
      closureTarget: qitem.state === "in-progress" ? this.retainedClaimBlocker(input.qitemId) : undefined,
      identityProvenance: input.identityProvenance ?? null,
      identityPrincipal: input.identityPrincipal ?? null,
      writerRuntime: input.writerRuntime,
    });
    // The filing version moves with this write itself, in its transaction (filingTransitionId).
    if (filingChange && this.hasFilingTransitionColumn) {
      this.db.prepare("UPDATE queue_items SET filing_transition_id = ? WHERE qitem_id = ?").run(transition.transitionId, input.qitemId);
    }
    const persistedEvent = this.eventBus.persistWithinTransaction({
      type: "queue.updated",
      qitemId: input.qitemId,
      fromState: qitem.state,
      toState: qitem.state,
      closureReason: null,
      closureTarget: null,
      actorSession: input.actorSession,
      summary: qitem.summary ?? null,
      // Filed (Live): when the change places it in a project, mission or slice, where it is after it and where it was before
      // (filedFrom: all three null when it was unfiled), so a board moves it. Who and when are the event's actorSession and time.
      ...([...added, ...removed].some((t) => FILING_TAG.test(t)) ? { ...workOfTags(JSON.stringify(after)), ...missionsOfTags(JSON.stringify(after)), filedFrom: workOfTags(JSON.stringify(existing)) } : {}),
      // A correction names what it took away and added, so a reader replaying the log rebuilds the tags (adds alone never remove).
      ...(removed.length > 0 ? { tagsRemoved: removed, tagsAdded: added } : {}),
      // A gate added after creation: the row's gate roles after the add, so a log reader dates the review or QA from here.
      ...(added.some((t) => isGateTag(t)) ? gatesOfTags(JSON.stringify(after)) : {}),
    });
    return { added, removed, persistedEvents: [persistedEvent] };
  }

  /**
   * #1933 follow-up (OPR.0.7.29.1): deliberately clear a held row's own park-generated timer while the row stays held.
   * The row keeps its state, owner, blocker, continuation and history; one attributed same-state transition is added,
   * and only this row's current timer association ends, an episode that already fired or stopped included. The arm and
   * fire records stay as evidence. A live generated job only this row holds stops in the same transaction; one that a
   * `--wake-watchdog` attachment also holds keeps running for that row, and this row detaches. Every reader of the row's
   * current wake honours the clear (current-park-arm.ts), so an `external:` hold then reads event-only; other blockers
   * keep their meaning. Nothing is claimed, resolved, resumed or sent, and a wake already under way isn't recalled.
   * An expectation that no longer holds writes nothing, and a stop that fails writes nothing and isn't reported as cleared.
   */
  clearParkTimer(input: QueueClearParkTimerInput): QueueClearParkTimerResult {
    this.assertNotFenced(input.qitemId);
    type Outcome = Omit<Extract<QueueClearParkTimerResult, { cleared: true }>, "item"> | Omit<Extract<QueueClearParkTimerResult, { cleared: false }>, "item">;
    const txn = this.db.transaction((): { outcome: Outcome; persistedEvents: PersistedEvent[] } => {
      const qitem = this.getById(input.qitemId);
      if (!qitem) throw new QueueRepositoryError("qitem_not_found", `qitem ${input.qitemId} not found`);
      if (qitem.state !== "blocked") {
        throw new QueueRepositoryError("qitem_not_blocked",
          `qitem ${input.qitemId} is ${qitem.state}, not held: only a held row has a park timer to clear; nothing was written`,
          { currentState: qitem.state });
      }
      const changed = (field: string, expected: unknown, current: unknown): never => {
        throw new QueueRepositoryError("qitem_state_changed",
          `qitem ${input.qitemId}'s ${field} is ${JSON.stringify(current)}, not the expected ${JSON.stringify(expected)}; nothing was written`,
          { field, expected, current });
      };
      if (input.expectBlockedOn != null && (qitem.blockedOn ?? null) !== input.expectBlockedOn) changed("blocker", input.expectBlockedOn, qitem.blockedOn ?? null);
      if (input.expectDestination != null && qitem.destinationSession !== input.expectDestination) changed("owner", input.expectDestination, qitem.destinationSession);
      const status = this.wakeRepo.getStatus(input.qitemId);
      if (input.expectWakeRef !== undefined && (status?.ref ?? null) !== input.expectWakeRef) changed("current wake", input.expectWakeRef, status?.ref ?? null);
      if (input.expectArmTransitionId !== undefined && (status?.armedTransitionId ?? null) !== input.expectArmTransitionId) {
        changed("current arm", input.expectArmTransitionId, status?.armedTransitionId ?? null);
      }
      if (!status) {
        const latest = this.wakeRepo.latestArm(input.qitemId);
        const already = latest?.kind === "timer" && this.wakeRepo.retiredSince(input.qitemId, latest.transitionId);
        return { outcome: { cleared: false, reason: already ? "already_cleared" : "no_timer", wake: null }, persistedEvents: [] };
      }
      // A timer arm is always this row's own --wake-after job; another row's job reaches it as a watchdog attachment,
      // and a live qitem blocker is a dependency, not a timer. Those stay exactly as they are.
      if (status.kind !== "timer") {
        return { outcome: { cleared: false, reason: "not_generated_timer", wake: { kind: status.kind, ref: status.ref } }, persistedEvents: [] };
      }
      const armed = this.wakeRepo.latestArm(input.qitemId);
      if (!armed || armed.ref !== status.ref) changed("current wake", status.ref, armed?.ref ?? null);
      // The same rule every park end uses (retireParkGeneratedTimer): a live timer no other row is attached to stops;
      // a shared one only loses this row; an ended one is left as it is.
      let jobEffect: "stopped" | "detached" | "already_ended";
      try { jobEffect = this.retireParkGeneratedTimer(input.qitemId, "park_timer_cleared") ?? "already_ended"; }
      catch (error) {
        throw new QueueRepositoryError("timer_retirement_failed",
          `qitem ${input.qitemId}'s timer ${status.ref} couldn't be stopped (${(error as Error).message}); nothing was written, and the timer still reads as before`,
          { wakeRef: status.ref });
      }
      const effect = { stopped: "its job stopped", detached: "its job keeps running for the other rows attached to it",
        already_ended: "its job had already ended" }[jobEffect];
      const transition = this.transitionLog.append({
        qitemId: input.qitemId,
        state: "blocked",
        actorSession: input.actorSession,
        transitionNote: `park timer cleared: ${status.ref} (${effect}); still held on ${qitem.blockedOn ?? "its blocker"}, nothing resumed`,
        identityProvenance: input.identityProvenance ?? null,
        identityPrincipal: input.identityPrincipal ?? null,
        writerRuntime: input.writerRuntime,
      });
      this.wakeRepo.recordRetirement({ transitionId: transition.transitionId, qitemId: input.qitemId,
        armedTransitionId: armed!.transitionId, wakeRef: status.ref, jobEffect });
      const persistedEvent = this.eventBus.persistWithinTransaction({
        type: "queue.updated",
        qitemId: input.qitemId,
        fromState: "blocked",
        toState: "blocked",
        closureReason: null,
        closureTarget: null,
        actorSession: input.actorSession,
        summary: qitem.summary ?? null,
      });
      return { outcome: { cleared: true, wake: { kind: "timer", ref: status.ref }, jobEffect, transitionId: transition.transitionId },
        persistedEvents: [persistedEvent] };
    });
    const result = txn();
    for (const event of result.persistedEvents) this.eventBus.notifySubscribers(event);
    return { ...result.outcome, item: this.getByIdOrThrow(input.qitemId) } as QueueClearParkTimerResult;
  }

  /** Notify subscribers of events persisted inside a caller's own transaction (updateWithinTransaction), after it commits. */
  notifyCommitted(events: readonly PersistedEvent[]): void {
    for (const event of events) this.eventBus.notifySubscribers(event);
  }

  /**
   * Several state-preserving notes on one live row, each written as `update` writes a note-only append: the row's own
   * state, the same claim or park pointer, and one queue.updated event per note, announced after the commit. The row is
   * read once for all of them, in one transaction, instead of once per note: on a row with a long history each read is
   * a scan of it, so a note per read grew with the square of the history. All or none: a row that is no longer live
   * when the transaction starts gets none (returns 0). A late-answer delivery row keeps its per-note update path.
   */
  appendNotesIfLive(qitemId: string, actorSession: string, notes: readonly string[]): number {
    const written = notes.filter(note => note.trim().length > 0);
    if (written.length === 0) return 0;
    if (this.lateAnswerForDelivery(qitemId)) {
      const row = this.getById(qitemId, { waiting: false });
      if (!row || !isBlockerLive(row.state)) return 0;
      for (const transitionNote of written) this.update({ qitemId, actorSession, transitionNote });
      return written.length;
    }
    // Written and announced through the notify envelope: after the commit, subscribers get the committed rows in seq
    // order, and an event a subscriber stores while handling one note is delivered after the batch's notes, as it is
    // after each note of the per-note path. BEGIN IMMEDIATE keeps the liveness read under the write reservation.
    return this.eventBus.withNotifyEnvelope((register) => {
      const qitem = this.getById(qitemId, { waiting: false });
      if (!qitem || !isBlockerLive(qitem.state)) return 0;
      // Notes don't change the row's state or its latest pointer, so the pointer read once holds for every note.
      const closureTarget = qitem.state === "in-progress" ? this.retainedClaimBlocker(qitemId)
        : qitem.state === "blocked" ? qitem.blockedOn ?? undefined : undefined;
      for (const transitionNote of written) {
        this.transitionLog.append({ qitemId, state: qitem.state, actorSession, transitionNote, closureTarget,
          identityProvenance: null, identityPrincipal: null, writerRuntime: undefined });
        register(this.eventBus.persistWithinTransaction({
          type: "queue.updated", qitemId, fromState: qitem.state, toState: qitem.state,
          closureReason: null, closureTarget: null, actorSession, summary: qitem.summary ?? null,
        }));
      }
      return written.length;
    }, { immediate: true });
  }

  /** Internal read-only audit pointer for non-state receipts. Never search past a state write. */
  /** The blocker an update of `qitem` leaves it waiting on: the one the update names, else the row's own. A claimed item
   *  has no current gate, but re-parking without --blocked-on retains the previous park's gate, as it did before claim
   *  cleared the row. Read-only: the route checks a park's blocker on another host with it before the write. */
  effectiveBlockedOn(qitem: QueueItem, input: { state?: QueueState; blockedOn?: string | null }): string | null {
    const previousClaimBlocker = input.state === "blocked" && qitem.state === "in-progress"
      && input.blockedOn == null && qitem.blockedOn == null
      ? this.retainedClaimBlocker(qitem.qitemId)
      : null;
    return input.blockedOn ?? qitem.blockedOn ?? previousClaimBlocker ?? null;
  }

  retainedClaimBlocker(qitemId: string): string | undefined {
    const latest = this.transitionLog.listForQitem(qitemId).at(-1);
    // Explicit state writes do not carry this non-closure audit pointer. Do not
    // search past one, even if an older claim still records a gate in history.
    return latest?.state === "in-progress" && latest.closureReason === null
      ? latest.closureTarget ?? undefined
      : undefined;
  }

  /**
   * Internal: closure validation + UPDATE + transition log + emit
   * queue.updated event. Caller is responsible for transaction wrapping
   * (the public update() wraps; the public updateWithinTransaction()
   * composes inside the caller's outer transaction).
   */
  private updateInTransactionalContext(input: QueueUpdateInput, relayWrite?: "record" | "complete"): {
    persistedEvent: PersistedEvent;
    persistedEvents: PersistedEvent[];
  } {
    const completingRelay = relayWrite === "complete";
    const historyNote = input.state === undefined && typeof input.transitionNote === "string" && !!input.transitionNote.trim() &&
      input.summary === undefined && input.closureRequiredAt === undefined;
    if (!historyNote && !["done", "failed", "denied", "canceled"].some(state => state === input.state)) this.assertNotFenced(input.qitemId);
    if (input.closureReason === "relayed-answer" && !completingRelay) {
      throw new QueueRepositoryError("invalid_closure_reason", "Use the relay-answer operation to record a relayed answer.");
    }
    const qitem = this.getById(input.qitemId);
    if (!qitem) {
      throw new QueueRepositoryError(
        "qitem_not_found",
        `qitem ${input.qitemId} not found`
      );
    }
    if (input.expectState != null) {
      if (!isQueueState(input.expectState)) {
        throw new QueueRepositoryError(
          "invalid_state",
          `expectState=${String(input.expectState)} not valid; valid: ${QUEUE_STATES.join(", ")}; nothing was written`,
        );
      }
      // The condition is read in the same transaction as the write below, so no other write
      // (a claim, a close) can land between this check and this update's own write.
      if (qitem.state !== input.expectState) {
        throw new QueueRepositoryError(
          "qitem_state_changed",
          `qitem ${input.qitemId} is ${qitem.state}, not the expected ${input.expectState}; nothing was written`,
          { expectedState: input.expectState, currentState: qitem.state },
        );
      }
    }
    const hasReestimate = input.closureRequiredAt !== undefined;
    let closureRequiredAt: string | undefined;
    if (hasReestimate) {
      if (qitem.state !== "in-progress" || (input.state !== undefined && input.state !== "in-progress")) {
        throw new QueueRepositoryError("qitem_not_in_progress", "a revised closure deadline updates an in-progress item without changing its state; nothing was written");
      }
      const deadline = typeof input.closureRequiredAt === "string" ? Date.parse(input.closureRequiredAt) : NaN;
      if (!Number.isFinite(deadline)) {
        throw new QueueRepositoryError("note_append_fields_not_admitted", "--closure-required-at needs a valid timestamp; nothing was written");
      }
      closureRequiredAt = new Date(deadline).toISOString();
    }
    const hasNote = typeof input.transitionNote === "string" && input.transitionNote.trim().length > 0;
    const hasValidSummary = typeof input.summary === "string" && input.summary.trim().length > 0;
    const hasValidEvidenceRef = typeof input.evidenceRef === "string" && input.evidenceRef.trim().length > 0;
    const isGuardedTerminal = (["done", "canceled", "handed-off"] as const).includes(
      qitem.state as "done" | "canceled" | "handed-off",
    );
    const isStatePreservingAppend = input.state === undefined || (isGuardedTerminal && input.state === qitem.state)
      || (hasReestimate && input.state === qitem.state);

    if (isStatePreservingAppend) {
      if (input.state === undefined && !hasNote && !hasValidSummary && !hasReestimate) {
        throw new QueueRepositoryError(
          "state_or_note_required",
          "queue update requires --state, a non-empty --note, or a non-empty --summary; nothing was written",
        );
      }
      const disallowed = input.reopen === true
        || input.closureReason != null
        || input.closureTarget != null
        || input.handedOffTo != null
        || input.blockedOn != null
        || input.wakeWatchdogId != null
        || input.wakeAfterSeconds != null
        || input.wakeMaxSeconds != null
        || input.wakeProgressEvidence != null
        || input.wakeMessage != null
        || input.evidenceRef != null
        || (input.state !== undefined && input.summary != null)
        || (input.summary != null && !hasValidSummary);
      if (disallowed) {
        // Keep the terminal-park correction visible even when the row is already done.
        if (input.state === "done" && input.closureReason === "blocked_on") {
    const validation = validateClosure({
      state: input.state,
      closureReason: input.closureReason,
      closureTarget: input.closureTarget,
    });
          if (!validation.ok) {
            throw new QueueRepositoryError(validation.code, validation.message, {
              validReasons: validation.validReasons,
            });
          }
        }
        // A second answer to a team's question in the person's conversation (the conversation's close after an answer in
        // Studio, or a repeat): say where and when the first was given, and write nothing.
        const answered = input.state === "done" ? this.alreadyAnsweredText(qitem) : null;
        if (answered) {
          const first = this.conversationAnswer(qitem)!;
          throw new QueueRepositoryError("qitem_already_terminal",
            `${answered} Nothing was written; ${qitem.sourceSession} already has that answer, so don't ask the person again.`,
            { answeredIn: first.place, answeredBy: first.by, answeredAt: first.at });
        }
        throw new QueueRepositoryError(
          "note_append_fields_not_admitted",
          "a state-preserving note append accepts only --note (and an optional same --state); state-write fields were supplied, so nothing was written",
        );
      }

      if (hasValidSummary) {
        this.persistSummary(input.qitemId, input.summary!);
      }

      let note = hasValidSummary
        ? (hasNote
          ? (input.transitionNote!.includes("(summary updated)") ? input.transitionNote : `${input.transitionNote} (summary updated)`)
          : "summary updated")
        : input.transitionNote;

      if (hasReestimate) {
        this.db.prepare("UPDATE queue_items SET closure_required_at = ? WHERE qitem_id = ?").run(closureRequiredAt!, input.qitemId);
        const receipt = `closure deadline re-estimated: ${qitem.closureRequiredAt ?? "(none)"} -> ${closureRequiredAt}; accepted by ${input.actorSession}`;
        note = hasNote || hasValidSummary ? `${note}\n${receipt}` : receipt;
      }

      this.transitionLog.append({
        qitemId: input.qitemId,
        state: qitem.state,
        actorSession: input.actorSession,
        transitionNote: note,
        // A note-only append does not clear the claim's retained park gate.
        // Carry its audit pointer so a later state write can end this chain;
        // on a parked row the pointer is the blocker the append leaves in place.
        closureTarget: qitem.state === "in-progress" ? this.retainedClaimBlocker(input.qitemId)
          : qitem.state === "blocked" ? qitem.blockedOn ?? undefined : undefined,
        identityProvenance: input.identityProvenance ?? null,
        identityPrincipal: input.identityPrincipal ?? null,
        writerRuntime: input.writerRuntime,
      });
      const persistedEvent = this.eventBus.persistWithinTransaction({
        type: "queue.updated",
        qitemId: input.qitemId,
        fromState: qitem.state,
        toState: qitem.state,
        closureReason: null,
        closureTarget: null,
        actorSession: input.actorSession,
        summary: hasValidSummary ? input.summary! : (qitem.summary ?? null),
      });
      return { persistedEvent, persistedEvents: [persistedEvent] };
    }
    if (!isQueueState(input.state)) {
      throw new QueueRepositoryError(
        "invalid_state",
        `state=${input.state} not valid; valid: ${QUEUE_STATES.join(", ")}`
      );
    }
    if ((input.wakeWatchdogId != null || input.wakeAfterSeconds != null) && input.state !== "blocked") {
      throw new QueueRepositoryError(
        "wake_not_admitted",
        "a park wake persists only with state=blocked; park the row or drop the wake option",
      );
    }
    if (input.wakeWatchdogId != null && input.wakeAfterSeconds != null) {
      throw new QueueRepositoryError(
        "wake_ambiguous",
        "choose one explicit park wake: an existing watchdog id or an atomic timer",
      );
    }
    if (input.wakeAfterSeconds != null && (!Number.isInteger(input.wakeAfterSeconds) || input.wakeAfterSeconds <= 0)) {
      throw new QueueRepositoryError(
        "wake_after_invalid",
        `wakeAfterSeconds must be a positive integer (got ${input.wakeAfterSeconds})`,
      );
    }
    if (input.wakeMessage != null && input.wakeAfterSeconds == null) {
      throw new QueueRepositoryError(
        "wake_message_not_admitted",
        "wakeMessage is internal timer content and requires wakeAfterSeconds",
      );
    }
    if (input.wakeMaxSeconds != null && (input.wakeAfterSeconds == null || !Number.isInteger(input.wakeMaxSeconds) || input.wakeMaxSeconds < input.wakeAfterSeconds)) {
      throw new QueueRepositoryError("wake_max_invalid", "wakeMaxSeconds requires an initial delay and must be an integer at least as large");
    }
    if (input.wakeMessage != null && input.wakeMessage.trim().length === 0) {
      throw new QueueRepositoryError(
        "wake_message_invalid",
        "wakeMessage must be non-empty when supplied",
      );
    }

    const isReopen = isGuardedTerminal && input.state !== qitem.state;
    // The shared reopen rule: an acknowledgement, an open target state, and a note saying why.
    const reopenRefused = reopenRefusal(input.qitemId, qitem.state, input.state, { reopen: input.reopen === true, note: hasNote });
    if (reopenRefused) {
      throw new QueueRepositoryError(reopenRefused.code, reopenRefused.message, { currentState: qitem.state, requestedState: input.state });
    }
    if (input.reopen && !isReopen) {
      throw new QueueRepositoryError(
        "reopen_not_applicable",
        `--reopen applies only when moving a terminal row to an active state; qitem ${input.qitemId} is currently '${qitem.state}'.`,
        { currentState: qitem.state, requestedState: input.state },
      );
    }

    const validation = validateClosure({
      state: input.state,
      closureReason: input.closureReason ?? null,
      closureTarget: input.closureTarget ?? null,
    }, completingRelay);
    if (!validation.ok) {
      throw new QueueRepositoryError(validation.code, validation.message, {
        validReasons: "validReasons" in validation ? validation.validReasons : undefined,
      });
    }

    if (!isBlockerLive(qitem.state) && isBlockerLive(input.state)) this.reactivateSeatOwners(qitem);

    // OPR.0.4.6.WF3 FR-6 — the frontier close-path guard (pm ruling:
    // PREVENTION over detection). A TERMINAL closure (done/handed-off)
    // of a LIVE workflow-frontier packet from a NON-workflow verb
    // would strand the instance: the frontier would reference a
    // closed packet and the workflow's own bookkeeping (trail,
    // rebind, events) would never happen. Reject LOUD with
    // what/why/fix naming the workflow verbs. The workflow domain's
    // own writers pass viaWorkflowVerb (they hold the invariant);
    // non-workflow qitems return null from the predicate — closure
    // behavior byte-identical (the zero-friction negative).
    const isTerminalClosure = isTerminalState(input.state);
    if (isTerminalClosure && !input.viaWorkflowVerb && this.workflowFrontierPredicate) {
      const binding = this.workflowFrontierPredicate(input.qitemId);
      if (binding) {
        throw new QueueRepositoryError(
          "workflow_frontier_packet",
          `qitem ${input.qitemId} is the LIVE frontier packet of workflow instance ${binding.instanceId} (${binding.workflowName}). Closing it out-of-band would strand the workflow. Use the workflow verbs instead: rig workflow project (advance) | rig workflow route (re-target the owner).`,
          { instanceId: binding.instanceId, workflowName: binding.workflowName, qitemId: input.qitemId },
        );
      }
    }

    // OPR.0.4.4.19 FR-6 — leg-1 park (state=blocked on a HUMAN-seat blocker):
    // enforce summary + evidence_ref at the park moment, evaluated on the
    // EFFECTIVE values (provided on this call, else already on the item) so
    // an item that carried them from create parks without re-entry. The
    // enforcement is here at the write path — the `rig queue block` verb and
    // raw `update --state blocked` hit the same validator (no verb-only
    // enforcement). Blocking on another qitem requires nothing new (BR-1).
    const effectiveBlockedOn = this.effectiveBlockedOn(qitem, input);
    if (input.state === "blocked" && effectiveBlockedOn && this.getById(effectiveBlockedOn)?.humanIntent === "update") {
      throw new QueueRepositoryError("invalid_human_notification", "An informational update is not an approval dependency. Create a separate decision request if a human decision is needed.");
    }
    if (qitem.humanIntent === "update" && input.state === "blocked" && isHumanSeatSessionRef(effectiveBlockedOn ?? "")) {
      throw new QueueRepositoryError("invalid_human_notification", "An informational delivery cannot become a human approval park; author a separate decision request.");
    }
    // A park on a person by any address (a legacy human seat, or a registered person's own address or alias) keeps the
    // summary and evidence it names, or the row's own where it names a blank one. validateHumanPark still requires them
    // only for the legacy human-seat form.
    const isHumanPark = input.state === "blocked" && !!effectiveBlockedOn && this.isPersonAddress(effectiveBlockedOn);
    // OPR.0.5.1 slice-51-06 D2 refused the whole transition when summary/evidence_ref came with a state it
    // didn't store them for, so finished work could stay pending over optional metadata. A state change now
    // stores them (below), except a blank value; the route reports what wasn't stored.

    // Closure and blocked-field coherence (the shared rule): an incoherent field must never silently persist, since the
    // COALESCE below would write it. Closure fields persist on done, the park record (blocked with blocked_on, the
    // workflow writers' shape), the handoff close and the superseded cancel, which names its successor; blocked_on
    // persists only on blocked.
    const incoherent = closureFieldsRefusal({ state: input.state, closureReason: input.closureReason,
      closureTarget: input.closureTarget, blockedOn: input.blockedOn });
    if (incoherent) throw new QueueRepositoryError(incoherent.code, incoherent.message, {});

    // 0.5.1-53 Atom 1b(ii) + 1a — blocker validation at the park moment. Non-human blocker kinds:
    //   qitem-ref ("qitem-…")        → must EXIST and be LIVE (1b-ii); a ghost or dead blocker never lifts.
    //   typed gate (fold:/auth:/…)   → first-class (1a), but a bare prefix with no gate body is malformed
    //                                   (a typo must not masquerade as a gate).
    //   anything else                → looked up by its full id, whatever its prefix (#4868): a row created with a
    //                                   custom id is a queue item, so one found here must be LIVE, as above. With no
    //                                   row here, the name is kept as a legacy gate name, and the update route warns
    //                                   that no local item will resume the wait.
    // Human-seat parks (isHumanPark) enforce their own FR-6 contract above.
    if (input.state === "blocked" && !isHumanPark && typeof effectiveBlockedOn === "string") {
      // The shared classification; a person was handled above. Typed gates take precedence over custom queue ids, so a
      // typed gate is never looked up.
      let blockerState: QueueState | undefined;
      const admission = decideBlocker(effectiveBlockedOn, input.qitemId, (id) => {
        const row = this.getById(id);
        blockerState = row?.state;
        return row ? workItemOf(row) : null;
      }, () => false);
      if (admission.kind === "refused") {
        // F1 (error-honesty): the rejected value is named rejectedBlocker — an error payload
        // never carries the success-shaped blockedOn field (the field-filtered-misread class).
        throw new QueueRepositoryError(admission.refusal.code, admission.refusal.message, {
          rejectedBlocker: effectiveBlockedOn,
          ...(admission.refusal.code === "blocker_not_live" ? { blockerState } : {}),
        });
      }
    }

    let effectiveSummary = qitem.summary;
    let effectiveEvidenceRef = qitem.evidenceRef;
    if (isHumanPark) {
      effectiveSummary = hasValidSummary ? input.summary! : qitem.summary;
      effectiveEvidenceRef = hasValidEvidenceRef ? input.evidenceRef! : qitem.evidenceRef;
      const park = validateHumanPark({
        blockedOn: effectiveBlockedOn,
        summary: effectiveSummary,
        evidenceRef: effectiveEvidenceRef,
      });
      if (!park.ok) {
        throw new QueueRepositoryError(park.code, park.message, {
          missingFields: park.missingFields,
        });
      }
    }

    let parkWake: { kind: "watchdog" | "timer" | "blocker"; ref: string } | null = null;
    const jobsRepo = this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db);
    if (input.wakeWatchdogId != null) {
      const job = jobsRepo.getById(input.wakeWatchdogId);
      if (!job || job.state !== "active") {
        throw new QueueRepositoryError(
          "wake_watchdog_not_live",
          `watchdog ${input.wakeWatchdogId} is not an active job; attach a live watchdog or arm an atomic timer`,
          { wakeWatchdogId: input.wakeWatchdogId },
        );
      }
      if (job.targetSession !== qitem.destinationSession) {
        throw new QueueRepositoryError(
          "wake_watchdog_target_mismatch",
          `watchdog ${job.jobId} targets ${job.targetSession}, not parked owner ${qitem.destinationSession}`,
          { wakeWatchdogId: job.jobId, targetSession: job.targetSession, destinationSession: qitem.destinationSession },
        );
      }
      parkWake = { kind: "watchdog", ref: job.jobId };
    } else if (input.wakeAfterSeconds != null && input.wakeMaxSeconds != null) {
      if (effectiveBlockedOn === input.qitemId) {
        throw new QueueRepositoryError("wake_self_blocker", "a repeating wait must name an upstream blocker, not its own packet");
      }
      const oldWake = this.wakeRepo.getStatus(input.qitemId);
      const job = armQueueWait(this.db, jobsRepo, {
        // Reusing a shared job would rewrite the attachment's schedule and packet.
        previousJobId: oldWake?.kind === "timer" && this.wakeRepo.findLiveQitemsByAttachedWatchdog(oldWake.ref).length === 0
          ? oldWake.ref : undefined,
        qitemId: input.qitemId, blocker: effectiveBlockedOn,
        evidence: input.wakeProgressEvidence,
        initialSeconds: input.wakeAfterSeconds, maxSeconds: input.wakeMaxSeconds,
        message: input.wakeMessage ?? `Resume parked qitem ${input.qitemId} and inspect current evidence.`,
        owner: qitem.destinationSession, actor: input.actorSession, isPersonAddress: id => this.isPersonAddress(id),
      });
      parkWake = { kind: "timer", ref: job.jobId };
    } else if (input.wakeAfterSeconds != null) {
      // OPR.0.5.8.1 S1 — start the interval at registration for EVERY explicit
      // `--wake-after` timer, not only provider-limit ones.
      //
      // When this was written, `isDue` treated any job with no `last_evaluation_at`
      // as due immediately, so an unseeded timer fired on the scheduler's first
      // pass: measured at 0.69s for a requested 20m and 0.77s for a requested 2h.
      // Since #801/#860 a never-evaluated periodic reminder measures its first
      // interval from registration on its own, so this seed (armParkTimer's, with no
      // start given) now sets the same start explicitly; it also gives the row's
      // wake a real "last check" time.
      const job = this.armParkTimer({ qitemId: qitem.qitemId, owner: qitem.destinationSession, intervalSeconds: input.wakeAfterSeconds,
        actor: input.actorSession, message: input.wakeMessage });
      parkWake = { kind: "timer", ref: job.jobId };
    } else if (input.state === "blocked" && effectiveBlockedOn && effectiveBlockedOn !== input.qitemId && !isHumanPark && !isTypedGateBlocker(effectiveBlockedOn)
      && (effectiveBlockedOn.startsWith("qitem-") || isBlockerLive(this.getById(effectiveBlockedOn)?.state ?? ""))) {
      parkWake = { kind: "blocker", ref: effectiveBlockedOn };
    }

    const ts = new Date().toISOString();
    const fromState = qitem.state;

    // 0.5.1-53 Atom 1b(i) — clear-on-exit. blocked_on is set EXPLICITLY, not COALESCE'd:
    // a row keeps its blocker ONLY while `state=blocked` (effectiveBlockedOn = the new
    // blocker, else the one it already carried), and any exit from blocked CLEARS it to
    // NULL. The prior `COALESCE(?, blocked_on)` preserved the blocker on every non-blocked
    // transition, leaving dead blockers that nothing audits (the root-cause strand).
    const nextBlockedOn = input.state === "blocked" ? effectiveBlockedOn : null;
    // The outcome is used only as non-blank text on the update that closes an open row; on any other
    // update the field is ignored and the row answers as it would without it. It goes after what the row
    // already carries (a pod-fallback line, or an earlier close's outcome) on its own line, text as sent.
    const nextResolution = isBlockerLive(qitem.state) && !isBlockerLive(input.state)
      ? appendClosingResolution(qitem.resolution, input.resolution)
      : qitem.resolution;
    const notification = this.classifyOwnerNotification({
      action: "update",
      destinationSession: qitem.destinationSession,
      previousState: qitem.state,
      previousBlockedOn: qitem.blockedOn,
      nextState: input.state,
      nextBlockedOn,
      explicitKind: input.ownerNotificationKind,
    });

    this.db
      .prepare(
        `UPDATE queue_items
           SET state = ?,
               ts_updated = ?,
               closure_reason = COALESCE(?, closure_reason),
               closure_target = COALESCE(?, closure_target),
               handed_off_to = COALESCE(?, handed_off_to),
               blocked_on = ?,
               resolution = ?
         WHERE qitem_id = ?`
      )
      .run(
        input.state,
        ts,
        validation.closureReason,
        validation.closureTarget,
        input.handedOffTo ?? null,
        nextBlockedOn,
        nextResolution,
        input.qitemId
      );
    // A row that enters in-progress here (resolve, or an update to in-progress from blocked, pending or a reopened
    // terminal state) carries the claimant generation the way claim() stamps it: the destination's current occupant,
    // not the actor's, since another seat or a person can resolve it. A seat swap releases or transfers in-progress
    // rows by this stamp (migration 063).
    if (this.hasClaimedGenColumn && input.state === "in-progress" && fromState !== "in-progress") {
      this.db
        .prepare("UPDATE queue_items SET claimed_by_generation_uuid = ? WHERE qitem_id = ?")
        .run(this.resolveOccupantGeneration?.(qitem.destinationSession) ?? null, input.qitemId);
    }

    // FR-6: summary/evidence_ref are PERSISTED onto the existing item (not
    // merely validated-then-dropped) — visible to the attention query, to
    // Packet 2 and to every reader of the row. Only non-blank values are
    // stored, on a park on a person too: a blank one would erase the row's
    // subject or evidence link, and the route reports it as not stored.
    if (hasValidSummary) this.persistSummary(input.qitemId, input.summary!);
    const namedRoots = hasValidEvidenceRef ? this.namedEvidenceRoots(qitem, input.evidenceRef, input.evidenceRefRoots) : null;
    if (hasValidEvidenceRef) this.persistEvidenceRef(input.qitemId, input.evidenceRef!, namedRoots);
    // The evidence this state write itself names, apart from evidence_ref (migration 239): a final state keeps the close's
    // own --evidence-ref, or none when it names none; any other state clears it; nothing else changes it. A network answer
    // sends only this, so an evidence_ref an earlier update left (a wait on a person, say) never goes on its own.
    if (this.hasCloseEvidenceColumns) {
      const selected = CLOSE_EVIDENCE_STATES.has(input.state) && hasValidEvidenceRef;
      // The file goes out with a network answer only from where the closing writer itself may read: for an absolute path, its own
      // roots, never the union a repeated reference keeps for the item's evidence (namedEvidenceRoots). A relative name stays with
      // the root it was read from.
      const closeRoots = selected && isAbsolute(input.evidenceRef!) ? input.evidenceRefRoots ?? null : namedRoots;
      this.db.prepare("UPDATE queue_items SET close_evidence_ref = ?, close_evidence_ref_roots = ? WHERE qitem_id = ?")
        .run(selected ? input.evidenceRef! : null, selected && closeRoots ? JSON.stringify([...closeRoots]) : null, input.qitemId);
    }

    const transition = this.transitionLog.append({
      qitemId: input.qitemId,
      state: input.state,
      actorSession: input.actorSession,
      transitionNote: isReopen ? `reopen acknowledged: ${input.transitionNote}` : input.transitionNote,
      closureReason: validation.closureReason ?? undefined,
      // A park transition logs the blocker it leaves in force, or none when the row has none: a caller's closure target
      // never stands in for it. Only the log carries this: queue_items.closure_target above is written from validation alone.
      closureTarget: input.state === "blocked" ? nextBlockedOn ?? undefined : validation.closureTarget ?? undefined,
      identityProvenance: input.identityProvenance ?? null, // P21 §4 era-stamp
      identityPrincipal: input.identityPrincipal ?? null,
      writerRuntime: input.writerRuntime,
      ownerNotificationKind: notification?.kind,
      ownerNotificationLevel: notification?.level,
    });
    if (this.hasAnswerConversations && input.state === "done" && input.closureReason === "no-follow-on"
      && isBlockerLive(qitem.state) && input.resolution?.trim() && nextResolution !== null) {
      this.db.prepare(`UPDATE queue_answer_questions SET answer_transition_id = ?, answer_resolution_start = ?, answer_resolution_end = ? WHERE question_id = ?`)
        .run(transition.transitionId, nextResolution.length - input.resolution.length, nextResolution.length, qitem.qitemId);
    }
    if (this.hasLateAnswers && input.state === "done"
      && input.closureReason === "no-follow-on" && input.actorSession === qitem.destinationSession
      && (input.identityProvenance === "transport:v1" || input.identityProvenance === "principal:v1")) {
      const late = this.lateAnswerRecord("question_id", qitem.qitemId);
      if (late && this.lateAnswerLead(late) === input.actorSession) {
        if (nextResolution !== null && qitem.resolution === null && late.answer_transition_id === null
          && this.originalLateAnswerClose(qitem.qitemId, transition.transitionId)) {
          this.db.prepare("UPDATE queue_late_answers SET answer_transition_id = ? WHERE question_id = ?").run(transition.transitionId, qitem.qitemId);
        }
      }
    }
    if (parkWake) {
      // OPR.0.5.8.1 S1b addendum — A NEW PARK EPISODE SUPERSEDES THE OLD.
      // Re-parking (blocked -> blocked with a fresh --wake-after) used to arm a
      // second job while the first stayed active, leaving two live timers on one
      // row: the third repeat-fire route, alongside the never-stopped fire and
      // the row-outliving timer.
      //
      // Read BEFORE recording the new armed row: getStatus returns the most
      // recent armed wake, so after the record below it would return the one we
      // are arming now rather than the one being superseded.
      //
      // Deliberately not gated on the previous state. The live+timer test is the
      // real safety, and leaving it ungated also cleans up a stale park-generated
      // timer left by any path that did not unpark cleanly. It cannot over-reach:
      // a job already terminal fails `live`, and an operator's attached watchdog
      // fails the kind test.
      if (this.wakeRepo.getStatus(input.qitemId)?.ref !== parkWake.ref) {
        this.retireParkGeneratedTimer(input.qitemId, "park_superseded");
      }
      this.wakeRepo.record({
        transitionId: transition.transitionId,
        qitemId: input.qitemId,
        phase: "armed",
        kind: parkWake.kind,
        ref: parkWake.ref,
        deliveryStatus: null,
      });
    } else if (fromState === "blocked" && input.state !== "blocked") {
      // OPR.0.5.8.1 S1b — a park-generated timer is bound to the PARK EPISODE.
      // Leaving `blocked` ends it, so a wake can never arrive telling a seat to
      // resume a row that is no longer parked. Specimen: job
      // 01M1E6F3QG41N76Y1CDX48P766 fired at 10:18:07Z for a row that went
      // handed-off at 10:02:03Z — sixteen minutes terminal, and the wake still
      // said "resume the recorded continuation".
      //
      // Stopping AT THE TRANSITION rather than checking row state at fire time,
      // because the fire path delivers before it consults the queue at all:
      // `recordWatchdogWakeAttempt` runs after delivery and merely returns early
      // when the row is gone, so a check there would audit a wake that had
      // already been sent.
      //
      // ONLY kind === "timer" is stopped. Those jobs are generated by this park
      // and owned by it. A watchdog the operator attached with --wake-watchdog
      // (kind "watchdog") is theirs, may target other rows, and must survive.
      this.retireParkGeneratedTimer(input.qitemId, `park_ended:${input.state}`);
    }

    // A conversation's close of a seat's row, with its words, goes back to the seat that sent it, read before the row's
    // dependants are released below: when the sender's own work is parked on the row, that release is its return.
    const closeEvents = this.returnConversationClose(qitem, input, validation.closureReason ?? null);

    // 0.5.1-53 Atom 1b(iii) — propagate-completion. blocked_on PROMISES "A waits until B completes";
    // that promise never fired on this runtime (rows sat blocked on done/canceled blockers for days).
    // When THIS qitem reaches a terminal state, auto-unpark every row parked on it (blocked_on = this,
    // state='blocked') to pending, clear its (now-resolved) blocker, log the transition, and emit an
    // event so watchers/sweeps see the unblock without a fetch.
    const dependentEvents: PersistedEvent[] = !isBlockerLive(input.state)
      ? this.propagateBlockerCompletion({
          qitemId: input.qitemId,
          terminalState: input.state,
          actorSession: input.actorSession,
          identityProvenance: sideEffectProvenance(input.identityProvenance),
          ts,
        })
      : [];

    const persistedEvent = this.eventBus.persistWithinTransaction({
      type: "queue.updated",
      qitemId: input.qitemId,
      fromState,
      toState: input.state,
      closureReason: validation.closureReason ?? null,
      closureTarget: validation.closureTarget ?? null,
      actorSession: input.actorSession,
      // FR-1 × FR-6: the event carries the summary as stored by THIS mutation
      // (park-time summary included) so surfaces refresh without a fetch.
      summary: this.getById(input.qitemId)?.summary ?? null,
    });
    return { persistedEvent, persistedEvents: [...closeEvents, ...dependentEvents, persistedEvent] };
  }

  /** A person's conversation records its answer to a seat's question by closing it done, no-follow-on, with their words
   *  (the front door's instruction), and it may close a result or notice a seat sent it the same way. Either close goes
   *  back to the seat that sent the row, saying what happened: the conversation closed it, with these words. The seat
   *  judges what they mean, as it would for any reply; nothing here decides that they answer a question. One row to the
   *  sender, under the fixed id of an answer to that row, linked to it, with its wake, in the close's own transaction.
   *  None when the sender's own work is parked on the row, under any of the sender's addresses, since its release already
   *  wakes it, unless a transfer fenced all of that work (its release wakes nobody here); none for a row OpenRig sent, a
   *  runner's permission ask or a host pairing ask (both read their answer on the ask itself, as createHumanAnswer leaves
   *  them), or a row a transfer fenced here (its custody went to another host). A return that can't be written is said
   *  on the row, and the close stands. The person's own answer to a team's question there, given in Studio's Needs you
   *  instead (settleConversationQuestion), is the same close made as them, and returns the same way, from them; so is a
   *  room member's agent's answer (answersAsk), said as that agent's, never as given in Studio. */
  private returnConversationClose(question: QueueItem, input: QueueUpdateInput, closureReason: string | null): PersistedEvent[] {
    const words = input.resolution?.trim();
    const conversation = question.destinationSession;
    const asker = slackSeatAddress(this.db, "source", question.qitemId, question.sourceSession);
    if (asker === null) return []; // The answer stays on this closed question if its recorded requester is unavailable.
    const outside = input.actorSession !== conversation && this.isConversationQuestion(question)
      && this.answersAsk(question, input.actorSession);
    if (input.state !== "done" || closureReason !== "no-follow-on" || !words || !isBlockerLive(question.state)
      || (input.actorSession !== conversation && !outside) || asker === conversation || isOpenRigSender(asker)
      || runnerPermissionOrigin(question) || isHostPairingAsk(question)
      || !(this.isIssuedConversation(conversation) || this.isSelfRoutedConversation(conversation))
      || this.transferFence(question.qitemId)) return [];
    const askerAddresses = [...new Set([asker, ...this.resolveSessionAddresses(asker)])];
    const parked = this.db.prepare(`SELECT qitem_id AS qitemId FROM queue_items WHERE blocked_on = ? AND state = 'blocked'
      AND destination_session IN (${askerAddresses.map(() => "?").join(", ")})`)
      .all(question.qitemId, ...askerAddresses) as Array<{ qitemId: string }>;
    if (parked.some(({ qitemId }) => !this.transferFence(qitemId))) return [];
    const answerId = humanAnswerId(question.qitemId);
    if (this.getById(answerId)) return [];
    const by = !outside ? conversation : this.isPersonAddress(input.actorSession) ? `${input.actorSession} in Studio`
      : this.isNetworkMember(input.actorSession) ? `${input.actorSession}, a network member's agent,` : input.actorSession;
    try {
      if (!this.canRecordDestination(asker)) throw new QueueRepositoryError("unknown_destination", `${asker} isn't an address this queue can record`);
      return this.eventBus.discardOnThrow(() => {
        const created = this.createInTransactionalContext({
          qitemId: answerId, sourceSession: outside ? input.actorSession : conversation, destinationSession: asker, inboundReplyTo: question.qitemId,
          body: outside
            ? `${words}\n\n---\nIn reply to: ${question.qitemId}\nAnswered by ${by} with these words; ${conversation} shows it answered.`
            : `${words}\n\n---\nIn reply to: ${question.qitemId}\nClosed by ${conversation} in that conversation with these words.`,
          summary: `${outside ? `${input.actorSession} answered` : `${conversation} closed`}: ${question.summary ?? question.qitemId}`,
          tags: (question.tags ?? []).filter((tag) => /^(project|mission|slice):/.test(tag)),
        });
        this.eventBus.registerPersistedWithinActiveEnvelope(created.persistedEvent);
        // OpenRig wrote this row, so its wake comes from OpenRig, as create's does for a row OpenRig makes.
        if (this.outbox) {
          try {
            this.db.transaction(() => this.stageWakeIntent(answerId, OPENRIG_SENDER, asker, sideEffectProvenance(input.identityProvenance), undefined, "openrig"))();
            this.deliverWakeIntentAfterCommit(`${WAKE_INTENT_PREFIX}${answerId}`);
          } catch (err) {
            this.recordNudgeAttempt(answerId, `${WAKE_NOT_RETAINED}${err instanceof Error ? err.message : String(err)}`);
          }
        }
        return [created.persistedEvent];
      });
    } catch (error) {
      this.transitionLog.append({ qitemId: question.qitemId, state: input.state, actorSession: "daemon@system",
        transitionNote: `This close couldn't go back to ${asker} (${error instanceof Error ? error.message : String(error)}), so it stays on this item.` });
      return [];
    }
  }

  /** Mission control's drop of a request: the asker (the row's source) hears it was canceled, and why, as a conversation's close
   *  goes back to the seat that asked (returnConversationClose): a row to the asker made in the drop's own transaction, its wake
   *  from OpenRig staged there and delivered after the commit. None when the asker is the one dropping or is OpenRig itself. A
   *  notice that can't be written is said on the dropped row, and the drop stands. Call inside the drop's transaction, with its
   *  notify envelope active. */
  returnDropToAsker(input: { dropped: QueueItem; actorSession: string; reason: string; identityProvenance?: string | null }):
    { noticeId: string; wake: "staged" | "held" } | { noticeId: string; wake: "not-staged"; why: string } | { skipped: string } | { failed: string } {
    const { dropped, actorSession, reason } = input;
    const asker = dropped.sourceSession;
    if (asker === actorSession) return { skipped: "the asker dropped it" };
    if (isOpenRigSender(asker)) return { skipped: "OpenRig asked for it" };
    const noticeId = `qitem-dropped-${createHash("sha256").update(dropped.qitemId).digest("hex").slice(0, 20)}`;
    if (this.getById(noticeId)) return { skipped: "already told" };
    const what = dropped.summary ?? dropped.qitemId;
    try {
      if (!this.canRecordDestination(asker)) throw new QueueRepositoryError("unknown_destination", `${asker} isn't an address this queue can record`);
      // A savepoint: a create that fails part-way leaves nothing behind, so a miss is only ever the note below.
      // A note names its work (a person's notice must, convention C3); to a person it's an update, not a new decision.
      const created = this.db.transaction(() => this.createInTransactionalContext({
        qitemId: noticeId, sourceSession: actorSession, destinationSession: asker, inboundReplyTo: dropped.qitemId,
        evidenceRef: `rig queue show ${dropped.qitemId}`, ...(this.isPersonAddress(asker) ? { humanIntent: "update" as const } : {}),
        body: `${what} was canceled by ${actorSession}: ${reason}\n\n---\nIn reply to: ${dropped.qitemId}\nDropped in mission control; nothing more comes of it.`,
        summary: `Canceled: ${what}`,
        tags: (dropped.tags ?? []).filter((tag) => /^(project|mission|slice):/.test(tag)),
      }))();
      this.eventBus.registerPersistedWithinActiveEnvelope(created.persistedEvent);
      // OpenRig wrote this row, so its wake comes from OpenRig, as for a conversation's returned close. What's known here is only
      // the wake's staging: staged for delivery after the commit, held by the asker's guard (as any wake to them is), or not staged
      // (said on both rows). Staging isn't delivery, so none of these says the asker was told.
      let why: string | null = null;
      let held = false;
      if (!this.outbox) why = "no wake path is attached";
      else {
        try {
          this.db.transaction(() => this.stageWakeIntent(noticeId, OPENRIG_SENDER, asker, sideEffectProvenance(input.identityProvenance ?? null), undefined, "openrig"))();
          held = this.outbox.getById(`${WAKE_INTENT_PREFIX}${noticeId}`)?.deliveryState === "retained";
          // A held wake goes the same way: delivery types nothing for it and records its held receipt on the notice row
          // (`retained:typing_guard`), which tells it apart from a stuck row.
          this.deliverWakeIntentAfterCommit(`${WAKE_INTENT_PREFIX}${noticeId}`);
        } catch (err) {
          why = err instanceof Error ? err.message : String(err);
          this.recordNudgeAttempt(noticeId, `${WAKE_NOT_RETAINED}${why}`);
        }
      }
      if (why === null) return { noticeId, wake: held ? "held" : "staged" };
      this.transitionLog.append({ qitemId: dropped.qitemId, state: "done", actorSession: "daemon@system",
        transitionNote: `OpenRig wrote ${asker} a notice that this was canceled (${noticeId}) but couldn't wake them for it (${why}); the drop stands.` });
      return { noticeId, wake: "not-staged", why };
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.transitionLog.append({ qitemId: dropped.qitemId, state: "done", actorSession: "daemon@system",
        transitionNote: `OpenRig couldn't tell ${asker} it was canceled (${why}); the drop stands.` });
      return { failed: why };
    }
  }

  /** The person's answer to a team's question in their own conversation, given outside it (Studio's Needs you). It's the
   *  conversation's own close (done, no follow-on, their exact words as the resolution) made as the person, so the question
   *  settles once, whichever place answers first: the seat that asked gets their words back under the question's fixed
   *  answer id (returnConversationClose), in the close's own transaction. `expectState` is the state the caller read; a
   *  question no longer waiting is refused, saying where and when it was answered. Its events join the caller's notify
   *  envelope when there is one. */
  settleConversationQuestion(input: { qitemId: string; actorSession: string; words: string; expectState: QueueState;
    transitionNote?: string; identityProvenance?: string | null }): QueueItem {
    const result = this.db.transaction(() => {
      const question = this.getById(input.qitemId);
      if (!question || !this.isOpenConversationQuestion(question)) {
        throw new QueueRepositoryError("qitem_already_terminal", (question && this.alreadyAnsweredText(question))
          ?? `qitem ${input.qitemId} isn't a question waiting on the person in their conversation; nothing was written.`);
      }
      return this.updateInTransactionalContext({ qitemId: input.qitemId, actorSession: input.actorSession, state: "done",
        closureReason: "no-follow-on", resolution: input.words, expectState: input.expectState,
        transitionNote: input.transitionNote ?? (this.isPersonAddress(input.actorSession) ? `answered in Studio by ${input.actorSession}`
          : this.isNetworkMember(input.actorSession) ? `answered by ${input.actorSession}, a network member's agent` : `answered by ${input.actorSession}`),
        identityProvenance: input.identityProvenance ?? null });
    })();
    for (const event of result.persistedEvents) {
      if (!this.eventBus.registerPersistedWithinActiveEnvelope(event)) this.eventBus.notifySubscribers(event);
    }
    return this.getByIdOrThrow(input.qitemId);
  }

  /** The person's own answer, from Studio's Needs you, to a seat's own permission prompt sent to their conversation: one of
   *  the offered options (`optionId`), or their plain yes or no (`text`, kept as their typed reply), under the prompt's
   *  question, closed as their direct reply (done, no follow-on, as a chosen person's own answer closes), so the seat's
   *  permission hook reads it as theirs. `words` is the resolution the conversation and History show. No reply row: the
   *  hook reads the ask itself (returnConversationClose returns none for a runner's ask). A prompt no longer waiting is
   *  refused, as settleConversationQuestion refuses a question. Its events join the caller's notify envelope. */
  answerNativeConversationAsk(input: { qitemId: string; actorSession: string; questionId: string; optionId?: string; text?: string;
    words: string; expectState: QueueState; identityProvenance?: string | null }): QueueItem {
    const result = this.db.transaction(() => {
      const ask = this.getById(input.qitemId);
      if (!ask || !this.isOpenConversationQuestion(ask) || !runnerPermissionOrigin(ask)) {
        throw new QueueRepositoryError("qitem_already_terminal", (ask && this.alreadyAnsweredText(ask))
          ?? `qitem ${input.qitemId} isn't a seat's prompt waiting on the person in their conversation; nothing was written.`);
      }
      if (input.optionId !== undefined) {
        this.db.prepare("UPDATE queue_items SET human_answers = ? WHERE qitem_id = ?")
          .run(JSON.stringify({ ...ask.humanAnswers, [input.questionId]: input.optionId }), ask.qitemId);
      } else {
        this.placeTypedReply(ask, input.text ?? "");
      }
      return this.updateInTransactionalContext({ qitemId: ask.qitemId, actorSession: input.actorSession, state: "done",
        closureReason: "no-follow-on", resolution: input.words, expectState: input.expectState,
        transitionNote: `direct reply from ${input.actorSession} in Studio on ${ask.sourceSession}'s permission prompt, asked of ${ask.destinationSession}: `
          + (input.optionId !== undefined ? input.optionId : "their plain yes or no in words"),
        ownerNotificationKind: "human-decision-resolved", identityProvenance: input.identityProvenance ?? null });
    })();
    for (const event of result.persistedEvents) {
      if (!this.eventBus.registerPersistedWithinActiveEnvelope(event)) this.eventBus.notifySubscribers(event);
    }
    return this.getByIdOrThrow(input.qitemId);
  }

  /** The person's own words, from Studio's Needs you, on a seat's own permission prompt sent to their conversation, that are
   *  neither one of its options nor a plain yes or no. They're recorded as the person's answer (their typed reply on the ask,
   *  and the close's resolution, so the card shows their words as sent), and they go to the conversation's agent as the
   *  person's message (a row from them, as typed words that fit no question go back to an asker), so that agent judges whether
   *  the exact action meets them and decides, or asks them back. The close is an ordinary one, never a decision: the seat's
   *  hook reads words nobody decided on as still waiting, so nothing is allowed or denied by them. A prompt no longer
   *  waiting is refused, as answerNativeConversationAsk refuses it. Its events join the caller's notify envelope. */
  passNativeWordsToConversation(input: { qitemId: string; actorSession: string; words: string; expectState: QueueState;
    identityProvenance?: string | null; nudge?: boolean }, envelope?: {
    readonly register: NotifyRegister;
    readonly afterCommit: (wake: () => void) => void;
  }): { item: QueueItem; deliveredQitemId: string; wakeNotRetained: boolean } {
    const words = input.words.trim();
    const events: PersistedEvent[] = [];
    const wakes: QueueCreateInput[] = [];
    this.db.transaction(() => {
      const ask = this.getById(input.qitemId);
      if (!ask || !this.isOpenConversationQuestion(ask) || !runnerPermissionOrigin(ask) || !nativePermissionHook(ask)) {
        throw new QueueRepositoryError("qitem_already_terminal", (ask && this.alreadyAnsweredText(ask))
          ?? `qitem ${input.qitemId} isn't a seat's prompt waiting on the person in their conversation; nothing was written.`);
      }
      if (!words || !this.placeTypedReply(ask, words)) {
        throw new QueueRepositoryError("answer_not_placed", `The person's words couldn't be kept on ${ask.qitemId}; nothing was written.`);
      }
      const message = nativeWordsForConversation(ask, input.actorSession, words);
      events.push(...this.updateInTransactionalContext({ qitemId: ask.qitemId, actorSession: input.actorSession, state: "done",
        closureReason: "no-follow-on", resolution: words, expectState: input.expectState,
        transitionNote: `${WORDS_PASSED_NOTE}: ${input.actorSession} answered ${ask.sourceSession}'s permission prompt in Studio in their own words, `
          + `passed to ${ask.destinationSession} as ${message.qitemId} to judge; nothing is allowed or denied until an agent decides`,
        identityProvenance: input.identityProvenance ?? null }).persistedEvents);
      const create: QueueCreateInput = { qitemId: message.qitemId, sourceSession: input.actorSession, destinationSession: ask.destinationSession,
        summary: message.summary, body: message.body, inboundReplyTo: ask.qitemId,
        tags: ["runner-permission-words", ...(ask.tags ?? []).filter(t => /^(project|mission|slice):/.test(t))],
        nudge: input.nudge, identityProvenance: input.identityProvenance ?? null };
      events.push(this.createWithinTransaction(create).persistedEvent);
      if (this.outbox) this.stageHandoffWake(message.qitemId, create.sourceSession, create.destinationSession, sideEffectProvenance(input.identityProvenance ?? null), input.nudge);
      wakes.push(create);
    })();
    this.announceAnswerRows(events, wakes, envelope);
    // The row is queued either way; a recipient whose held-message quota was full has its wake recorded as not retained.
    const deliveredQitemId = wakes[0]!.qitemId!;
    return { item: this.getByIdOrThrow(input.qitemId), deliveredQitemId, wakeNotRetained: this.wakeNotRetained(deliveredQitemId) };
  }

  /** Whether a row's wake couldn't be kept (its recipient's held messages were full): queued, but its recipient wasn't notified. */
  wakeNotRetained(qitemId: string): boolean {
    return !!this.getById(qitemId)?.lastNudgeResult?.startsWith(WAKE_NOT_RETAINED);
  }

  /** OPR.0.5.6.26 — THE ONE PROPAGATION SITE. blocked_on promises "A waits until B
   *  completes"; every terminal closure of a blocker actuates the attached rows'
   *  auto-unpark through THIS helper — the update path and the handoff family both
   *  call it inside their own transactions. The class this unifies away was
   *  per-code-path: the handoff verbs wrote terminal states via direct SQL and the
   *  promise never fired for them. Never a second copy of this logic. */
  /**
   * OPR.0.5.8.1 S1b — retire the timer a park generated for this row.
   *
   * THE SINGLE PLACE THIS DECISION IS MADE. `queue_items.state` is written by
   * SIX methods, not one, and the first version of this repair only hooked the
   * generic `updateInTransactionalContext`. Every other writer silently kept the
   * timer alive — including `handoff()`, which is the exact route that produced
   * the motivating specimen (a review found that one; enumerating the rest
   * found `claim()` and `propagateBlockerCompletion()` too, and `claim()` is the
   * "claim-resume" the story contract named explicitly).
   *
   * Callers must invoke this inside their own state-transition transaction, so a
   * row can never be observed out of its park with a live park timer.
   *
   * Only park-GENERATED timers are retired. A watchdog the operator attached with
   * `--wake-watchdog` is theirs, may target other rows, and always survives.
   * Non-live jobs are left alone, so calling this twice is harmless.
   */
  private retireParkGeneratedTimer(qitemId: string, reason: string): "stopped" | "detached" | "already_ended" | null {
    const armed = this.wakeRepo.getStatus(qitemId);
    if (armed?.kind !== "timer") return null;
    if (!armed.live) return "already_ended";
    // An explicit --wake-watchdog attachment gives another continuation custody
    // of this same job. The timer row's exit cannot cancel that attachment. A row transferred to another host isn't
    // this host's work: it keeps no timer here, as the scheduler's own check leaves it out (#4479).
    if (this.wakeRepo.findLiveQitemsByAttachedWatchdog(armed.ref).some(({ qitemId: attached }) => !this.transferFence(attached))) return "detached";
    (this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db)).markTerminal(armed.ref, reason);
    return "stopped";
  }

  private propagateBlockerCompletion(input: {
    qitemId: string;
    terminalState: string;
    actorSession: string;
    identityProvenance: string | null;
    ts: string;
  }): PersistedEvent[] {
    const dependentEvents: PersistedEvent[] = [];
    // Only a recorded network request resolves this generated local gate. Closing a caller id such as
    // fold:custom must not resolve a literal fold gate with that spelling. Keep the ordinary close transaction
    // and its wake staging: a disconnected binding or unavailable hub cannot strand a known local cancel.
    const networkRequest = (typedGateBlockerPrefix(input.qitemId) || input.qitemId.includes("@")) && detectTable(this.db, "network_requests")
      ? this.db.prepare("SELECT hub_qitem_id FROM network_requests WHERE local_qitem_id = ?").get(input.qitemId) as { hub_qitem_id: string } | undefined
      : undefined;
    const dependency = networkRequest ? networkContinuationBlocker(input.qitemId, networkRequest.hub_qitem_id, id => this.isPersonAddress(id)) : input.qitemId;
    const blockedRows = this.db
      .prepare("SELECT qitem_id, destination_session FROM queue_items WHERE blocked_on = ? AND state = 'blocked'")
      .all(dependency) as Array<{ qitem_id: string; destination_session: string }>;
    // The shared rule: typed gates and people own their own resolution even when a custom row ID collides.
    if (blockedRows.length === 0 || (dependency === input.qitemId && !blockerReleasesWaiters(dependency, (id) => this.isPersonAddress(id)))) return dependentEvents;
    // The shared rule reads only these rows' own columns, so the closed item, each waiting row and the successors are read
    // as WORK_ITEM_COLUMNS, never as full items with their delivery, owner-notification and waiting views. They're read on
    // every pass, not once before the loop: a pass changes rows (a waiting row can be another one's successor).
    const workItemRead = this.db.prepare(`SELECT ${WORK_ITEM_COLUMNS} FROM queue_items WHERE qitem_id = ?`);
    const successorsRead = this.db.prepare(`SELECT ${WORK_ITEM_COLUMNS} FROM queue_items WHERE handed_off_from = ? AND destination_session = ?`);
    const workItemById = (id: string) => { const row = workItemRead.get(id) as WorkItemRow | undefined; return row ? workItemOfRow(row) : null; };
    for (const r of blockedRows) {
      const closed = workItemById(input.qitemId);
      const waiting = workItemById(r.qitem_id);
      const successors = input.terminalState === "handed-off" && closed
        ? (successorsRead.all(input.qitemId, closed.handedOffTo ?? "") as WorkItemRow[]).map(workItemOfRow) : [];
      // The shared rule: a wait follows the work to a live successor that someone else holds; otherwise it ends.
      const outcome = closed && waiting
        ? decideBlockerClosed({ closed: { ...closed, state: input.terminalState as QueueState }, waiting, successors })
        : { kind: "release" as const };
      dependentEvents.push(this.releaseOrRebindWaiter(r, { closedRef: input.qitemId, expectBlockedOn: dependency, terminalState: input.terminalState,
        rebindTo: outcome.kind === "rebind" ? outcome.to : null, keepBackstop: false, actorSession: input.actorSession,
        identityProvenance: input.identityProvenance, ts: input.ts }));
    }
    return dependentEvents;
  }

  /** One waiting row's end of a wait whose blocker (`closedRef`) closed: moved on to `rebindTo`, or released to pending.
   *  The propagation above and a remote blocker's close (applyRemoteBlockerOutcome) both end a wait here, inside their
   *  own transaction; the row changes only while it still waits on `expectBlockedOn`. `keepBackstop`: a moved wait keeps
   *  the wake its owner armed (a remote blocker's close is read, never an event this daemon can arm on). */
  private releaseOrRebindWaiter(r: { qitem_id: string; destination_session: string }, input: {
    closedRef: string;
    expectBlockedOn: string;
    terminalState: string;
    rebindTo: string | null;
    keepBackstop: boolean;
    actorSession: string;
    identityProvenance: string | null;
    ts: string;
  }): PersistedEvent {
    const fenced = (sql: string, ...args: unknown[]): void => {
      if (this.db.prepare(`${sql} WHERE qitem_id = ? AND state = 'blocked' AND blocked_on = ?`).run(...args, r.qitem_id, input.expectBlockedOn).changes !== 1) {
        throw new QueueRepositoryError("qitem_state_changed", `qitem ${r.qitem_id} no longer waits on ${input.expectBlockedOn}; nothing was written`);
      }
    };
    if (input.rebindTo !== null) {
      // Onward custody is a changed blocker. Returning to the waiting owner
      // below is the result arrival that actually resumes its continuation.
      const oldWake = this.wakeRepo.getStatus(r.qitem_id);
      fenced("UPDATE queue_items SET blocked_on = ?, ts_updated = ?", input.rebindTo, input.ts);
      const rebound = this.transitionLog.append({ qitemId: r.qitem_id, state: "blocked", actorSession: input.actorSession,
        transitionNote: `blocker custody moved from ${input.closedRef} to ${input.rebindTo}`,
        identityProvenance: input.identityProvenance });
      const jobs = this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db);
      // A queue-wait timer (--wake-after with --wake-max) follows the blocker to its successor. A plain --wake-after reminder is about
      // this row, not its blocker: while it's live it stays as it is, due when the person asked for it.
      const timerJob = oldWake?.kind === "timer" ? jobs.getById(oldWake.ref) : null;
      const retainedTimer = !!timerJob && (retargetQueueWait(this.db, jobs, timerJob.jobId, input.rebindTo, id => this.isPersonAddress(id))
        || (timerJob.state === "active" && !isQueueWait(timerJob.specYaml)));
      if (!input.keepBackstop) {
        if (!retainedTimer) this.retireParkGeneratedTimer(r.qitem_id, "blocker_custody_moved");
        this.wakeRepo.record({ transitionId: rebound.transitionId, qitemId: r.qitem_id, phase: "armed",
          kind: retainedTimer ? "timer" : "blocker", ref: retainedTimer ? oldWake!.ref : input.rebindTo, deliveryStatus: null });
      }
      const event = this.eventBus.persistWithinTransaction({ type: "queue.updated", qitemId: r.qitem_id,
        fromState: "blocked", toState: "blocked", closureReason: null, closureTarget: null,
        actorSession: input.actorSession, summary: this.getById(r.qitem_id)?.summary ?? null });
      this.eventBus.registerPersistedWithinActiveEnvelope(event);
      return event;
    }
    fenced("UPDATE queue_items SET state = 'pending', blocked_on = NULL, ts_updated = ?", input.ts);
    const resumeTransition = this.transitionLog.append({
      qitemId: r.qitem_id,
      state: "pending",
      actorSession: input.actorSession,
      transitionNote: `auto-unparked: blocker ${input.closedRef} reached terminal state '${input.terminalState}'`,
    });

    // OPR.0.5.8.1 S1b — AUTO-UNPARK. A row parked with `--on X --wake-after 20m`
    // carries BOTH a blocker and a timer; when X completes this unparks the row
    // directly, so without this the blocker did its job and the timer still fired
    // afterwards at a row that was no longer parked.
    this.retireParkGeneratedTimer(r.qitem_id, "park_ended:auto-unparked");
    const wakeIntentId = this.stageAutoUnparkWakeIntent({
      qitemId: r.qitem_id,
      destinationSession: r.destination_session,
      fromSession: input.actorSession,
      identityProvenance: input.identityProvenance,
      blockerQitemId: input.closedRef,
      resumeTransitionId: resumeTransition.transitionId,
    });
    if (wakeIntentId) this.deliverWakeIntentAfterCommit(wakeIntentId);
    const dependentEvent = this.eventBus.persistWithinTransaction({
      type: "queue.updated",
      qitemId: r.qitem_id,
      fromState: "blocked",
      toState: "pending",
      closureReason: null,
      closureTarget: null,
      actorSession: input.actorSession,
      summary: this.getById(r.qitem_id)?.summary ?? null,
    });
    this.eventBus.registerPersistedWithinActiveEnvelope(dependentEvent);
    return dependentEvent;
  }

  /**
   * A waiting row's blocker on another host (`expectBlockedOn`, `host:<hostId>/<qitemId>`) was read closed (`remote`).
   * The wait ends or moves as a local blocker's close would (decideBlockerClosed, the rule the hub shares): onto the one
   * live successor the handoff made on that host when someone else holds it, else released. A handoff to another host
   * names its successor there (`onward`): one on this daemon is checked here as a local successor would be; one on another
   * registered host is waited on in turn, and read by the next check. A successor on that host that was handed off again
   * or canceled is waited on too: the next check reads it, and follows its own. One on this daemon that is held for a transfer to another
   * host keeps the wait where it is: the transfer closes that copy without ending the waits on it. Written only while the row still waits on the ref
   * that was read, in the park it was in when the read went out (`parkTransitionId`, its newest transition then), and isn't
   * held for a transfer to another host, in one transaction: a second application, a claim, a resolve, a new park in
   * between (on the same ref too) or a transfer writes nothing.
   */
  applyRemoteBlockerOutcome(input: { qitemId: string; expectBlockedOn: string; parkTransitionId: number; remote: RemoteBlockerItem;
    onward?: { localId: string } | { ref: string } | null; actorSession?: string }): { applied: boolean } {
    const ref = parseHostBlockerRef(input.expectBlockedOn);
    // A handoff decides nothing without the rows it made on that host (the read gives them, or null when that host didn't).
    if (!ref || isBlockerLive(input.remote.state) || (input.remote.state === "handed-off" && !input.remote.successors)) return { applied: false };
    const events: PersistedEvent[] = [];
    const applied = this.db.transaction(() => {
      const row = this.getById(input.qitemId, { waiting: false });
      if (!row || row.state !== "blocked" || row.blockedOn !== input.expectBlockedOn
        || this.newestTransitionId(row.qitemId) !== input.parkTransitionId || this.transferFence(row.qitemId)) return false;
      // A session on another host is another seat: that host's sessions are named with it (`<session>@<host>`, as a
      // cross-host handoff target is), so none of them is ever the waiting row's owner here.
      const work = (item: { qitemId: string; state: string; destinationSession: string; handedOffTo?: string | null }, host?: string): WorkItem => ({
        id: item.qitemId, state: item.state as QueueState, source: "", destination: host ? `${item.destinationSession}@${host}` : item.destinationSession,
        body: "", blockedOn: null, closureReason: null, closureTarget: null,
        handedOffTo: item.handedOffTo && host ? `${item.handedOffTo}@${host}` : item.handedOffTo ?? null, handedOffFrom: null, claimedBy: null });
      const decide = (closed: WorkItem, successors: WorkItem[]) => decideBlockerClosed({ closed, waiting: work(row), successors,
        isPerson: (id) => this.isPersonAddress(id) });
      // A successor there that was handed off again, or canceled (as a finished queue transfer closes its copy), is waited
      // on: the next check reads that row, which says whether the work went on. The only row the handoff made is its
      // successor, even when a destination fallback moved it to another session.
      const made = (input.remote.successors ?? [])
        .map((s) => work(s.state === "handed-off" || s.state === "canceled" ? { ...s, state: "pending" } : s, ref.hostId));
      const closed = work(input.remote, ref.hostId);
      const onSameHost = decide(made.length === 1 ? { ...closed, handedOffTo: made[0]!.destination } : closed, made);
      let rebindTo = onSameHost.kind === "rebind" ? hostBlockerRef(ref.hostId, onSameHost.to) : null;
      const onward = input.onward;
      if (!rebindTo && onward && "ref" in onward) rebindTo = onward.ref;
      else if (!rebindTo && onward && "localId" in onward) {
        if (this.transferFence(onward.localId)) return false;
        const local = this.getById(onward.localId, { waiting: false });
        // A handoff to this host names the session here it went to: compared as one of this host's. The row was identified
        // by its chain of record, so it is the handoff's successor even when a destination fallback moved it to another
        // session; whether it is live and held by someone else is still the shared rule's to decide.
        const here = local ? decide({ ...work(input.remote), handedOffTo: local.destinationSession }, [work(local)]) : null;
        rebindTo = here?.kind === "rebind" ? here.to : null;
      }
      events.push(this.releaseOrRebindWaiter({ qitem_id: row.qitemId, destination_session: row.destinationSession }, {
        closedRef: input.expectBlockedOn, expectBlockedOn: input.expectBlockedOn, terminalState: input.remote.state, rebindTo,
        keepBackstop: true, actorSession: input.actorSession ?? "daemon@kernel", identityProvenance: null, ts: new Date().toISOString() }));
      return true;
    })();
    for (const event of events) this.eventBus.notifySubscribers(event);
    return { applied };
  }

  getParkWakeStatus(qitemId: string): ParkWakeStatus | null {
    return this.wakeRepo.getStatus(qitemId);
  }

  /** Read a parked row and its wake in one synchronous database snapshot. */
  getParkSnapshot(qitemId: string): { item: QueueItem | null; wake: ParkWakeStatus | null } {
    return this.db.transaction(() => ({
      item: this.getById(qitemId),
      wake: this.wakeRepo.getStatus(qitemId),
    }))(); // not deferred: getById's waiting view runs seat-activity arbitration, which can emit an event
  }

  /** For parked diagnosis only (see QueueWakeRepository.servedByOwnRepeatingReminder). */
  parkWakeServedByOwnReminder(qitemId: string): boolean {
    return this.wakeRepo.servedByOwnRepeatingReminder(qitemId);
  }

  /** Park timers a seat swap keeps: each is still its blocked row's current wake and still targets the
   *  row's owner (see QueueWakeRepository.currentParkTimerIds). */
  currentParkTimerIds(): string[] {
    return this.wakeRepo.currentParkTimerIds();
  }

  /** Generated jobs end when neither their original park nor an unfired
   *  attachment still owns them. Standalone operator jobs keep their lifecycle. */
  resolveWatchdogPreDeliveryTerminalReason(jobId: string): string | null {
    const targets = this.wakeRepo.findQitemsByGeneratedTimer(jobId);
    if (targets.length === 0) return null;
    if (this.wakeRepo.findCurrentQitemsByGeneratedTimer(jobId).some(({ qitemId }) => !this.transferFence(qitemId))) return null;
    if (this.wakeRepo.findLiveQitemsByAttachedWatchdog(jobId).some(({ qitemId }) => !this.transferFence(qitemId))) return null;
    return "park_timer_target_terminal";
  }

  /** Delivery-time companion to {@link resolveWatchdogPreDeliveryTerminalReason}: true only when every row this
   *  generated timer was armed for has left its park for good — closed, or fenced by a transfer. A row that is
   *  still open is live work even when its wait moved to a different timer, so a reminder already under way that
   *  names it was not refused for the park's sake and must not be recorded as a failure. */
  watchdogReminderSuperseded(jobId: string): boolean {
    const targets = this.wakeRepo.findQitemsByGeneratedTimer(jobId);
    if (targets.length === 0) return false;
    // A live attachment keeps the reminder legitimate even when the timer's origin moved on (its text is rewritten).
    if (this.wakeRepo.findLiveQitemsByAttachedWatchdog(jobId).some(({ qitemId }) => !this.transferFence(qitemId))) return false;
    return targets.every(({ qitemId, state }) => !!this.transferFence(qitemId) || !isBlockerLive(state));
  }

  /** A shared timer can outlive its fenced origin, but its original message belongs to that row. */
  resolveSharedParkReminder(jobId: string): string | null {
    // #1933: an origin whose timer was deliberately cleared is no longer this job's park either.
    if (!this.wakeRepo.findQitemsByGeneratedTimer(jobId).some(({ qitemId }) => this.transferFence(qitemId)
      || this.wakeRepo.clearedTimer(qitemId, jobId))) return null;
    const local = this.wakeRepo.findLiveQitemsByAttachedWatchdog(jobId)
      .filter(({ qitemId }) => !this.transferFence(qitemId))
      .map(({ qitemId }) => qitemId).sort();
    return `Shared wake timer fired for parked work:\n${local.map(id => `- ${id}`).join("\n")}`;
  }

  /** A usage-limit blocker's timer is a time event with no recipient: the blocker is addressed to `wake-ladder@<rig>`,
   *  which no seat carries, so an input delivery can never succeed (#3704). When every row this job currently wakes is
   *  such a blocker, its due fire is recorded here, before transport: the blocker resolves once and its dependents are
   *  released. Returns the job's terminal reason, or null to keep the send path. */
  fireUsageLimitTimerWithoutDelivery(jobId: string): string | null {
    const targets = this.wakeRepo.findBlockedQitemsByWatchdog(jobId, true).filter(({ qitemId }) => !this.transferFence(qitemId));
    if (targets.length === 0
      || !targets.every(({ qitemId }) => this.getById(qitemId)?.tags?.includes(USAGE_LIMIT_BLOCKER_TAG))) return null;
    this.recordWatchdogWakeAttempt(jobId, "no-recipient");
    return "usage_limit_expiry_fired";
  }

  /** OPR.0.7.0.12 — the current park's recorded continuation, bounded (see the transition log). */
  currentParkContinuation(qitemId: string): string | null {
    return this.transitionLog.currentParkContinuation(qitemId);
  }

  listTransitions(qitemId: string): Array<ReturnType<QueueTransitionLog["listForQitem"]>[number] & { wake?: ReturnType<QueueWakeRepository["getForTransition"]> }> {
    return this.transitionLog.listForQitem(qitemId).map((transition) => {
      const wake = this.wakeRepo.getForTransition(transition.transitionId);
      return wake ? { ...transition, wake } : transition;
    });
  }

  /** Read note-only transitions in the current claim, in log order even when timestamps tie. */
  notesSinceClaim(item: Pick<QueueItem, "qitemId" | "destinationSession" | "state">) {
    if (item.state === "pending" || !isBlockerLive(item.state)) return null;

    let previousState: string | undefined;
    let claimed = false;
    let holder: string | undefined;
    let count = 0;
    let latest: QueueNote | undefined;
    let ambiguousCount = 0;
    let latestAmbiguous: QueueNote | undefined;
    for (const { actorSession, state, transitionNote, closureReason, ts } of this.transitionLog.noteHistory(item.qitemId)) {
      const from = previousState;
      previousState = state;
      if (state === "pending" || !isBlockerLive(state) || actorSession === FALLBACK_ACTOR) {
        claimed = false;
      } else if (state === "in-progress" && from !== undefined && from !== "in-progress"
        && (!claimed || (transitionNote === "claimed" && !(from === "blocked" && holder !== undefined && this.isSameSession(actorSession, holder))))) {
        // An update to in-progress can start work without a claimed_at stamp, including on reopen.
        // The existing holder resuming a blocked row by claiming it keeps its window, as `update` does.
        claimed = true;
        holder = actorSession;
        count = 0;
        latest = undefined;
        ambiguousCount = 0;
        latestAmbiguous = undefined;
        continue;
      }
      if (!claimed || state !== from || closureReason !== null || !transitionNote?.trim()
        || actorSession === "system" || this.isQueueBookkeepingActor(actorSession)
        || this.isSameSession(actorSession, item.destinationSession)) continue;

      const note = { actorSession, ts, transitionNote };
      if (couldBeQueueNoteReceipt(note)) {
        ambiguousCount++;
        latestAmbiguous = note;
      } else {
        count++;
        latest = note;
      }
    }

    if (!claimed || (!latest && !latestAmbiguous)) return null;
    return {
      count,
      ...(latest ? { latest: notePreview(latest) } : {}),
      ...(latestAmbiguous ? { ambiguous: {
        kind: "note-or-receipt",
        count: ambiguousCount,
        latest: notePreview(latestAmbiguous),
      } } : {}),
    };
  }

  /** The transition that closed a row: the first of the trailing run in its current closed state.
   *  Later notes and delivery receipts on a closed row repeat that state, so the latest transition
   *  is not the close. Null while the row is still active (pending, in-progress, blocked). */
  closingTransition(qitemId: string, currentState: string): ReturnType<QueueTransitionLog["listForQitem"]>[number] | null {
    if (isBlockerLive(currentState)) return null;
    const transitions = this.transitionLog.listForQitem(qitemId);
    let closing = null;
    let i = transitions.length - 1;
    for (; i >= 0 && transitions[i]!.state === currentState; i--) closing = transitions[i]!;
    // A history containing only late notes does not establish who closed the work. A closure record or an observed
    // boundary from another state does; do not credit the first surviving note's writer when that boundary is missing.
    if (closing && closing.closureReason === null && i < 0) return null;
    return closing;
  }

  /** Read-only scope-aware RECENT projection. Normalization and its hard cap
   * live with the append-only transition log; the repository owns the public
   * queue-domain door. */
  listRecentTransitions(scope: RecentQueueTransitionScope | string, limit = DEFAULT_RECENT_TRANSITIONS_LIMIT): ReturnType<QueueTransitionLog["listRecent"]> {
    return this.transitionLog.listRecent(typeof scope === "string" ? { kind: "rig", rig: scope } : scope, limit);
  }

  /** The parked row an ordinary due park timer reminds about, when its reminder may share one message with other
   *  reminders due for the same seat in the same scheduler pass: a one-shot `--wake-after` timer serving exactly one
   *  live parked row, carrying its default message. Null keeps the reminder's own send: a custom message, a shared
   *  or attached watchdog, a repeating wait and a provider-limit timer each deliver as before. The entry carries the
   *  current park's recorded continuation, or null, for the wake's preview. */
  parkReminderDigestEntry(jobId: string, message: string): { qitemId: string; summary: string | null; continuation: string | null } | null {
    const generated = this.wakeRepo.findCurrentQitemsByGeneratedTimer(jobId);
    const bound = this.wakeRepo.findBlockedQitemsByWatchdog(jobId, true);
    if (generated.length !== 1 || bound.length !== 1 || bound[0]!.qitemId !== generated[0]!.qitemId) return null;
    const row = this.getById(generated[0]!.qitemId);
    if (!row || this.transferFence(row.qitemId) || row.state !== "blocked" || row.tags?.includes(USAGE_LIMIT_BLOCKER_TAG)) return null;
    const job = (this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db)).getById(jobId);
    if (!job || job.policy !== "periodic-reminder" || isQueueWait(job.specYaml)) return null;
    if (message !== defaultParkWakeMessage(row.qitemId)) return null;
    return { qitemId: row.qitemId, summary: row.summary ?? null, continuation: this.currentParkContinuation(row.qitemId) };
  }

  /** The parked rows of `owner` whose current park this job wakes (QueueWakeRepository.findCurrentParkRowsByWatchdog):
   *  at a queue-only seat the reminder is noted on them, never another row (#3076). */
  /** Whether the watchdog job is a timer a park generated (`findQitemsByGeneratedTimer`), owed only while its rows are parked.
   *  An operator's own periodic reminder isn't one, even when rows were attached to it (`--wake-watchdog`): while an
   *  attachment is current its rows are found as parked, and once it ends the reminder is its own recurring duty again
   *  (`isScheduledDuty`). */
  isParkWakeJob(jobId: string): boolean {
    return this.wakeRepo.findQitemsByGeneratedTimer(jobId).length > 0;
  }

  parkedRowsOwnedBy(jobId: string, owner: string): string[] {
    return this.wakeRepo.findCurrentParkRowsByWatchdog(jobId, owner).filter(id => !this.transferFence(id));
  }

  /** Notes a queue-only seat's park wake on each parked row it is about (#3076), in one transaction, each only while
   *  the row is still `owner`'s and its current park is still the job's; nothing is typed. Returns the rows noted. */
  noteParkedRows(owner: string, notes: Array<{ qitemId: string; jobId: string; note: string }>, recordDelivery?: () => void): string[] {
    // Each job's eligible rows are read once per call, inside the transaction: a note keeps its row blocked and parked
    // by the same job, so it can't change what a later note of the same job finds.
    const eligible = new Map<string, Set<string>>();
    const parkedBy = (jobId: string): Set<string> => {
      let rows = eligible.get(jobId);
      if (!rows) eligible.set(jobId, rows = new Set(this.parkedRowsOwnedBy(jobId, owner)));
      return rows;
    };
    const written = this.db.transaction(() => {
      const result = notes.flatMap(({ qitemId, jobId, note }) => {
        if (!parkedBy(jobId).has(qitemId)) return [];
        this.transitionLog.append({ qitemId, state: "blocked", actorSession: "watchdog@system", transitionNote: note });
        return [{ qitemId, event: this.eventBus.persistWithinTransaction({ type: "queue.updated", qitemId, fromState: "blocked", toState: "blocked",
          closureReason: null, closureTarget: null, actorSession: "watchdog@system", summary: this.getById(qitemId)?.summary ?? null }) }];
      });
      if (result.length) recordDelivery?.();
      return result;
    }).immediate();
    for (const { event } of written) this.eventBus.notifySubscribers(event);
    return written.map(({ qitemId }) => qitemId);
  }

  /** Notes a later occurrence of a watchdog job on its earlier cold row at a queue-only seat (#3076), while that row is
   *  open (pending, in progress or blocked, claimed or not): the reminder is already in the queue, so no second row. The
   *  row is chosen and noted in one write transaction, so a close can't land between them. Returns the row's id, or null. */
  noteOpenWatchdogRow(jobId: string, destinationSession: string, note: string, recordDelivery?: (qitemId: string) => void): string | null {
    const noted = this.db.transaction(() => {
      const row = this.db.prepare(
        `SELECT qitem_id FROM queue_items
          WHERE destination_session = ? AND state IN ('pending', 'in-progress', 'blocked') AND source_session = 'watchdog@system'
            AND tags IS NOT NULL AND json_valid(tags)
            AND EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value = 'queue-only')
            AND EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value = ?)
          ORDER BY ts_created DESC, rowid DESC LIMIT 1`,
      ).get(destinationSession, `watchdog-job:${jobId}`) as { qitem_id: string } | undefined;
      if (!row) return null;
      const written = this.updateInTransactionalContext({ qitemId: row.qitem_id, actorSession: "watchdog@system", transitionNote: note });
      recordDelivery?.(row.qitem_id);
      return { qitemId: row.qitem_id, ...written };
    }).immediate();
    if (!noted) return null;
    for (const event of noted.persistedEvents) this.eventBus.notifySubscribers(event);
    return noted.qitemId;
  }

  /** Called by the watchdog engine after the delivery attempt is durably
   *  audited. The queue transition records that attempt independently of
   *  whether the HELD row's owner consumed it. At a queue-only seat (#3076), `receipt.targetSession`, nothing is
   *  written on that seat's rows here: the delivery already noted the rows its reminder was about, and their fire is
   *  recorded on that note; a row of the seat it didn't note (parked again with no wake of its own) wasn't that
   *  reminder's. Another owner's row bound to the job says what the reminder became (`receipt.queuedQitemId`). */
  recordWatchdogWakeAttempt(jobId: string, deliveryStatus: string, retryAt?: string,
    receipt?: { queuedQitemId?: string; targetSession?: string }): void {
    const bindings = this.wakeRepo.findBlockedQitemsByWatchdog(jobId);
    if (bindings.length === 0) return;
    // Both receipt ownership and timer lifecycle follow the current park.
    const targets = this.wakeRepo.findBlockedQitemsByWatchdog(jobId, true).filter(({ qitemId }) => !this.transferFence(qitemId));
    const queueOnlySeat = !retryAt && isQueueOnlyDeliveryCode(deliveryStatus) ? receipt?.targetSession : undefined;
    const noteOfDelivery = queueOnlySeat === undefined ? null : this.db.prepare(
      `SELECT t.transition_id FROM queue_transitions t
        WHERE t.qitem_id = ? AND t.actor_session = 'watchdog@system' AND substr(t.transition_note, 1, length(?)) = ?
          AND t.transition_id > (SELECT MAX(a.transition_id) FROM queue_transition_wakes a WHERE a.qitem_id = t.qitem_id AND a.phase = 'armed')
          AND NOT EXISTS (SELECT 1 FROM queue_transition_wakes w WHERE w.transition_id = t.transition_id)
        ORDER BY t.transition_id DESC LIMIT 1`,
    );
    const recordFired = ({ qitemId, kind }: (typeof targets)[number]): PersistedEvent | null => {
      if (noteOfDelivery && this.getById(qitemId)?.destinationSession === queueOnlySeat) {
        const noted = noteOfDelivery.get(qitemId, parkedRowNotePrefix(jobId), parkedRowNotePrefix(jobId)) as { transition_id: number } | undefined;
        if (noted) this.wakeRepo.record({ transitionId: noted.transition_id, qitemId, phase: "fired", kind, ref: jobId, deliveryStatus });
        return null;
      }
      const transition = this.transitionLog.append({
        qitemId,
        state: "blocked",
        actorSession: "watchdog@system",
        transitionNote: retryAt ? `park wake failed: watchdog ${jobId}; delivery=${deliveryStatus}; occurrence remains owed; retry at ${retryAt}` : deliveryStatus === "retained"
          ? `park wake retained: watchdog ${jobId}; not delivered; blocked work unchanged`
          : deliveryStatus === QUEUED_AS_ROW || deliveryStatus === NOTED_ON_QUEUED_ROW
            ? queuedAsRowNote(jobId, deliveryStatus, receipt?.queuedQitemId)
          : `park wake fired: watchdog ${jobId}; delivery=${deliveryStatus}; awaiting owner consumption`,
      });
      if (!retryAt) this.wakeRepo.record({
        transitionId: transition.transitionId,
        qitemId,
        phase: "fired",
        kind,
        ref: jobId,
        deliveryStatus,
      });
      return this.eventBus.persistWithinTransaction({
        type: "queue.updated",
        qitemId,
        fromState: "blocked",
        toState: "blocked",
        closureReason: null,
        closureTarget: null,
        actorSession: "watchdog@system",
        summary: this.getById(qitemId)?.summary ?? null,
      });
    };
    const usageLimitBlockers = targets.filter(({ qitemId }) =>
      this.getById(qitemId)?.tags?.includes(USAGE_LIMIT_BLOCKER_TAG),
    );
    // OPR.0.5.8.1 S1b — a park-generated timer is ONE-SHOT. `periodic-reminder`
    // repeats every intervalSeconds forever, so an unstopped park timer wakes its
    // owner again at +2 intervals, +3, indefinitely.
    //
    // The provider-limit path below already ends its job after firing; that
    // behaviour is UNCHANGED by this repair and pinned as unchanged. This widens
    // the same act to ordinary park timers, without their blocker resolution —
    // resolving the blocker is a provider-limit outcome, not a timer one.
    const parkGeneratedTimer = this.wakeRepo.findCurrentQitemsByGeneratedTimer(jobId).length > 0;
    const events = this.db.transaction(() => {
      const firedEvents = targets.map(recordFired).filter((event): event is PersistedEvent => event !== null);
      if (retryAt || deliveryStatus === "retained") return firedEvents;
      if (usageLimitBlockers.length === 0) {
        const jobsRepo = this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db);
        if (parkGeneratedTimer && !backOffQueueWait(jobsRepo, jobId, deliveryStatus)) {
          jobsRepo.markTerminal(
            jobId,
            "park_timer_fired_once",
          );
        } else if (!parkGeneratedTimer) {
          // A one-shot generated job whose original park has ended and whose last attachment this attempt just
          // consumed is retired now, not at its next check: while it stayed active, --wake-watchdog could attach
          // another task to it. Repeating (queue-wait) jobs keep their own lifecycle.
          const job = jobsRepo.getById(jobId);
          if (job && !isQueueWait(job.specYaml)) {
            const reason = this.resolveWatchdogPreDeliveryTerminalReason(jobId);
            if (reason) jobsRepo.markTerminal(jobId, reason);
          }
        }
        return firedEvents;
      }

      (this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db)).markTerminal(
        jobId,
        "usage_limit_expiry_fired",
      );
      const resolutionEvents = usageLimitBlockers.flatMap(({ qitemId }) =>
        this.updateInTransactionalContext({
          qitemId,
          actorSession: "watchdog@system",
          state: "done",
          closureReason: "no-follow-on",
          transitionNote: `provider-limit timer ${jobId} reached its expiry; resolving the shared blocker once`,
        }).persistedEvents,
      );
      return [...firedEvents, ...resolutionEvents];
    })();
    for (const event of events) {
      if (!this.eventBus.registerPersistedWithinActiveEnvelope(event)) this.eventBus.notifySubscribers(event);
    }
  }

  /** Close a direct human request and retain its typed answer in the same transaction.
   * A thread reply has no question id: store it under the first unanswered question only,
   * preserving earlier clicks and leaving the other questions unanswered. A completed
   * button set is already final; its resolve continuation must not overwrite those answers.
   */
  resolveDirectHumanReply(input: { qitemId: string; actorSession: string; decision: string; primaryUser?: boolean;
    /** The answering person's identity (a Slack reply's `gateway:slack:v1` and entity id), for a close with no committed answer. */
    identityProvenance?: string | null; identityPrincipal?: string | null;
    /** Mission Control's answer to a decision parked on a person (recordHumanAnswer's `park`): the park closes with it, in this
     *  close's transaction, while it still stands, and its answers are that park's. */
    park?: { key: string; blockedOn: string } }): boolean {
    const passed = this.passRunnerAnswerToDecider(input);
    if (passed !== null) return passed;
    let mine = true;
    const result = this.db.transaction(() => {
      const item = this.getById(input.qitemId);
      // A park's answer closes only the park it answered: still blocked on that blocker, and still that park (its key, read
      // here in the close's own transaction). The answer's return awaits its delivery, and the asker can resume or park its
      // next question meanwhile; then this closes nothing: the answer already went back, and a later question stays waiting.
      const park = input.park && item?.state === "blocked" && item.blockedOn === input.park.blockedOn
        && this.currentParkKey(item.qitemId) === input.park.key ? input.park.key : undefined;
      if (input.park && !park) return null;
      if ((item?.state !== "pending" && !park) || !item || item.humanIntent === "update" || item.relayedAnswers
        || (!this.answersAsk(item, input.actorSession) && !input.primaryUser)
        || !this.isPersonAddress(item.destinationSession)) return null;
      // One answer per ask (per park, for a park): another person's committed return is the answer, so the ask closes as
      // theirs, with their words, and this caller's don't settle it (false tells the caller so).
      const winner = this.committedAnswerFromAnother(item.qitemId, input.actorSession, park);
      if (winner) {
        mine = false;
        const questions = item.humanQuestions ?? [];
        const decision = questions.length && unansweredQuestions(questions, item.humanAnswers ?? {}).length === 0
          ? formatHumanAnswers(questions, item.humanAnswers ?? {}).join("; ") : humanAnswerText(winner.body);
        return this.closeDirectAsk(item, winner.sourceSession, decision, !this.answersAsk(item, winner.sourceSession),
          this.answerIdentity(winner.qitemId));
      }
      // An answer kept on the ask (its source's rig isn't known here) is its committed answer the same way: the ask closes
      // as that person's, with their words, whoever completes it, and false tells another caller theirs didn't settle it.
      const kept = this.keptAnswer(item.qitemId, park);
      if (kept) {
        mine = kept.actorSession === input.actorSession;
        const questions = item.humanQuestions ?? [];
        const decision = questions.length && unansweredQuestions(questions, item.humanAnswers ?? {}).length === 0
          ? formatHumanAnswers(questions, item.humanAnswers ?? {}).join("; ") : kept.words;
        return this.closeDirectAsk(item, kept.actorSession, decision,
          mine ? input.primaryUser === true : !this.answersAsk(item, kept.actorSession),
          mine ? { provenance: input.identityProvenance ?? null, principal: input.identityPrincipal ?? null } : { provenance: null, principal: null });
      }
      // A close that consumes this caller's own committed answer carries that answer's identity too, so attribution doesn't
      // depend on who completes it. Only a close with no committed answer takes the caller's.
      const own = park ? this.currentEpisodeAnswer(item.qitemId, input.actorSession, park)
        : this.getHumanAnswer(item.qitemId, input.actorSession, { primaryUser: input.primaryUser === true });
      return this.closeDirectAsk(item, input.actorSession, input.decision, input.primaryUser === true,
        own ? this.answerIdentity(own.qitemId) : { provenance: input.identityProvenance ?? null, principal: input.identityPrincipal ?? null });
    })();
    if (!result) return false;
    for (const event of result.persistedEvents) {
      if (!this.eventBus.registerPersistedWithinActiveEnvelope(event)) this.eventBus.notifySubscribers(event);
    }
    return mine;
  }

  /** A runner's permission ask its person answered, where an agent can decide while the runner waits on it: their answer
   *  (a choice, or their words) stays on the ask, and the ask is handed to that agent to decide, never closed with it. The
   *  runner reads pending until the agent decides (`rig seat decide-permission`), or the person uses a direct control.
   *  Null when this doesn't apply (no decider, or another person's answer settles it), and the ask closes as before. */
  private passRunnerAnswerToDecider(input: { qitemId: string; actorSession: string; decision: string; primaryUser?: boolean; identityProvenance?: string | null }): boolean | null {
    const item = this.getById(input.qitemId);
    if (!this.permissionDecider || item?.state !== "pending" || !runnerPermissionOrigin(item) || item.humanIntent === "update"
      || (!this.answersAsk(item, input.actorSession) && !input.primaryUser) || !this.isPersonAddress(item.destinationSession)
      || this.committedAnswerFromAnother(item.qitemId, input.actorSession)) return null;
    // A seat's own native prompt (slice 15): a pick of an offered option, or a plain yes or no, is the person's own answer to
    // it, relayed as they gave it, with no agent in between; it closes the ask as theirs (the direct reply below). Only their
    // words go on to the receiving agent, to judge against the exact action.
    // Words that came by text are the exception: a text is easily mistyped or autocorrected, so even a plain yes goes to
    // the receiving agent to judge (or is kept on the ask); the prompt stays open until someone decides explicitly.
    if (nativePermissionHook(item) && input.identityProvenance !== TEXT_PROVENANCE) {
      const picked = item.humanAnswers?.[(this.permissionQuestionsFor(item) ?? [])[0]?.id ?? "permission"];
      const offered = (this.permissionQuestionsFor(item) ?? [])[0]?.options.map((option) => option.id) ?? [];
      if ((typeof picked === "string" && offered.includes(picked)) || plainYesOrNo(input.decision) !== null) return null;
    }
    // The requester is the runner seat that asked: the first row of the request, whoever handed it on since.
    let root: QueueItem = item;
    for (let hops = 0; root.handedOffFrom && hops < 10; hops++) {
      const before = this.getById(root.handedOffFrom);
      if (!before || !runnerPermissionOrigin(before)) break;
      root = before;
    }
    let chosen: { session: string; describe?: string } | null;
    try { chosen = this.permissionDecider(item, root.sourceSession); } catch { chosen = null; }
    const decider = chosen?.session ?? null;
    if (!decider || !this.validateRig(decider)) return this.keepRunnerAnswer(item, input.actorSession, input.decision, root.sourceSession);
    this.db.transaction(() => { this.placeTypedReply(item, input.decision); })();
    const answered = this.getById(item.qitemId) ?? item;
    const question = (this.permissionQuestionsFor(answered) ?? [])[0];
    const answer = question ? answered.humanAnswers?.[question.id] : undefined;
    const said = typeof answer === "string" ? `chose "${question?.options.find((o) => o.id === answer)?.label ?? answer}" (option ${answer})`
      : answer && typeof answer === "object" && "text" in answer ? `wrote "${String(answer.text).trim()}"`
      : "answered without a choice or words";
    const person = input.actorSession;
    // Who to ask back: the person who answered when OpenRig can name them, else the person the request went to.
    const unattributed = person === UNATTRIBUTED_ACTOR;
    const askBack = (unattributed ? null : this.reachablePerson(person)) ?? this.reachablePerson(item.destinationSession);
    // A handoff that fails after persisting its events rolls them back with its savepoint: discardOnThrow takes their
    // tokens out of the caller's notify envelope too, so the kept answer below still commits.
    try { this.eventBus.discardOnThrow(() => this.handoffNow({
      qitemId: item.qitemId, fromSession: person, toSession: decider,
      summary: `Decide: ${item.summary ?? "a runner's permission request"} (${person} answered)`,
      transitionNote: `runner-permission-answer-passed: ${person}'s answer goes to ${decider}, the receiving agent, to decide while the runner waits`,
      body: [
        `${person} answered ${item.sourceSession}'s permission request ${item.qitemId}: they ${said}. Its runner is waiting on your decision: nothing is permitted or refused until you decide.`,
        "",
        `- **Question:** ${question?.question ?? "Allow this tool call?"}`,
        "- **Options:**",
        ...(question?.options ?? []).map((o) => `  - ${o.label} (${o.id})`),
        "",
        `Their whole answer is recorded on the request: rig queue show ${answered.qitemId} --full.`,
        `Decide with: rig seat decide-permission ${item.qitemId} --option <id> --reason "<why>"`,
        `- **Who's who:** ${root.sourceSession} is the agent asking to run the tool; ${item.destinationSession} is the person it asked; ${person} answered.`,
        ...(unattributed ? [terminalAnswerMeaning(UNATTRIBUTED_ACTOR)] : []),
        "Act on a clear answer at once: a clear yes or an allow click is the allow option, a clear no or a reject click the reject option. Don't ask them to confirm a clear answer.",
        "A condition is theirs to set and yours to judge: when this exact action plainly meets it, allow it; when it plainly doesn't, take the reject option with their words in your reason. Don't ask them to confirm a condition you can judge.",
        `${askBackRoute(askBack, UNATTRIBUTED_ACTOR, `request ${item.qitemId}`, "you can't tell what they meant, or whether this exact action meets their condition")} Then decide on what they answer.`,
        "Until it's decided (by you, or by anyone with that command), the runner keeps waiting, with no timeout that refuses it; if its turn ends first, nothing is sent.",
        RUNNER_CLOSE_WAITS,
      ].join("\n"),
    })); } catch (error) {
      // Kept, and committed with the answer's own write (a throw here would roll it back): the request stays open, and
      // the person is told it couldn't be passed on. Never a default permit.
      console.error(`[queue] a runner permission answer couldn't be handed to ${decider}; it's kept and the request stays open`, error);
      return this.keepRunnerAnswer(item, person, input.decision, root.sourceSession, decider);
    }
    // The person learns who decides and in what recorded state, so a delay is shown: one update per request.
    const toldId = runnerAnswerPassedNoticeId(item.qitemId);
    setImmediate(() => {
      // The request the person answered is what they'd judge (convention C3: a note to a person names its evidence).
      void this.create({ qitemId: toldId, sourceSession: root.sourceSession, destinationSession: person, humanIntent: "update",
        evidenceRef: `rig queue show ${root.qitemId}`,
        summary: `Your answer went to ${decider} to decide; ${root.sourceSession} is waiting`,
        body: [`Your answer to ${root.sourceSession}'s permission request ${root.qitemId} went to ${decider}, which decides it while ${root.sourceSession} waits. Nothing runs until it decides.`,
          ...(chosen?.describe ? [`Receiving agent: ${chosen.describe}`] : []),
          `To decide directly instead: rig seat decide-permission ${root.qitemId} --option <id>.`].join("\n") })
        .catch((error) => console.error(`[queue] the update for ${item.qitemId}'s decider wasn't written`, error));
    });
    return true;
  }

  /** An agent's decision on a runner's permission request, on the row that holds it now: the chosen option under its
   *  question, and the row closed done, in one transaction. False when the row isn't open any more. */
  recordPermissionDecision(input: { qitemId: string; actorSession: string; questionId: string; optionId: string; transitionNote: string;
    /** A native ask's decision in one line (what the harness's agent is told); kept as the row's resolution's last line. */
    resolution?: string }): boolean {
    const result = this.db.transaction(() => {
      const item = this.getById(input.qitemId);
      if (!item) return null;
      const answers: HumanAnswers = { ...item.humanAnswers, [input.questionId]: input.optionId };
      // A row closed without a decision (an agent's or a person's ordinary close): the decision is recorded on it, with
      // its own transition, over any kept answer (which the transition names); the runner's next read takes it.
      // (The caller read it first: a row already decided explicitly, withdrawn or stale never reaches here.)
      if (item.state === "done" || item.state === "failed") {
        this.db.prepare("UPDATE queue_items SET human_answers = ? WHERE qitem_id = ?").run(JSON.stringify(answers), item.qitemId);
        if (input.resolution) this.db.prepare("UPDATE queue_items SET resolution = ? WHERE qitem_id = ?")
          .run(item.resolution ? `${item.resolution}\n${input.resolution}` : input.resolution, item.qitemId);
        this.transitionLog.append({ qitemId: item.qitemId, state: item.state, actorSession: input.actorSession, transitionNote: input.transitionNote });
        // The row's state doesn't change, but its decision does: a runner waiting on this request reads it now, and
        // Steering refreshes.
        return { persistedEvents: [this.eventBus.persistWithinTransaction({ type: "queue.updated", qitemId: item.qitemId,
          fromState: item.state, toState: item.state, closureReason: null, closureTarget: null,
          actorSession: input.actorSession, summary: item.summary ?? null })] };
      }
      if (item.state !== "pending" && item.state !== "in-progress" && item.state !== "blocked") return null;
      this.db.prepare("UPDATE queue_items SET human_answers = ? WHERE qitem_id = ?").run(JSON.stringify(answers), item.qitemId);
      return this.updateInTransactionalContext({ qitemId: item.qitemId, actorSession: input.actorSession, state: "done",
        closureReason: "no-follow-on", transitionNote: input.transitionNote, ...(input.resolution ? { resolution: input.resolution } : {}) });
    })();
    if (!result) return false;
    for (const event of result.persistedEvents) {
      if (!this.eventBus.registerPersistedWithinActiveEnvelope(event)) this.eventBus.notifySubscribers(event);
    }
    return true;
  }

  /** No agent here can read a runner permission answer before the tool runs (none is set, or the only one is the seat
   *  asking): the person's answer, a click or words, is kept on the ask, the request stays pending, and the person is
   *  told once that the tool hasn't run and how to decide directly. Never a default permit, never read as a refusal. */
  private keepRunnerAnswer(item: QueueItem, person: string, decision: string, requester: string, unreachable?: string): boolean {
    this.db.transaction(() => { this.placeTypedReply(item, decision); })();
    const options = (this.permissionQuestionsFor(item) ?? [])[0]?.options ?? [];
    const receiptId = `qitem-runner-permission-kept-${item.qitemId.replace(/^qitem-runner-permission-/, "")}`;
    // After the answer's own write settles: one receipt per request (its id is the request's), told to who answered.
    setImmediate(() => {
      void this.create({ qitemId: receiptId, sourceSession: requester, destinationSession: person, humanIntent: "update",
        evidenceRef: `rig queue show ${item.qitemId}`,
        summary: `Your answer to ${requester}'s permission request is kept; the tool hasn't run`,
        body: [`Your answer to ${requester}'s permission request ${item.qitemId} is kept, and the request is still waiting: ${unreachable ? `it couldn't be passed to ${unreachable}, the receiving agent, just now (answer again to retry)` : `no receiving agent on this host can read it before the tool runs (none is set, or the only one is ${requester} itself)`}. The tool hasn't run, and nothing was permitted or refused.`,
          `To decide now: rig seat decide-permission ${item.qitemId} --option <id>${options.length ? ` (options: ${options.map((o) => `${o.id}, ${o.label}`).join("; ")})` : ""}. Or set up a receiving agent that isn't ${requester}: rig config set agents.operator_session <seat>@<rig>.`,
          "If the agent's turn ends first, the tool call doesn't happen, and nothing is sent later."].join("\n") })
        .catch((error) => console.error(`[queue] the kept-answer receipt for ${item.qitemId} wasn't written`, error));
    });
    return true;
  }

  /** Another person's committed return to this ask: its shared reply (for a park's question, `episodeKey`'s). It's the
   *  answer, so a different person's later attempt settles with it rather than their own. Null when there's none, or it's
   *  this actor's. */
  committedAnswerFromAnother(qitemId: string, actorSession: string, episodeKey?: string): QueueItem | null {
    const row = this.getById(humanAnswerId(qitemId, episodeKey));
    return row && row.replyTo === qitemId && row.sourceSession !== actorSession ? row : null;
  }

  /** The identity an answer row was created with: none for an older row. */
  private answerIdentity(answerId: string): { provenance: string | null; principal: string | null } {
    const created = this.transitionLog.listForQitem(answerId)[0];
    return { provenance: created?.identityProvenance ?? null, principal: created?.identityPrincipal ?? null };
  }

  /** Close a pending direct ask (or a decision parked on a person, with that park's answer) as `actor`, with that answer's
   *  recorded identity, its typed words under the first unanswered question. Inside a transaction. */
  private closeDirectAsk(item: QueueItem, actor: string, decision: string, primaryUser: boolean,
    identity: { provenance: string | null; principal: string | null }) {
    const asked = item.destinationSession;
    let transitionNote = asked === actor ? "direct human reply received"
      : primaryUser && actor === UNATTRIBUTED_ACTOR
        ? `reply from someone at the terminal OpenRig can't name (${UNATTRIBUTED_ACTOR}), unattributed, on ${asked}'s ask; not answered by ${asked}`
      : primaryUser ? `reply from ${actor}, the primary user at the terminal, on ${asked}'s ask; not answered by ${asked}`
      : this.isNetworkMember(actor) ? `reply from ${actor}, a network member's agent, on ${asked}'s ask; not answered by ${asked}`
      : runnerPermissionOrigin(item) ? `reply from ${actor}, a registered person, on the runner permission request asked of ${asked}`
      : `reply from ${actor}, a registered person, on ${asked}'s ask; not answered by ${asked}`;
    const placed = this.placeTypedReply(item, decision);
    if (placed) transitionNote += `; ${placed}`;
    // A decision parked on a person closes with the answer to that park (resolveDirectHumanReply's `park`).
    if (item.state === "blocked") transitionNote += `; it was parked on ${item.blockedOn}, and this answer closes that park`;
    // An answer kept on the ask (its source's rig isn't known here) has no reply row to carry it, so the ask keeps it.
    const kept = this.answerNotReturned(item.qitemId) !== null;
    return this.updateInTransactionalContext({
      qitemId: item.qitemId,
      actorSession: actor,
      state: "done",
      closureReason: "no-follow-on",
      ...(kept ? { resolution: decision } : {}),
      transitionNote,
      ownerNotificationKind: "human-decision-resolved",
      identityProvenance: identity.provenance,
      identityPrincipal: identity.principal,
    });
  }

  /** Store a typed reply under the first unanswered question, keeping earlier clicks; the placement note, or null. */
  private placeTypedReply(item: QueueItem, decision: string): string | null {
    const text = decision.trim();
    const unanswered = this.hasHumanQuestionsColumn && text && text !== "[file reply]"
      ? unansweredQuestions(item.humanQuestions ?? [], item.humanAnswers ?? {})
      : [];
    const question = unanswered[0];
    if (!question) return null;
    const typedReply: TypedHumanReply = {
      kind: "typed-reply", text, placement: "first-unanswered", unansweredCount: unanswered.length - 1,
    };
    const answers: HumanAnswers = { ...item.humanAnswers, [question.id]: typedReply };
    this.db.prepare("UPDATE queue_items SET human_answers = ? WHERE qitem_id = ?").run(JSON.stringify(answers), item.qitemId);
    return describeTypedReplyPlacement(question, typedReply);
  }

  /** A typed reply that resumes a decision parked on the person it asked is that decision's answer, as their click is.
   *  The write contract's resolve runs it inside its own transaction, so the answer is stored exactly when the decision resumes. */
  recordParkedTypedReply(qitemId: string, decision: string): void {
    const item = this.getById(qitemId);
    if (item) this.placeTypedReply(item, decision);
  }

  /**
   * #193 — record one clicked answer on a pending decision that carries structured questions.
   * Only the decision's own human may answer, and only while it is pending. A click may change
   * an earlier answer until the set is complete; from then on the answers are FINAL, and any
   * further click returns them unchanged so the caller can retry the continuation (reply row +
   * resolve) with exactly what the seat will read. Anything else is not-applicable (a forged
   * id, a stranger, a decision already resolved), never an error the socket must retry.
   */
  recordHumanAnswer(input: { qitemId: string; actorSession: string; questionId: string; optionId: string; primaryUser?: boolean;
    /** A person's typed words in place of a choice: stored under `questionId`, or with none ("") the first unanswered question. */
    text?: string;
    /** The click's Slack action_ts: a decision parked on the person it asked takes the click only from after its current question posted. */
    clickedTs?: string; onlyIfUnanswered?: boolean; identityProvenance?: string; identityPrincipal?: string;
    /** Mission Control's answer to a decision parked on a person (the park's key, currentParkKey, and its blocker, as the
     *  caller read them): taken while that park stands, as an answer to that park. */
    park?: { key: string; blockedOn: string } }): RecordHumanAnswerResult {
    if (!this.hasHumanQuestionsColumn) return { status: "not-applicable", reason: "schema" };
    if (this.closeStaleRunnerPermission(input.qitemId)) return { status: "not-applicable", reason: "state-canceled" };
    // Set inside the transaction when this click changed the answers (a declared type, so the closure's write is seen).
    let changed = null as { summary: string | null; answered: number; questionId: string } | null;
    const result = this.db.transaction((): RecordHumanAnswerResult => {
      const item = this.getById(input.qitemId);
      if (!item?.humanQuestions?.length) return { status: "not-applicable" as const, reason: "no-questions" };
      // Waiting on its answer as a pending ask does: a team's question in the person's conversation stays theirs to answer
      // here, part by part, while the conversation's agent has it claimed.
      const open = item.state === "pending" || (item.state === "in-progress" && this.isConversationQuestion(item));
      const inPark = input.park !== undefined && item.state === "blocked" && item.blockedOn === input.park.blockedOn
        && this.currentParkKey(item.qitemId) === input.park.key;
      // An answer to a park that has since ended (resumed, or parked again for another question) isn't this row's answer now,
      // even when the row is parked on the same person again.
      if (input.park !== undefined && !inPark) return { status: "not-applicable" as const, reason: "park-ended" };
      if (!open && !inPark && !this.answersPark(item, input.actorSession, input.clickedTs)) {
        // Slack can redeliver the click that closed it. Only to the asked human, say whether this answer is on record.
        const onRecord = item.destinationSession === input.actorSession && item.humanAnswers?.[input.questionId] === input.optionId;
        const delegated = item.destinationSession === input.actorSession ? item.delegatedDecision : null;
        const decidedForThem = delegated ? { decidedBy: delegated.decidedBy, modeName: delegated.modeName, reversible: delegated.reversible,
          chose: delegated.choices.map((c) => c.options.find((o) => o.id === c.chosen)?.label ?? c.chosen).join(", ") } : null;
        return { status: "not-applicable" as const, reason: `state-${item.state}`, ...(onRecord ? { answerOnRecord: true as const } : {}),
          ...(decidedForThem ? { decidedForThem } : {}) };
      }
      if (!this.answersAsk(item, input.actorSession) && !input.primaryUser) return { status: "not-applicable" as const, reason: "not-the-asked-human" };
      // One answer per question: another person's committed return is the answer (a park's, for its current question), so
      // nothing of this person's is recorded.
      const episodeKey = inPark ? input.park!.key : open ? undefined : this.currentHumanRequiredEpisode(item.qitemId)?.key;
      const winner = open || episodeKey ? this.committedAnswerFromAnother(item.qitemId, input.actorSession, episodeKey) : null;
      if (winner) return { status: "not-applicable" as const, reason: "answered", answeredBy: winner.sourceSession };
      const keptBy = open ? this.keptAnswer(item.qitemId) : null;
      // A click cannot replace a committed typed answer, including one from the same person. The continuation below closes with it.
      if (keptBy) return { status: "not-applicable" as const, reason: "answered", answeredBy: keptBy.actorSession };
      const recorded = item.humanAnswers ?? {};
      // Typed words answer the question they name, or with none named the first unanswered one (#3556): one question each.
      const typed = input.text !== undefined;
      const question = typed && !input.questionId ? unansweredQuestions(item.humanQuestions, recorded)[0]
        : item.humanQuestions.find((q) => q.id === input.questionId);
      if (typed && !question) return { status: "not-applicable" as const, reason: input.questionId ? "unknown-question" : "no-unanswered-question" };
      if (!typed && !question?.options.some((o) => o.id === input.optionId)) return { status: "not-applicable" as const, reason: "unknown-option" };
      const questionId = question!.id;
      // A retained click fills a missing answer; it never replaces a committed choice in this ask or park.
      // A previous park's saved values do not count as answers to the current park.
      const recordedInCurrentPark = episodeKey && this.transitionLog.listForQitem(item.qitemId).some((transition) =>
        transition.transitionId > Number(episodeKey.slice(episodeKey.lastIndexOf(":") + 1))
        && transition.transitionNote === `human-answer-recorded: ${JSON.stringify({ questionId, optionId: recorded[questionId] })}`);
      if (input.onlyIfUnanswered && Object.prototype.hasOwnProperty.call(recorded, questionId)
        && (open || recordedInCurrentPark)) {
        return { status: "recorded" as const, answers: recorded,
          complete: unansweredQuestions(item.humanQuestions, recorded).length === 0, questions: item.humanQuestions, questionId };
      }
      // A park's set is final once this park has its answer: until then a complete set is an earlier park's, and a click
      // on the re-park records over it.
      if (unansweredQuestions(item.humanQuestions, recorded).length === 0
        && (open || this.currentEpisodeAnswer(item.qitemId, input.actorSession, episodeKey))) {
        // Different words would change an answer the set's return hasn't carried yet: they aren't placed, and the caller
        // returns them unplaced. The same words for the same question are the person's own retry (#3556).
        const held = recorded[questionId];
        if (typed && !(typeof held === "object" && held.text === input.text)) return { status: "not-applicable" as const, reason: "set-complete" };
        return { status: "recorded" as const, answers: recorded, complete: true, questions: item.humanQuestions, questionId };
      }
      const others = unansweredQuestions(item.humanQuestions, recorded).filter((q) => q.id !== questionId).length;
      const answer: string | TypedHumanReply = typed
        // An answer to this one question, wherever it was placed: the asker's reply names the question, never a whole reply.
        ? { kind: "typed-reply", text: input.text!, placement: "explicit", unansweredCount: others }
        : input.optionId;
      const answers: HumanAnswers = { ...(item.humanAnswers ?? {}), [questionId]: answer };
      const complete = unansweredQuestions(item.humanQuestions, answers).length === 0;
      if (JSON.stringify(item.humanAnswers?.[questionId]) !== JSON.stringify(answer) || (episodeKey && !recordedInCurrentPark)) {
        const transition = this.transitionLog.append({ qitemId: input.qitemId, state: item.state, actorSession: input.actorSession,
          transitionNote: `human-answer-recorded: ${JSON.stringify(typed ? { questionId, typed: true } : { questionId, optionId: input.optionId })}`,
          identityProvenance: input.identityProvenance, identityPrincipal: input.identityPrincipal });
        this.db.prepare("UPDATE queue_items SET human_answers = ?, ts_updated = ? WHERE qitem_id = ?")
          .run(JSON.stringify(answers), transition.ts, input.qitemId);
        changed = { summary: item.summary ?? null, answered: item.humanQuestions.length - unansweredQuestions(item.humanQuestions, answers).length, questionId };
      }
      return { status: "recorded" as const, answers, complete, questions: item.humanQuestions, questionId };
    })();
    // The click is on the ask before anyone hears of it; a failed event never takes it back or holds up its return.
    if (changed && result.status === "recorded") {
      try {
        const event = this.eventBus.persistWithinTransaction({ type: "queue.answer_recorded", qitemId: input.qitemId, actorSession: input.actorSession,
          questionId: changed.questionId, answered: changed.answered, questions: result.questions.length,
          complete: result.complete, summary: changed.summary });
        if (!this.eventBus.registerPersistedWithinActiveEnvelope(event)) this.eventBus.notifySubscribers(event);
      } catch (error) {
        console.warn(`[queue] ${input.qitemId}'s recorded answer has no event`, error);
      }
    }
    // A pending ask's interrupted close finishes here, as theirs; a park resumes with it through the reply resolver.
    if (result.status === "not-applicable" && result.answeredBy) {
      this.resolveDirectHumanReply({ qitemId: input.qitemId, actorSession: input.actorSession, decision: "", primaryUser: input.primaryUser,
        ...(input.park ? { park: input.park } : {}) });
    }
    return result;
  }

  /** A decision parked on the person it asked takes their click or typed reply, or another registered person's, as its
   *  answer (makeHumanReplyResolver resumes it): the park is on a person, and the answer came after its current question
   *  posted. */
  answersPark(item: QueueItem, actorSession: string, answeredTs: string | undefined): boolean {
    if (item.state !== "blocked" || !item.blockedOn || !this.isPersonAddress(item.blockedOn)) return false;
    if (!this.isPersonAddress(item.destinationSession) || !this.answersAsk(item, actorSession)) return false;
    const posted = slackMicros(this.currentHumanRequiredEpisode(item.qitemId)?.receipt?.messageTs);
    const answered = slackMicros(answeredTs);
    return posted !== null && answered !== null && answered > posted;
  }

  /** A park's current question: its latest human-required transition, and that notification's final post receipt, if any. */
  /** Bounded recorded relations for an opened request/result. No inference from seats, summaries or timestamps. */
  relatedTo(qitemId: string, limit = 101): Array<{ item: QueueItem; relation: "reply-to" | "handed-off-from" | "blocked-on" }> {
    const rows = runSyncSite("queue.related_to", () => this.db.prepare(`SELECT qitem_id, reply_to, handed_off_from, blocked_on FROM queue_items
      WHERE reply_to = ? OR handed_off_from = ? OR blocked_on = ? ORDER BY rowid LIMIT ?`)
      .all(qitemId, qitemId, qitemId, Math.min(101, Math.max(1, limit))) as Array<{ qitem_id: string; reply_to: string | null; handed_off_from: string | null; blocked_on: string | null }>);
    return rows.flatMap(row => {
      const item = this.getById(row.qitem_id);
      if (!item) return [];
      const relations: Array<"reply-to" | "handed-off-from" | "blocked-on"> = [];
      if (row.reply_to === qitemId) relations.push("reply-to");
      if (row.handed_off_from === qitemId) relations.push("handed-off-from");
      if (row.blocked_on === qitemId) relations.push("blocked-on");
      return relations.map(relation => ({ item, relation }));
    });
  }

  /** The opaque revision of what a person decides on (#2446): the question (body, intent, questions, and the evidence it
   *  points to, when it has any) and its decision state (open, blocked or terminal; who it's addressed to or parked on; its
   *  answers, a decision made for them, the current park, and the replies returned). A label, a wake, a claim or a note on a
   *  park doesn't change it; a new park does, on any blocker, and so does a new evidence pointer. A row with no evidence
   *  keeps the revision it had before evidence counted. */
  decisionRevision(item: QueueItem, opts?: DecisionRevisionOptions): string {
    const phase = item.state === "blocked" ? "blocked" : item.state === "pending" || item.state === "in-progress" ? "open" : item.state;
    const excludeOp =
      typeof opts?.excludeOperationReply === "string" && opts.excludeOperationReply.length > 0
        ? mcOperationTag(opts.excludeOperationReply)
        : null;
    // Named only when slow: it runs on every row read and on each row of the attention read.
    const replies = this.hasReplyToColumn
      ? runSyncSiteWhenSlow("queue.decision_revision.replies", () => excludeOp
          ? (this.db
              .prepare(
                "SELECT qitem_id FROM queue_items WHERE reply_to = ? AND NOT (tags IS NOT NULL AND json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)) ORDER BY ts_created, rowid",
              )
              .all(item.qitemId, excludeOp) as Array<{ qitem_id: string }>)
          : (this.db
              .prepare("SELECT qitem_id FROM queue_items WHERE reply_to = ? ORDER BY ts_created, rowid")
              .all(item.qitemId) as Array<{ qitem_id: string }>)
        ).map((row) => row.qitem_id)
      : [];
    const parkEntry = item.state === "blocked" ? this.parkEntry(item.qitemId) : null;
    const decision = [item.body, item.humanIntent ?? null, item.humanQuestions ?? null, phase, item.destinationSession, item.blockedOn,
      item.humanAnswers ?? null, item.delegatedDecision ?? null, this.currentHumanRequiredEpisode(item.qitemId)?.key ?? null, parkEntry, replies,
      ...(item.relayedAnswers ? [item.relayedAnswers] : []),
      ...(item.evidenceRef ? [item.evidenceRef] : [])];
    return `dr1-${createHash("sha256").update(JSON.stringify(decision)).digest("hex").slice(0, 24)}`;
  }

  listRelayOwnerNotificationReceipts(qitemId: string): RelayOwnerNotificationReceipt[] {
    return this.transitionLog.listRelayOwnerNotificationReceipts(qitemId);
  }

  getRelayOwnerNotificationReceipt(
    qitemId: string,
    notificationKey?: string,
    deliveryId?: string,
  ): RelayOwnerNotificationReceipt | null {
    return this.transitionLog.getRelayOwnerNotificationReceipt(qitemId, notificationKey, deliveryId);
  }

  hasRelayOwnerNotificationReceipt(
    qitemId: string,
    notificationKey?: string,
    deliveryId?: string,
  ): boolean {
    return this.transitionLog.hasRelayOwnerNotificationReceipt(qitemId, notificationKey, deliveryId);
  }

  findRelayOwnerNotificationReceiptByReplyRef(
    replyRef: string,
  ): (RelayOwnerNotificationReceipt & { qitemId: string }) | null {
    return this.transitionLog.findRelayOwnerNotificationReceiptByReplyRef(replyRef);
  }

  findRelayOwnerNotificationReceiptByDeliveryId(
    deliveryId: string,
  ): (RelayOwnerNotificationReceipt & { qitemId: string }) | null {
    return this.transitionLog.findRelayOwnerNotificationReceiptByDeliveryId(deliveryId);
  }

  recordRelayOwnerNotificationTransportFailed(input: RecordRelayOwnerNotificationTransportFailedInput): QueueItem {
    const current = this.getByIdOrThrow(input.qitemId);
    const key = typeof input.notificationKey === "string" && input.notificationKey.trim().length > 0
      ? input.notificationKey.trim()
      : input.qitemId;
    const normalizedConnectorRef =
      typeof input.connectorRef === "string" && input.connectorRef.trim().length > 0
        ? input.connectorRef.trim()
        : null;
    const previousFailure = this.transitionLog
      .listForQitem(input.qitemId)
      .filter(
        (transition) =>
          (transition.transitionNote?.startsWith("slack-owner-notification-transport-failed ") ||
            transition.transitionNote?.startsWith(`${RELAY_OWNER_NOTIFICATION_TRANSPORT_FAILED_PREFIX} `)) &&
          transition.transitionNote.split(/\s+/).includes(`notification_key=${key}`),
      )
      .at(-1);
    if (previousFailure?.transitionNote?.startsWith(`${RELAY_OWNER_NOTIFICATION_TRANSPORT_FAILED_PREFIX} `)) {
      const parsedPrevious = parseRelayOwnerNotificationTransportFailed(previousFailure.transitionNote);
      if (parsedPrevious && parsedPrevious.connectorRef === normalizedConnectorRef) {
        return current;
      }
    }
    const note = formatRelayOwnerNotificationTransportFailed({
      notificationKey: key,
      connectorRef: normalizedConnectorRef,
      failureClass: input.failureClass,
      detail: input.detail,
    });
    return this.update({
      qitemId: input.qitemId,
      actorSession: input.actorSession ?? "daemon@kernel",
      transitionNote: note,
    });
  }

  recordRelayOwnerNotificationAccepted(input: RecordRelayOwnerNotificationAcceptedInput): QueueItem {
    const current = this.getByIdOrThrow(input.qitemId);
    const isUpdate =
      current.humanIntent === "update" &&
      current.state !== "blocked" &&
      !current.blockedOn &&
      this.isPersonAddress(current.destinationSession);
    const shouldCloseUpdate = isUpdate && input.closeUpdate !== false && isBlockerLive(current.state);
    if (this.transitionLog.hasRelayOwnerNotificationReceipt(input.qitemId, input.notificationKey)) {
      if (shouldCloseUpdate) {
        return this.update({
          qitemId: input.qitemId,
          actorSession: input.actorSession ?? "daemon@kernel",
          state: "done",
          closureReason: "no-follow-on",
        });
      }
      return current;
    }
    const note = formatRelayOwnerNotificationAccepted({
      ...input,
      revision: input.revision ?? this.decisionRevision(current),
    });
    return this.update({
      qitemId: input.qitemId,
      actorSession: input.actorSession ?? "daemon@kernel",
      ...(shouldCloseUpdate ? { state: "done", closureReason: "no-follow-on" } : {}),
      transitionNote: note,
    });
  }

  currentHumanRequiredEpisode(qitemId: string): { key: string; receipt: ReturnType<QueueTransitionLog["getOwnerNotificationReceipt"]> } | null {
    const episode = this.transitionLog.listForQitem(qitemId).filter((transition) => transition.ownerNotificationKind === "human-required").at(-1);
    if (!episode) return null;
    const key = `${qitemId}:${episode.transitionId}`;
    return { key, receipt: this.transitionLog.getOwnerNotificationReceipt(qitemId, key) };
  }

  /** The park a row is in: the transition into blocked from another state (a later blocked-to-blocked note stays this park). */
  private parkEntry(qitemId: string): number | null {
    const transitions = this.transitionLog.listForQitem(qitemId);
    for (let i = transitions.length - 1; i >= 0; i--) {
      if (transitions[i]!.state === "blocked" && transitions[i - 1]?.state !== "blocked") return transitions[i]!.transitionId;
    }
    return null;
  }

  /** The key a blocked decision's answers carry for the park it's in (`<ask>:<transitionId>`, humanAnswerId): its current
   *  question's human-required transition, as Slack keys them, or the transition that entered the park when that came later
   *  (a park on the bare `human` posts no question of its own). Null when the row isn't blocked. */
  currentParkKey(qitemId: string): string | null {
    if (this.getById(qitemId)?.state !== "blocked") return null;
    const asked = this.currentHumanRequiredEpisode(qitemId)?.key;
    const entered = this.parkEntry(qitemId) ?? 0;
    const question = asked ? Number(asked.slice(asked.lastIndexOf(":") + 1)) : 0;
    return `${qitemId}:${Math.max(entered, question)}`;
  }

  /**
   * Record a decision made on the person's behalf, inside their mode's decision room, on the ask's own row. Only the
   * agent that asked may record it, only on a pending decision to that person, and only while their mode has a stated
   * decision room, read in the same transaction. A permission prompt or approval gate is never decided this way. It never writes humanAnswers or a
   * human-decision-resolved notice: the person didn't answer. The ask is closed (done, no follow-on) so it isn't posted
   * or re-offered, and the asking agent carries on with its choice.
   */
  recordDelegatedDecision(input: {
    qitemId: string;
    actorSession: string;
    writerRuntime?: string;
    /** The application whose room the agent judged against (from reading the room); a different current one is refused. */
    expectedApplicationId: string;
    /** The person's active mode application, read inside this transaction (null: at desk). */
    currentApplication: (entityId: string) => { applicationId: string; entityId: string; modeName: string; decisionRoom: { words: string; exclusions: string[] } | null } | null;
    choices: Array<{ questionId?: string | null; chosen: string }>;
    reason: string;
    reversible: boolean;
    now?: Date;
  }): RecordDelegatedDecisionResult {
    type Refused = Extract<RecordDelegatedDecisionResult, { status: "refused" }>;
    const refuse = (reason: Refused["reason"], message: string): Refused => ({ status: "refused", reason, message });
    if (!this.hasDelegatedDecisionColumn) return refuse("schema", "this daemon's queue schema has no place for a delegated decision");
    const result = this.db.transaction((): Refused | { status: "closed"; events: PersistedEvent[] } => {
      const item = this.getById(input.qitemId);
      if (!item) return refuse("not-found", `qitem ${input.qitemId} not found`);
      if (item.state !== "pending") return refuse("not-pending", `${input.qitemId} is ${item.state}; only a pending ask can be decided`);
      const person = parseSessionName(item.destinationSession);
      if (person.kind !== "external" || item.humanIntent === "update") return refuse("not-a-decision", `${input.qitemId} isn't a decision asked of a person`);
      // A permission prompt (the wake ladder's prompt alert) or an approval gate (gate work for the human role) is never delegated.
      if (item.tags?.includes(PROMPT_ALERT_TAG) || effectiveGateRoles({ tags: item.tags, tier: item.tier }).includes("human")) {
        return refuse("permission-prompt", "a permission prompt or approval gate is never decided on the person's behalf");
      }
      // A click keeps a multi-question ask pending until every question is answered: once the person has started, it's theirs.
      // So is an answer kept on the ask (its source's rig wasn't known), even when its close was interrupted.
      if (item.relayedAnswers || (item.humanAnswers && Object.keys(item.humanAnswers).length > 0) || this.keptAnswer(item.qitemId)) {
        return refuse("person-answering", "they've started answering; their answer stands");
      }
      if (slackSeatAddress(this.db, "source", item.qitemId, item.sourceSession) !== input.actorSession) {
        return refuse("not-the-asking-agent", `only the agent that asked (${item.sourceSession}) can record a decision on this ask`);
      }
      const app = input.currentApplication(person.local);
      if (!app) return refuse("no-active-mode", `${person.local} has no mode on, so nothing can be decided for them`);
      if (app.entityId !== person.local) return refuse("not-the-persons-mode", `that mode is ${app.entityId}'s, not ${person.local}'s`);
      if (!app.decisionRoom) return refuse("no-decision-room", `${person.local}'s ${app.modeName} has no decision room, so nothing can be decided for them`);
      if (app.applicationId !== input.expectedApplicationId) {
        return refuse("mode-changed", "their mode changed since you read the room; read it again");
      }
      if (!input.reason.trim()) return refuse("invalid-choice", "say why this choice was made");
      let choices: DelegatedDecision["choices"];
      const questions = item.humanQuestions ?? [];
      if (questions.length > 0) {
        const picked = new Map(input.choices.map((c) => [c.questionId ?? "", c.chosen]));
        if (picked.size !== input.choices.length || questions.some((q) => !picked.has(q.id)) || [...picked.keys()].some((id) => !questions.some((q) => q.id === id))) {
          return refuse("invalid-choice", `choose one option for each question: ${questions.map((q) => q.id).join(", ")}`);
        }
        choices = [];
        for (const q of questions) {
          const chosen = picked.get(q.id)!;
          if (!q.options.some((o) => o.id === chosen)) return refuse("invalid-choice", `"${chosen}" isn't an option of ${q.id}`);
          choices.push({ questionId: q.id, question: q.question, options: q.options.map((o) => ({ id: o.id, label: o.label })), chosen });
        }
      } else {
        const chosen = input.choices.length === 1 && !input.choices[0]!.questionId ? input.choices[0]!.chosen.trim() : "";
        if (!chosen) return refuse("invalid-choice", "this ask has no structured questions: give one choice, in words");
        choices = [{ questionId: null, question: item.summary ?? item.body.slice(0, 200), options: [], chosen }];
      }
      const record: DelegatedDecision = {
        applicationId: app.applicationId, modeName: app.modeName, decisionRoom: app.decisionRoom, decidedBy: input.actorSession,
        decidedAt: (input.now ?? new Date()).toISOString(), choices, reason: input.reason.trim(), reversible: input.reversible,
      };
      this.db.prepare("UPDATE queue_items SET delegated_decision = ? WHERE qitem_id = ?").run(JSON.stringify(record), input.qitemId);
      const chose = choices.map((c) => `${c.questionId ?? "choice"}=${c.chosen}`).join(", ");
      const closed = this.updateInTransactionalContext({
        qitemId: input.qitemId,
        actorSession: input.actorSession,
        state: "done",
        closureReason: "no-follow-on",
        writerRuntime: input.writerRuntime,
        transitionNote: `delegated-decision application=${app.applicationId} mode=${app.modeName} reversible=${input.reversible} `
          + `chose ${chose}: decided on ${person.local}'s behalf by ${input.actorSession}, not answered by them`,
      });
      return { status: "closed", events: closed.persistedEvents };
    })();
    if (result.status === "refused") return result;
    for (const event of result.events) this.eventBus.notifySubscribers(event);
    return { status: "recorded", item: this.getById(input.qitemId)! };
  }

  /** The decisions made on a person's behalf under one mode application, oldest first: for the account when they're back. */
  delegatedDecisionsFor(applicationId: string): QueueItem[] {
    if (!this.hasDelegatedDecisionColumn) return [];
    const rows = runSyncSite("queue.delegated_decisions", () => this.db.prepare(`SELECT * FROM queue_items WHERE delegated_decision IS NOT NULL
        AND json_extract(delegated_decision, '$.applicationId') = ?
      ORDER BY json_extract(delegated_decision, '$.decidedAt'), qitem_id`).all(applicationId) as QueueItemRow[]);
    return rows.map((row) => this.rowToItem(row));
  }

  /** #3645: the reads that name handoff successors (routes/queue.ts handoffSuccessors) for a whole page of rows in two
   *  statements, batched as createLinkedSuccessorLookup reads (`IN (SELECT value FROM json_each(?))`): for each source,
   *  the rows whose handed_off_from is that source, newest first by ts_created, at most `perSource` (what
   *  `list({ handedOffFrom, limit: perSource })` picks for that source); and the rows with the given ids, as getById
   *  finds them. Only the fields a successor shows, from the stored row, with no listing projection per row. */
  handoffSuccessorReads(sourceQitemIds: readonly string[], targetQitemIds: readonly string[], perSource: number): {
    bySource: Map<string, HandoffSuccessorRow[]>;
    byId: Map<string, HandoffSuccessorRow>;
  } {
    const bySource = new Map<string, HandoffSuccessorRow[]>();
    const byId = new Map<string, HandoffSuccessorRow>();
    type Read = { qitem_id: string; destination_session: string; state: QueueState; ts_created: string };
    const shown = (r: Read): HandoffSuccessorRow => ({ qitemId: r.qitem_id, destinationSession: r.destination_session, state: r.state, tsCreated: r.ts_created });
    if (sourceQitemIds.length > 0) {
      const rows = this.db.prepare(
        `SELECT qitem_id, destination_session, state, ts_created, source FROM (
           SELECT qitem_id, destination_session, state, ts_created, handed_off_from AS source,
             ROW_NUMBER() OVER (PARTITION BY handed_off_from ORDER BY ts_created DESC) AS n
           FROM queue_items WHERE handed_off_from IN (SELECT value FROM json_each(?)))
         WHERE n <= ? ORDER BY source, n`,
      ).all(JSON.stringify([...new Set(sourceQitemIds)]), perSource) as Array<Read & { source: string }>;
      for (const r of rows) {
        const list = bySource.get(r.source);
        if (list) list.push(shown(r)); else bySource.set(r.source, [shown(r)]);
      }
    }
    if (targetQitemIds.length > 0) {
      const rows = this.db.prepare(
        "SELECT qitem_id, destination_session, state, ts_created FROM queue_items WHERE qitem_id IN (SELECT value FROM json_each(?))",
      ).all(JSON.stringify([...new Set(targetQitemIds)])) as Read[];
      for (const r of rows) byId.set(r.qitem_id, shown(r));
    }
    return { bySource, byId };
  }

  /** Check recorded existence without projecting delivery, pickup or live owner activity. */
  exists(qitemId: string): boolean {
    return this.db.prepare("SELECT 1 FROM queue_items WHERE qitem_id = ?").get(qitemId) !== undefined;
  }

  /** opts.waiting: false skips the row's waiting view (the stuck sweep's own reads); the default builds it. Per call:
   *  it never changes what another read returns. */
  getById(qitemId: string, opts?: { waiting?: boolean }): QueueItem | null {
    const row = this.db
      .prepare("SELECT * FROM queue_items WHERE qitem_id = ?")
      .get(qitemId) as QueueItemRow | undefined;
    if (!row) return null;
    // OPR.0.5.6.14 — the row FACE answers "did it reach them" in one read for
    // gateway-routed rows; null for pane-bound (absence-governed, no key lies).
    // The same projection as a listing's, for one row: one read of its owner notifications and ledger.
    const item = this.projectRows([row], opts?.waiting !== false)[0]!;
    return {
      ...item,
      ...(item.replyTo ? { replyToFallback: this.replyToFallbackFor(item.qitemId) } : {}),
    };
  }

  /** getById for many rows at once: one select and one listing projection for all of them, so a caller that would read
   *  rows one by one doesn't pay the projection's reads once per row. Each value is what getById returns for that id;
   *  an id with no row is left out. */
  getByIds(qitemIds: readonly string[], opts?: { waiting?: boolean }): Map<string, QueueItem> {
    const items = new Map<string, QueueItem>();
    if (qitemIds.length === 0) return items;
    const rows = this.db
      .prepare("SELECT * FROM queue_items WHERE qitem_id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify([...new Set(qitemIds)])) as QueueItemRow[];
    for (const item of this.projectRows(rows, opts?.waiting !== false)) {
      items.set(item.qitemId, { ...item, ...(item.replyTo ? { replyToFallback: this.replyToFallbackFor(item.qitemId) } : {}) });
    }
    return items;
  }

  /** #96 — the thread choice the daemon recorded before this replyTo update's first post;
   *  null = not yet chosen. Only an in-process daemon write counts: any HTTP write carries an
   *  identity provenance (and its actor is caller-asserted), so a note from there could forge
   *  a thread and is ignored. */
  replyToChoiceFor(qitemId: string): ReplyToChoice | null {
    for (const t of this.transitionLog.listForQitem(qitemId).reverse()) {
      if (t.actorSession !== REPLY_TO_CHOICE_ACTOR || t.identityProvenance !== null) continue;
      const choice = parseReplyToChoice(t.transitionNote ?? "");
      if (choice) return choice;
    }
    return null;
  }

  /** #2990 — the thread an inbound reply actually arrived in, without gate correlation.
   *  Only an in-process daemon write counts, with the same trust rule as replyToChoiceFor. */
  arrivalThreadFor(qitemId: string): { threadTs: string; channel: string } | null {
    for (const t of this.transitionLog.listForQitem(qitemId).reverse()) {
      if (t.actorSession !== REPLY_TO_CHOICE_ACTOR || t.identityProvenance !== null) continue;
      const arrival = parseArrivalThread(t.transitionNote ?? "");
      if (arrival) return arrival;
    }
    return null;
  }

  /** #96 — whether some update recorded this Slack root as the thread it posts into. Such a
   *  root is shared: its owner's next decision must not reuse it (see slack-subsystem). */
  isReplyToThread(threadTs: string, where?: { channel: string }): boolean {
    if (!this.hasQueueTransitionsTable) return false;
    // Same trust rule as replyToChoiceFor: a pre-provenance schema reads every row as null.
    const provenance = this.hasTransitionProvenanceColumn ? " AND identity_provenance IS NULL" : "";
    const note = formatReplyToChoice({ kind: "thread", threadTs });
    // A root is its channel's: with `where`, only a choice naming that channel counts. One naming no
    // channel is judged by the caller from the rows that made it (unnamedReplyToChoiceRows).
    if (where) {
      return this.db.prepare(
        `SELECT 1 FROM queue_transitions WHERE transition_note = ? AND actor_session = ?${provenance} LIMIT 1`,
      ).get(`${note} channel=${where.channel}`, REPLY_TO_CHOICE_ACTOR) !== undefined;
    }
    // #192: with a channel map the note carries a ` channel=<id>` suffix. Match the exact note, or
    // the exact note followed by that suffix; a prefix compare, not LIKE (the note itself contains
    // `_`), and the trailing space keeps thread 1.1 from matching 1.10.
    const withChannel = `${note} channel=`;
    return this.db.prepare(
      `SELECT 1 FROM queue_transitions
        WHERE (transition_note = ? OR substr(transition_note, 1, ?) = ?) AND actor_session = ?${provenance} LIMIT 1`,
    ).get(note, withChannel.length, withChannel, REPLY_TO_CHOICE_ACTOR) !== undefined;
  }

  /** #96 — the rows whose recorded choice threads into this ts without naming a channel. Such a choice
   *  was made for the default channel of its day, which may have changed since, so the note alone
   *  can't say which root it took; the caller checks where each row's post landed (its recorded parts). */
  unnamedReplyToChoiceRows(threadTs: string): string[] {
    if (!this.hasQueueTransitionsTable) return [];
    const provenance = this.hasTransitionProvenanceColumn ? " AND identity_provenance IS NULL" : "";
    const rows = this.db.prepare(
      `SELECT DISTINCT qitem_id FROM queue_transitions WHERE transition_note = ? AND actor_session = ?${provenance}`,
    ).all(formatReplyToChoice({ kind: "thread", threadTs }), REPLY_TO_CHOICE_ACTOR) as Array<{ qitem_id: string }>;
    return rows.map((r) => r.qitem_id);
  }

  private replyToFallbackFor(qitemId: string): string | null {
    const choice = this.replyToChoiceFor(qitemId);
    if (choice?.kind === "fallback") return describeReplyToFallback(choice);
    // #2234: the choice threaded it, but Slack found the root gone and posted it top-level. Same trust rule as the choice.
    for (const t of this.transitionLog.listForQitem(qitemId).reverse()) {
      if (t.actorSession !== REPLY_TO_CHOICE_ACTOR || t.identityProvenance !== null) continue;
      const missing = parseReplyToThreadMissing(t.transitionNote ?? "");
      if (missing) return `thread-missing (thread ${missing})`;
    }
    return null;
  }

  /** The parked query's obligation face: open rows to one destination, newest first, without the per-row
   *  projections list() derives (pickup, waiting view, delivery ledger), which this read never uses. A wake escalation
   *  about this seat's own prompt that nobody holds is left out: with no operator seat to carry it, the alert falls back
   *  to the seat itself, and the escalation is the wake, not the content, so it is never that seat's work. One its owner
   *  explicitly holds (blocked) stays, so that hold and its wake are diagnosed as before; so does a row whose tags aren't
   *  a JSON array. OpenRig's roster-ready notice (isRosterReadyNotice) is also left out: information, not an obligation.
   *  Each row carries its blocker and last update, so a hold is shown with what it waits on and its age. */
  listOpenObligations(destinationSession: string, limit: number, seatAddresses?: readonly string[]): Array<{ qitemId: string; state: "pending" | "in-progress" | "blocked"; summary: string | null; blockedOn: string | null; updatedAt: string }> {
    if (limit === 0) return [];
    // A seat move names the seat's own addresses, bound to its node (#4420); other callers expand the name.
    const addresses = seatAddresses ? [...seatAddresses] : this.resolveSessionAddresses(destinationSession);
    const slots = addresses.map(() => "?").join(",");
    const ownPrompt = addresses.flatMap((address) => [`prompt-destination:${address}`, `consumed-prompt-destination:${address}`]);
    const rows = this.db.prepare(
      `SELECT qitem_id, source_session, state, blocked_on, ts_updated${this.hasSummaryColumn ? ", summary" : ""} FROM queue_items
        WHERE destination_session IN (${slots}) AND state IN ('pending', 'in-progress', 'blocked')
          AND ${this.dispatchableTransferRow()}
          AND NOT CASE WHEN state != 'blocked' AND json_valid(tags) THEN CASE WHEN json_type(tags) = 'array' THEN
            EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value = ?)
            AND EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value IN (${ownPrompt.map(() => "?").join(",")}))
          ELSE 0 END ELSE 0 END
        ORDER BY ts_created DESC`,
    ).iterate(...addresses, WAKE_ESCALATION_TAG, ...ownPrompt) as IterableIterator<{ qitem_id: string; source_session: string; state: "pending" | "in-progress" | "blocked"; summary?: string | null; blocked_on: string | null; ts_updated: string }>;
    const result: ReturnType<QueueRepository["listOpenObligations"]> = [];
    for (const row of rows) {
      if (isRosterReadyNotice(row)) continue;
      result.push({ qitemId: row.qitem_id, state: row.state, summary: row.summary ?? null, blockedOn: row.blocked_on, updatedAt: row.ts_updated });
      if (limit > 0 && result.length >= limit) break;
    }
    return result;
  }

  /** Every current address of a seat, as list and claim read them: its name, and an attached seat's physical address. */
  sessionAddresses(name: string): string[] {
    return this.resolveSessionAddresses(name);
  }

  /** Every current address of several seats, once each, for a filter over all of them (a network member's room). */
  private partyAddresses(seats: readonly string[]): string[] {
    return [...new Set(seats.flatMap((seat) => this.resolveSessionAddresses(seat)))];
  }

  list(opts: QueueListOptions & { compact: true }): CompactQueueItem[];
  list(opts?: QueueListOptions & { compact?: false }): QueueItem[];
  list(opts?: QueueListOptions): Array<QueueItem | CompactQueueItem>;
  list(opts?: QueueListOptions): Array<QueueItem | CompactQueueItem> {
    // one recovery index for the whole listing (built on first use) instead of one json_each scan per row
    return withRecoveryIndex(this.db, () => this.listRows(opts));
  }
  /** Whether a tagged list should walk its timestamp index instead of reading and sorting every row that carries the tag.
   *  A walk visits about limit x rows / c rows to collect `limit` matches, where c is the rarest tag's count (a
   *  conjunction is at most that dense); a read costs about c rows plus a sort. On the daemon's connection over a
   *  77,000-row queue, a read row measured about 15-22 µs and a walked row about 2.5-3 µs, so about six times as much,
   *  and the walk is chosen when 6c² > limit x rows. Rows is max(rowid), which never
   *  undercounts (deletes leave gaps), so an error leans to the read, whose cost c bounds. Each count stops once it's
   *  past the point that decides. */
  private walksDenseTags(tags: readonly string[], limit: number): boolean {
    const rows = (this.db.prepare("SELECT max(rowid) AS n FROM queue_items").get() as { n: number | null }).n ?? 0;
    if (rows <= 0) return false;
    const cap = Math.ceil(Math.sqrt((limit * rows) / 6)) + 1;
    const count = this.db.prepare("SELECT count(*) AS n FROM (SELECT 1 FROM queue_item_tags WHERE tag = ? LIMIT ?)");
    const rarest = Math.min(...tags.map((tag) => (count.get(tag, cap) as { n: number }).n));
    return 6 * rarest * rarest > limit * rows;
  }

  private listRows(opts?: QueueListOptions): Array<QueueItem | CompactQueueItem> {
    const limit = opts?.limit ?? 100;
    const conditions: string[] = [];
    const params: unknown[] = [];
    const tags = exactTagValues(opts?.tag);
    const tagTable = tags.length > 0 && this.hasQueueItemTagsTable;
    const useActiveFirst = !!(opts?.rig || opts?.asSession || opts?.activeOnly);
    // A dense tag's list walks the timestamp index and stops at the limit; a sparse tag's reads its few rows and sorts
    // them. An active-first order or a list with no limit can't stop early on any plan, so those read the tagged rows.
    const walk = tagTable && limit > 0 && !useActiveFirst && this.walksDenseTags(tags, limit);
    pushExactTagFilters(opts?.tag, conditions, params, this.hasQueueItemTagsTable, walk);

    if (opts?.rig) {
      const escaped = opts.rig.replace(/%/g, "\\%").replace(/_/g, "\\_");
      conditions.push("(destination_session LIKE ? ESCAPE '\\' OR source_session LIKE ? ESCAPE '\\')");
      params.push(`%@${escaped}`, `%@${escaped}`);
    }
    if (opts?.asSession) {
      const addresses = this.resolveSessionAddresses(opts.asSession);
      const slots = addresses.map(() => "?").join(",");
      conditions.push(`(destination_session IN (${slots}) OR source_session IN (${slots}))`);
      params.push(...addresses, ...addresses);
    }
    if (opts?.activeOnly && !opts?.state) {
      conditions.push("state IN ('pending', 'in-progress', 'blocked')");
    }
    if (opts?.destinationSession) {
      const addresses = this.resolveSessionAddresses(opts.destinationSession);
      conditions.push(`destination_session IN (${addresses.map(() => "?").join(",")})`);
      params.push(...addresses);
    }
    if (opts?.sourceSession) {
      const addresses = this.resolveSessionAddresses(opts.sourceSession);
      conditions.push(`source_session IN (${addresses.map(() => "?").join(",")})`);
      params.push(...addresses);
    }
    if (opts?.state) {
      const states = Array.isArray(opts.state) ? opts.state : [opts.state];
      const placeholders = states.map(() => "?").join(", ");
      conditions.push(`state IN (${placeholders})`);
      params.push(...states);
    }
    if (opts?.targetRepo && this.hasTargetRepoColumn) {
      conditions.push("target_repo = ?");
      params.push(opts.targetRepo);
    }
    if (opts?.tier) {
      conditions.push("tier = ?");
      params.push(opts.tier);
    }
    if (opts?.parties) {
      const addresses = this.partyAddresses(opts.parties);
      const slots = addresses.map(() => "?").join(",");
      conditions.push(addresses.length > 0 ? `(destination_session IN (${slots}) OR source_session IN (${slots}))` : "0");
      params.push(...addresses, ...addresses);
    }
    pushFollowThroughFilters(opts, conditions, params);

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const columns = opts?.compact ? this.compactColumns() : "*";
    // With the tag table, a read sorts the tagged rows (the unary + keeps the planner off the timestamp index) and a walk
    // follows that index. Rows with equal timestamps came in whatever order the plan walked them; rowid now orders them,
    // newest first, on both, so a walk and a read give the same rows.
    const key = opts?.sortByUpdated ? "ts_updated" : "ts_created";
    const newest = tagTable ? `${walk ? key : `+${key}`} DESC, rowid DESC` : `${key} DESC`;
    const orderBy = useActiveFirst
      ? `CASE WHEN state IN ('pending', 'in-progress', 'blocked') THEN 0 ELSE 1 END, ${newest}`
      : newest;
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT ${columns} FROM queue_items ${where} ORDER BY ${orderBy} LIMIT ?`
      )
      .all(...params) as QueueItemRow[];
    const items = this.projectRows(rows, !opts?.compact);
    return opts?.compact ? items.map(compactRow) : items;
  }

  /** The listing projection (list, and show as a listing of one row): each row's item with its delivery outcome, the
   *  owner notifications, ledgers and shared reads read once for all the rows. includeWaiting: full rows (SELECT *). */
  private projectRows(rows: QueueItemRow[], includeWaiting: boolean): QueueItem[] {
    const owners = this.transitionLog.ownerNotificationsForQitems(rows.map((row) => row.qitem_id));
    // The human registry, loaded once at most for the whole listing: by the ledgers, or by a waiting view that needs it.
    let registry: LoadResult | undefined;
    const loadRegistry = () => (registry ??= this.readHumanRegistry());
    const ledgers = this.deliveryOutcomesFor(rows, owners, true, loadRegistry);
    const reads = this.listingReads(rows, includeWaiting);
    return rows.map((r) => {
      const ledger = ledgers.get(r.qitem_id);
      const item = this.rowToItem(r, includeWaiting, { owners: owners.get(r.qitem_id) ?? [], ledger: ledger ?? null, reads, loadRegistry });
      return {
        ...item,
        deliveryOutcome: ledger?.outcome ?? null,
        ...(ledger && ledger.outcome !== "posted" && ledger.outcome !== "accepted" ? { deliveryFailureDetail: ledger.detail } : {}),
      };
    });
  }

  /**
   * OPR.0.3.2.20 — durable attention-class query.
   *
   * Returns OPEN attention-class qitems (the source of truth for the
   * For You Action-required + Approval lenses) by pushing the
   * attention predicate INTO the SQL WHERE clause so the LIMIT
   * applies AFTER attention filtering. This makes the result
   * window-INDEPENDENT by construction: an old human-gate item
   * cannot be evicted past LIMIT by routine open qitems even when
   * there are >>LIMIT of them. (Guard verdict
   * BLOCKER 1 — the prior fetch-then-filter approach in the route
   * could still hide attention items behind ATTENTION_FETCH_BOUND
   * newer routine open qitems.)
   *
   * Attention predicate in SQL (mirror of mission-control read
   * layer + the route-level `isAttentionItem`):
   *   tier = 'human-gate'                              (approval)
   *   OR destination_session matches human-seat regex  (action-required)
   *
   * SQLite has no native regex; LIKE patterns are used as a
   * SUPER-SET (every regex match also matches one of the LIKE
   * patterns). Callers can refine in JS with isAttentionItem if
   * they need strict regex semantics — but for the LIMIT-pushdown
   * guarantee, the SQL superset is what matters: NO attention item
   * is filtered out by the SQL stage.
   *
   * Default open state set: pending|in-progress|blocked. Caller may
   * override via `state`.
   */
  /** Delivered informational records remain queryable after closure. Receipt filtering
   * happens before LIMIT; no prose/tier classifier and no second event store. */
  listDeliveredHumanUpdates(opts: { limit?: number } = {}): Array<QueueItem & { deliveredAt: string; deliveryReceipt: string; deliveryOutcome: "posted" | "accepted" }> {
    if (!this.hasHumanIntentColumn) return [];
    const limit = Number.isFinite(opts.limit) ? Math.max(1, Math.min(101, Math.floor(opts.limit!))) : 20;
    const receipts = `SELECT qitem_id, ts, transition_note FROM queue_transitions` +
      (detectTable(this.db, "queue_transitions_archive") ? ` UNION ALL SELECT qitem_id, ts, transition_note FROM queue_transitions_archive` : "");
    const rows = runSyncSite("queue.delivered_human_updates", () => this.db.prepare(`
      SELECT q.*, r.ts AS delivered_at, r.transition_note AS delivery_receipt
      FROM queue_items q JOIN (${receipts}) r ON r.qitem_id = q.qitem_id
      WHERE q.human_intent = 'update' AND is_human_seat_session(q.destination_session) = 1
        AND (r.transition_note LIKE 'slack-owner-notification-posted %' OR r.transition_note LIKE 'relay-owner-notification-accepted %')
      ORDER BY r.ts DESC, q.qitem_id DESC LIMIT ?
    `).all(limit) as Array<QueueItemRow & { delivered_at: string; delivery_receipt: string }>);
    return rows.map((row) => {
      const deliveryOutcome: "posted" | "accepted" = row.delivery_receipt.startsWith(`${RELAY_OWNER_NOTIFICATION_ACCEPTED_PREFIX} `)
        ? "accepted"
        : "posted";
      return {
        ...this.rowToItem(row),
        deliveryOutcome,
        deliveredAt: row.delivered_at,
        deliveryReceipt: row.delivery_receipt,
      };
    });
  }

  /** Current explicit human FYIs; delivery receipts are not required for local visibility.
   * Filter before the bounded window so agent and malformed destinations cannot hide updates. */
  listOpenHumanUpdates(opts: { limit?: number } = {}): QueueItem[] {
    if (!this.hasHumanIntentColumn) return [];
    const limit = Number.isFinite(opts.limit) ? Math.max(1, Math.min(1001, Math.floor(opts.limit!))) : 100;
    const rows = this.db.prepare(`
      SELECT * FROM queue_items
      WHERE state IN ('pending', 'in-progress', 'blocked')
        AND human_intent = 'update'
        AND is_human_seat_session(destination_session) = 1
      ORDER BY CASE priority WHEN 'critical' THEN 2 WHEN 'urgent' THEN 1 ELSE 0 END DESC, ts_created DESC, qitem_id DESC LIMIT ?
    `).all(limit) as QueueItemRow[];
    return rows.map(row => this.rowToItem(row));
  }

  listAttention(opts?: {
    limit?: number;
    state?: QueueState | QueueState[];
    tag?: string | string[];
    destinationSession?: string;
    sourceSession?: string;
    targetRepo?: string;
    handedOffFrom?: string;
    updatedSince?: string;
    /** false: leave out each row's waiting view, a per-row read most of this listing's cost, for a reader that never shows it. */
    includeWaiting?: boolean;
    /** Only these seats' questions (a network member's room), each by its current addresses: an open row one of them
     *  sent (its ask), or a row one of them holds parked (blocked, its destination). Applied before the limit, so other
     *  seats' questions never fill it. */
    questionsOf?: readonly string[];
  }): QueueItem[] {
    const limit = opts?.limit ?? 100;
    const states = opts?.state
      ? Array.isArray(opts.state) ? opts.state : [opts.state]
      : ["pending" as QueueState, "in-progress" as QueueState, "blocked" as QueueState];

    // Compose the WHERE clause: state-set + attention predicate +
    // optional scope filters (mirrors list() composition so
    // `attention=1` query params remain composable with
    // destinationSession/sourceSession/targetRepo — guard re-verify
    // BLOCKER 1).
    const statePlaceholders = states.map(() => "?").join(", ");
    // The attention predicate is EXACT in SQL (guard re-verify-3
    // BLOCKER 1): is_human_seat_session evaluates
    // the strict regex registered in the QueueRepository constructor.
    // Malformed rows that would have slipped through a LIKE superset
    // (e.g., 'human-@kernel' — empty name segment) are rejected at
    // the SQL stage, BEFORE LIMIT, so they cannot saturate the LIMIT
    // window and hide valid attention items.
    // OPR.0.4.4.19 FR-6 — the attention predicate gains the leg-1 park
    // clause: a qitem parked as state=blocked on a HUMAN-seat blocker is a
    // decision the human owes. Blocking on another qitem (today's shipped
    // usage) does NOT match — is_human_seat_session rejects qitem ids.
    // An ask to a person lands here by its classification (isCurrentHumanAsk), alerted or not, so one to a registered
    // person addressed as a seat or an alias is on Steering too; a reroute ends that.
    const quietAsk = this.hasOwnerNotificationColumns ? `
        OR EXISTS (SELECT 1 FROM queue_transitions ask
          WHERE ask.qitem_id = queue_items.qitem_id AND ask.state = 'pending'
            AND ask.owner_notification_kind = 'human-required'
            AND ask.transition_id = (SELECT MAX(latest.transition_id) FROM queue_transitions latest
              WHERE latest.qitem_id = queue_items.qitem_id AND latest.owner_notification_level IS NOT NULL
                AND latest.owner_notification_kind <> 'human-decision-resolved')
            AND NOT EXISTS (SELECT 1 FROM queue_transitions moved WHERE moved.qitem_id = ask.qitem_id
              AND moved.transition_id > ask.transition_id AND moved.transition_note LIKE 'fallback-routed:%'))` : "";
    // A team's open question to the person in their own conversation (isOpenConversationQuestion, which readers apply
    // exactly): marked a decision, to an address a row records as a conversation's return route.
    const conversationQuestion = this.hasHumanIntentColumn && this.hasReturnRouteColumn ? `
        OR (state IN ('pending', 'in-progress') AND human_intent = 'decision' AND is_human_seat_session(destination_session) = 0
          AND EXISTS (SELECT 1 FROM queue_items routed WHERE routed.return_route = queue_items.destination_session
            AND routed.return_route_basis IN ('issued', 'issued-actor', 'caller')))` : "";
    const conditions: string[] = [
      `state IN (${statePlaceholders})`,
      `(
        is_human_seat_session(destination_session) = 1
        OR (state = 'blocked' AND is_human_seat_session(blocked_on) = 1)${quietAsk}${conversationQuestion}
      )`,
    ];
    if (this.hasHumanIntentColumn) conditions.push("COALESCE(human_intent, 'decision') <> 'update'");
    const params: unknown[] = [...states];
    pushExactTagFilters(opts?.tag, conditions, params, this.hasQueueItemTagsTable);
    if (opts?.destinationSession) {
      const addresses = this.resolveSessionAddresses(opts.destinationSession);
      conditions.push(`destination_session IN (${addresses.map(() => "?").join(",")})`);
      params.push(...addresses);
    }
    if (opts?.sourceSession) {
      const addresses = this.resolveSessionAddresses(opts.sourceSession);
      conditions.push(`source_session IN (${addresses.map(() => "?").join(",")})`);
      params.push(...addresses);
    }
    if (opts?.targetRepo && this.hasTargetRepoColumn) {
      conditions.push("target_repo = ?");
      params.push(opts.targetRepo);
    }
    if (opts?.questionsOf) {
      const addresses = this.partyAddresses(opts.questionsOf);
      conditions.push(addresses.length > 0
        ? `(CASE WHEN state = 'blocked' THEN destination_session ELSE source_session END) IN (${addresses.map(() => "?").join(",")})` : "0");
      params.push(...addresses);
    }
    pushFollowThroughFilters(opts, conditions, params);
    params.push(limit);

    const sql = `
      SELECT * FROM queue_items
      WHERE ${conditions.join(" AND ")}
      ORDER BY ts_created DESC
      LIMIT ?
    `;
    const rows = this.db.prepare(sql).all(...params) as QueueItemRow[];
    return rows.map((r) => this.rowToItem(r, opts?.includeWaiting ?? true));
  }

  /** The team's questions in the person's own conversation that were answered (closed done), newest first: a history of
   *  what the person answered, and where (conversationAnswer). The same SQL shape as listAttention's conversation leg. */
  listAnsweredConversationQuestions(limit = 200): QueueItem[] {
    if (!this.hasHumanIntentColumn || !this.hasReturnRouteColumn) return [];
    const rows = this.db.prepare(`SELECT * FROM queue_items WHERE state = 'done' AND human_intent = 'decision'
        AND is_human_seat_session(destination_session) = 0
        AND EXISTS (SELECT 1 FROM queue_items routed WHERE routed.return_route = queue_items.destination_session
          AND routed.return_route_basis IN ('issued', 'issued-actor', 'caller'))
      ORDER BY ts_updated DESC LIMIT ?`).all(limit) as QueueItemRow[];
    return rows.map((row) => this.rowToItem(row, false)).filter((item) => this.isConversationQuestion(item));
  }

  /** The compact listings' columns: the shared set plus the summary, as authored, a bounded prefix for display, and a
   *  routed row's return route, which isn't elided, so a routed row never lists as unrouted. */
  private compactColumns(): string {
    // Byte slicing preserves embedded NULs (TEXT substr stops there). Four UTF-8 bytes per UTF-16 unit
    // supply the helper's entire prefix; any partial code point at the SQL edge is beyond its bound.
    return COMPACT_QUEUE_COLUMNS + `, CAST(substr(CAST(body AS BLOB), 1, ${QUEUE_DISPLAY_PREFIX_UNITS * 4}) AS TEXT) AS body` + (this.hasSummaryColumn ? ", summary" : "") + (this.hasHumanIntentColumn ? ", human_intent" : "")
      + (this.hasReturnRouteColumn ? ", return_route, return_route_basis" : "");
  }

  /**
   * Find qitems whose `closure_required_at` is past now. Used by watchdog;
   * does NOT itself emit events — callers decide whether to nudge or escalate.
   *
   * Slice 15 (finding 2): optionally rig-scoped, limited, and compact — mirroring
   * `list` — so `rig queue overdue` is bounded and the body field stays absent; displayText may show its first useful line.
   * It doesn't dump every rig's full qitem bodies to a single caller. No args = the prior
   * behavior (all overdue, full rows) for the watchdog.
   */
  findOverdue(opts: FindOverdueOptions & { compact: true }): CompactQueueItem[];
  findOverdue(opts?: FindOverdueOptions & { compact?: false }): QueueItem[];
  findOverdue(opts?: FindOverdueOptions): Array<QueueItem | CompactQueueItem>;
  findOverdue(opts?: FindOverdueOptions): Array<QueueItem | CompactQueueItem> {
    const cutoff = opts?.now ?? new Date().toISOString();
    const conditions = ["state = 'in-progress'", "closure_required_at IS NOT NULL", "closure_required_at <= ?"];
    const params: unknown[] = [cutoff];
    if (opts?.qitemId !== undefined) {
      conditions.push("qitem_id = ?");
      params.push(opts.qitemId);
    }
    if (opts?.rig) {
      const escaped = opts.rig.replace(/%/g, "\\%").replace(/_/g, "\\_");
      conditions.push("(destination_session LIKE ? ESCAPE '\\' OR source_session LIKE ? ESCAPE '\\')");
      params.push(`%@${escaped}`, `%@${escaped}`);
    }
    const columns = opts?.compact ? this.compactColumns() : "*";
    let sql = `SELECT ${columns} FROM queue_items WHERE ${conditions.join(" AND ")} ORDER BY closure_required_at ASC`;
    if (opts?.limit !== undefined) {
      sql += " LIMIT ?";
      params.push(opts.limit);
    }
    const rows = this.db.prepare(sql).all(...params) as QueueItemRow[];
    const items = rows.map((r) => this.rowToItem(r, !opts?.compact && opts?.waiting !== false));
    return opts?.compact ? items.map(compactRow) : items;
  }

  /**
   * Record that an in-progress queue item has exceeded its closure_required_at
   * deadline, appending a transition note and emitting `qitem.closure_overdue`.
   *
   * Deduplicated: if this obligation has already recorded `closure-overdue`
   * since it was claimed (or created), no duplicate event or transition is emitted.
   */
  recordClosureOverdue(qitemId: string, opts?: { now?: string }): PersistedEvent | null {
    const qitem = this.getById(qitemId);
    if (!qitem || qitem.state !== "in-progress" || !qitem.closureRequiredAt) return null;
    const cutoff = opts?.now ?? new Date().toISOString();
    if (qitem.closureRequiredAt > cutoff) return null;
    const claimSince = qitem.claimedAt ?? qitem.tsCreated;
    if (this.hasQueueTransitionsTable) {
      const alreadyRecorded = this.db.prepare(
        `SELECT 1 FROM queue_transitions WHERE qitem_id = ? AND transition_note = 'closure-overdue' AND ts >= ? LIMIT 1`,
      ).get(qitemId, claimSince);
      if (alreadyRecorded) return null;
      if (detectTable(this.db, "queue_transitions_archive")) {
        const alreadyRecordedArchive = this.db.prepare(
          `SELECT 1 FROM queue_transitions_archive WHERE qitem_id = ? AND transition_note = 'closure-overdue' AND ts >= ? LIMIT 1`,
        ).get(qitemId, claimSince);
        if (alreadyRecordedArchive) return null;
      }
    } else {
      const alreadyRecorded = this.db.prepare(
        `SELECT 1 FROM events WHERE type = 'qitem.closure_overdue' AND json_extract(payload, '$.qitemId') = ? AND julianday(created_at) >= julianday(?) LIMIT 1`,
      ).get(qitemId, claimSince);
      if (alreadyRecorded) return null;
    }
    const txn = this.db.transaction(() => {
      if (this.hasQueueTransitionsTable) {
        this.transitionLog.append({
          qitemId,
          state: qitem.state,
          actorSession: "daemon@system",
          transitionNote: "closure-overdue",
          closureTarget: this.retainedClaimBlocker(qitemId),
        });
      }
      return this.eventBus.persistWithinTransaction({
        type: "qitem.closure_overdue",
        qitemId,
        destinationSession: qitem.destinationSession,
        closureRequiredAt: qitem.closureRequiredAt!,
        overdueSince: qitem.closureRequiredAt!,
      });
    });
    const persisted = txn();
    this.eventBus.notifySubscribers(persisted);
    return persisted;
  }

  /** Whether the outbox has its delivery-receipt column (a schema from before the delivery guard has none). */
  private outboxReceipts?: boolean;
  private outboxKeepsReceipts(): boolean {
    if (this.outboxReceipts) return true;
    try {
      this.outboxReceipts = (this.db.prepare("PRAGMA table_info(outbox_entries)").all() as Array<{ name: string }>).some(column => column.name === "guard_delivery");
    } catch { this.outboxReceipts = false; }
    return this.outboxReceipts;
  }

  /** A pending, unclaimed row whose wake OpenRig pasted into its seat's input with the Enter withheld, still standing
   *  there (the row's own nudge result says the input holds it) once the bounded follow-up is over, while the guard still
   *  holds its record or later deliveries are held behind it: a wake that couldn't wake, for the stuck sweep's finding and
   *  its route around the seat (withheldPasteFinding). The follow-up is over when the guard's record has had the wake
   *  ladder's retry cap of tries; with no record (a daemon restart forgets it) once that many retry intervals have
   *  passed since the paste; and for a record those tries never reached (its seat's level held them, say), one interval
   *  after that. */
  withheldWakeStuck(item: Pick<QueueItem, "qitemId" | "state" | "claimedAt" | "destinationSession" | "lastNudgeResult">, now = Date.now()): boolean {
    // Its own result says so; or, after a restart's recovery tried it again and held it, its wake is held for the input.
    const withheld = item.lastNudgeResult?.startsWith("indeterminate:") && item.lastNudgeResult.includes(WITHHELD_INPUT_NOTICE_START);
    if (!this.outbox || item.state !== "pending" || item.claimedAt || !(withheld || item.lastNudgeResult === DRAFT_HELD_WAKE_RESULT)
      || !this.outboxKeepsReceipts()) return false;
    const finding = this.withheldPasteFinding(item.destinationSession);
    if (!finding || !finding.standing.outboxIds.some(id => this.outbox?.getById(id)?.auditPointer === item.qitemId)) return false;
    if (!finding.live && finding.standing.heldBehind.length === 0) return false;
    const cap = resolveWakeRetryCap(), interval = resolveWakeRetryIntervalSeconds() * 1000;
    const elapsed = now - Date.parse(finding.standing.since);
    if (!finding.live) return elapsed >= cap * interval;
    return (this.transport?.withheldPasteRecord?.(item.destinationSession)?.tries ?? 0) >= cap || elapsed >= (cap + 1) * interval;
  }

  /** The active rows findUndelivered considers: each can carry a current owner episode, a legacy nudge failure or a
   *  delivery receipt. Which of them is undelivered is derived per row afterwards. */
  private undeliveredCandidateFilter(opts?: Pick<FindUndeliveredOptions, "qitemId" | "rig">): { conditions: string[]; params: unknown[] } {
    // A wake whose paste stands in its seat's input with the Enter withheld (withheldWakeStuck): its result names the paste,
    // or (tried again after a restart and held) it is held for the input and its receipt names one. Only with an outbox
    // that keeps delivery receipts.
    const withheldWakeCandidate = this.outbox && this.outboxKeepsReceipts() ? `
                             OR (last_nudge_result LIKE 'indeterminate:%' AND instr(last_nudge_result, '${WITHHELD_INPUT_NOTICE_START.replace(/'/g, "''")}') > 0)
                             OR (last_nudge_result = '${DRAFT_HELD_WAKE_RESULT}' AND EXISTS (SELECT 1 FROM outbox_entries withheld
                                   WHERE withheld.audit_pointer = queue_items.qitem_id AND withheld.guard_delivery LIKE '%"withheldPaste"%'))` : "";
    const ownerEpisodeCandidate = this.hasOwnerNotificationColumns
      ? `EXISTS (SELECT 1 FROM queue_transitions owner_episode
                   WHERE owner_episode.qitem_id = queue_items.qitem_id
                     AND owner_episode.owner_notification_level IS NOT NULL)`
      : "0";
    const conditions = [
      "state IN ('pending', 'in-progress', 'blocked')",
      this.dispatchableTransferRow(),
      `((state = 'pending' AND (last_nudge_result LIKE 'failed:%'
                             OR last_nudge_result LIKE 'unroutable:%'
                             OR last_nudge_result LIKE 'awaiting-pickup:%'
                             OR last_nudge_result LIKE 'gateway-owned%'${withheldWakeCandidate}))
         OR ${ownerEpisodeCandidate}
         OR EXISTS (SELECT 1 FROM queue_transitions receipt
                      WHERE receipt.qitem_id = queue_items.qitem_id
                        AND (receipt.transition_note LIKE 'slack-owner-notification-posted %'
                          OR receipt.transition_note LIKE 'relay-owner-notification-accepted %'
                          OR receipt.transition_note LIKE 'slack-owner-notification-transport-failed %'
                          OR receipt.transition_note LIKE 'relay-owner-notification-transport-failed %')))`,
    ];
    const params: unknown[] = [];
    if (opts?.qitemId !== undefined) {
      conditions.push("qitem_id = ?");
      params.push(opts.qitemId);
    }
    if (opts?.rig) {
      const escaped = opts.rig.replace(/%/g, "\\%").replace(/_/g, "\\_");
      conditions.push("(destination_session LIKE ? ESCAPE '\\' OR source_session LIKE ? ESCAPE '\\')");
      params.push(`%@${escaped}`, `%@${escaped}`);
    }
    return { conditions, params };
  }

  /**
   * The ids of the rows findUndelivered considers, oldest first, with no row's delivery outcome derived: a caller that
   * must stay responsive (the stuck sweep) derives each one by id, `findUndelivered({ qitemId })`, between its own
   * yields, so a long candidate set never runs as one synchronous read. On a WAL file database outside a transaction the
   * read runs in rowid windows on its own readonly connection and yields between windows (readRowsCooperatively, one
   * snapshot for the whole read); otherwise it is one id-only read on this handle. Every candidate is returned: nothing
   * is capped, and rows that change after the read are judged on that fresh read by id.
   */
  async undeliveredCandidateIds(opts?: Pick<FindUndeliveredOptions, "rig">): Promise<string[]> {
    const { conditions, params } = this.undeliveredCandidateFilter(opts);
    const where = conditions.join(" AND ");
    const columns = "qitem_id, ts_created, queue_items.rowid AS rid";
    const file = cooperativeReadFile(this.db);
    const rows = file
      ? (await readRowsCooperatively<{ qitem_id: string; ts_created: string; rid: number }>(file, "queue_items",
        `SELECT ${columns} FROM queue_items WHERE queue_items.rowid > ? AND queue_items.rowid <= ? AND ${where}`, params)).rows
      : this.db.prepare(`SELECT ${columns} FROM queue_items WHERE ${where}`).all(...params) as Array<{ qitem_id: string; ts_created: string; rid: number }>;
    // findUndelivered's order: oldest first, ties in rowid order.
    rows.sort((a, b) => (a.ts_created < b.ts_created ? -1 : a.ts_created > b.ts_created ? 1 : a.rid - b.rid));
    return rows.map((row) => row.qitem_id);
  }

  /**
   * Surface two evidence-backed undelivered classes: the original pending
   * create-path nudge failures, and active human-notification episodes whose
   * gateway ledger says transport-failed or receiptless past the post window.
   * A generic null nudge is still excluded; only a structured OWNER episode
   * makes that absence meaningful. READ only — no retry or unwind.
   */
  findUndelivered(opts: FindUndeliveredOptions & { compact: true }): CompactQueueItem[];
  findUndelivered(opts?: FindUndeliveredOptions & { compact?: false }): QueueItem[];
  findUndelivered(opts?: FindUndeliveredOptions): Array<QueueItem | CompactQueueItem>;
  findUndelivered(opts?: FindUndeliveredOptions): Array<QueueItem | CompactQueueItem> {
    // OPR.0.5.6.14 — delivery truth belongs to the CURRENT human-notification
    // episode, not to the row's whole history. Pull every active row that can
    // carry a current episode or a legacy nudge/receipt, then derive/filter in
    // JS. LIMIT is applied after that filtering so historical POSTED episodes
    // cannot consume the window and hide a later failure.
    const { conditions, params } = this.undeliveredCandidateFilter(opts);
    const columns = opts?.compact ? this.compactColumns() : "*";
    const sql = `SELECT ${columns} FROM queue_items WHERE ${conditions.join(" AND ")} ORDER BY ts_created ASC`;
    const rows = this.db.prepare(sql).all(...params) as QueueItemRow[];
    const out: QueueItem[] = [];
    for (const r of rows) {
      const item = this.rowToItem(r, !opts?.compact && opts?.waiting !== false);
      const ledger = this.deliveryOutcomeFor(item.qitemId);
      if (ledger?.outcome === "posted" || ledger?.outcome === "accepted") continue; // the receipt wins, always
      if (ledger?.outcome === "transport-failed") {
        out.push({
          ...item,
          deliveryOutcome: "transport-failed",
          deliveryFailureClass: "transport-failed",
          deliveryFailureDetail: ledger.detail,
        });
      } else if (ledger?.outcome === "never-posted") {
        out.push({
          ...item,
          deliveryOutcome: "never-posted",
          deliveryFailureClass: "never-posted",
          deliveryFailureDetail: ledger.detail,
        });
      } else {
        // No ledger verdict: only the legacy pending failed/unroutable class is
        // undelivered. An active non-human row can still have an old OWNER
        // transition; that historical episode is not a current obligation.
        const lastNudge = item.lastNudgeResult ?? "";
        if (item.state === "pending" && (lastNudge.startsWith("failed:") || recordsNoWakeRoute(lastNudge) || this.withheldWakeStuck(item))) {
          out.push(item);
        }
      }
      if (opts?.limit !== undefined && out.length >= opts.limit) break;
    }
    return opts?.compact ? out.map(compactRow) : out;
  }

  /** Existing address preflight for choosing a receiver or recovery owner.
   *  Recordability is separate and does not establish that somebody can receive the work. */
  acceptsDestination(destinationSession: string): boolean {
    return this.validateRig(destinationSession);
  }

  /** Human ownership includes reserved references and registered aliases, even when
   *  an alias has a terminal binding. Transport capability does not determine identity.
   *  Nobody registered yet (the registry's `noHumans`) is an answer: no canonical address is a person's alias, as when
   *  the registry names people and not this one. A canonical identity is unknown when the registry cannot be read:
   *  throw instead of returning an agent classification that a caller could persist as a route. */
  isHumanDestination(destinationSession: string): boolean {
    if (isHumanSeatSessionRef(destinationSession)) return true;
    if (parseSessionName(destinationSession).kind !== "canonical") return false;
    const registry = this.readHumanRegistry();
    if (!registry.ok && registry.noHumans !== true) {
      throw new QueueRepositoryError("human_registry_unavailable",
        `Cannot classify '${destinationSession}' as human or agent: human registry unavailable (${registry.error}).`);
    }
    return resolveRegisteredHumanAddress(destinationSession, registeredPeople(registry) ?? []) !== null;
  }

  /** OPR.0.5.6.14 — the one destination-classification seam, as the wake path consults it.
   *  Public for the single-row read route; getById itself stays free of topology reads. */
  /** A local, unregistered human decision remains on the attention feed; it has no gateway wake to retry.
   * A broken registry, an external address or any configured person is not evidence of this case. */
  isLocalHumanDecisionWithoutGateway(row: Pick<QueueItem, "state" | "humanIntent" | "destinationSession" | "lastNudgeResult">): boolean {
    if (row.state !== "pending" || row.humanIntent === "update" || row.destinationSession !== "human@kernel"
      || !row.lastNudgeResult?.startsWith("unroutable:")) return false;
    try {
      const registry = this.readHumanRegistry();
      if (registry.ok ? registry.entities.length !== 0 : registry.noHumans !== true) return false;
      return this.classifyDestinationOf(row.destinationSession).class === "unroutable";
    } catch { return false; }
  }

  /** #514 — a pending explicit informational update addressed to a currently registered human
   *  (external or canonical alias, regardless of terminal transport) is correspondence for reading,
   *  not an obligation to claim. Registry unavailable/unregistered and agent destinations read false. */
  isRegisteredHumanUpdate(row: Pick<QueueItem, "state" | "humanIntent" | "destinationSession">): boolean {
    if (row.state !== "pending" || row.humanIntent !== "update") return false;
    try {
      const registry = this.readHumanRegistry();
      return registry.ok && resolveRegisteredHumanAddress(row.destinationSession, registry.entities) !== null;
    } catch { return false; }
  }

  /** Whether the rosters list this address as a hosted member on this host, trigger or not. An unreadable roster reads
   *  false. */
  isHostedMember(destination: string): boolean {
    try {
      return this.hostedMemberFn(destination);
    } catch {
      return false;
    }
  }

  /** Whether two addresses name the same session (one of its canonical or physical names). */
  isSameSession(a: string, b: string): boolean {
    if (a === b) return true;
    try {
      return this.resolveSessionAddresses(a).includes(b) || this.resolveSessionAddresses(b).includes(a);
    } catch {
      return false;
    }
  }

  /** A session's successful read of its own pending inbox, as the list route decides: availability, never a receipt,
   *  claim or answer for any row. Written at most once a minute per session; a failed write is logged once and never
   *  fails the read that made it. `everyRead`: written whenever it's later, for a queue wait's answer, which comes at most
   *  every 20 seconds per waiting seat, so the 2-minute listening window counts from the seat's latest read. */
  recordInboxCheckIn(session: string, at: Date = new Date(), opts?: { everyRead?: boolean }): void {
    const last = this.inboxCheckInWrittenAt.get(session);
    if (!opts?.everyRead && last !== undefined && at.getTime() >= last && at.getTime() - last < INBOX_CHECKIN_WRITE_INTERVAL_MS) return;
    try {
      this.db.prepare(`INSERT INTO queue_inbox_checkins (session, checked_at) VALUES (?, ?)
        ON CONFLICT(session) DO UPDATE SET checked_at = excluded.checked_at WHERE excluded.checked_at > queue_inbox_checkins.checked_at`)
        .run(session, at.toISOString());
      this.inboxCheckInWrittenAt.set(session, at.getTime());
    } catch (err) {
      if (!this.inboxCheckInWriteFailed) {
        console.error(`[queue] inbox check-in not recorded for ${session}: ${err instanceof Error ? err.message : String(err)}`);
      }
      this.inboxCheckInWriteFailed = true;
    }
  }

  /** Each hosted member on this host with its check-in status: its stated cadence against its own inbox reads. A status
   *  only; nothing here changes how work reaches it. */
  hostedMemberCheckIns(now: Date = new Date()): Array<{ seat: string; rung: boolean } & MemberCheckIn> {
    return this.hostedMembersFn().map((m) => ({ seat: m.seat, rung: m.wake !== undefined,
      ...memberCheckInStatus({ checkInMinutes: m.check_in_minutes, onRequest: m.check_in_on_request, cadenceProblem: m.check_in_problem,
        checkIn: this.lastInboxCheckIn(m.seat), now }) }));
  }

  /** One member's check-in status, as `hostedMemberCheckIns` gives it. A seat the rosters don't list here (or can't be
   *  read for) states no cadence, so it reads by its check-ins alone. */
  hostedMemberCheckIn(seat: string, now: Date = new Date()): MemberCheckIn {
    let member: RosterMember | undefined;
    try { member = this.hostedMembersFn().find((m) => this.isSameSession(m.seat, seat)); } catch { member = undefined; }
    // The roster's spelling of the seat, as the list read uses, so both read the same check-ins.
    return memberCheckInStatus({ checkInMinutes: member?.check_in_minutes, onRequest: member?.check_in_on_request,
      cadenceProblem: member?.check_in_problem, checkIn: this.lastInboxCheckIn(member?.seat ?? seat), now });
  }

  /** This session's latest recorded check-in under any of its names. */
  lastInboxCheckIn(session: string): InboxCheckIn {
    try {
      const names = [...new Set([session, ...this.resolveSessionAddresses(session)])];
      const row = this.db.prepare(`SELECT MAX(checked_at) AS at FROM queue_inbox_checkins WHERE session IN (${names.map(() => "?").join(", ")})`)
        .get(...names) as { at: string | null } | undefined;
      return row?.at ? { state: "seen", at: row.at } : { state: "never" };
    } catch {
      return { state: "unknown" };
    }
  }

  /** A remembered routing result is reusable only when both registries were read, including a known empty registry. */
  routingInputsReadable(): boolean {
    const loaded = this.readHumanRegistry();
    return (loaded.ok || loaded.noHumans === true) && !this.hostedRosterUnreadable();
  }

  classifyDestinationOf(destinationSession: string): DestinationClass {
    const loaded = this.readHumanRegistry();
    // An address that once routed work to itself may still be a person's alias or a hosted member, which an unread
    // registry or roster can't rule out. So it reads as that conversation only when both were read (nobody registered
    // counts as read); otherwise it reads as it did before that reading existed.
    const registriesRead = () => (loaded.ok || loaded.noHumans === true) && !this.hostedRosterUnreadable();
    // The predicate's cheap exits and indexed row lookup first, so only an address that routed work to itself reads the rosters.
    const selfRoutedConversation = (dest: string) => this.isSelfRoutedConversation(dest) && registriesRead();
    return classifyDestination(destinationSession, {
      entities: loaded.ok ? loaded.entities : null,
      hasTerminalTransport: (dest) => this.hasTerminalTransport(dest, selfRoutedConversation),
      hostedWake: (dest) => this.hostedWakeFn(dest),
      isHostedMember: (dest) => this.hostedMemberFn(dest),
      hostedCheckIn: (dest) => this.hostedMemberCheckIn(dest),
      isIssuedConversation: (dest) => this.isIssuedConversation(dest),
      isExternalCliSeat: (dest) => this.isExternalCliSeat(dest),
      stoppedSeat: (dest) => this.stoppedSeat(dest),
      isSelfRoutedConversation: selfRoutedConversation,
      personDiscovery: () => this.personDiscovery(),
    });
  }

  /** Whether the hosted rosters can't be read; a check that fails counts as unreadable. */
  private hostedRosterUnreadable(): boolean {
    try { return this.hostedRosterUnavailableFn(); } catch { return true; }
  }

  /** A controlled stop of the current session is not an invalid address. No local standby-helper state is read. */
  private stoppedSeat(destination: string): { reason: string | null; wakeOutcome: string | null } | null {
    try {
      let nodeId = resolveSessionNodeId(this.db, destination);
      if (!nodeId) {
        // A stopped seat has no live binding; its unique canonical topology address still names it.
        const seats = this.db.prepare(`SELECT n.id FROM nodes n JOIN rigs r ON r.id = n.rig_id
          WHERE r.archived_at IS NULL AND (replace(n.logical_id, '.', '-') || '@' || r.name) = ?`)
          .all(destination) as Array<{ id: string }>;
        if (seats.length !== 1) return null;
        nodeId = seats[0]!.id;
      }
      // A stop recorded before the seat's first start: nothing starts it until someone does so explicitly.
      const before = stopBeforeStart(this.db, nodeId);
      if (before && this.db.prepare("SELECT 1 FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.id = ? AND r.archived_at IS NULL").get(nodeId)) return { reason: `${before.reason}; stopped before its first start, so it starts only when started explicitly`, wakeOutcome: null };
      const latest = this.db.prepare(`SELECT s.id FROM sessions s JOIN nodes n ON n.id = s.node_id
        JOIN rigs r ON r.id = n.rig_id WHERE n.id = ? AND r.archived_at IS NULL
        AND s.id = (SELECT id FROM sessions WHERE node_id = n.id ORDER BY created_at DESC, id DESC LIMIT 1)
        AND s.status = 'exited' AND s.intentionally_stopped = 1 AND s.stop_attempt IS NULL`)
        .get(nodeId) as { id: string } | undefined;
      if (!latest) return null;
      const stop = classifyColdStartStop(this.db, nodeId);
      if (stop.kind !== "intentional" && stop.kind !== "daemon_reclaim") return null;
      let wakeOutcome: string | null = null;
      try {
        const wake = this.db.prepare(`SELECT c.last_outcome FROM seat_cold_starts c
          JOIN events e ON e.seq = c.standby_stop_seq AND e.node_id = c.node_id AND e.type = 'session.stopped'
          WHERE c.node_id = ? AND e.seq = (SELECT MAX(seq) FROM events WHERE node_id = c.node_id AND type = 'session.stopped')
          AND json_valid(e.payload) AND json_extract(e.payload, '$.sessionId') = ?`)
          .get(nodeId, latest.id) as { last_outcome: string } | undefined;
        wakeOutcome = wake?.last_outcome ?? null;
      } catch { /* An unreadable attempt record never changes a known stop into a bad address. */ }
      return { reason: stop.reason, wakeOutcome };
    } catch { return null; }
  }

  /** Whether this address is a seat joined with `rig attach` as an external CLI, in an active rig: by its session or its
   *  binding's external name, or as the canonical `<pod>-<member>@<rig>` of such a node. OpenRig can't type into it
   *  (seat-kinds: no inbound transport), so its work waits for that program's own read. An unreadable record reads false. */
  isExternalCliSeat(destination: string): boolean {
    try {
      const external = (rows: Array<{ attachment_type: string | null }>) =>
        rows.some((row) => seatProcessOwner(resolveSeatKind(row.attachment_type)) === "external");
      if (external(this.db.prepare(`SELECT b.attachment_type FROM bindings b JOIN nodes n ON n.id = b.node_id JOIN rigs r ON r.id = n.rig_id
        WHERE r.archived_at IS NULL
          AND (b.external_session_name = ? OR EXISTS (SELECT 1 FROM sessions s WHERE s.node_id = n.id AND s.session_name = ?))`)
        .all(destination, destination) as Array<{ attachment_type: string | null }>)) return true;
      const at = destination.lastIndexOf("@");
      if (at <= 0) return false;
      return external(this.db.prepare(`SELECT b.attachment_type FROM bindings b JOIN nodes n ON n.id = b.node_id JOIN rigs r ON r.id = n.rig_id
        WHERE r.archived_at IS NULL AND r.name = ? AND REPLACE(n.logical_id, '.', '-') = ?`)
        .all(destination.slice(at + 1), destination.slice(0, at)) as Array<{ attachment_type: string | null }>);
    } catch { return false; }
  }

  /** Whether OpenRig issued this address to a person's own conversation here (#3964): its work waits for that conversation
   *  to read it, as a polling hosted member's does. An unreadable record reads false, so the address stays reported. */
  isIssuedConversation(destination: string): boolean {
    return this.hasReturnRouteColumn && isIssuedConversationAddress(this.db, destination);
  }

  /** Whether this address is a person's own conversation here: one OpenRig issued it, or one that routed work to itself. */
  isConversationAddress(destination: string): boolean {
    return this.isIssuedConversation(destination) || this.isSelfRoutedConversation(destination);
  }

  /** A question a team asked the person in their own conversation: a row marked a decision (`humanIntent: "decision"`) to
   *  that conversation's address. It's the person's in either place, the conversation or their Needs you, and the first
   *  answer settles it (settleConversationQuestion). Any state; Needs you takes the open ones. OpenRig's own relays there
   *  aren't: the conversation sends their keys to the seat itself, so an answer anywhere else would reach no seat. */
  isConversationQuestion(item: Pick<QueueItem, "humanIntent" | "destinationSession" | "tags">): boolean {
    return item.humanIntent === "decision" && !isHumanSeatSessionRef(item.destinationSession)
      && !(item.tags ?? []).includes(RELAY_TAG) && this.isConversationAddress(item.destinationSession);
  }

  /** A conversation question still waiting on the person: pending, or claimed by the conversation's agent. */
  isOpenConversationQuestion(item: Pick<QueueItem, "state" | "humanIntent" | "destinationSession" | "tags">): boolean {
    return (item.state === "pending" || item.state === "in-progress") && this.isConversationQuestion(item);
  }

  /** How a conversation question was answered: who closed it done, when, with what words, and where (the conversation
   *  itself, or a person in Studio's Needs you). Null while it's open, or when it ended another way (withdrawn, canceled). */
  conversationAnswer(item: QueueItem): { by: string; at: string; place: "conversation" | "studio" | "elsewhere"; words: string | null } | null {
    if (item.state !== "done" || !this.isConversationQuestion(item)) return null;
    const close = this.closingTransition(item.qitemId, item.state);
    if (!close) return null;
    const place = close.actorSession === item.destinationSession ? "conversation"
      : this.isPersonAddress(close.actorSession) ? "studio" : "elsewhere";
    return { by: close.actorSession, at: close.ts, place, words: item.resolution };
  }

  /** What a second answer to a conversation question is told: where and when the first one was given, and its words. */
  alreadyAnsweredText(item: QueueItem): string | null {
    const answer = this.conversationAnswer(item);
    if (!answer) return null;
    const where = answer.place === "conversation" ? `in your conversation with ${item.sourceSession}`
      : answer.place === "studio" ? `in Studio by ${answer.by}` : `by ${answer.by}`;
    return `Already answered ${where} · ${answer.at}${answer.words ? `: "${answer.words}"` : ""}.`;
  }

  /** Whether this address handed work over here naming itself as the return route (basis `caller`), as a front-door
   *  conversation under the name its person gave it does: it reads its own queue. It's the leftover case: a hosted member,
   *  an issued address, an attached seat or any other topology seat keeps its own reading even if it once routed work to
   *  itself, so nothing calls a seat a conversation, and a person's address is the gateway's to classify. An address that
   *  names another host isn't this daemon's conversation: a route carried from there keeps its host. An unreadable
   *  record reads false. */
  isSelfRoutedConversation(destination: string): boolean {
    return this.hasReturnRouteColumn && splitRoute(destination).host === null && !isHumanSeatSessionRef(destination)
      && !this.isHostedMember(destination) && !this.isIssuedConversation(destination)
      && !this.isExternalCliSeat(destination) && !this.isTopologySeat(destination) && isSelfRoutedAddress(this.db, destination);
  }

  /** Whether the address names a seat in an active rig: a session's name, or the canonical `<pod>-<member>@<rig>` of a node.
   *  A topology that can't be read counts as a seat, so the address reads as it did. */
  private isTopologySeat(destination: string): boolean {
    try {
      if (resolveSessionNodeId(this.db, destination)) return true;
      return !!this.db.prepare(`SELECT 1 FROM nodes n JOIN rigs r ON r.id = n.rig_id
        WHERE r.archived_at IS NULL AND (replace(n.logical_id, '.', '-') || '@' || r.name) = ? LIMIT 1`).get(destination);
    } catch { return true; }
  }

  private isQueueBookkeepingActor(actorSession: string): boolean {
    return isOpenRigSender(actorSession) || (actorSession.endsWith("@system") && !this.isTopologySeat(actorSession));
  }

  /** The owner a note on this open row leaves unwoken, or null. A note is the row's history and wakes nobody by itself,
   *  so the update's receipt tells whoever wrote it, and an answer the owner needs goes by message or by a row of its own.
   *  Null when there's nothing to say:
   *  - the row is closed;
   *  - its owner isn't an agent seat (a person, a conversation and a terminal each have their own routes);
   *  - the writer is that seat under any of its addresses, or OpenRig itself (a seat on a rig named `system` isn't);
   *  - the owner's own work waits on this row with a repeating wait, which a note makes due. */
  noteLeavesOwnerUnwoken(qitemId: string, actorSession: string): string | null {
    const row = this.getById(qitemId);
    if (!row || !isBlockerLive(row.state)) return null;
    const owner = row.destinationSession;
    if (this.isQueueBookkeepingActor(actorSession)) return null;
    if (this.isPersonAddress(owner) || this.isIssuedConversation(owner) || this.isSelfRoutedConversation(owner)
      || !this.isTopologySeat(owner) || isTerminalSeat(this.db, physicalSessionName(this.db, owner))) return null;
    const ownerAddresses = [...new Set([owner, ...this.resolveSessionAddresses(owner)])];
    if (ownerAddresses.includes(actorSession) || this.resolveSessionAddresses(actorSession).some((a) => ownerAddresses.includes(a))
      || physicalSessionName(this.db, actorSession) === physicalSessionName(this.db, owner)) return null;
    const parked = new Set((this.db.prepare(`SELECT qitem_id FROM queue_items WHERE blocked_on = ? AND state = 'blocked'
      AND destination_session IN (${ownerAddresses.map(() => "?").join(", ")})`).all(qitemId, ...ownerAddresses) as Array<{ qitem_id: string }>)
      .map((r) => r.qitem_id).filter((id) => !this.transferFence(id)));
    // The waits a note makes due are the ones refreshQueueWaits picks: active, with this row as blocker. A plain park or a
    // one-shot timer doesn't move on a note, and a wait on work fenced to another host ends without waking anyone.
    if (parked.size > 0 && (this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db)).listActiveContaining(JSON.stringify(qitemId))
      .some((job) => {
        try {
          const wait = JSON.parse(job.specYaml).context?.queue_wait;
          return wait?.blocker === qitemId && parked.has(wait.qitemId);
        } catch { return false; }
      })) return null;
    return owner;
  }

  /** OPR.0.5.6.14 — terminal transport is a CAPABILITY, not topology presence.
   *  An exact session or composed canonical seat is pane-bound only when its
   *  node carries an explicit tmux binding. external_cli is paneless and must
   *  continue to the human-registry/gateway leg. FAIL-OPEN only where the DB
   *  cannot carry classification evidence (empty/partial bootstrap schemas). */
  private hasTerminalTransport(dest: string, selfRoutedConversation: (dest: string) => boolean): boolean {
    try {
      const anyTopology = this.db.prepare("SELECT 1 FROM sessions LIMIT 1").get()
        ?? this.db.prepare("SELECT 1 FROM nodes LIMIT 1").get();
      // With no topology there's no pane, so a row that records this address as a conversation routing to itself is the
      // evidence the fail-open lacks: it reads as that conversation, under the classification's own gate. Otherwise it
      // fails open.
      if (!anyTopology) return !selfRoutedConversation(dest);
      if (this.db.prepare(
        `SELECT 1 FROM sessions s JOIN bindings b ON b.node_id = s.node_id
          WHERE s.session_name = ?
            AND COALESCE(b.attachment_type, 'tmux') = 'tmux'
            AND b.tmux_session IS NOT NULL LIMIT 1`,
      ).get(dest)) return true;
      const at = dest.lastIndexOf("@");
      if (at <= 0) return this.stoppedSeat(dest) === null; // A confirmed stop without a binding is not legacy terminal evidence.
      const seat = dest.slice(0, at);
      const rig = dest.slice(at + 1);
      const composed = this.db.prepare(
        `SELECT 1 FROM nodes n
          JOIN rigs r ON r.id = n.rig_id
          JOIN bindings b ON b.node_id = n.id
          WHERE r.name = ? AND REPLACE(n.logical_id, '.', '-') = ?
            AND COALESCE(b.attachment_type, 'tmux') = 'tmux'
            AND b.tmux_session IS NOT NULL LIMIT 1`,
      ).get(rig, seat);
      return !!composed;
    } catch {
      return true; // schema-partial fixture DB: never discriminate without evidence
    }
  }

  /** Null means legacy/no OWNER history; inactive means OWNER history exists
   *  but the row no longer projects a current human-notification episode.
   *  owners: the row's owner notifications, newest first. */
  private currentDeliveryEpisode(
    item: LedgerItem,
    owners: QueueTransition[],
    loadRegistry: () => LoadResult,
    loadProfiles: (entities: readonly HumanFragment[]) => LoadRelayProfilesResult,
    loadPullOutboxKeys: () => Set<string>,
  ): DeliveryEpisode | "inactive" | null {
    let transition = owners[0];
    if (!transition) return null;
    // A human-decision-resolved notice written BY the transition that closed the row (a human's direct reply closing
    // it) is never posted: the Slack outbound lists active rows only (listHumanAlerts), and that human just answered.
    // It opens no new delivery episode; the delivery that happened is the latest OUTBOUND notice's, to that human.
    // Judged by the notice's own transition, not the row's current state: a resolved notice written while the row
    // stayed active is a real delivery and keeps its outcome after an agent later closes the row.
    let resolvedBy: string | null = null;
    if (transition.ownerNotificationKind === "human-decision-resolved" && !["pending", "in-progress", "blocked"].includes(transition.state)) {
      const outbound = owners.find(isOutboundOwnerNotice);
      if (!outbound) return "inactive";
      resolvedBy = transition.actorSession;
      transition = outbound;
    }
    // A row to a registered shared channel is posted there as a notice (classifyOwnerNotification), people registered
    // or not: its episode is that notice, its ledger that notice's receipts, as a person's.
    if (resolvedBy === null && transition.ownerNotificationKind === "human-update" && item.state !== "blocked"
      && item.destinationSession.endsWith("@external") && this.isSharedChannel(item.destinationSession)) {
      return { notificationKey: `${item.qitemId}:${transition.transitionId}`, startedAt: transition.ts };
    }
    const registry = loadRegistry();
    if (!registry.ok) return "inactive";
    // After that fallback the recipient is the human who answered: the row may be an agent's that was parked on them
    // (its destination is the agent, and closing cleared blocked_on). An answer from someone who isn't a registered person
    // (a network member's agent answers as itself) doesn't make them the recipient: an ask's own notice went to the row's
    // destination, which the ask keeps, so its delivery is still that person's.
    const answeredBy = resolvedBy !== null ? resolveRegisteredHumanAddress(resolvedBy, registry.entities) : null;
    const humanAddress = resolvedBy !== null
      ? answeredBy ?? (transition.state === "pending" ? resolveRegisteredHumanAddress(item.destinationSession, registry.entities) : null)
      : transition.ownerNotificationKind === "human-decision-resolved"
      ? resolveRegisteredHumanAddress(transition.actorSession, registry.entities)
      : item.state === "blocked"
        ? resolveRegisteredHumanAddress(item.blockedOn, registry.entities)
        : resolveRegisteredHumanAddress(item.destinationSession, registry.entities);
    const entity = humanAddress ? registry.entities.find((entry) => entry.address === humanAddress) : undefined;
    // A person with no connector is reached in the Feed and Steering only: nothing is posted to them, so nothing is owed.
    if (entity?.connectorBindings.length === 0) return "inactive";
    const notificationKey = `${item.qitemId}:${transition.transitionId}`;
    // A ready pull-mode relay has no required polling cadence (#2742): while the outbox lists the staged envelope, waiting
    // to be pulled is not a missing post for PULL_OUTBOX_NEVER_POSTED_WINDOW_MS. ledgerOf asks only when nothing else
    // decides the outcome; a notice the outbox doesn't list gets the usual NEVER_POSTED_WINDOW_MS.
    const primary = entity?.connectorBindings.find((b) => b.role === "primary") ?? entity?.connectorBindings[0];
    const awaitingPull = primary?.kind === "relay"
      ? () => {
        const p = loadProfiles(registry.entities).get(primary.connectorRef);
        return p?.ready === true && p.mode === "pull" && loadPullOutboxKeys().has(`${primary.connectorRef}\n${notificationKey}`);
      }
      : undefined;
    // An ask placed on Steering without an alert (RECORD) owes no post: its ledger reports a real receipt (a posting
    // dial set to RECORD posts it) and never a missing one.
    return humanAddress
      ? { notificationKey, startedAt: transition.ts,
          ...(transition.ownerNotificationLevel === "RECORD" ? { quiet: true as const } : awaitingPull ? { awaitingPull } : {}) }
      : "inactive";
  }

  /** OPR.0.5.6.14 — derive the current episode's delivery ledger. Receipt
   *  transitions are same-row but keyed by qitemId:OWNER-transitionId; an old
   *  posted receipt cannot mask a later human park. Legacy pre-OWNER or literal
   *  external rows retain their row-scoped fallback. */
  deliveryOutcomeFor(qitemId: string): { outcome: "posted" | "accepted" | "transport-failed" | "never-posted"; detail: string } | null {
    const ledger = this.deliveryLedger(qitemId);
    return ledger ? { outcome: ledger.outcome, detail: ledger.detail } : null;
  }

  /** OPR.0.5.6.14 + #514 — true when the row's CURRENT ask episode (create-time pending ask
   *  to a registered human, aliases included) has a POSTED or ACCEPTED receipt. Legacy rows with no OWNER
   *  history, inactive episodes, never-posted and transport-failed all read false. Same derivation
   *  as deliveryOutcomeFor; it reads row fields, never the waiting view. */
  humanNotificationPostedThisEpisode(qitemId: string, listed?: ListedLedger): boolean {
    return this.humanNotificationDeliveryThisEpisode(qitemId, listed) !== null;
  }

  private humanNotificationDeliveryThisEpisode(qitemId: string, listed?: ListedLedger): "posted" | "accepted" | null {
    if (!this.hasQueueTransitionsTable) return null;
    const owners = listed?.owners ?? this.transitionLog.ownerNotificationsForQitems([qitemId]).get(qitemId) ?? [];
    const owner = this.currentAskNotification(qitemId, owners);
    if (!owner) return null;
    // The ledger's episode exists only when the destination resolves to a registered human (aliases included).
    const ledger = listed ? listed.ledger : this.deliveryLedger(qitemId, owners);
    if (
      ledger !== null &&
      (ledger.outcome === "posted" || ledger.outcome === "accepted") &&
      ledger.episode?.notificationKey === `${qitemId}:${owner.transitionId}`
    ) {
      return ledger.outcome;
    }
    return null;
  }

  /** The ask's own notification while it still binds its recipient. Only that notification does: create writes it in
   *  state pending, to the destination of that moment. A park notice (its recipient is not retained), a resolution notice,
   *  or a later destination change (routeToFallback opens no new episode) can't establish who has the ask now. */
  private currentAskNotification(qitemId: string, owners: QueueTransition[]): QueueTransition | null {
    const owner = owners[0];
    if (!owner || owner.state !== "pending") return null;
    if (owner.ownerNotificationKind !== "human-required" && owner.ownerNotificationKind !== "human-update") return null;
    const rerouted = this.db.prepare(
      "SELECT 1 FROM queue_transitions WHERE qitem_id = ? AND transition_id > ? AND transition_note LIKE 'fallback-routed:%' LIMIT 1",
    ).get(qitemId, owner.transitionId);
    return rerouted ? null : owner;
  }

  /** True when this row is an ask to a person that's still theirs: its own create-time human-required notification, at
   *  any level, not rerouted since. Every attention reader (listAttention, the list route, the Feed) uses this one
   *  membership, whatever happened to its Slack post. */
  isCurrentHumanAsk(qitemId: string, listed?: ListedLedger): boolean {
    if (!this.hasQueueTransitionsTable) return false;
    const owners = listed?.owners ?? this.transitionLog.ownerNotificationsForQitems([qitemId]).get(qitemId) ?? [];
    return this.currentAskNotification(qitemId, owners)?.ownerNotificationKind === "human-required";
  }

  /** True when this row's current ask was placed on Steering without a Slack alert (human-required at RECORD) and is still
   *  with that person (not rerouted): it waits on them there by design, like a posted ask, so it isn't stuck and nothing
   *  re-offers it. */
  humanAskWithoutAlert(qitemId: string, listed?: ListedLedger): boolean {
    if (!this.hasQueueTransitionsTable) return false;
    const owners = listed?.owners ?? this.transitionLog.ownerNotificationsForQitems([qitemId]).get(qitemId) ?? [];
    const owner = this.currentAskNotification(qitemId, owners);
    // Slack never posts a quiet ask; one that was posted anyway is a posted ask, reported by its receipt.
    return owner?.ownerNotificationKind === "human-required" && owner.ownerNotificationLevel === "RECORD"
      && !this.humanNotificationPostedThisEpisode(qitemId, listed);
  }

  /** True when this row's current ask (its own create-time human-required notification, at any level, not rerouted since)
   *  is with a registered person who has no connector binding now: they're asked on Steering and in the Feed only, so
   *  nothing can be posted to them, an alert included. It waits on them there by design, as an ask without an alert does.
   *  Positive evidence only: an unreadable registry, an address no registered person resolves, or a person with any
   *  binding reads false, and so does a missing delivery verdict on its own. */
  humanAskFeedOnly(qitemId: string, listed?: ListedLedger): boolean {
    if (!this.hasQueueTransitionsTable) return false;
    const owners = listed?.owners ?? this.transitionLog.ownerNotificationsForQitems([qitemId]).get(qitemId) ?? [];
    if (this.currentAskNotification(qitemId, owners)?.ownerNotificationKind !== "human-required") return false;
    const destination = listed?.row?.qitem_id === qitemId ? listed.row.destination_session
      : (this.db.prepare("SELECT destination_session FROM queue_items WHERE qitem_id = ?").get(qitemId) as { destination_session: string } | undefined)?.destination_session;
    try {
      const registry = listed?.loadRegistry ? listed.loadRegistry() : this.readHumanRegistry();
      if (!registry.ok) return false;
      const person = resolveRegisteredHumanAddress(destination, registry.entities);
      return person !== null && registry.entities.some((entity) => entity.address === person && entity.connectorBindings.length === 0);
    } catch { return false; }
  }

  /** owners: the row's owner notifications as ownerNotificationsForQitems gives them, when the caller read them. */
  private deliveryLedger(qitemId: string, owners?: QueueTransition[]): DeliveryLedger | null {
    // Some repository-only fixtures intentionally model the pre-transition
    // schema. Delivery projection is additive there: absence means no verdict,
    // never a list failure.
    if (!this.hasQueueTransitionsTable) return null;
    const row = this.db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?")
      .get(qitemId) as QueueItemRow | undefined;
    if (!row) return null;
    // The delivery episode uses row fields, not the waiting/backstop view. Its receipts are read after it, as they
    // always were for a single row: a receipt committed while the human registry loads is then seen.
    return this.deliveryOutcomesFor([row], owners && new Map([[qitemId, owners]]), true).get(qitemId) ?? null;
  }

  private receiptNotesStatement?: Database.Statement;

  /** The delivery ledger of each row, its reads batched: one read of the rows' owner notifications (unless the caller
   *  read them already), one of their receipts, the human registry loaded once at most. A single row's
   *  (deliveryOutcomeFor, show, the sweeps) is a batch of one. receiptsAfterEpisodes: read the receipts once the
   *  episodes (and so the registry) are worked out; listings and single-row projections use that ordering. */
  private deliveryOutcomesFor(rows: LedgerRow[], knownOwners?: Map<string, QueueTransition[]>, receiptsAfterEpisodes = false,
    sharedRegistry?: () => LoadResult): Map<string, DeliveryLedger> {
    const ledgers = new Map<string, DeliveryLedger>();
    if (!this.hasQueueTransitionsTable || rows.length === 0) return ledgers;
    const qitemIds = rows.map((row) => row.qitem_id);
    const owners = knownOwners ?? this.transitionLog.ownerNotificationsForQitems(qitemIds);
    let notes = receiptsAfterEpisodes ? undefined : this.receiptNotesFor(qitemIds);
    let registry: LoadResult | undefined;
    const loadRegistry = sharedRegistry ?? (() => (registry ??= this.readHumanRegistry()));
    let relayProfiles: LoadRelayProfilesResult | undefined;
    const loadProfiles = (entities: readonly HumanFragment[]) => (relayProfiles ??= loadRelayProfiles(undefined, { entities }));
    let pullOutboxKeys: Set<string> | undefined;
    const loadPullOutboxKeys = () => (pullOutboxKeys ??= listablePullOutboxKeys());
    const episodes = rows.map((row) => {
      const item = ledgerItem(row);
      return { item, episode: this.currentDeliveryEpisode(item, owners.get(row.qitem_id) ?? [], loadRegistry, loadProfiles, loadPullOutboxKeys) };
    });
    notes ??= this.receiptNotesFor(qitemIds);
    for (const { item, episode } of episodes) {
      if (episode === "inactive") continue;
      const ledger = this.ledgerOf(item, episode, notes.get(item.qitemId) ?? []);
      if (ledger) ledgers.set(item.qitemId, ledger);
    }
    return ledgers;
  }

  /** The delivery receipt notes of these qitems, newest first, by qitem. */
  private receiptNotesFor(qitemIds: string[]): Map<string, string[]> {
    this.receiptNotesStatement ??= this.db.prepare(
      `SELECT qitem_id, transition_note FROM queue_transitions
        WHERE qitem_id IN (SELECT value FROM json_each(?)) AND (transition_note LIKE 'slack-owner-notification-posted %'
                             OR transition_note LIKE 'relay-owner-notification-accepted %'
                             OR transition_note LIKE 'slack-owner-notification-transport-failed %'
                             OR transition_note LIKE 'relay-owner-notification-transport-failed %')
        ORDER BY transition_id DESC`,
    );
    const notes = new Map<string, string[]>();
    for (const row of this.receiptNotesStatement.all(JSON.stringify(qitemIds)) as Array<{ qitem_id: string; transition_note: string }>) {
      const own = notes.get(row.qitem_id);
      if (own) own.push(row.transition_note);
      else notes.set(row.qitem_id, [row.transition_note]);
    }
    return notes;
  }

  /** The ledger of one row's current episode, from its receipt notes (newest first). */
  private ledgerOf(item: LedgerItem, episode: DeliveryEpisode | null, notes: string[]): DeliveryLedger | null {
    const currentNotes = episode
      ? notes.filter((note) => note.split(/\s+/).includes(`notification_key=${episode.notificationKey}`))
      : notes;
    const posted = currentNotes.find((note) => note.startsWith("slack-owner-notification-posted "));
    if (posted) return { outcome: "posted", detail: posted, episode };
    const accepted = currentNotes.find((note) => note.startsWith("relay-owner-notification-accepted "));
    if (accepted) return { outcome: "accepted", detail: accepted, episode };
    const failed = currentNotes.find(
      (note) =>
        note.startsWith("slack-owner-notification-transport-failed ") ||
        note.startsWith(`${RELAY_OWNER_NOTIFICATION_TRANSPORT_FAILED_PREFIX} `),
    );
    if (failed) return { outcome: "transport-failed", detail: failed, episode };
    if (episode?.quiet) return null;
    const startedAt = episode?.startedAt ?? item.tsCreated;
    const gatewayRouted = episode !== null || item.lastNudgeResult?.startsWith("gateway-owned") === true;
    if (gatewayRouted) {
      const ageMs = Date.now() - new Date(startedAt.includes("T") ? startedAt : startedAt + "Z").getTime();
      if (ageMs > QueueRepository.NEVER_POSTED_WINDOW_MS
        && !(ageMs <= QueueRepository.PULL_OUTBOX_NEVER_POSTED_WINDOW_MS && episode?.awaitingPull?.())) {
        const key = episode ? ` for notification_key=${episode.notificationKey}` : "";
        return { outcome: "never-posted", detail: `gateway-routed row with no delivery receipt${key} past the post window`, episode };
      }
    }
    return null;
  }

  /** The grace window before a receiptless gateway-routed row honestly reads
   *  never-posted (the connector sweep cadence bounds normal posting latency). */
  static readonly NEVER_POSTED_WINDOW_MS = 120_000;

  /** How long a notice staged in the relay pull outbox may wait for the connector's ack before it reads never-posted
   *  (#2742). */
  static readonly PULL_OUTBOX_NEVER_POSTED_WINDOW_MS = 24 * 60 * 60 * 1000;

  /** Record one wake attempt. */
  /** How a wake queued for the seat's hook bridge ended there, on the row's nudge record, so the queue's own rules (such
   *  as prompt-clear recovery of a refused wake) read the real end and not `bridged:queued` (#3270). A typed fallback's
   *  result is recorded as a typed wake's is. */
  recordBridgedWakeEnd(qitemId: string, end: import("./hook-bridge.js").HookBridgeEnd): void {
    if (this.transferFence(qitemId)) return;
    const typed = end.kind === "typed" && end.result ? this.classifyWakeResult(end.result as Awaited<ReturnType<QueueNudgeTransport["send"]>>) : null;
    const result = typed ? typed.nudgeResult
      : end.kind === "handed-to-hook" ? "bridged:handed-to-hook"
      : end.kind === "not-delivered" ? "failed:hook_bridge_not_delivered"
      : "indeterminate:hook_bridge_claimed_unacked";
    const intent = this.outbox?.getById(end.outboxId);
    if (intent && this.wakeOutcomeStale(intent)) return;
    this.recordNudgeAttempt(qitemId, result, typed?.usageLimit);
  }

  recordNudgeAttempt(qitemId: string, result: string, usageLimit?: { asOf: string; resetsAt: string; sessionName?: string }): void {
    const ts = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE queue_items
           SET last_nudge_attempt = ?, last_nudge_result = ?
         WHERE qitem_id = ?`
      )
      .run(ts, result, qitemId);
    if (usageLimit) {
      // The receipt's words stay as every reader knows them; the row says what they can't. Delivery bookkeeping, so a
      // reserved daemon actor: it isn't a change to the row for the wake ladder, the stuck sweep or recovery
      // (lastMeaningfulTransition), as closure-overdue's note isn't.
      const row = this.getById(qitemId);
      // It names the session the wake was sent to, which a reroute during the send can't change, and an in-progress row
      // keeps its retained claim blocker, as every other non-state receipt does.
      if (row) this.transitionLog.append({ qitemId, state: row.state, actorSession: "daemon@system",
        transitionNote: `wake reached ${usageLimit.sessionName ?? row.destinationSession}, or may have, at its usage limit (recorded ${usageLimit.asOf}; resets ${usageLimit.resetsAt}); delivery=${result}. Its agent isn't expected to read it before the reset.`,
        closureTarget: row.state === "in-progress" ? this.retainedClaimBlocker(qitemId) : undefined });
    }
    // The transport's definite no-write refusal establishes the episode even when a
    // fresh hook hid needs_input. Uncertain delivery never arms clear-triggered replay.
    if (!this.promptClearRetries.has(qitemId) && isPromptOwnedWakeRefusal(result)) {
      const row = this.getById(qitemId);
      if (row?.state === "pending") this.promptRecoveryState.set(row.destinationSession, true);
    }
  }

  private handoffClosingResolution(source: QueueItem, outcome: string | undefined): string | null {
    const previous = source.resolution;
    if (previous && typeof outcome === "string" && outcome.trim() && !isBlockerLive(source.state)) {
      // A non-live handoff does not leave the live-to-closed transition that signals an appended outcome.
      // Keep any identifiable fallback line last, where a later reroute can replace it without touching the outcome.
      const fallbackStart = this.fallbackLineStart(source.qitemId, previous);
      if (fallbackStart !== null) {
        const earlierOutcomes = previous.slice(0, Math.max(0, fallbackStart - 1));
        return `${appendClosingResolution(earlierOutcomes, outcome)}\n${previous.slice(fallbackStart)}`;
      }
    }
    return appendClosingResolution(previous, outcome);
  }

  /**
   * Where, in the row's `resolution`, the fallback line `routeToFallback` last wrote begins; null when it cannot be
   * told, and the field is then left whole. The row's own transitions say what that reroute printed: a newest-first
   * seek by row on the live log, then on the archive the retention sweep moves an aged closed row's transitions to,
   * stopping at the reroute's own transition (the in-process one, with no identity provenance), whose note is `fallback-routed: <from> → <to> (<reason>)`. The line is
   * `fallback: <reason>`, built from the same printed reason, so it starts at a line start `i` of the field with
   * `fallback: ` there and the rest of the field, `r`, satisfying note ends with ` (r)`. Neither the destinations nor
   * the chain are consulted, so how a value was stored cannot matter. At most one `i` can satisfy it when the field
   * ends with that line: a longer `r` would have to be preceded in the note by ` (`, and a shorter one starts inside the
   * reason, right after a newline, which is not ` (`.
   *
   * A close that came after that reroute from an open state may have appended an outcome behind the line, and an
   * outcome can read like the line, so then only a field that is nothing but the line (`i` = 0, which an appended
   * outcome would lengthen) is accepted.
   */
  private fallbackLineStart(qitemId: string, resolution: string): number | null {
    let note: string | null = null;
    let newerClosed = false;
    let outcomeMayFollow = false;
    for (const table of ["queue_transitions", ...(detectTable(this.db, "queue_transitions_archive") ? ["queue_transitions_archive"] : [])]) {
      // The reroute's transition is written in-process, so it has no identity provenance; the update route records one
      // on every write and takes the actor and note from the request, so a transition it wrote can carry the same
      // actor and note without being a reroute (the trust rule replyToChoiceFor uses). A schema without the column
      // predates the update route's provenance and reads every row as unstamped.
      const stamped = (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === "identity_provenance");
      const newestFirst = this.db.prepare(
        `SELECT state, actor_session, transition_note, ${stamped ? "identity_provenance" : "NULL AS identity_provenance"} FROM ${table} WHERE qitem_id = ? ORDER BY transition_id DESC`,
      );
      for (const row of newestFirst.iterate(qitemId) as Iterable<{ state: string; actor_session: string; transition_note: string | null; identity_provenance: string | null }>) {
        if (newerClosed && isBlockerLive(row.state as QueueState)) outcomeMayFollow = true;
        if (row.identity_provenance === null && row.actor_session === FALLBACK_ACTOR && row.transition_note?.startsWith("fallback-routed: ")) {
          note = row.transition_note;
          break;
        }
        newerClosed = !isBlockerLive(row.state as QueueState);
      }
      if (note !== null) break;
    }
    if (note === null) return null;
    const printed = note;
    const startsHere = (i: number) =>
      resolution.startsWith("fallback: ", i) && (i === 0 || resolution[i - 1] === "\n") && printed.endsWith(` (${resolution.slice(i + "fallback: ".length)})`);
    if (outcomeMayFollow) return startsHere(0) ? 0 : null;
    for (let i = 0; i < resolution.length; i = resolution.indexOf("\n", i) + 1 || resolution.length) {
      if (startsHere(i)) return i;
    }
    return null;
  }

  /**
   * Pod-fallback: redirect qitem to a fallback destination (e.g., when a seat
   * is unreachable). Emits qitem.fallback_routed; preserves chain_of_record.
   *
   * `opts` is for a caller that moves a row on an earlier read. `expectState` and `expectDestination` are checked
   * against the row read inside the transaction that moves it, so a row claimed or rerouted since that read is
   * refused (`fallback_state_mismatch`, `fallback_destination_mismatch`) and left unchanged. The expected destination
   * matches any of the row's session addresses, as a claim does. `wake` stages a durable wake for the new destination
   * in the same transaction, keyed on this reroute's transition; it is refused for a row that is not pending
   * (`wake_not_admitted`), since delivery only wakes a pending row. A caller that passes no `opts` gets the move it
   * always got.
   */
  routeToFallback(
    qitemId: string,
    fallbackDestination: string,
    reason: string,
    opts: { expectState?: string; expectDestination?: string; wake?: boolean } = {},
  ): QueueItem {
    this.fallbackPreconditions(qitemId, opts);
    const ts = new Date().toISOString();
    const result = this.db.transaction(() => this.fallbackInTransaction(qitemId, fallbackDestination, reason, opts, ts))();
    this.eventBus.notifySubscribers(result.event);
    if (result.wakeId) this.deliverWakeIntentAfterCommit(result.wakeId);
    return this.getByIdOrThrow(qitemId);
  }

  /** routeToFallback for OpenRig's own move of a row with its wait (a network binding's carry): a blocked row's park wake
   *  goes with it to the new destination, never fewer than it had (keptWakePlan): a blocker's wake and a repeating wait
   *  follow the row; an owed one-shot is re-armed there with the same deadline, as a seat move re-arms one; any other live
   *  wake is replaced by an ordinary one-shot there, due when it was. `keptWake` says which. The move's reason is recorded
   *  on its transition only, never in the row's resolution: that stays its closer's answer. */
  routeToFallbackKeepingWait(qitemId: string, fallbackDestination: string, reason: string, opts: { expectState?: string } = {}):
    { item: QueueItem; keptWake: KeptWake | null } {
    this.fallbackPreconditions(qitemId, opts);
    const ts = new Date().toISOString();
    const result = this.db.transaction(() => this.fallbackInTransaction(qitemId, fallbackDestination, reason, { ...opts, keepWait: true }, ts))();
    this.eventBus.notifySubscribers(result.event);
    if (result.wakeId) this.deliverWakeIntentAfterCommit(result.wakeId);
    return { item: this.getByIdOrThrow(qitemId), keptWake: result.keptWake };
  }

  /** The checks routeToFallback makes before its transaction: a fenced row, an invalid expected state, a wake with no store. */
  private fallbackPreconditions(qitemId: string, opts: { expectState?: string; wake?: boolean }): void {
    this.assertNotFenced(qitemId);
    if (opts.expectState !== undefined && !isQueueState(opts.expectState)) {
      throw new QueueRepositoryError(
        "invalid_state",
        `expectState=${opts.expectState} not valid; valid: ${QUEUE_STATES.join(", ")}`,
      );
    }
    if (opts.wake && !this.outbox) {
      throw new QueueRepositoryError(
        "wake_intent_store_unavailable",
        "a fallback with a wake requires an attached wake-intent store to make its wake durable — none attached",
      );
    }
  }

  /** routeToFallback's writes, inside a transaction its caller owns. It returns what has to happen after that
   *  transaction commits (the event to publish and the wake to deliver), so a caller that moves several rows in one
   *  transaction (#4420) publishes nothing until all of them have committed. */
  private fallbackInTransaction(
    qitemId: string,
    fallbackDestination: string,
    reason: string,
    opts: { expectState?: string; expectDestination?: string; expectAddresses?: ReadonlySet<string>; wake?: boolean; keepWait?: boolean },
    ts: string,
  ): { event: PersistedEvent; wakeId: string | null; transitionId: number; wake: "staged" | "not_retained" | "none"; wakeIdTaken: boolean;
    keptWake: KeptWake | null } {
    let wakeId: string | null = null;
    let keptWake: KeptWake | null = null;
    let wake: "staged" | "not_retained" | "none" = "none";
    let wakeIdTaken = false;
    {
      const qitem = this.getById(qitemId);
      if (!qitem) {
        throw new QueueRepositoryError("qitem_not_found", `qitem ${qitemId} not found`);
      }
      if (opts.expectState !== undefined && qitem.state !== opts.expectState) {
        throw new QueueRepositoryError(
          "fallback_state_mismatch",
          `qitem ${qitemId} is ${qitem.state}, not ${opts.expectState}; it was not rerouted`,
          { state: qitem.state, destinationSession: qitem.destinationSession },
        );
      }
      if (
        opts.expectDestination !== undefined
        // A seat move gives the source seat's own addresses, bound to its node (#4420); otherwise the name's expansion.
        && !(opts.expectAddresses ? opts.expectAddresses.has(qitem.destinationSession)
          : this.resolveSessionAddresses(opts.expectDestination).includes(qitem.destinationSession))
      ) {
        throw new QueueRepositoryError(
          "fallback_destination_mismatch",
          `qitem ${qitemId} is addressed to ${qitem.destinationSession}, not ${opts.expectDestination}; it was not rerouted`,
          { state: qitem.state, destinationSession: qitem.destinationSession },
        );
      }
      if (opts.wake && qitem.state !== "pending") {
        throw new QueueRepositoryError(
          "wake_not_admitted",
          `qitem ${qitemId} is ${qitem.state}; a fallback wakes its new destination only for a pending row (omit the wake, or unclaim the row first)`,
        );
      }
      const originalDestination = qitem.destinationSession;
      const newChain = JSON.stringify([...(qitem.chainOfRecord ?? []), `fallback-from:${originalDestination}`]);

      // The field held only a fallback line before a close could store an outcome. The line this method last
      // wrote is replaced, as it always was; anything else in the field is an outcome (possibly after an
      // earlier fallback line) and stays, with the new line after it. "The line it last wrote" comes from the
      // row's own transitions, so no marker is stored in the text. When the row has closed since, the field may
      // end with an outcome that reads like that line, so then only a field that is exactly the line (an
      // appended outcome would make it longer) is replaced; with no such reroute transition the field is left whole.
      const fallbackLine = `fallback: ${reason}`;
      const start = qitem.resolution ? this.fallbackLineStart(qitemId, qitem.resolution) : null;
      const kept = qitem.resolution && start !== null ? qitem.resolution.slice(0, Math.max(0, start - 1)) : qitem.resolution;
      // OpenRig's own move with the row's wait (keepWait, a network binding's carry) writes no line here: its reason is on
      // the reroute's transition below. The field stays what the row's closer answers, which for work the network sent is
      // the result its requester gets (closingWords), so no local seat or command reaches them.
      const nextResolution = opts.keepWait ? (qitem.resolution ?? null) : kept ? `${kept}\n${fallbackLine}` : fallbackLine;
      // keepWait: how the row's park wake goes with it, read while the row is still parked where it was, before the reroute
      // ends its timer below.
      const plan = opts.keepWait && qitem.state === "blocked" ? this.keptWakePlan(qitemId, fallbackDestination, qitemId, true) : null;

      this.db
        .prepare(
          `UPDATE queue_items
             SET destination_session = ?,
                 ts_updated = ?,
                 chain_of_record = ?,
                 resolution = ?
           WHERE qitem_id = ?`
        )
        .run(fallbackDestination, ts, newChain, nextResolution, qitemId);
      pinQueueSeatOwners(this.db, qitemId, "destination");
      // A park timer targets the owner that parked the row. Once the row belongs to someone else it must not keep
      // waking the old owner, so it ends here like any other exit from the park. A repeating wait is left running:
      // it resolves its recipient from the row's current owner at delivery (evaluateQueueWait).
      const armed = this.wakeRepo.getStatus(qitemId);
      const armedJob = armed?.kind === "timer" ? (this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db)).getById(armed.ref) : null;
      if (!armedJob || !isQueueWait(armedJob.specYaml)) this.retireParkGeneratedTimer(qitemId, "park_rerouted");

      const transition = this.transitionLog.append({
        qitemId,
        state: qitem.state,
        actorSession: FALLBACK_ACTOR,
        transitionNote: `fallback-routed: ${originalDestination} → ${fallbackDestination} (${reason})`,
        closureTarget: qitem.state === "in-progress" ? this.retainedClaimBlocker(qitemId) : undefined,
      });
      if (plan) {
        keptWake = this.applyKeptWake(plan, { qitemId, blockedOn: qitem.blockedOn ?? "", transitionId: transition.transitionId,
          destination: fallbackDestination, actor: FALLBACK_ACTOR, retireReason: `${reason}: the wake is re-armed for ${fallbackDestination}`, ts });
      }

      // The row keeps its id, so the wake is keyed on this reroute's transition rather than on the row. The wake its
      // create staged for the old destination stays where it is and is not delivered, since the row no longer waits
      // on that seat (currentWakeIntent). OpenRig moved the row, so the wake comes from OpenRig. A wake that cannot be
      // staged undoes the move; a full held-message quota at the new destination does not: as with a handoff's wake,
      // the wake is recorded as not retained and the reroute stands.
      if (opts.wake) {
        // The transition is new, so an entry the outbox already holds under its wake id is not this reroute's wake: a
        // row created with the id `fallback-<N>` holds it as its create wake. The outbox would hand that entry back,
        // and the move would deliver that row's wake while the new seat is never woken. The wake is staged under the
        // first `:<k>` id the outbox doesn't hold, and the row records the collision. The row's own create wake id is
        // never a candidate, held or not: a row created with the id `fallback-<N>` or `fallback-<N>:<k>` and no nudge
        // leaves it free, and wakeReplacedByReroute would read this wake as the row's create wake, which any earlier
        // reroute to the same seat replaces.
        const keyed = `${FALLBACK_WAKE_PREFIX}${transition.transitionId}`;
        const ownCreateWake = `${WAKE_INTENT_PREFIX}${qitemId}`;
        const holderOf = (id: string) => this.db.prepare("SELECT audit_pointer, destination_session FROM outbox_entries WHERE outbox_id = ?")
          .get(id) as { audit_pointer: string | null; destination_session: string } | undefined;
        const holder = holderOf(keyed);
        let outboxId = keyed;
        for (let k = 1; outboxId === ownCreateWake || holderOf(outboxId); k++) outboxId = `${keyed}:${k}`;
        if (outboxId !== keyed) {
          wakeIdTaken = true;
          this.transitionLog.append({
            qitemId,
            state: qitem.state,
            actorSession: FALLBACK_ACTOR,
            transitionNote: `fallback-wake-id-taken: ${keyed} already names `
              + (holder ? `a wake for ${holder.audit_pointer ?? "no row"} to ${holder.destination_session}` : "this row's create wake")
              + `; this reroute's wake to ${fallbackDestination} is ${outboxId}`,
          });
        }
        try {
          this.db.transaction(() => this.recordWakeIntent({
            outboxId,
            auditPointer: qitemId,
            qitemId,
            fromSession: OPENRIG_SENDER,
            toSession: fallbackDestination,
            identityProvenance: null,
            bareBody: renderQueueHandoffNudge(qitemId, qitem.summary),
            tags: [WAKE_TRIGGER_OPENRIG_TAG],
          }))();
          wakeId = outboxId;
          wake = "staged";
        } catch (err) {
          if ((err as { code?: string }).code !== "retained_quota_full") throw err;
          this.recordNudgeAttempt(qitemId, `${WAKE_NOT_RETAINED}${(err as Error).message}`);
          wake = "not_retained";
        }
      }

      const event = this.eventBus.persistWithinTransaction({
        type: "qitem.fallback_routed",
        qitemId,
        originalDestination,
        rerouteDestination: fallbackDestination,
        reason,
      });
      return { event, wakeId, transitionId: transition.transitionId, wake, wakeIdTaken, keptWake };
    }
  }

  /** The names this daemon resolves to the same seat as `name` (its canonical and physical session names). */
  sessionAddressesOf(name: string): string[] {
    return [...new Set([name, ...this.resolveSessionAddresses(name)])];
  }

  /**
   * #4420 `rig seat move-work`: the open rows addressed to a seat, each with the facts a move depends on and what the move
   * would do to it, and the open rows of that seat it leaves out, each with why. Reads only.
   *
   * Selected: the seat's open obligations (listOpenObligations). Left out: transfer-fenced rows, OpenRig's roster-ready
   * notice, and an unheld escalation about the seat's own prompt. The planned action for a blocked row follows its
   * current wake (QueueWakeRepository.getStatus): a blocker wake and a repeating wait follow the row; an owed one-shot
   * timer is re-armed for the destination with the same deadline; a delivered one stays used; a held one (fired, retained)
   * makes the move skip the row, with the reason. A live attached watchdog job follows the row when the job moves too,
   * and otherwise the row is skipped. A non-live wake whose attached job will never wake the row again
   * (seatMoveJobIsFinal) leaves the row free to move with no wake: the job stays, without being restarted, detached
   * or re-armed. A job stopped by `rig down` or retired with its rig or member comes back on a later start, so its
   * row is skipped like a live job's; a job that can't be found reads as unknown and also keeps the row. `jobs`: the
   * active watchdog jobs whose recipient is the source, or that are attached to one of its selected rows (including
   * stopped and terminal jobs), each with whether it moves and, when it doesn't, why.
   */
  planSeatMove(sourceSession: string, sourceAddresses?: readonly string[], shared?: SeatMoveSharedAddresses):
    { members: SeatMoveMember[]; jobs: SeatMoveJobMember[]; omitted: Array<{ qitemId: string; state: string; reason: string }> } {
    const addresses = sourceAddresses ? [...sourceAddresses] : this.sessionAddressesOf(sourceSession);
    const addressSet = new Set(addresses);
    const open = this.listOpenObligations(sourceSession, -1, addresses);
    // #4479 round 3: an address another seat (archived or earlier) also derives doesn't show whose a row is. A row there is
    // the source's only when its claim generation is the source node's; any other is left out, with the reason.
    const unproven = new Set(shared ? open.filter((row) => this.sharedAddressUnproven(row.qitemId, shared) !== null).map((row) => row.qitemId) : []);
    const selected = open.filter((row) => !unproven.has(row.qitemId));
    const selectedIds = new Set(selected.map((row) => row.qitemId));
    const slots = addresses.map(() => "?").join(",");
    const omitted = (this.db.prepare(
      `SELECT qitem_id, state, tags, source_session FROM queue_items
        WHERE destination_session IN (${slots}) AND state IN ('pending', 'in-progress', 'blocked') ORDER BY ts_created`,
    ).all(...addresses) as Array<{ qitem_id: string; state: string; tags: string | null; source_session: string }>)
      .filter((row) => !selectedIds.has(row.qitem_id))
      .map((row) => ({
        qitemId: row.qitem_id,
        state: row.state,
        reason: unproven.has(row.qitem_id) ? this.sharedAddressUnproven(row.qitem_id, shared!)!
          : this.isFenced(row.qitem_id) ? "transfer_fenced"
          : isRosterReadyNotice(row) ? "roster_ready_notice" : "own_prompt_escalation",
      }));
    const jobsRepo = this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db);
    const relevantJobIds = new Set<string>();
    for (const job of jobsRepo.listActive()) {
      const recipient = this.seatMoveEffectiveTarget(job);
      if (addressSet.has(recipient ?? job.targetSession)) relevantJobIds.add(job.jobId);
    }
    for (const row of selected) {
      const wake = this.wakeRepo.getStatus(row.qitemId);
      if (wake?.kind === "watchdog") relevantJobIds.add(wake.ref);
    }
    const jobs = [...relevantJobIds]
      .map((jobId) => this.seatMoveJobFacts(jobId, addressSet, selectedIds, shared))
      .filter((job): job is SeatMoveJobMember => job !== null)
      .sort((a, b) => a.jobId.localeCompare(b.jobId));
    const jobActions = new Map(jobs.map((job) => [job.jobId, job.action]));
    const members = selected.map((row) => this.seatMoveMemberFacts(row.qitemId, jobActions)).filter((m): m is SeatMoveMember => m !== null);
    return { members, jobs, omitted };
  }

  private seatMoveEffectiveTarget(job: WatchdogJob): string | null {
    if (job.policy === "context-usage-threshold") return job.targetSession;
    try {
      const spec = parseYaml(job.specYaml) as { target?: string | { session?: unknown } } | null;
      const target = typeof spec?.target === "string" ? spec.target
        : typeof spec?.target?.session === "string" ? spec.target.session : null;
      return target ?? job.targetSession;
    } catch {
      return null;
    }
  }

  private seatMoveJobFacts(jobId: string, sourceAddresses: Set<string>, selectedIds: Set<string>, shared?: SeatMoveSharedAddresses): SeatMoveJobMember | null {
    const jobsRepo = this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db);
    const job = jobsRepo.getById(jobId);
    if (!job) return null;
    const recipientSession = this.seatMoveEffectiveTarget(job);
    const recurringRecipientPolicy = job.policy === "periodic-reminder" || job.policy === "artifact-pool-ready" || job.policy === "edge-artifact-required";
    const attachmentRows = recurringRecipientPolicy
      ? this.wakeRepo.findCurrentBlockedQitemsByAttachedWatchdog(jobId)
      : this.wakeRepo.findLiveQitemsByAttachedWatchdog(jobId);
    // A row a queue transfer relinquished is another host's now: it doesn't hold the job here (as in the round 5 checks).
    const attachments = attachmentRows.filter((row) => !this.transferFence(row.qitemId)).map((row) => row.qitemId).sort();
    const reason = this.seatMoveJobSkipReason(job, recipientSession, sourceAddresses, attachments, selectedIds, shared);
    return {
      jobId: job.jobId,
      policy: job.policy,
      targetSession: job.targetSession,
      recipientSession: recipientSession ?? job.targetSession,
      specHash: createHash("sha256").update(job.specYaml).digest("hex"),
      attachments,
      action: reason ? { kind: "skip", reason } : { kind: "move" },
    };
  }

  private seatMoveJobSkipReason(job: WatchdogJob, recipientSession: string | null, sourceAddresses: Set<string>,
    attachments: string[], selectedIds: Set<string>, shared?: SeatMoveSharedAddresses): string | null {
    if (job.state !== "active") {
      // #5094: a job that comes back on a later start holds its rows here; say so, not just that it is stopped.
      if (job.state === "stopped" && job.terminalReason === RIG_DOWN_STOP_REASON) {
        return "job is stopped by rig down and resumes when its rig starts again";
      }
      if (job.state === "terminal" && (DECLARED_RETIRED_REASONS as readonly string[]).includes(job.terminalReason ?? "")) {
        return `job is retired (${job.terminalReason}) and revives when its rig starts again`;
      }
      return `job is ${job.state}`;
    }
    // A continuity watch the daemon generated, by its registration and mode as well as its marker: a reminder whose text
    // only quotes the marker is an ordinary reminder.
    if (job.policy === "seat-pool" || isGeneratedContinuityWatch(job)) return "rig-derived job";
    if (AUTO_REGISTERED_POLICIES.includes(job.policy)) return "rig-derived auto-registration";
    if (isQueueWait(job.specYaml)) return "queue-controlled repeating wait";
    if (this.wakeRepo.hasTimerArm(job.jobId)) return "queue-controlled park timer";
    if (job.registeredBySession === "daemon@kernel") return "daemon-managed job";
    if (job.registeredBySession.startsWith("external:") || job.registeredBySession.endsWith("@external")) return "external job";
    if (recipientSession === null) return "external target could not be resolved from its spec";
    if (!sourceAddresses.has(recipientSession)) return `external recipient ${recipientSession} does not follow the source seat`;
    if (["workflow-keepalive", "parked-owner-consumer", "idle-gate-qitem", "delivery-deferral", "delivery-digest-flush", "idle-lead-notice"].includes(job.policy)) {
      return "recipient is computed by the policy";
    }
    if (job.policy === "context-usage-threshold") return "job watches the seat's context";
    if (!(job.policy === "periodic-reminder" || job.policy === "artifact-pool-ready" || job.policy === "edge-artifact-required")) {
      return "job watches the seat or is not a recipient-only policy";
    }
    // #4479 round 3: an address another seat (archived or earlier) also derives doesn't show whose a reminder to it is,
    // as it doesn't for a row there, and a job has no claim to prove it: the job stays.
    // The stored target is checked too: a move rewrites it with the recipient.
    const sharedWith = shared?.addresses.find((entry) => entry.address === recipientSession || entry.address === job.targetSession);
    if (sharedWith) {
      const role = sharedWith.address === recipientSession ? "recipient" : "stored target";
      return `${role} ${sharedWith.address} is also derived by ${sharedWith.with.join(", ")}; the job can't be shown to be this seat's`;
    }
    const outside = attachments.filter((qitemId) => !selectedIds.has(qitemId));
    if (outside.length > 0) return `job is shared with rows outside the move: ${outside.join(", ")}`;
    return null;
  }

  private seatMoveLastOccurrence(job: WatchdogJob): SeatMoveLastOccurrence {
    const receiptBacked = job.policy === "periodic-reminder" || job.policy === "artifact-pool-ready" || job.policy === "edge-artifact-required";
    const latestHistory = () => this.db.prepare(
      `SELECT delivery_target_session, delivery_status, evaluation_notes, evaluated_at FROM watchdog_history
        WHERE job_id = ? AND delivery_target_session IS NOT NULL AND delivery_status IS NOT NULL
        ORDER BY evaluated_at DESC, history_id DESC LIMIT 1`,
    ).get(job.jobId) as { delivery_target_session: string; delivery_status: string; evaluation_notes: string | null; evaluated_at: string } | undefined;
    const parseNotes = (text: string | null): Record<string, unknown> => {
      try { return text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { return {}; }
    };
    if (receiptBacked && this.hasOutboxTable()) {
      const row = this.db.prepare(
        `SELECT outbox_id, destination_session, delivery_state, ts_dispatched, guard_delivery FROM outbox_entries
          WHERE audit_pointer = ? AND substr(outbox_id, 1, 20) = 'watchdog-occurrence-'
          ORDER BY ts_dispatched DESC, rowid DESC LIMIT 1`,
      ).get(job.jobId) as { outbox_id: string; destination_session: string; delivery_state: string; ts_dispatched: string; guard_delivery: string | null } | undefined;
      // A queue row or note an artifact policy wrote at a queue-only seat before such a write got its own receipt (#4420)
      // is in history alone, untracked by any receipt, and is newer than the receipt of an earlier occurrence. So is such
      // a write that failed with no input: it is the last occurrence, not the earlier receipt.
      const history = row && job.policy !== "periodic-reminder" ? latestHistory() : undefined;
      const historyNotes = history ? parseNotes(history.evaluation_notes) : {};
      const laterUntracked = !!history && history.evaluated_at >= row!.ts_dispatched && historyNotes.outboxIds === undefined
        && (isQueueOnlyDeliveryCode(history.delivery_status) || (history.delivery_status === "failed"
          && historyNotes.deliveryInputPhase !== undefined && historyNotes.deliveryInputPhase !== "attempted" && historyNotes.deliveryInputPhase !== "written"));
      if (row && !laterUntracked) {
        // A pending receipt has no input started: a reminder's claim given back, or an artifact intent never attempted
        // (the receipt's own reconcile reads it so). It is a failed attempt, still owed, not unconfirmed input.
        const attempts = (() => {
          try { return (JSON.parse(row.guard_delivery ?? "{}") as { watchdog?: { attempts?: unknown } }).watchdog?.attempts; } catch { return undefined; }
        })();
        const owed = row.delivery_state === "pending" && (job.policy === "periodic-reminder" || attempts === 0);
        const status = row.delivery_state === "delivered" ? "delivered"
          : row.delivery_state === "retained" || row.delivery_state === "retired" ? "retained"
            : owed ? "failed"
              : row.delivery_state === "pending" || row.delivery_state === "sending" || row.delivery_state === "indeterminate" ? "indeterminate"
                : row.delivery_state === "failed" ? "failed" : "not_yet_due";
        return { status, targetSession: row.destination_session, occurrenceId: row.outbox_id.slice("watchdog-occurrence-".length) };
      }
    }
    if (receiptBacked) {
      const row = latestHistory();
      if (row) {
        const notes = parseNotes(row.evaluation_notes);
        const status = row.delivery_status === "ok" || ["queued_as_row", "noted_on_parked_row", "noted_on_queued_row"].includes(row.delivery_status)
          ? "delivered" : row.delivery_status === "retained" ? "retained"
            : row.delivery_status === "failed" && notes.deliveryInputPhase !== "attempted" && notes.deliveryInputPhase !== "written" ? "failed" : "indeterminate";
        return { status, targetSession: row.delivery_target_session };
      }
    }
    // The scheduler's own due time (watchdog-due.ts). None when the job is due now (no due time, or one that isn't later
    // than now, as the scheduler's isDue reads it) or its time isn't a date the report can show; neither stops the move.
    const due = nextJobDueAt(job);
    const dueDate = due === null ? null : new Date(due);
    const nextDueAt = dueDate && Number.isFinite(dueDate.getTime()) && dueDate.getTime() > Date.now() ? dueDate.toISOString() : undefined;
    return { status: "not_yet_due", ...(nextDueAt ? { nextDueAt } : {}) };
  }

  private isFenced(qitemId: string): boolean {
    try { this.assertNotFenced(qitemId); return false; } catch { return true; }
  }

  /** One row's facts for a seat move, read now. */
  private seatMoveMemberFacts(qitemId: string, jobActions?: ReadonlyMap<string, SeatMoveJobMember["action"]>): SeatMoveMember | null {
    const row = this.db.prepare(
      `SELECT qitem_id, state, destination_session, claimed_at, blocked_on${this.hasClaimedGenColumn ? ", claimed_by_generation_uuid" : ""}
         FROM queue_items WHERE qitem_id = ?`,
    ).get(qitemId) as { qitem_id: string; state: string; destination_session: string; claimed_at: string | null;
      blocked_on: string | null; claimed_by_generation_uuid?: string | null } | undefined;
    if (!row || !["pending", "in-progress", "blocked"].includes(row.state)) return null;
    const state = row.state as SeatMoveMember["state"];
    const base = { qitemId, state, destinationSession: row.destination_session, claimedAt: row.claimed_at,
      claimGeneration: row.claimed_by_generation_uuid ?? null, blockedOn: row.blocked_on,
      blockedOnDigest: row.blocked_on === null ? null : createHash("sha256").update(row.blocked_on).digest("hex").slice(0, 32) };
    if (state === "pending") return { ...base, wake: null, action: { kind: "move", wake: "pending_wake" } };
    if (state === "in-progress") return { ...base, wake: null, action: { kind: "move", wake: "reconcile_note" } };
    const status = this.wakeRepo.getStatus(qitemId);
    // A blocker wake's ref is the blocker itself: the move's records keep its digest, like the row's blocker.
    const wakeRef = status ? (status.kind === "blocker" ? createHash("sha256").update(status.ref).digest("hex").slice(0, 32) : status.ref) : null;
    const wake = status ? { kind: status.kind, ref: wakeRef!, phase: status.phase, live: status.live, deliveryStatus: status.deliveryStatus } : null;
    if (!status) return { ...base, wake, action: { kind: "move", wake: "none" } };
    if (status.kind === "blocker") return { ...base, wake, action: { kind: "move", wake: "blocker_follows" } };
    const job = (this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db)).getById(status.ref);
    if (status.kind === "watchdog") {
      // A stale arm can still name a job that will never wake the row again, also after a re-park without a wake
      // request. With no live wake to carry, the row moves on its event gate alone; the job stays as it is, without
      // a detach or a new arm. A job that only looks stopped — stopped by `rig down`, or retired with its rig or
      // member — comes back on a later start, so its row stays with it (seatMoveJobIsFinal). A fired occurrence
      // also reads non-live, but an active recurring job still owns its attachments and must follow them.
      if (status.live === false && seatMoveJobIsFinal(job)) return { ...base, wake, action: { kind: "move", wake: "none" } };
      const jobAction = jobActions?.get(status.ref);
      if (!jobAction || jobAction.kind === "skip") {
        const why = jobAction?.reason ?? "job is not in the accepted move set";
        return { ...base, wake, action: { kind: "skip", reason: `attached watchdog job ${status.ref} stays (${why}); move its other rows too or detach it from this row, then move again` } };
      }
      return { ...base, wake, action: { kind: "move", wake: "watchdog_follows" } };
    }
    if (job && isQueueWait(job.specYaml)) return { ...base, wake, action: { kind: "move", wake: status.live ? "repeating_wait_follows" : "none" } };
    if (status.phase === "fired" && status.deliveryStatus === "retained" && status.live) {
      return { ...base, wake, action: { kind: "skip", reason: `its wake ${status.ref} was held back for ${row.destination_session} and is still outstanding; deliver or release it, then move again` } };
    }
    if (status.phase === "armed" && status.live && job) {
      // An occurrence of the old timer already on its way (recorded before transport, before the queue records the fire)
      // could still reach the source; arming a second wake would send twice. The row waits for it to settle.
      // Only an occurrence that hasn't settled holds the row: one waiting, being sent, held, of unknown outcome, or
      // delivered before the queue recorded the fire. A failed or retired occurrence is no longer on its way.
      const inFlight = this.hasOutboxTable() ? this.db.prepare(
        `SELECT outbox_id, delivery_state FROM outbox_entries WHERE audit_pointer = ? AND substr(outbox_id, 1, 20) = 'watchdog-occurrence-'
           AND delivery_state IN ('pending', 'sending', 'indeterminate', 'retained', 'delivered')
         LIMIT 1`,
      ).get(job.jobId) as { outbox_id: string; delivery_state: string } | undefined : undefined;
      if (inFlight) {
        return { ...base, wake, action: { kind: "skip", reason: `its wake ${job.jobId} is being delivered to ${row.destination_session} (outbox ${inFlight.outbox_id}, ${inFlight.delivery_state}); move again once it settles` } };
      }
      // A failed occurrence to a seat that takes input was proved unsent, and it can still owe this wake: the watchdog
      // retries it under its own id. It is retired in the move's transaction before the timer is re-armed, so it can't
      // also reach the source. At a queue-only seat a failed occurrence is a row write or note that failed or was cut
      // off, and its receipt can't show whether that wake already reached the row, so the row waits for the watchdog.
      const failed = this.hasOutboxTable() ? this.db.prepare(
        `SELECT outbox_id, json_extract(guard_delivery, '$.watchdog.queueOnlyTarget') AS queue_only FROM outbox_entries
          WHERE audit_pointer = ? AND substr(outbox_id, 1, 20) = 'watchdog-occurrence-' AND delivery_state = 'failed' ORDER BY outbox_id`,
      ).all(job.jobId) as Array<{ outbox_id: string; queue_only: number | null }> : [];
      const queueOnly = failed.find((o) => o.queue_only);
      if (queueOnly) {
        return { ...base, wake, action: { kind: "skip", reason: `its wake ${job.jobId} failed while it was written at a queue-only seat (outbox ${queueOnly.outbox_id}), so whether it was used isn't known; move again once the watchdog settles it` } };
      }
      const deadline = new Date(Date.parse(job.lastEvaluationAt ?? job.registeredAt) + job.intervalSeconds * 1000).toISOString();
      // A one-shot another blocked row also waits on keeps its retry for that row, which stays at the source; the move
      // re-arms only this row's wake, at the destination.
      // A spec the move can't re-arm for another seat without changing it keeps the row here, with the reason. The check
      // uses a seat name that isn't the row's, so a target the rewrite leaves unchanged shows here too.
      if (rearmedSpec(job.specYaml, SEAT_MOVE_PROBE_SESSION) === null) {
        return { ...base, wake, action: { kind: "skip", reason: `its wake ${job.jobId} can't be set again for another seat without changing its spec; move the row with rig queue fallback and park it again there` } };
      }
      // Other rows still wait on the timer at the source: its reminder, renamed for them, must change nothing else.
      if (this.sharedReminderRename(job, qitemId) === null) {
        return { ...base, wake, action: { kind: "skip", reason: `its wake ${job.jobId} also wakes rows that stay here, and naming them in its reminder would change what else the timer reads; move the row with rig queue fallback and park it again there` } };
      }
      // A row a queue transfer relinquished isn't this host's work: the timer stays for it only through rows still here.
      const shared = this.wakeRepo.findBlockedQitemsByWatchdog(job.jobId, true).some((r) => r.qitemId !== qitemId && !this.transferFence(r.qitemId));
      return { ...base, wake, action: { kind: "move", wake: "rearm_one_shot", deadline,
        ...(failed.length > 0 && !shared ? { retireOccurrences: failed.map((o) => o.outbox_id) } : {}),
        specDigest: createHash("sha256").update(job.specYaml).digest("hex").slice(0, 32) } };
    }
    // A fired one-shot whose delivery isn't known to have reached the seat is reported as uncertain; nothing replaces it.
    if (status.phase === "fired") {
      const reached = status.deliveryStatus === "ok" || status.deliveryStatus === "delivered" || isQueueOnlyDeliveryCode(status.deliveryStatus);
      return { ...base, wake, action: { kind: "move", wake: reached ? "one_shot_used" : "one_shot_uncertain" } };
    }
    return { ...base, wake, action: { kind: "move", wake: "none" } };
  }

  /**
   * #4420: move the accepted members of a seat move in one transaction, then publish. Each member is checked again
   * against the facts it was accepted with: a row that has gone, closed, left the source, or changed state is skipped and
   * reported, and so is a row the plan skips. A row moves through the fallback writer, which keeps its id, state, claim,
   * blocker, continuation and history and records the move as one same-state transition. A pending row gets the
   * fallback's pending wake. A moved in-progress row keeps its claim and the claimant's generation stamp, so the
   * existing release at a retirement still returns it to pending when the agent that claimed it retires. An owed
   * one-shot park timer is re-armed for the destination with the same deadline. A moved in-progress row's reason says the work may be under way at the source,
   * and how to check; the row gets no wake, since the fallback wakes only a pending row. Instead the move makes one
   * pending row for the destination that lists the in-progress rows it moved, and records its id (seatMoveNotice). Every member gets one
   * recorded outcome; a member that already has one for this move id is reported as it was and not moved again. A
   * write failure rolls the whole transaction back; the caller's accepted manifest stays.
   */
  moveSeatWorkMembers(input: {
    moveId: string;
    sourceSession: string;
    /** The source seat's own queue addresses, bound to its node; by default its name's expansion. */
    sourceAddresses?: readonly string[];
    destinationSession: string;
    reason: string;
    members: SeatMoveMember[];
    jobs?: SeatMoveJobMember[];
    /** Any accepted member that changed since the accept moves nothing at all. */
    strict?: boolean;
    /** The source's derived address when another seat also derives it (seat-move-work.ts SeatMoveSeatView). */
    shared?: SeatMoveSharedAddresses;
  }): { outcomes: SeatMoveOutcome[]; jobOutcomes: SeatMoveJobOutcome[]; notice?: SeatMoveNotice }
    | { refused: Array<{ qitemId?: string; jobId?: string; change: string }> } {
    const ts = new Date().toISOString();
    const sourceAddresses = new Set(input.sourceAddresses ?? this.sessionAddressesOf(input.sourceSession));
    const effects: { events: PersistedEvent[]; wakes: string[] } = { events: [], wakes: [] };
    const jobsRepo = this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db);
    const record = this.db.prepare(
      "INSERT INTO seat_move_outcomes (move_id, member_id, outcome, detail_json, recorded_at) VALUES (?, ?, ?, ?, ?)",
    );
    type MoveResult = { outcomes: SeatMoveOutcome[]; jobOutcomes: SeatMoveJobOutcome[]; notice?: SeatMoveNotice }
      | { refused: Array<{ qitemId?: string; jobId?: string; change: string }> };
    let result: MoveResult;
    try {
      result = this.db.transaction((): MoveResult => {
        const selectable = new Set(this.listOpenObligations(input.sourceSession, -1, [...sourceAddresses]).map((row) => row.qitemId));
        // A job's facts read the source's rows as its dry run did: a row at an address another seat also derives counts
        // only when its claim shows it is the source's (planSeatMove).
        const jobSelectable = input.shared
          ? new Set([...selectable].filter((qitemId) => this.sharedAddressUnproven(qitemId, input.shared!) === null)) : selectable;
        const plannedJobs = input.jobs ?? [];
        const keys = this.seatMoveOutcomeKeys(input.moveId, input.members.map((member) => member.qitemId), plannedJobs.map((planned) => planned.jobId));
        const jobActions = new Map<string, SeatMoveJobMember["action"]>();
        const currentJobs = new Map<string, SeatMoveJobMember | null>();
        const jobChanges = new Map<string, string | null>();
        const memberById = new Map(input.members.map((member) => [member.qitemId, member]));

        for (const planned of plannedJobs) {
          const prior = keys.recordedJob(planned.jobId);
          if (prior) {
            const previous = JSON.parse(prior.detail_json) as SeatMoveJobOutcome;
            currentJobs.set(planned.jobId, this.seatMoveJobFacts(planned.jobId, sourceAddresses, jobSelectable, input.shared));
            jobActions.set(planned.jobId, previous.outcome === "moved" ? { kind: "move" } : { kind: "skip", reason: previous.reason ?? "job was already skipped" });
            continue;
          }
          const current = this.seatMoveJobFacts(planned.jobId, sourceAddresses, jobSelectable, input.shared);
          currentJobs.set(planned.jobId, current);
          const change = seatMoveJobChange(planned, current);
          jobChanges.set(planned.jobId, change);
          if (planned.action.kind === "skip") jobActions.set(planned.jobId, planned.action);
          else if (change) jobActions.set(planned.jobId, { kind: "skip", reason: `changed since the move was accepted: ${change}` });
          else if (current?.action.kind === "skip") jobActions.set(planned.jobId, current.action);
          else jobActions.set(planned.jobId, { kind: "move" });
        }
        for (const member of input.members) {
          if (member.wake?.kind === "watchdog" && !jobActions.has(member.wake.ref)) {
            // The planner's words for the same fact (seatMoveMemberFacts), so a job missing at the preview and still
            // missing now — unknown, not final (#5094) — reads as the same skip, not a changed plan.
            jobActions.set(member.wake.ref, { kind: "skip", reason: "job is not in the accepted move set" });
          }
        }

        const attachedRowsProblem = (planned: SeatMoveJobMember): string | null => {
          if (jobActions.get(planned.jobId)?.kind !== "move") return null;
          const current = currentJobs.get(planned.jobId);
          if (!current) return "job is no longer active";
          for (const qitemId of current.attachments) {
            // A recorded move is already satisfied on retry: its destination is no longer the source, but that must not
            // make an in-flight multi-row job appear partially detached and strand the remaining accepted rows.
            if (keys.recordedRow(qitemId)?.outcome === "moved") continue;
            const member = memberById.get(qitemId);
            if (!member || member.action.kind === "skip") return `attached row ${qitemId} will not move in this attempt`;
            const change = this.seatMoveEligibilityChange(member, sourceAddresses, selectable, input.shared, jobActions);
            if (change) return `attached row ${qitemId} changed: ${change}`;
          }
          return null;
        };
        for (const planned of plannedJobs) {
          // A job this move already recorded keeps that outcome on a retry: a moved job's rows still here move with it.
          if (keys.recordedJob(planned.jobId)) continue;
          const problem = attachedRowsProblem(planned);
          if (problem) jobActions.set(planned.jobId, { kind: "skip", reason: `${problem}; move all attached rows or detach this job, then move again` });
        }

        if (input.strict) {
          // The whole batch is checked before its first write: a strict move is all of the accepted rows and jobs or none.
          // Every accepted member counts, the ones the plan skips included: strict means the previewed plan still holds.
          const refused: Array<{ qitemId?: string; jobId?: string; change: string }> = input.members.filter((member) => !keys.recordedRow(member.qitemId))
            .flatMap((member) => {
              const change = this.seatMoveEligibilityChange(member, sourceAddresses, selectable, input.shared, jobActions);
              return change ? [{ qitemId: member.qitemId, change }] : [];
            });
          for (const planned of plannedJobs) {
            if (keys.recordedJob(planned.jobId)) continue;
            const change = jobChanges.has(planned.jobId) ? jobChanges.get(planned.jobId)! : "job is no longer an active candidate or live attachment";
            if (change) refused.push({ jobId: planned.jobId, change });
            else if (planned.action.kind === "move") {
              const action = jobActions.get(planned.jobId);
              if (action?.kind === "skip") refused.push({ jobId: planned.jobId, change: action.reason });
            }
          }
          if (refused.length > 0) return { refused };
        }

        const jobOutcomes: SeatMoveJobOutcome[] = [];
        for (const planned of plannedJobs) {
          const prior = keys.recordedJob(planned.jobId);
          if (prior) {
            jobOutcomes.push({ ...(JSON.parse(prior.detail_json) as SeatMoveJobOutcome), alreadyRecorded: true });
            continue;
          }
          let jobOutcome: SeatMoveJobOutcome;
          const action = jobActions.get(planned.jobId) ?? { kind: "skip" as const, reason: "job was not in the accepted move set" };
          if (action.kind === "skip") {
            jobOutcome = { jobId: planned.jobId, outcome: "skipped", reason: action.reason };
          } else if (!jobsRepo.retargetForMove({ jobId: planned.jobId, expectedTargetSession: planned.targetSession,
            expectedSpecHash: planned.specHash, destinationSession: input.destinationSession })) {
            if (input.strict) {
              const error = Object.assign(new Error("conditional watchdog retarget missed"), {
                seatMoveRetargetConflict: true, jobId: planned.jobId, change: "job changed before conditional retarget",
              });
              throw error;
            }
            const reason = "job changed before conditional retarget; make a new dry run and retry";
            jobActions.set(planned.jobId, { kind: "skip", reason });
            jobOutcome = { jobId: planned.jobId, outcome: "skipped", reason };
          } else {
            const movedJob = jobsRepo.getByIdOrThrow(planned.jobId);
            jobOutcome = { jobId: planned.jobId, outcome: "moved", targetSession: input.destinationSession,
              lastOccurrence: this.seatMoveLastOccurrence(movedJob) };
          }
          record.run(input.moveId, keys.jobKey(planned.jobId), jobOutcome.outcome, JSON.stringify(jobOutcome), ts);
          jobOutcomes.push(jobOutcome);
        }

        const outcomes: SeatMoveOutcome[] = [];
        for (const member of input.members) {
          const prior = keys.recordedRow(member.qitemId);
          if (prior) {
            outcomes.push({ ...(JSON.parse(prior.detail_json) as SeatMoveOutcome), alreadyRecorded: true });
            continue;
          }
          const outcome = this.moveOneSeatMember(input, member, sourceAddresses, selectable, ts, jobsRepo, effects, jobActions);
          record.run(input.moveId, keys.rowKey(member.qitemId), outcome.outcome, JSON.stringify(outcome), ts);
          outcomes.push(outcome);
        }
        const notice = this.seatMoveNotice(input, outcomes, effects);
        return notice ? { outcomes, jobOutcomes, notice } : { outcomes, jobOutcomes };
      }).immediate();
    } catch (err) {
      const failure = err as Error & { seatMoveRetargetConflict?: boolean; jobId?: string; change?: string };
      if (failure.seatMoveRetargetConflict) return { refused: [{ jobId: failure.jobId, change: failure.change ?? "job changed before conditional retarget" }] };
      throw err;
    }
    if ("refused" in result) return result;
    for (const event of effects.events) this.eventBus.notifySubscribers(event);
    for (const wakeId of effects.wakes) this.deliverWakeIntentAfterCommit(wakeId);
    return result;
  }

  /** A seat that starts running again (a relaunch, restore or start) with open rows whose wake failed while it couldn't take
   *  one (`failed:`, as the stuck sweep reads it): one ordinary pending row lists them, as a seat move's notice does, and
   *  gets the wake a created pending row gets, through the same delivery checks. A row's own wake can't be staged twice (its
   *  intent id is the row's), so the notice carries the wake for them. Rows whose wake reached the seat get nothing, and a
   *  seat with none gets no row. Returns the notice's id, or null. */
  noticeMissedWakes(sessionName: string, startedAt?: string | null): string | null {
    const now = new Date();
    // Each row is listed once: a notice records the rows it covers in its tags (`missed-wake-of:<id>`), and a row any notice
    // covered (open or closed) isn't listed again, at a repeated running status or a later start.
    const candidates = this.db.prepare(`SELECT q.qitem_id FROM queue_items q WHERE q.destination_session = ?
      AND q.state IN ('pending', 'in-progress') AND q.last_nudge_result LIKE 'failed:%'
      AND (? IS NULL OR q.last_nudge_attempt IS NULL OR julianday(q.last_nudge_attempt) < julianday(?))
      AND (q.tags IS NULL OR q.tags NOT LIKE '%"${MISSED_WAKE_NOTICE_TAG}"%')
      AND NOT EXISTS (SELECT 1 FROM queue_items n, json_each(n.tags) t WHERE n.destination_session = q.destination_session
        AND n.tags LIKE '%"${MISSED_WAKE_NOTICE_TAG}"%' AND t.value = '${MISSED_WAKE_COVERS_PREFIX}' || q.qitem_id)
      ORDER BY q.ts_created, q.rowid`).all(sessionName, startedAt ?? null, startedAt ?? null) as Array<{ qitem_id: string }>;
    // Only a wake that failed before this session started (`startedAt`): one refused since is the running seat's own, and its
    // own recovery has it. A row the reachable-seat retry owns (retryUnroutableWakesOnReachable: its own failed intent re-sent
    // once the seat runs) or the prompt-clear retry owns (a wake refused at the seat's prompt) is left to it, so each missed
    // wake has one recovery.
    const missed = candidates.map(({ qitem_id }) => this.getById(qitem_id)).filter((row): row is QueueItem => !!row
      && !this.reachableRetryOwns(row, now) && !isPromptOwnedWakeRefusal(row.lastNudgeResult));
    if (missed.length === 0) return null;
    let created: ReturnType<QueueRepository["createWithinTransaction"]> | null = null;
    let staged = false;
    // The notice and its wake intent commit together; its event and the wake's delivery follow the commit.
    this.db.transaction(() => {
      created = this.createWithinTransaction({
        sourceSession: OPENRIG_SENDER,
        destinationSession: sessionName,
        wakeTrigger: "openrig",
        summary: `${missed.length} queue row(s) for you whose last wake failed; check each`,
        body: `${missed.length} open row(s) addressed to you last recorded a failed wake. That doesn't say whether you were down or`
          + " whether something else reached you since, so check each one:\n"
          + missed.map((row) => `- ${row.qitemId} (${row.state})${row.summary ? `: ${row.summary}` : ""}: rig queue show ${row.qitemId}`).join("\n"),
        tags: [MISSED_WAKE_NOTICE_TAG, ...missed.map((row) => `${MISSED_WAKE_COVERS_PREFIX}${row.qitemId}`)],
      });
      if (this.outbox) {
        try {
          // As create stages a pending row's wake: a savepoint removes a partial intent, and the row stays.
          this.db.transaction(() => this.stageWakeIntent(created!.qitemId, OPENRIG_SENDER, sessionName, null, undefined, "openrig"))();
          staged = true;
        } catch (err) {
          this.recordNudgeAttempt(created!.qitemId, `${WAKE_NOT_RETAINED}${err instanceof Error ? err.message : String(err)}`);
        }
      }
    })();
    const notice = created as ReturnType<QueueRepository["createWithinTransaction"]> | null;
    if (!notice) return null;
    this.eventBus.notifySubscribers(notice.persistedEvent);
    if (staged) this.deliverWakeIntentAfterCommit(`${WAKE_INTENT_PREFIX}${notice.qitemId}`);
    return notice.qitemId;
  }

  /** Whether the reachable-seat retry (retryUnroutableWakesOnReachable) owns this row's missed wake, by the same reads it
   *  uses: a pending, unclaimed row that wasn't handed off, retryable at a reachable seat, whose wake recorded no route, or
   *  whose current wake intent (its own, or its latest un-park's) failed with typed proof it never reached input, or one of
   *  whose intents is in flight now (a claimed retry is `sending`, its proof tag cleared, before its transport answers). */
  private reachableRetryOwns(row: QueueItem, now: Date): boolean {
    if (row.state !== "pending" || row.handedOffFrom || !this.reachableWakeRetryable(row, now)) return false;
    if (this.unroutableWakeRetryable(row, now)) return true;
    return this.wakeIntentsOf(row.qitemId).some((intent) => {
      if (intent.delivery_state === "sending") return true;
      if (intent.delivery_state !== "failed") return false;
      // Only a failed intent delivery would still send: the current one (currentWakeIntent, as delivery checks before it
      // claims), with the proof. A superseded one, such as an earlier unpark's, is never re-sent, so it covers nothing.
      const entry = this.outbox?.getById(intent.outbox_id);
      return !!entry && entry.tags?.includes(WAKE_PRE_INPUT_FAILURE_TAG) === true && this.currentWakeIntent(entry);
    });
  }

  /** A row's wake intents: its own and an un-park's blocker intents, by the row they wake. */
  private wakeIntentsOf(qitemId: string): Array<{ outbox_id: string; delivery_state: string }> {
    return this.outbox ? this.db.prepare(`SELECT outbox_id, delivery_state FROM outbox_entries
        WHERE audit_pointer = ? AND substr(outbox_id, 1, ?) = ?`)
      .all(qitemId, WAKE_INTENT_PREFIX.length, WAKE_INTENT_PREFIX) as Array<{ outbox_id: string; delivery_state: string }> : [];
  }


  /** One ordinary pending row for the destination when this call newly moved in-progress rows: it lists them with the
   *  commands to check each, and gets the wake a created pending row gets. Its id is recorded on the move's accepted
   *  request in the same transaction, so a retry of the move reports that row (also after it was closed, moved on or
   *  erased) and makes no other, and a row with any other id is never taken for it. */
  private seatMoveNotice(
    input: { moveId: string; sourceSession: string; destinationSession: string },
    outcomes: SeatMoveOutcome[],
    effects: { events: PersistedEvent[]; wakes: string[] },
  ): SeatMoveNotice | null {
    const recorded = this.recordedSeatMoveNotice(input.moveId);
    if (recorded) return recorded;
    const inProgress = outcomes.filter((o) => o.outcome === "moved" && o.state === "in-progress" && !o.alreadyRecorded);
    if (inProgress.length === 0) return null;
    const created = this.createWithinTransaction({
      sourceSession: OPENRIG_SENDER,
      destinationSession: input.destinationSession,
      wakeTrigger: "openrig",
      summary: `Seat move ${input.moveId}: ${inProgress.length} in-progress row(s) moved to you from ${input.sourceSession}; check each before continuing`,
      body: `Seat move ${input.moveId} moved ${inProgress.length} in-progress row(s) from ${input.sourceSession} to you. Each keeps its claim;`
        + ` the work may already be running or partly done at ${input.sourceSession}. Check each one before you continue it:\n`
        + inProgress.map((o) => `- ${o.qitemId}: ${seatMoveReconcileText(input.sourceSession, o.qitemId)}`).join("\n"),
      tags: ["seat-move-work"],
    });
    const qitemId = created.qitemId;
    this.db.prepare("UPDATE seat_move_attempts SET notice_qitem_id = ? WHERE move_id = ?").run(qitemId, input.moveId);
    effects.events.push(created.persistedEvent);
    if (this.outbox) {
      try {
        // As create stages a pending row's wake: a savepoint removes a partial intent, and the row stays.
        this.db.transaction(() => this.stageWakeIntent(qitemId, OPENRIG_SENDER, input.destinationSession, null, undefined, "openrig"))();
        effects.wakes.push(`${WAKE_INTENT_PREFIX}${qitemId}`);
      } catch (err) {
        this.recordNudgeAttempt(qitemId, `${WAKE_NOT_RETAINED}${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { qitemId };
  }

  /** The notice row a seat move recorded, as a retry reports it, or null when it made none. */
  private recordedSeatMoveNotice(moveId: string): SeatMoveNotice | null {
    const recorded = (this.db.prepare("SELECT notice_qitem_id FROM seat_move_attempts WHERE move_id = ?").get(moveId) as
      { notice_qitem_id: string | null } | undefined)?.notice_qitem_id;
    if (!recorded) return null;
    // Erased: the row is gone and its id is retired. A marker alone isn't enough: a staged pull's erasure can share the id.
    const erased = !this.getById(recorded) && this.hasErasedIdsTable
      && this.db.prepare("SELECT 1 FROM queue_erased_ids WHERE qitem_id = ?").get(recorded) !== undefined;
    return { qitemId: recorded, alreadyRecorded: true, ...(erased ? { erased: true } : {}) };
  }

  /** #4479: a seat move's recorded result, as a retry reports it, when every one of its accepted rows and jobs has its
   *  outcome recorded; null while any is unfinished. Reads only. */
  recordedSeatMove(moveId: string, qitemIds: readonly string[], jobIds: readonly string[] = []):
    { outcomes: SeatMoveOutcome[]; jobOutcomes: SeatMoveJobOutcome[]; notice?: SeatMoveNotice } | null {
    const keys = this.seatMoveOutcomeKeys(moveId, qitemIds, jobIds);
    const jobOutcomes: SeatMoveJobOutcome[] = [];
    for (const jobId of jobIds) {
      const row = keys.recordedJob(jobId);
      if (!row) return null;
      jobOutcomes.push({ ...(JSON.parse(row.detail_json) as SeatMoveJobOutcome), alreadyRecorded: true });
    }
    const outcomes: SeatMoveOutcome[] = [];
    for (const qitemId of qitemIds) {
      const row = keys.recordedRow(qitemId);
      if (!row) return null;
      outcomes.push({ ...(JSON.parse(row.detail_json) as SeatMoveOutcome), alreadyRecorded: true });
    }
    const notice = this.recordedSeatMoveNotice(moveId);
    return notice ? { outcomes, jobOutcomes, notice } : { outcomes, jobOutcomes };
  }

  /** #4420: where a seat move keeps each accepted member's outcome. A job's is under `watchdog:<job id>`. A row's is under
   *  `row:<row id>`, lengthened while that equals another accepted row's id or a job's key, so no two members share one. A
   *  move accepted before jobs could move kept each row's outcome under the row's own id: a row's outcome is read from
   *  there too, unless that id is one of this move's job keys. A stored outcome counts only for the row it names. The
   *  keys follow the accepted order, so every call for one move finds the same ones. */
  private seatMoveOutcomeKeys(moveId: string, qitemIds: readonly string[], jobIds: readonly string[]) {
    type Recorded = { outcome: "moved" | "skipped"; detail_json: string };
    const read = this.db.prepare("SELECT outcome, detail_json FROM seat_move_outcomes WHERE move_id = ? AND member_id = ?");
    const jobKey = (jobId: string) => `watchdog:${jobId}`;
    const jobKeys = new Set(jobIds.map(jobKey));
    const reserved = new Set<string>([...qitemIds, ...jobKeys]);
    const rowKeys = new Map<string, string>();
    for (const qitemId of qitemIds) {
      if (rowKeys.has(qitemId)) continue;
      let key = `row:${qitemId}`;
      while (reserved.has(key)) key = `row:${key}`;
      reserved.add(key);
      rowKeys.set(qitemId, key);
    }
    const rowKey = (qitemId: string) => rowKeys.get(qitemId) ?? `row:${qitemId}`;
    const rowOutcome = (key: string, qitemId: string): Recorded | undefined => {
      const candidate = read.get(moveId, key) as Recorded | undefined;
      if (!candidate) return undefined;
      try {
        const detail = JSON.parse(candidate.detail_json) as { qitemId?: unknown; outcome?: unknown };
        return detail.qitemId === qitemId && detail.outcome === candidate.outcome ? candidate : undefined;
      } catch { return undefined; }
    };
    return {
      rowKey,
      jobKey,
      recordedRow: (qitemId: string): Recorded | undefined => rowOutcome(rowKey(qitemId), qitemId)
        ?? (jobKeys.has(qitemId) ? undefined : rowOutcome(qitemId, qitemId)),
      recordedJob: (jobId: string): Recorded | undefined => read.get(moveId, jobKey(jobId)) as Recorded | undefined,
    };
  }

  private hasOutboxTable(): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'outbox_entries'").get() !== undefined;
  }

  private moveOneSeatMember(
    input: { moveId: string; sourceSession: string; destinationSession: string; reason: string; shared?: SeatMoveSharedAddresses },
    member: SeatMoveMember,
    sourceAddresses: Set<string>,
    selectable: Set<string>,
    ts: string,
    jobs: WatchdogJobsRepository,
    effects: { events: PersistedEvent[]; wakes: string[] },
    jobActions: ReadonlyMap<string, SeatMoveJobMember["action"]>,
  ): SeatMoveOutcome {
    const skipped = (reason: string): SeatMoveOutcome => ({ qitemId: member.qitemId, outcome: "skipped", reason });
    if (member.action.kind === "skip") return skipped(member.action.reason);
    // Only an attachment planned to follow needs its job to move. The facts check below re-reads the wake and action,
    // so a final job that became active since the move was accepted still keeps the row here.
    if (member.wake?.kind === "watchdog" && member.action.wake === "watchdog_follows") {
      const jobAction = jobActions.get(member.wake.ref);
      if (jobAction?.kind === "skip") return skipped(`attached watchdog job ${member.wake.ref} stays (${jobAction.reason}); move its other rows too or detach it from this row, then move again`);
    }
    const change = this.seatMoveEligibilityChange(member, sourceAddresses, selectable, input.shared, jobActions);
    if (change) return skipped(`changed since the move was accepted: ${change}`);
    const now = this.seatMoveMemberFacts(member.qitemId, jobActions)!;
    if (now.action.kind === "skip") return skipped(now.action.reason);
    try {
      this.assertNotFenced(member.qitemId);
    } catch {
      return skipped("the row is fenced by a queue transfer");
    }
    const priorJob = now.action.wake === "rearm_one_shot" && now.wake ? jobs.getById(now.wake.ref) : null;
    // Checked again for the destination before anything is written: a timer is never re-armed with a changed spec.
    const rearmSpec = priorJob ? rearmedSpec(priorJob.specYaml, input.destinationSession) : null;
    if (priorJob && rearmSpec === null) {
      return skipped(`its wake ${priorJob.jobId} can't be set again for ${input.destinationSession} without changing its spec; the row stays here`);
    }
    // And for the timer left at the source for other rows, before anything is written.
    const sourceSpec = priorJob ? this.sharedReminderRename(priorJob, member.qitemId) : undefined;
    if (priorJob && sourceSpec === null) {
      return skipped(`its wake ${priorJob.jobId} also wakes rows that stay here, and naming them in its reminder would change what else the timer reads; the row stays here`);
    }
    let core: ReturnType<QueueRepository["fallbackInTransaction"]>;
    try {
      // The reconcile text is part of the reason, so the transition and the resolution line carry the same text and a
      // later fallback still finds and replaces that line by its reason.
      const reconcile = member.state === "in-progress" ? `; ${seatMoveReconcileText(input.sourceSession, member.qitemId)}` : "";
      core = this.fallbackInTransaction(member.qitemId, input.destinationSession, `move ${input.moveId}: ${input.reason}${reconcile}`,
        { expectState: member.state, expectDestination: input.sourceSession, expectAddresses: sourceAddresses,
          wake: member.state === "pending" && this.outbox !== undefined }, ts);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "fallback_state_mismatch" || code === "fallback_destination_mismatch" || code === "qitem_not_found") {
        return skipped((err as Error).message);
      }
      throw err;
    }
    effects.events.push(core.event);
    if (core.wakeId) effects.wakes.push(core.wakeId);
    const outcome: SeatMoveOutcome = { qitemId: member.qitemId, outcome: "moved", state: member.state,
      transitionId: core.transitionId, wake: core.wake === "none" ? member.action.wake : core.wake === "staged" ? "pending_wake_staged" : "pending_wake_not_retained",
      ...(core.wakeIdTaken ? { wakeIdTaken: true } : {}) };
    if (member.state === "in-progress") outcome.reconcile = seatMoveReconcileText(input.sourceSession, member.qitemId);
    if (now.action.wake === "rearm_one_shot" && priorJob) {
      const owed = now.action.retireOccurrences ?? [];
      if (owed.length > 0) outcome.retiredOccurrences = owed;
      const jobId = this.rearmOneShot({ prior: priorJob, spec: rearmSpec!, sourceSpec: sourceSpec ?? undefined, retire: owed },
        { qitemId: member.qitemId, transitionId: core.transitionId, destination: input.destinationSession, actor: SEAT_MOVE_ACTOR,
          retireReason: `move ${input.moveId}: the wake is re-armed for ${input.destinationSession}`, ts }, jobs);
      outcome.wake = "one_shot_rearmed";
      outcome.rearmedJobId = jobId;
      outcome.replacedJobId = priorJob.jobId;
    }
    return outcome;
  }

  /** #4420: a blocked row's park timer as a seat move would re-arm it for `destination` (its `rearm_one_shot`,
   *  seatMoveMemberFacts), read while the row is still parked where it was: the timer, its spec for `destination`, the spec
   *  for the rows that still wait on it at the source, and the failed occurrences to retire. `wakes` is the row the new
   *  timer wakes (a handoff's successor): a default reminder that named this row names that one. Null when a seat move
   *  wouldn't re-arm it (no owed one-shot, one on its way, a repeating wait, an attached watchdog) or its spec can't be
   *  set for that seat and row without changing anything else. A move that keeps a row's wait (routeToFallback and
   *  handoff `keepWait`) re-arms it as a seat move does, with rearmOneShot. */
  private owedOneShot(qitemId: string, destination: string, wakes = qitemId): OwedOneShot | null {
    const facts = this.seatMoveMemberFacts(qitemId);
    const action = facts?.action;
    if (!facts?.wake || facts.wake.kind !== "timer" || action?.kind !== "move" || action.wake !== "rearm_one_shot") return null;
    const prior = (this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db)).getById(facts.wake.ref);
    if (!prior) return null;
    const retargeted = rearmedSpec(prior.specYaml, destination);
    const spec = retargeted && wakes !== qitemId && reminderMessageOf(prior.specYaml) === defaultParkWakeMessage(qitemId)
      ? renamedReminderSpec(retargeted, defaultParkWakeMessage(wakes), destination) : retargeted;
    const sourceSpec = this.sharedReminderRename(prior, qitemId);
    if (!spec || sourceSpec === null) return null;
    return { prior, spec, sourceSpec, retire: action.retireOccurrences ?? [] };
  }

  /** How a blocked row's park wake goes with it to `destination` when OpenRig moves the row with its wait (keepWait), read
   *  while the row is still parked where it was. Never fewer wakes than it had: a blocker's wake follows (a handoff's
   *  successor gets its own); a repeating wait follows a row moved in place, since it reads the row's owner at delivery; an
   *  owed one-shot is re-armed (owedOneShot). Any other live wake (a one-shot already on its way or held for the old owner, a
   *  spec or shared reminder that can't be set for `destination`, an attached watchdog, a repeating wait that names the row
   *  a handoff closes) is replaced by an ordinary one-shot for `destination`, due when that wake was next due. So is a wake
   *  that fired for the old owner and wasn't taken up there (`unconsumed`, the wake reader's word for it): it went to the
   *  old owner, so the new one's is due at once. A row with no live or unconsumed wake keeps none: what it waits on releases
   *  it, as before. `wakes` is the row the new owner's wake is for. */
  private keptWakePlan(qitemId: string, destination: string, wakes: string, inPlace: boolean): KeptWakePlan {
    const wake = this.wakeRepo.getStatus(qitemId);
    if (!wake || (!wake.live && !wake.unconsumed)) return { kind: "none" };
    if (wake.kind === "blocker") return inPlace ? { kind: "follows" } : { kind: "blocker" };
    const job = (this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db)).getById(wake.ref);
    if (!job) return { kind: "none" };
    const repeating = wake.kind === "timer" && isQueueWait(job.specYaml);
    if (repeating && inPlace) return { kind: "follows" };
    const owed = wake.kind === "timer" && !repeating ? this.owedOneShot(qitemId, destination, wakes) : null;
    if (owed) return { kind: "rearm", owed };
    const owner = this.getById(qitemId)?.destinationSession ?? "its seat";
    // An occurrence of the timer already under way to the old owner (as seatMoveMemberFacts reads it): it stays addressed there.
    const occurrence = wake.kind === "timer" && wake.phase === "armed" && this.hasOutboxTable() ? (this.db.prepare(
      `SELECT delivery_state AS state FROM outbox_entries WHERE audit_pointer = ? AND substr(outbox_id, 1, 20) = 'watchdog-occurrence-'
         AND delivery_state IN ('pending', 'sending', 'indeterminate', 'retained', 'delivered') LIMIT 1`).get(job.jobId) as { state: string } | undefined)?.state : undefined;
    const held = wake.phase === "fired" ? wake.deliveryStatus === "retained" : occurrence === "retained";
    const reason = wake.kind === "watchdog" ? `the watchdog ${job.jobId} attached to it stays with its own target`
      : repeating ? `its repeating wait ${job.jobId} is set for ${qitemId}`
      : held ? `its timer ${job.jobId} fired, and its wake is held for ${owner}`
      : wake.phase === "fired" ? `its timer ${job.jobId} fired and its wake went to ${owner} (${wake.deliveryStatus ?? "delivery not known"}), where nothing took it up`
      : occurrence ? `its timer ${job.jobId} fired, and its wake is on its way to ${owner}`
      : `its timer ${job.jobId} can't be set for ${destination} as it is`;
    // Due when it was next due: one that fired already is due again at once (at the fire, or now when the fire's time isn't
    // on the job); any other when the scheduler would next run it (nextDueAt: on the scan interval when the job has one,
    // and now when it is due now, as a watchdog that has never run is). The new timer keeps the job's own interval, which
    // registration checked (a scan interval can be 0 or a fraction, which a timer can't take), counted back from that due
    // time. A due time no date can hold leaves the job's own interval from its last run. A start on the epoch, which the
    // scheduler reads as due now, moves a millisecond on.
    const due = wake.phase === "fired" ? Math.min(Date.parse(job.lastFireAt ?? new Date().toISOString()), Date.now())
      : nextJobDueAt(job) ?? Date.now();
    // A due time past any date is checked first: one interval back from it can be a date, but the timer's due (that start
    // plus the interval) can't, and saying it would stop the move.
    const started = Number.isNaN(new Date(due).getTime()) ? new Date(NaN) : new Date(due - job.intervalSeconds * 1000);
    const startedAt = Number.isNaN(started.getTime()) ? job.lastEvaluationAt ?? job.registeredAt : new Date(started.getTime() || 1).toISOString();
    return { kind: "replace", reason, intervalSeconds: job.intervalSeconds, startedAt };
  }

  /** A keptWakePlan's writes, on the transition that moved the row (inside the move's transaction), and what they made of
   *  the wake. `qitemId` is the row the wake is for now; `blockedOn`, its blocker. */
  private applyKeptWake(plan: KeptWakePlan, at: { qitemId: string; blockedOn: string; transitionId: number; destination: string; actor: string;
    retireReason: string; ts: string }): KeptWake {
    if (plan.kind === "none") return { kind: "none" };
    if (plan.kind === "follows") return { kind: "kept" };
    if (plan.kind === "blocker") {
      this.wakeRepo.record({ transitionId: at.transitionId, qitemId: at.qitemId, phase: "armed", kind: "blocker", ref: at.blockedOn, deliveryStatus: null });
      return { kind: "kept" };
    }
    if (plan.kind === "rearm") {
      this.rearmOneShot(plan.owed, at);
      return { kind: "rearmed" };
    }
    const job = this.armParkTimer({ qitemId: at.qitemId, owner: at.destination, intervalSeconds: plan.intervalSeconds, actor: at.actor, startedAt: plan.startedAt });
    this.wakeRepo.record({ transitionId: at.transitionId, qitemId: at.qitemId, phase: "armed", kind: "timer", ref: job.jobId, deliveryStatus: null });
    return { kind: "replaced", reason: plan.reason, dueAt: new Date(Date.parse(plan.startedAt) + plan.intervalSeconds * 1000).toISOString() };
  }

  /** An ordinary `--wake-after` park timer for `owner` about `qitemId`: a periodic-reminder job with the default reminder (or
   *  `message`), its interval counted from `startedAt`, else from its registration. The caller records it as the row's wake. */
  private armParkTimer(input: { qitemId: string; owner: string; intervalSeconds: number; actor: string; message?: string; startedAt?: string }): WatchdogJob {
    const jobs = this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db);
    const job = jobs.register({
      policy: "periodic-reminder",
      specYaml: [
        "policy: periodic-reminder",
        "target:",
        `  session: ${JSON.stringify(input.owner)}`,
        `message: ${JSON.stringify(input.message ?? defaultParkWakeMessage(input.qitemId))}`,
        "",
      ].join("\n"),
      targetSession: input.owner,
      intervalSeconds: input.intervalSeconds,
      registeredBySession: input.actor,
    });
    jobs.recordEvaluation(job.jobId, input.startedAt ?? job.registeredAt, false);
    return job;
  }

  /** #4420: re-arms an owed one-shot park timer for the row's new owner with the same deadline, on the transition that
   *  moved the row: the failed occurrences it still owed are retired first, so they can't also reach the source; the new
   *  timer wakes `qitemId`; and the timer left at the source for other rows names the rows it still wakes. Inside the
   *  move's transaction. Returns the new timer's job id. */
  private rearmOneShot(owed: OwedOneShot,
    at: { qitemId: string; transitionId: number; destination: string; actor: string; retireReason: string; ts: string },
    jobs: WatchdogJobsRepository = this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db)): string {
    if (owed.retire.length > 0) {
      const retire = this.db.prepare(`UPDATE outbox_entries SET delivery_state = 'retired', retired_at = ?, retired_by = ?, retirement_reason = ?
        WHERE outbox_id = ? AND delivery_state = 'failed'`);
      for (const id of owed.retire) retire.run(at.ts, at.actor, at.retireReason, id);
    }
    const job = jobs.register({
      policy: "periodic-reminder",
      specYaml: owed.spec,
      targetSession: at.destination,
      intervalSeconds: owed.prior.intervalSeconds,
      registeredBySession: at.actor,
    });
    // The same deadline: the old timer's start, with its interval. A deadline already passed is due once, on the next pass.
    jobs.recordEvaluation(job.jobId, owed.prior.lastEvaluationAt ?? owed.prior.registeredAt, false);
    this.wakeRepo.record({ transitionId: at.transitionId, qitemId: at.qitemId, phase: "armed", kind: "timer", ref: job.jobId, deliveryStatus: null });
    if (owed.sourceSpec) jobs.updateSchedule(owed.prior.jobId, owed.sourceSpec, owed.prior.intervalSeconds, owed.prior.lastEvaluationAt);
    return job.jobId;
  }

  /** A one-shot that other blocked rows still wait on stays at the source for them. Its default reminder named the
   *  moved row, so it is to name the rows it still wakes: the spec for that, or undefined when nothing changes (a
   *  reminder's own text is the caller's, and stays; no other row waits; the job ended), or null when the rewrite would
   *  change anything else (renamedReminderSpec), and the row then doesn't move. */
  private sharedReminderRename(job: NonNullable<ReturnType<WatchdogJobsRepository["getById"]>>, movedQitemId: string): string | null | undefined {
    if (job.state !== "active" || reminderMessageOf(job.specYaml) !== defaultParkWakeMessage(movedQitemId)) return undefined;
    // A row transferred to another host is left out, as the shared reminder's delivery leaves it out.
    const remaining = this.wakeRepo.findBlockedQitemsByWatchdog(job.jobId, true).map((r) => r.qitemId)
      .filter((id) => id !== movedQitemId && !this.transferFence(id));
    if (remaining.length === 0) return undefined;
    const message = remaining.length === 1 ? defaultParkWakeMessage(remaining[0]!)
      : `Wake timer fired for parked qitems ${remaining.join(", ")}. Resume each row's recorded continuation and update it.`;
    return renamedReminderSpec(job.specYaml, message, job.targetSession);
  }

  /** Why an accepted member can't move now, or null: it is gone or closed, it is no longer addressed to the source, it is
   *  fenced by a queue transfer, or a fact the move depends on changed (seatMoveMemberChange). */
  private seatMoveEligibilityChange(member: SeatMoveMember, sourceAddresses: Set<string>, selectable: Set<string>,
    shared?: SeatMoveSharedAddresses, jobActions?: ReadonlyMap<string, SeatMoveJobMember["action"]>): string | null {
    const now = this.seatMoveMemberFacts(member.qitemId, jobActions);
    if (!now) return "the row is gone or no longer open";
    if (!sourceAddresses.has(now.destinationSession)) return `the row is now addressed to ${now.destinationSession}, not the source`;
    // The write point holds the same gate as the planner, read now: a member accepted before (an older selection, or a
    // claim that changed since) is never moved from an address another seat also derives unless its claim is the source's.
    const unproven = shared ? this.sharedAddressUnproven(member.qitemId, shared) : null;
    if (unproven) return unproven;
    if (this.isFenced(member.qitemId)) return "the row is fenced by a queue transfer";
    if (!selectable.has(member.qitemId)) return "the row is no longer one of the source's open obligations";
    return seatMoveMemberChange(member, now);
  }

  /** #4479 round 3: why a row can't be taken from an address another seat (archived or earlier) also derives, or null:
   *  it isn't addressed to one of those, or its claim generation is the source node's (occupant_tenures), read now. */
  private sharedAddressUnproven(qitemId: string, shared: SeatMoveSharedAddresses): string | null {
    const row = this.db.prepare(`SELECT destination_session${this.hasClaimedGenColumn ? ", claimed_by_generation_uuid" : ""} FROM queue_items WHERE qitem_id = ?`)
      .get(qitemId) as { destination_session: string; claimed_by_generation_uuid?: string | null } | undefined;
    const entry = row ? shared.addresses.find((a) => a.address === row.destination_session) : undefined;
    if (!row || !entry) return null;
    const claimNode = row.claimed_by_generation_uuid ? (this.db.prepare("SELECT node_id FROM occupant_tenures WHERE generation_uuid = ?")
      .get(row.claimed_by_generation_uuid) as { node_id: string } | undefined)?.node_id : undefined;
    if (claimNode === shared.nodeId) return null;
    return `addressed to ${entry.address}, which ${entry.with.join(", ")} also derives; it can't be shown to be this seat's. Once its owner is known, move it by id with rig queue fallback`;
  }

  private getByIdOrThrow(qitemId: string): QueueItem {
    const item = this.getById(qitemId);
    if (!item) {
      throw new QueueRepositoryError("qitem_not_found", `qitem ${qitemId} not found after write`);
    }
    return item;
  }

  /** OPR.0.4.1.18 — persist the optional human-readable summary additively.
   *  Guarded by detectQueueColumn so fixtures on a pre-044 schema (no summary
   *  column) are unaffected; only writes when a value is present (NULL is the
   *  default and degrades in the Story consumer). Runs inside the caller's
   *  transaction (create / handoff / handoff-and-complete). */
  /** A runner's permission ask handed to a person: that person decides, so their row carries the agent's options, as
   *  Mission Control's route and handoff give it. Any other row is handed on unchanged. */
  private carryPermissionQuestion(source: QueueItem, successorId: string, toSession: string): boolean {
    const questions = runnerPermissionOrigin(source) ? this.permissionQuestionsFor(source) : null;
    if (!questions || !this.hasHumanQuestionsColumn || !this.hasHumanIntentColumn || !this.isPersonAddress(toSession)) return false;
    this.db.prepare("UPDATE queue_items SET human_questions = ?, human_intent = 'decision' WHERE qitem_id = ?")
      .run(JSON.stringify(questions), successorId);
    return true;
  }

  /** A runner permission ask's options: the row's own, or, when it came through a seat that got none (an agent seat),
   *  the nearest earlier row's along handed_off_from. */
  permissionQuestionsFor(item: QueueItem): HumanQuestion[] | null {
    let current: QueueItem | null = item;
    for (let hops = 0; current && runnerPermissionOrigin(current) && hops <= 10; hops++) {
      if (current.humanQuestions?.length) return current.humanQuestions;
      current = current.handedOffFrom ? this.getById(current.handedOffFrom) : null;
    }
    return null;
  }

  private persistSummary(qitemId: string, summary: string | null): void {
    if (this.hasSummaryColumn && summary !== null) {
      this.db.prepare("UPDATE queue_items SET summary = ? WHERE qitem_id = ?").run(summary, qitemId);
    }
  }

  /** The roots recorded with an evidenceRef a handoff or an update names. A new reference is the writer's own, with the
   *  writer's roots. The same absolute reference again (a teammate passing the room's attachment on, or an update
   *  repeating it) names the same file, so it keeps what was recorded and adds this writer's: a carrier with fewer roots
   *  takes nothing away, while a writer with no root limit (a trusted local seat naming it itself) still records none.
   *  A relative reference names a file only together with the root it's read from, so named again it keeps exactly the
   *  recorded roots: another writer's roots would let the same name read another root's file. An empty list stays
   *  empty: it never reads as no limit. */
  private namedEvidenceRoots(recorded: QueueItem, evidenceRef: string | null | undefined, callerRoots?: readonly string[] | null): readonly string[] | null | undefined {
    if (evidenceRef == null || evidenceRef !== recorded.evidenceRef) return callerRoots;
    if (!isAbsolute(evidenceRef)) return recorded.evidenceRefRoots ?? null;
    if (!recorded.evidenceRefRoots || !callerRoots) return null;
    return [...new Set([...recorded.evidenceRefRoots, ...callerRoots])];
  }

  /** OPR.0.4.4.19 FR-5 — persist the optional evidence_ref additively, same
   *  contract as persistSummary (pre-048 fixtures degrade; NULL default).
   *  The writer's shared roots are written with the reference, so the authority a later attachment reads is always this
   *  reference's producer's: a state change, note or alert that leaves the reference alone leaves its authority alone, an
   *  update or handoff naming the same reference keeps it and adds its own (namedEvidenceRoots), and a writer with no
   *  root grant records null. */
  private persistEvidenceRef(qitemId: string, evidenceRef: string | null, roots?: readonly string[] | null): void {
    if (this.hasEvidenceRefColumn && evidenceRef !== null) {
      this.db.prepare("UPDATE queue_items SET evidence_ref = ? WHERE qitem_id = ?").run(evidenceRef, qitemId);
      if (this.hasEvidenceRefRootsColumn) {
        this.db.prepare("UPDATE queue_items SET evidence_ref_roots = ? WHERE qitem_id = ?").run(roots ? JSON.stringify([...roots]) : null, qitemId);
      }
    }
  }

  /** A relay task's claim is pickup at its return route. It's recorded on the escalation the task carries, keyed by that
   *  delivery episode, so the episode resolves. Pickup only: not the person's answer or approval, and nothing about the
   *  seat's prompt. */
  private recordRelayPickup(relay: QueueItem, actor: string): void {
    if (!relay.tags?.includes(RELAY_TAG)) return;
    const escalationId = relay.tags.find(t => t.startsWith(RELAY_FOR_PREFIX))?.slice(RELAY_FOR_PREFIX.length);
    const key = relay.tags.find(t => t.startsWith(RELAY_KEY_PREFIX))?.slice(RELAY_KEY_PREFIX.length);
    // Only the episode's own relay (its id, OpenRig as source, its tags) records pickup; a row that only carries the tags doesn't.
    if (!escalationId || !key || !isEpisodeRelay(relay, escalationId, key, OPENRIG_SENDER)) return;
    const escalation = this.getById(escalationId);
    if (!escalation) return;
    this.transitionLog.append({
      qitemId: escalation.qitemId, state: escalation.state, actorSession: "wake-ladder@system",
      transitionNote: `${RELAY_CLAIMED_PREFIX} notification_key=${key} relay=${relay.qitemId} by=${actor}: picked up at the return route; not the person's answer or approval`,
      closureTarget: escalation.state === "in-progress" ? this.retainedClaimBlocker(escalation.qitemId) : undefined,
    });
  }

  /** Rename's identity writer. The caller holds the transaction that changes the same node's address. Neither a
   * claim nor a park is released, and the old source/actor text remains its historical spelling. */
  withSeatIdentityTransaction<T>(change: () => T): T {
    return this.eventBus.withNotifyEnvelope(change, { immediate: true });
  }

  carrySeatIdentity(qitemId: string, nodeId: string, address: string, renameId: string,
    fields: { destination: boolean; returns: boolean }): void {
    const row = this.getById(qitemId);
    if (!row || !["pending", "in-progress", "blocked"].includes(row.state)) throw new Error("seat rename row changed");
    if (fields.destination && this.hasLateAnswers) this.db.prepare(`UPDATE queue_late_answers SET lead=?
      WHERE question_id=? AND answer_transition_id IS NULL AND lead=?`).run(address, qitemId, row.destinationSession);
    this.db.prepare(`UPDATE queue_items SET destination_session=CASE WHEN ? THEN ? ELSE destination_session END,
      return_route=CASE WHEN ? THEN ? ELSE return_route END WHERE qitem_id=?`)
      .run(Number(fields.destination), address, Number(fields.returns), address, qitemId);
    this.db.prepare(`INSERT INTO queue_seat_owners(qitem_id,destination_node_id,return_node_id) VALUES (?,?,?)
      ON CONFLICT(qitem_id) DO UPDATE SET
        destination_node_id=CASE WHEN ? THEN excluded.destination_node_id ELSE destination_node_id END,
        return_node_id=CASE WHEN ? THEN excluded.return_node_id ELSE return_node_id END`)
      .run(qitemId, fields.destination ? nodeId : null, fields.returns ? nodeId : null, Number(fields.destination), Number(fields.returns));
    this.transitionLog.append({ qitemId, state: row.state, actorSession: "system:seat-rename",
      transitionNote: `seat-renamed: ${nodeId} ${row.destinationSession} -> ${address} (rename ${renameId}; destination=${fields.destination}; return=${fields.returns})`,
      closureTarget: row.state === "in-progress" ? this.retainedClaimBlocker(qitemId) : undefined });
    const event = this.eventBus.persistWithinTransaction({ type: "queue.updated", qitemId,
      fromState: row.state, toState: row.state, closureReason: null, closureTarget: null,
      actorSession: "system:seat-rename", summary: row.summary ?? null });
    this.eventBus.registerPersistedWithinActiveEnvelope(event);
  }

  /** Resolve only an explicit rename. Closed records stay historical until work becomes live again; an ordinary
   * rig replacement keeps main's route behavior. A present null pin is new unbound intent, not unknown legacy. */
  private retainedSeatAddress(qitemId: string, address: string, owner: { nodeId: string | null } | undefined,
    kind: "destination" | "return_route"): string {
    const recovery = ` Create a successor with rig queue create --destination <seat> --return-route <address> --body-file <file>; `
      + `verify its id, then if the old row is open supersede it with rig queue update ${qitemId} --state canceled --closure-reason superseded --closure-target <new-id>.`;
    const current = recordedSeatAddress(this.db, address, owner);
    if (current !== null) return current;
    throw new QueueRepositoryError(`${kind}_${owner?.nodeId ? "seat_unavailable" : "identity_unknown"}`,
      (owner?.nodeId ? `The recorded ${kind === "destination" ? "destination" : "return"} seat has no current address.`
        : "This legacy name was released and its owner is unknown.") + recovery);
  }

  /** A historical source keeps its display spelling; its successor inherits the recorded identity. */
  private inheritedReturnRoute(source: QueueItem): string | null {
    const route = source.returnRoute ?? null;
    if (!route || !detectTable(this.db, "queue_seat_owners")) return route;
    const owner = this.db.prepare("SELECT return_node_id AS nodeId FROM queue_seat_owners WHERE qitem_id=?")
      .get(source.qitemId) as { nodeId: string | null } | undefined;
    return this.retainedSeatAddress(source.qitemId, route, owner, "return_route");
  }

  /** Reopening is the point where a historical row becomes owed again. Rebind before timers, claims or notifications
   * use its destination, in the same transaction as its state change; never borrow a later holder's generation. */
  private reactivateSeatOwners(qitem: QueueItem): void {
    if (!detectTable(this.db, "queue_seat_owners")) return;
    const owner = this.db.prepare("SELECT destination_node_id AS nodeId FROM queue_seat_owners WHERE qitem_id=?")
      .get(qitem.qitemId) as { nodeId: string | null } | undefined;
    const destination = this.retainedSeatAddress(qitem.qitemId, qitem.destinationSession, owner, "destination");
    const returns = this.inheritedReturnRoute(qitem);
    this.db.prepare("UPDATE queue_items SET destination_session=?,return_route=? WHERE qitem_id=?")
      .run(destination, returns, qitem.qitemId);
    qitem.destinationSession = destination;
    qitem.returnRoute = returns ?? undefined;
  }

  /** A row's return route (return-route.ts), when it has one; a schema without the column keeps the row without it. */
  private persistReturnRoute(qitemId: string, route: string | null, basis: string | null): void {
    if (!this.hasReturnRouteColumn || !route) return;
    this.db.prepare("UPDATE queue_items SET return_route = ?, return_route_basis = ? WHERE qitem_id = ?").run(route, basis, qitemId);
  }

  /** GHOST-STAGE (e/Class-B) — persist the MINTING occupant-generation additively (same degrade
   *  contract as persistSummary; NULL when unresolved/pre-063). Forensic provenance of the creator;
   *  the RELEASE discriminator is claimed_by_generation_uuid (stamped at claim), not this. */
  private persistMintingGeneration(qitemId: string, sourceSession: string, creatorQitemId?: string): void {
    pinQueueSeatOwners(this.db, qitemId);
    if (!this.hasMintingGenColumn) return;
    const gen = creatorQitemId === undefined ? this.resolveOccupantGeneration?.(sourceSession) ?? null
      : (this.db.prepare("SELECT minting_generation_uuid AS gen FROM queue_items WHERE qitem_id=? AND source_session=?")
        .get(creatorQitemId, sourceSession) as { gen: string | null } | undefined)?.gen ?? null;
    if (gen === null) return;
    this.db.prepare("UPDATE queue_items SET minting_generation_uuid = ? WHERE qitem_id = ?").run(gen, qitemId);
  }

  /** Whether a row's claimant generation (the stamp a later park keeps) is its destination seat's current occupant
   *  generation. False when either is unknown, or on a pre-063 db: a claim that can't be shown to be the current
   *  occupant's is never handed back to the seat as theirs. */
  claimedByCurrentOccupant(qitemId: string): boolean {
    if (!this.hasClaimedGenColumn) return false;
    const row = this.db.prepare("SELECT destination_session, claimed_by_generation_uuid AS gen FROM queue_items WHERE qitem_id = ?")
      .get(qitemId) as { destination_session: string; gen: string | null } | undefined;
    if (!row?.gen) return false;
    return (this.resolveOccupantGeneration?.(row.destination_session) ?? null) === row.gen;
  }

  /**
   * GHOST-STAGE (e/Class-B) — at a seat swap, RELEASE (never hard-drop) every in-progress item CLAIMED
   * by the RETIRING generation back to pending: the role work is durable and the successor re-claims it;
   * only the retiree's stale claim is the ghost. Gen-scoped via claimed_by_generation_uuid (NOT the seat
   * name — the successor shares it, so a name-scoped release would steal the successor's own claims). A
   * NULL/empty generation never matches (UNKNOWN != retired). Clears the claim stamp + claimed_at and
   * appends an audit transition per item. Returns the count released. Pre-063 dbs no-op.
   */
  releaseClaimsByGeneration(retiringGeneration: string): number {
    if (!this.hasClaimedGenColumn || !retiringGeneration) return 0;
    const rows = this.db
      .prepare(`SELECT qitem_id FROM queue_items WHERE state = 'in-progress' AND claimed_by_generation_uuid = ?`)
      .all(retiringGeneration) as Array<{ qitem_id: string }>;
    if (rows.length === 0) return 0;
    const ts = new Date().toISOString();
    const txn = this.db.transaction(() => {
      for (const { qitem_id } of rows) {
        this.db
          .prepare(
            `UPDATE queue_items
               SET state = 'pending', ts_updated = ?, claimed_at = NULL, closure_required_at = NULL,
                   claimed_by_generation_uuid = NULL
             WHERE qitem_id = ?`
          )
          .run(ts, qitem_id);
        this.transitionLog.append({
          qitemId: qitem_id,
          state: "pending",
          actorSession: "system",
          transitionNote: "released: claimant generation retired (seat handover)",
        });
        this.claimReleased(qitem_id);
      }
    });
    txn();
    return rows.length;
  }

  /**
   * Slice 16: a runtime switch moves the seat's in-progress claims from its predecessor's generation to its successor's,
   * inside the switch's commit, so none is released or held twice. Only in-progress rows the predecessor claimed that are
   * still addressed to the seat (any of its names) move; a claim a seat move took to another seat keeps the predecessor's
   * stamp, so the predecessor's retirement releases it there (#4420). Pending, blocked and unstamped rows are untouched.
   * Appends an audit transition per item. Returns the count moved.
   */
  transferClaimsByGeneration(fromGeneration: string, toGeneration: string, note: string, seatSession: string): number {
    if (!this.hasClaimedGenColumn || !fromGeneration || !toGeneration) return 0;
    const addresses = this.sessionAddressesOf(seatSession);
    const rows = this.db
      .prepare(`SELECT qitem_id FROM queue_items WHERE state = 'in-progress' AND claimed_by_generation_uuid = ?
        AND destination_session IN (${addresses.map(() => "?").join(", ")})`)
      .all(fromGeneration, ...addresses) as Array<{ qitem_id: string }>;
    if (rows.length === 0) return 0;
    const ts = new Date().toISOString();
    const txn = this.db.transaction(() => {
      for (const { qitem_id } of rows) {
        this.db.prepare(`UPDATE queue_items SET claimed_by_generation_uuid = ?, ts_updated = ? WHERE qitem_id = ?`)
          .run(toGeneration, ts, qitem_id);
        this.transitionLog.append({ qitemId: qitem_id, state: "in-progress", actorSession: "system", transitionNote: note });
      }
    });
    txn();
    return rows.length;
  }

  private activityReader?: WaitingActivityReader;
  attachActivityReader(reader: WaitingActivityReader): void { this.activityReader = reader; }

  private permissionPromptReader?: (destination?: string) => PermissionPromptObservation[];
  attachPermissionPromptReader(reader: (destination?: string) => PermissionPromptObservation[]): void { this.permissionPromptReader = reader; }
  readPermissionPrompts(destination?: string): PermissionPromptObservation[] { return this.permissionPromptReader?.(destination) ?? []; }

  /** Current permission evidence, shared with the ladder. An old alert is not proof of a current wait;
   * an absent/unreadable observation keeps ordinary recovery, without declaring the prompt answered. */
  claimedWorkWaitsOnPerson(row: Pick<QueueItem, "state" | "claimedAt" | "destinationSession">): boolean {
    if (!row.claimedAt || !["pending", "in-progress"].includes(row.state)) return false;
    try {
      const destination = physicalSessionName(this.db, row.destinationSession);
      return this.readPermissionPrompts(destination).some(o => o.destination === destination && o.state === "blocked");
    } catch { return false; }
  }

  private compactionReader?: PickupCompactionReader;
  attachCompactionReader(reader: PickupCompactionReader): void { this.compactionReader = reader; }

  /** The owner's answered permission-prompt waits between two times (AgentActivityStore.endedPersonWaits), for the pickup
   *  rule: that time was the person's, not the claimant's. Absent or unreadable, a claim reads as before. */
  private personWaitReader?: (session: string, sinceMs: number, untilMs: number) => { waitedMs: number; lastEndedAt: string } | null;
  attachPersonWaitReader(reader: (session: string, sinceMs: number, untilMs: number) => { waitedMs: number; lastEndedAt: string } | null): void { this.personWaitReader = reader; }

  private workflowGuidance?: (packetId: string) => string[];
  attachWorkflowGuidance(reader: (packetId: string) => string[]): void { this.workflowGuidance = reader; }

  evaluateWaitReminder(input: { jobId: string }) {
    if (this.resolveWatchdogPreDeliveryTerminalReason(input.jobId)) return { action: "terminal" as const, reason: "park_timer_target_terminal" };
    const binding = this.wakeRepo.findCurrentQitemsByGeneratedTimer(input.jobId)[0];
    if (!binding && this.wakeRepo.findLiveQitemsByAttachedWatchdog(input.jobId).length > 0) return null;
    const result = evaluateQueueWait(this.watchdogJobsRepo ?? new WatchdogJobsRepository(this.db), input.jobId, binding ? this.waitingView(binding.qitemId) : null);
    // Only an already-admitted send reads prose: healthy silence, receipts and
    // failed-delivery retries remain owned by the existing wait evaluator.
    if (result?.action === "send" && binding && this.workflowGuidance) {
      try { result.message += "\n" + this.workflowGuidance(binding.qitemId).join("\n"); }
      catch (error) { result.message += "\nWorkflow method: UNKNOWN: current guidance unavailable: " + String(error); }
    }
    return result;
  }

  ownerActivity(session: string): ReturnType<WaitingActivityReader> {
    try { return this.activityReader?.(session) ?? null; } catch { return null; }
  }

  /** What a listing reads once for all its rows instead of once per row. includeWaiting: the rows' waiting views read
   *  their qitem blockers' last meaningful transitions too. */
  private listingReads(rows: QueueItemRow[], includeWaiting: boolean): ListingReads {
    const ids = rows.map((r) => r.qitem_id);
    if (includeWaiting) for (const r of rows) if (r.blocked_on) ids.push(r.blocked_on);
    // Each owner's activity once per listing: a row and its waiting view (and every other row to that owner) read the
    // same seat state. ownerActivity reads a failure as null, so one session's failure stays that session's.
    const activities = new Map<string, ReturnType<WaitingActivityReader>>();
    const activity = (session: string): ReturnType<WaitingActivityReader> => {
      if (!activities.has(session)) activities.set(session, this.ownerActivity(session));
      return activities.get(session) ?? null;
    };
    return { meaningful: lastMeaningfulTransitionMany(this.db, ids), statements: new WaitingStatements(this.db), activity, escalationOwners: new Map() };
  }

  /** listed: the row's owner notifications and ledger, when a listing read them for all its rows. */
  private networkWaitFor(qitemId: string): NetworkWait | null {
    if (!this.hasNetworkWaitColumn) return null;
    const row = this.db.prepare("SELECT remote_wait FROM network_requests WHERE local_qitem_id = ? AND settled_at IS NULL").get(qitemId) as { remote_wait: string | null } | undefined;
    if (!row?.remote_wait) return null;
    try {
      const wait: unknown = JSON.parse(row.remote_wait);
      if (!wait || typeof wait !== "object") return null;
      const value = wait as NetworkWait;
      if (typeof value.observedAt !== "string") return null;
      if (value.kind === "outside-unavailable") return typeof value.message === "string" ? value : null;
      return ["requester-question", "another-request", "not-taken"].includes(value.kind) ? value : null;
    } catch { return null; }
  }

  waitingView(qitemId: string, listed?: ListedLedger): WaitingView | null {
    // The row in hand, when the listing passed it: its later re-reads below are served by it too.
    const inHand = listed?.row && listed.row.qitem_id === qitemId ? listed.row : undefined;
    const reads = listed?.reads && inHand ? { ...listed.reads, row: inHand } : listed?.reads;
    const view = readWaitingView(this.db, qitemId, listed?.reads?.activity ?? this.activityReader, target => this.acceptsDestination(target), reads);
    if (view?.blocker) {
      // The network request itself and work waiting on it share the connector's observed state.
      const networkId = view.owner === OPENRIG_SENDER ? qitemId : view.blocker.owner === OPENRIG_SENDER ? view.blocker.ref : null;
      const networkWait = networkId ? this.networkWaitFor(networkId) : null;
      if (networkWait) {
        view.blocker.networkWait = networkWait;
        if (networkWait.kind === "not-taken") view.blocker.state = networkWait.blockerState;
      }
    }
    // A blocker on another host's item: what this daemon last read of it. Its state and owner only when it was read.
    const remoteRef = view?.blocker ? parseHostBlockerRef(view.blocker.ref) : null;
    if (view?.blocker && remoteRef) {
      const { owner, ...seen } = this.remoteBlockerObservations.get(view.blocker.ref) ?? { status: "unknown" as const, reason: "unchecked" as const,
        state: null, owner: null, lastObservedState: null, observedAt: null, checkedAt: null, nextCheckAt: null };
      view.blocker.remote = { ...remoteRef, ...seen };
      if (seen.status === "observed") Object.assign(view.blocker, { state: seen.state, owner });
    }
    if (view && ["pending", "in-progress"].includes(view.state)) {
      // #514 — the unclaimed sweep skips a pending ask already posted to its human in the current
      // episode (same predicate as runStuckSweep), so the view must not promise that sweep.
      const episodeDelivery = view.state === "pending" ? this.humanNotificationDeliveryThisEpisode(qitemId, listed) : null;
      const posted = episodeDelivery !== null;
      const withoutAlert = !posted && view.state === "pending" && this.humanAskWithoutAlert(qitemId, listed);
      // As the sweep: a Feed-only person's ask waits on them unless a quiet-hours hold owns it (an orphaned one stays stuck).
      const feedOnly = !posted && !withoutAlert && view.state === "pending" && this.humanAskFeedOnly(qitemId, listed)
        && !quietHoldCustody(this.db, qitemId);
      const onSteering = withoutAlert || feedOnly;
      const row = view.state === "pending" && !onSteering
        ? inHand
          ? { state: inHand.state as QueueItem["state"], human_intent: inHand.human_intent ?? null, destination_session: inHand.destination_session, last_nudge_result: inHand.last_nudge_result }
          : this.db.prepare(`SELECT state, ${this.hasHumanIntentColumn ? "human_intent" : "NULL AS human_intent"}, destination_session, last_nudge_result FROM queue_items WHERE qitem_id = ?`).get(qitemId) as { state: QueueItem["state"]; human_intent: QueueItem["humanIntent"]; destination_session: string; last_nudge_result: string | null } | undefined
        : undefined;
      const humanUpdate = !!row && this.isRegisteredHumanUpdate({ state: row.state, humanIntent: row.human_intent, destinationSession: row.destination_session });
      // A posted notice to a registered shared channel, whatever its intent: a channel never claims or decides (0.7.3).
      const channelNotice = posted && !!row && row.destination_session.endsWith("@external") && this.isSharedChannel(row.destination_session);
      const noticeOutcome = !posted && !onSteering ? (listed ? listed.ledger?.outcome : this.deliveryOutcomeFor(qitemId)?.outcome) : undefined;
      const localOnly = !!row && !posted && !humanUpdate && noticeOutcome !== "never-posted" && noticeOutcome !== "transport-failed"
        && this.isLocalHumanDecisionWithoutGateway({ state: row.state, humanIntent: row.human_intent, destinationSession: row.destination_session, lastNudgeResult: row.last_nudge_result });
      const awaitingHuman = posted || onSteering || localOnly;
      if (awaitingHuman || humanUpdate) {
        const deliveryPhrase = episodeDelivery === "accepted" ? "accepted by the bridge" : "posted to the human";
        view.nextBackstop = { owner: view.owner, mechanism: localOnly ? "local attention feed (no registered human gateway)" : feedOnly
          ? "none (on Steering and in the Feed for a person with no connector binding; awaiting their decision)"
          : onSteering
          ? "none (on Steering for the human, with no Slack alert; awaiting their decision)"
          : channelNotice
          ? `none (${episodeDelivery === "accepted" ? "accepted by the bridge" : "posted to the shared channel"}; a channel notice requires no claim or decision)`
          : humanUpdate
            ? posted
              ? `none (${deliveryPhrase}; informational correspondence requires no claim)`
              : "none (informational correspondence to the human; no claim required)"
            : `none (${deliveryPhrase}; awaiting their decision)`, dueAt: null, intervalSeconds: null };
      }
      // Quiet hours: a held ask is owned by its window's release job until it posts.
      const quiet = awaitingHuman ? null : quietCustodyBackstop(view.owner, quietHoldCustody(this.db, qitemId));
      if (quiet) {
        view.nextBackstop = quiet;
        return view;
      }
      const recovery = readWakeLadderBackstop(this.db, qitemId, target => this.acceptsDestination(target), session => this.draftHeldIdleRetryOwns(session));
      if (recovery && !localOnly) {
        if (!awaitingHuman && !humanUpdate) view.laterBackstop = { ...view.nextBackstop, note: "Conditional safety net; current delivery/recovery ownership is evaluated first." };
        view.nextBackstop = recovery;
      } else if (!awaitingHuman && !humanUpdate && this.claimedWorkWaitsOnPerson({ state: view.state as QueueItem["state"], destinationSession: view.owner,
        claimedAt: (inHand ?? this.db.prepare("SELECT claimed_at FROM queue_items WHERE qitem_id = ?").get(qitemId) as { claimed_at: string | null } | undefined)?.claimed_at ?? null })) {
        view.nextBackstop = { owner: view.owner, mechanism: "waiting on the person at a permission prompt", dueAt: null, intervalSeconds: null,
          note: "The person answers the native prompt. Ordinary recovery resumes when current permission evidence no longer establishes the wait." };
      } else if (!awaitingHuman && view.state === "pending" && (inHand ?? this.db.prepare("SELECT last_nudge_result FROM queue_items WHERE qitem_id = ?")
        .get(qitemId) as { last_nudge_result: string | null } | undefined)?.last_nudge_result === "retained:typing_guard") {
        // Held at the seat on purpose: not stuck, and not picked up. Nothing replays it; reading or delivering it is a
        // deliberate step.
        view.nextBackstop = { owner: view.owner, mechanism: "held by the seat's typing guard", dueAt: null, intervalSeconds: null, held: true,
          note: `Nothing was typed into ${view.owner}. Read it with rig seat held-messages ${view.owner}; changing the seat's level doesn't replay it.` };
      }
    }
    if (view?.state === "blocked") {
      // A row parked on a person carries that person's notification, which quiet hours can hold. Its quiet custody is the
      // next step; the row's blocker is unchanged, and its own timer or wait notice stays as the later backstop.
      const quiet = quietCustodyBackstop(view.owner, quietHoldCustody(this.db, qitemId));
      if (quiet) {
        if (/^(watchdog:|unconsumed wait notice)/.test(view.nextBackstop.mechanism)) view.laterBackstop = view.nextBackstop;
        view.nextBackstop = quiet;
      }
    }
    return view;
  }

  /** Direct wait on another open agent task, projected from the existing waiting view (#5289). */
  dependencyWaitView(qitemId: string): DependencyWaitView | null {
    return readDependencyWaitView(this.db, qitemId, {
      readWaitingView: (id) => this.waitingView(id),
      currentParkContinuation: (id) => this.currentParkContinuation(id),
      isPersonAddress: (address) => this.isPersonAddress(address),
    });
  }

  private handoffAdvisory(row: QueueItemRow): QueueItem["handoffAdvisory"] {
    // Generic updates can write handed-off and retain a previous handoff's owner
    // after reopening. Skip only when that owner still matches this closure.
    if ((row.state === "handed-off" && matchesRecordedHandoffTarget(row.qitem_id, row.handed_off_to, row.closure_target)) || (!isTerminalState(row.state) && !(row.state === "canceled" && row.closure_reason === "superseded"))
      || !row.closure_target || (row.closure_reason !== "handed_off_to"
        && !(row.closure_reason === "superseded" && row.closure_target.startsWith("qitem-")))) return undefined;
    const target = row.closure_target;
    const foreignTarget = /^qitem-[^@]+@[^@]+$/.test(target);
    let checkIncomplete = false;
    try {
      if (row.closure_reason === "superseded"
        ? this.db.prepare("SELECT 1 FROM queue_items WHERE qitem_id = ?").get(target)
        : hasLinkedSuccessor(this.db, row.qitem_id, target)) return undefined;
    } catch {
      // Optional reporting must not fail a close that has already committed, or describe an
      // unavailable lookup as proof of a missing local row. A supersession says the check didn't finish.
      if (row.closure_reason !== "superseded") return undefined;
      checkIncomplete = true;
    }
    // #3269: a successor the target answered with under its own id is recorded as custody-verified on the source.
    let verified = false;
    try {
      const pattern = `custody-verified: ${target.replace(/[\\%_]/g, (m) => `\\${m}`)} %`;
      verified = foreignTarget && !!this.db.prepare(`SELECT 1 FROM queue_transitions WHERE qitem_id = ? AND transition_note LIKE ? ESCAPE '\\'
        UNION ALL SELECT 1 FROM queue_transitions_archive WHERE qitem_id = ? AND transition_note LIKE ? ESCAPE '\\' LIMIT 1`)
        .get(row.qitem_id, pattern, row.qitem_id, pattern);
    } catch {
      // An unreadable confirmation proves nothing: the advisory stands.
    }
    if (verified) return undefined;
    return {
      status: "unverified",
      target,
      reason: "no-live-local-successor",
      message: row.closure_reason === "superseded"
        ? `Successor custody for '${target}' is unverified on this daemon: ${foreignTarget
          ? "the recorded successor is on another host and was not checked here; read it there"
          : checkIncomplete
            ? "the local lookup for this ID could not be completed, so its presence is unknown; check it again by ID"
            : "this host has no row with this ID. An ID without @host is read as this host's: check it for a typo, or, for a successor on another host, record it as <id>@<host>"}. This row records supersession, not proof of transfer or pickup.`
        : foreignTarget
        ? `Successor custody for '${target}' is unverified on this daemon: the successor is named on that host, and this daemon cannot read its custody. This closure records a handoff claim, not proof of transfer or pickup. Use 'rig queue handoff' or 'handoff-and-complete' with '--to <seat@rig>'; add '--host <registered-host>' for another host instead of manually closing to the successor ID; a local handoff is atomic, across hosts the successor is created first and the source closed after, and an uncertain result is reconciled by its exact id, since re-running the same handoff is idempotent.`
        : `Successor custody for '${target}' is unverified on this daemon: no local row with this source's lineage was found. A successor may exist on another host. This closure records a handoff claim, not proof of transfer or pickup; reconcile the successor by ID. Use 'rig queue handoff' or 'handoff-and-complete' with '--to <seat@rig>'; add '--host <registered-host>' for another host instead of manually closing to the successor ID; a local handoff is atomic, across hosts the successor is created first and the source closed after, and an uncertain result is reconciled by its exact id, since re-running the same handoff is idempotent.`,
    };
  }

  private rowToItem(row: QueueItemRow, includeWaiting = true, listed?: ListedLedger): QueueItem {
    const tags: string[] | null = row.tags ? JSON.parse(row.tags) : null;
    const requester = row.source_session === OPENRIG_SENDER ? networkRequester(tags) : undefined;
    // S04 — derive the pickup receipt at the ONE shared projection point (list/show/overdue
    // all flow through here), so the park-vs-strand question is answered by the row face.
    const meaningful = meaningfulFor(this.db, row.qitem_id, listed?.reads);
    // A listing's rows are its own SELECT *: the waiting view reads the row in hand instead of reading it again.
    const waiting = includeWaiting ? this.waitingView(row.qitem_id, listed?.reads ? { ...listed, row } : listed) : null;
    const networkWait = row.destination_session === OPENRIG_SENDER ? this.networkWaitFor(row.qitem_id) : null;
    const listedActivity = listed?.reads?.activity;
    const activity = listedActivity ? listedActivity(row.destination_session) : this.ownerActivity(row.destination_session);
    const pickup = derivePickup({
      state: row.state,
      lastMeaningfulAt: meaningful?.at,
      activity: activity?.activity,
      needsInput: activity?.needsInput.count,
      needsInputReason: activity?.needsInput.reason,
      backgroundWork: activity?.backgroundWork ?? null,
      compaction: isTerminalPickupState(row.state) ? null : readPickupCompaction(this.compactionReader, row.destination_session),
      // Under any of the owner's names, as the hosted check-in status reads it.
      inboxCheckInAt: () => { const checkIn = this.lastInboxCheckIn(row.destination_session); return checkIn.state === "seen" ? checkIn.at : null; },
      personWait: (sinceMs, untilMs) => this.personWaitReader?.(row.destination_session, sinceMs, untilMs) ?? null,
      claimedAt: row.claimed_at,
      lastHeartbeat: row.last_heartbeat,
      postClaimMotionCount: 0, // this reader supplies the current meaningful timestamp
    });
    const handoffAdvisory = this.handoffAdvisory(row);
    return {
      ...(handoffAdvisory ? { handoffAdvisory } : {}),
      pickup,
      ...(waiting ? { waiting } : {}),
      ...(networkWait ? { networkWait } : {}),
      qitemId: row.qitem_id,
      tsCreated: row.ts_created,
      tsUpdated: row.ts_updated,
      sourceSession: row.source_session,
      ...(requester ? { networkRequester: requester } : {}),
      destinationSession: row.destination_session,
      state: row.state as QueueState,
      priority: row.priority as QueuePriority,
      tier: row.tier,
      tags,
      blockedOn: row.blocked_on,
      handedOffTo: row.handed_off_to,
      handedOffFrom: row.handed_off_from,
      expiresAt: row.expires_at,
      chainOfRecord: row.chain_of_record ? (JSON.parse(row.chain_of_record) as string[]) : null,
      body: row.body ?? "",
      // OPR.0.4.1.18: summary present only when migration 044 has applied;
      // legacy/minimal fixtures supply rows where summary is undefined → null.
      summary: row.summary ?? null,
      // OPR.0.4.4.19 FR-5: evidence_ref present only when migration 048 has
      // applied; legacy fixtures degrade to null.
      evidenceRef: row.evidence_ref ?? null,
      ...(row.evidence_ref_roots ? { evidenceRefRoots: evidenceRefRootsOf(row.evidence_ref_roots) } : {}),
      ...(row.close_evidence_ref ? { closeEvidenceRef: row.close_evidence_ref } : {}),
      ...(row.close_evidence_ref && row.close_evidence_ref_roots ? { closeEvidenceRefRoots: evidenceRefRootsOf(row.close_evidence_ref_roots) } : {}),
      humanIntent: row.human_intent ?? null,
      humanDetail: row.human_detail ?? null,
      replyTo: row.reply_to ?? null,
      humanQuestions: row.human_questions ? (JSON.parse(row.human_questions) as HumanQuestion[]) : null,
      humanAnswers: row.human_answers ? (JSON.parse(row.human_answers) as HumanAnswers) : null,
      delegatedDecision: row.delegated_decision ? (JSON.parse(row.delegated_decision) as DelegatedDecision) : null,
      ...(row.relayed_answers ? { relayedAnswers: JSON.parse(row.relayed_answers) as RelayJournal } : {}),
      closureReason: row.closure_reason as ClosureReason | null,
      closureTarget: row.closure_target,
      closureRequiredAt: row.closure_required_at,
      claimedAt: row.claimed_at,
      lastNudgeAttempt: row.last_nudge_attempt,
      lastNudgeResult: presentedNudgeResult(row.last_nudge_result, row.claimed_at),
      lastNudgeWireResult: row.last_nudge_result,
      lastHeartbeat: row.last_heartbeat,
      resolution: row.resolution,
      // PL-007: target_repo present only when migration 038 has applied;
      // older test fixtures supply legacy rows where target_repo is undefined.
      targetRepo: row.target_repo ?? null,
      ...(row.content_erased_at ? { contentErasedAt: row.content_erased_at } : {}),
      ...(row.return_route ? { returnRoute: row.return_route, returnRouteBasis: row.return_route_basis ?? null } : {}),
    };
  }
}

/** The row fields a delivery ledger reads, as rowToItem presents them. */
type LedgerItem = Pick<QueueItem, "qitemId" | "state" | "blockedOn" | "destinationSession" | "tsCreated" | "lastNudgeResult">;

/** A row's current delivery episode. quiet: no post is owed. awaitingPull: whether the relay pull outbox lists it now,
 *  asked only once the post window has passed without a receipt. */
type DeliveryEpisode = { notificationKey: string; startedAt: string; quiet?: true; awaitingPull?: () => boolean };

type DeliveryLedger = { outcome: "posted" | "accepted" | "transport-failed" | "never-posted"; detail: string; episode: { notificationKey: string; startedAt: string } | null };

/** What a listing reads once for all its rows (see QueueRepository.listingReads): the waiting view's reads, and each
 *  owner's activity, memoized for the listing. */
type ListingReads = WaitingReads & { activity?: (session: string) => ReturnType<WaitingActivityReader> };

/** A listed row's owner notifications (newest first) and its delivery ledger, read once for the whole listing, and the
 *  listing's shared reads. */
type ListedLedger = { owners: QueueTransition[]; ledger: DeliveryLedger | null; reads?: ListingReads; row?: QueueItemRow;
  /** The listing's human registry, loaded once at most for all its rows. */
  loadRegistry?: () => LoadResult };

function ledgerItem(row: LedgerRow): LedgerItem {
  return {
    qitemId: row.qitem_id,
    state: row.state as QueueState,
    blockedOn: row.blocked_on,
    destinationSession: row.destination_session,
    tsCreated: row.ts_created,
    lastNudgeResult: presentedNudgeResult(row.last_nudge_result, row.claimed_at),
  };
}

/** A notice sent to the owner, as opposed to the resolution notice a human's own answer writes. */
function isOutboundOwnerNotice(t: QueueTransition): boolean {
  return t.ownerNotificationLevel != null && t.ownerNotificationKind != null && t.ownerNotificationKind !== "human-decision-resolved";
}

/** The `<connectorRef>\n<notificationKey>` pairs GET /api/gateway/relay/outbox would list now: staged in the
 *  DispatchBuffer and the attempted store, under a connector whose listing isn't refused for an invalid envelope. A store
 *  the outbox can't read (so it answers 503) lists nothing. */
function listablePullOutboxKeys(): Set<string> {
  let pending: ReturnType<DispatchBuffer["pendingStrict"]>;
  let attempted: Map<string, string>;
  try {
    const home = getOpenRigHome();
    pending = new DispatchBuffer(home).pendingStrict();
    const { attemptedPath, deliveredPath } = relayStatePaths(home);
    attempted = new SeenStore(attemptedPath).statuses();
    new SeenStore(deliveredPath).statuses();
  } catch {
    return new Set();
  }
  const listed: Array<[string, string]> = [];
  const refused = new Set<string>();
  for (const decision of pending) {
    const p = decision.payload && typeof decision.payload === "object" ? (decision.payload as RelayPayloadCarry) : null;
    const ref = p?.relayConnectorRef;
    if (!p || typeof ref !== "string" || !ref || !attempted.has(decision.decisionId)) continue;
    if (!p.relayEnvelope || !validateRelayOutboundEnvelope(p.relayEnvelope).ok) {
      refused.add(ref);
      continue;
    }
    const keys = p.deliveryDigestPost && Array.isArray(p.memberReceipts) && p.memberReceipts.length > 0
      ? p.memberReceipts.map((m) => m?.notificationKey)
      : [p.notificationKey || p.qitemId];
    for (const key of keys) if (typeof key === "string" && key) listed.push([ref, key]);
  }
  return new Set(listed.filter(([ref]) => !refused.has(ref)).map(([ref, key]) => `${ref}\n${key}`));
}

function isQueueState(value: unknown): value is QueueState {
  return typeof value === "string" && (QUEUE_STATES as readonly string[]).includes(value);
}
