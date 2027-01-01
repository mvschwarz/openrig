import { isOpenRigSender } from "../lib/pane-envelope.js";
import { QueueAnswerConversation, parseAnswerConversation, answerQuestionMembership } from "../domain/queue-answer-conversation.js";
import { createHash } from "node:crypto";
import { readUsual, USUAL_DAYS } from "../domain/live-usual.js";
import { shellQuote } from "../adapters/shell-quote.js";
import { constantTimeEqual } from "../middleware/auth-bearer-token.js";
import { recordedQueueGraph } from "../domain/queue-recorded-graph.js";
import type { SessionRegistry } from "../domain/session-registry.js";
import { Hono, type Context } from "hono";
import { classifierOccupant } from "../domain/classification-sources.js";
import { OCCUPANT_GENERATION_HEADER, runtimeSwitchCustodyRefusal } from "./runtime-switch-custody.js";
import { queueWriterRuntime, resolveQueueWriterIdentity } from "./queue-writer-runtime.js";
import type { ClassifierLeaseManager } from "../domain/classifier-lease-manager.js";
import { streamSSE } from "hono/streaming";
import type { EventBus } from "../domain/event-bus.js";
import type {
  QueueRepository,
  QueuePriority,
  QueueState,
} from "../domain/queue-repository.js";
import { QueueRepositoryError, newQitemId, deriveCrossHostSuccessorId, handoffSuccessorTags, inheritedPlaceTags, namesPlace, CROSS_HOST_SUCCESSOR_ID, stampSelfHostSuffix, classifyNudgeFailure, isTypedGateBlocker, isTerminalState, DEFAULT_RECENT_TRANSITIONS_LIMIT } from "../domain/queue-repository.js";
import type { QueueItem, QueueCreateInput, KeptHandoffRecord } from "../domain/queue-repository.js";
import { decideBlocker } from "@openrig/work-rules/queue-decisions";
import { workItemOf } from "../domain/work-rules-item.js";
import { NO_TIMED_BACKSTOP } from "../domain/queue-waiting.js";
import { parseSessionName, isHumanSeatSessionRef } from "../domain/session-name.js";
import { requireSenderIdentity, resolveRecordedProvenance, resolveRecordedIdentity, ORIGIN_UNKNOWN_HEADER, SENDER_IDENTITY_HEADER, RELAY_HEADER, MINTED_BY_HEADER, IDENTITY_PROVENANCE_HEADER, transportSenderSession, canonicalSenderSession, evidenceRefRootsFrom, fromLocalClient, fromLocalCaller } from "./require-sender-identity.js";
import { conversationIssuedAddress, heldWorkReturnRoute, inheritedReturnRoute, isConversationKeyTag, issuedReturnAddress, isRouteAddress, ownAddressRouteMessage, RETURN_ROUTE_BASES, RETURN_ROUTE_NOT_CARRIED, RETURN_ROUTE_NOT_CARRIED_TAG, RETURN_ROUTE_NOTE_PREFIX,
  RETURN_ROUTE_OWN_ADDRESS, routeIsPersonMessage, routeNotCarriedMessage, splitRoute, type ReturnRouteBasis } from "../domain/return-route.js";
import { hostname as osHostname } from "node:os";
import type { InboxHandler } from "../domain/inbox-handler.js";
import { InboxHandlerError } from "../domain/inbox-handler.js";
import { type OutboxHandler } from "../domain/outbox-handler.js";
import { recordRefusal, refusalReason } from "../domain/refusal-trace.js";
import { aggregateAttention } from "../domain/feed/attention-aggregator.js";
import type { AttentionItem } from "../domain/feed/attention-aggregator.js";
import { allRegistryEntries, loadHostRegistry, resolveHost } from "../domain/hosts/hosts-registry-reader.js";
import { pullReceiverId, resolveQueueWriteHost } from "../domain/hosts/queue-route.js";
import { CUSTODY_VERIFIED_PREFIX, resolveStuckSweepIntervalSeconds, sinceLastReopen } from "../domain/queue-stuck-sweep.js";
import { LOCAL_CREATE_ORIGIN_DIGEST, RECEIPT_MATCH_UNCHECKED_NOTE, ackStagedPulls, acceptPulledItem, attributeToEntry, decidePush, erasedFromSender, getStagedPull, itemOrigin, knownMovedItem, possibleMatchesUnderId, pushReceiptKind, seatItemProven, originUncheckedMessage, holdsReceiptUnder, listStagedPulls, newLocalQitemId, pullPayloadDigest, byIdWriteTarget, recordItemOrigin, linkRepliesToPushedItem, recordPushReceipt, rowCameFromAnotherHost, samePushDecision, senderLocalItem, type PushDecision, type PushSender, QUEUE_PULL_PROTOCOL, resolvePulledReference, stagePull, type PullAck, type StagedPullItem, type StagedPullPayload, type StagedPullState } from "../domain/queue-pull.js";
import { eligibleQueueBindings, loadLearnedHostBindings } from "../domain/hosts/learned-host-bindings.js";
import { NetworkBindingError, NetworkBindingStore, type NetworkBinding } from "../domain/network/network-bindings.js";
import { networkRequestRecordedAs, originateNetworkRequest, retiredNetworkWords, type NetworkRequestDeps } from "../domain/network/network-requests.js";
import type { HubConnect } from "../domain/network/hub-client.js";
import { OPENRIG_HOME } from "../openrig-compat.js";
import { getSelfHostId, resolvesToLocalHost } from "../domain/hosts/fanout-contract.js";
import { remoteJsonRequest } from "../domain/hosts/remote-daemon-http.js";
import type { SettingsStore } from "../domain/user-settings/settings-store.js";
import { DEFAULT_QUEUE_WAIT_MAX_SECONDS, isQueueWaitCeiling, QUEUE_WAIT_MAX_SECONDS_KEY } from "../queue-wait-settings.js";
import {
  deriveCurrentWork,
  deriveCurrentWorkChoice,
  deriveRole,
  deriveWorkCandidates,
  listProjectMissions,
  resolveWorkNodeDirs,
  tagValues,
  evaluateCreateScope,
  skippedCreateScopeAdvisory,
  toCreateScopeAdvisory,
  type CreateScopeAdvisoryContext,
  type CurrentWorkRow,
  type MissionsRootResolver,
  type RoleOrientation,
} from "../domain/current-work.js";
import { listProjects, namesProject, projectCatalogPaths, projectIds as projectIdsOf } from "../domain/workspace/project-read.js";
import { catalogRigClaims, inferCatalogProject, ProjectReadError, readProjectCatalog, rigFromSession, selectCatalogProject } from "../domain/workspace/project-catalog.js";
import { physicalSessionName } from "../domain/session-registry.js";
import type { WhoamiService } from "../domain/whoami-service.js";
import { readSeatWorkflowPackets } from "../domain/workflow-seat-packets.js";
import type { WorkflowRuntime } from "../domain/workflow-runtime.js";
import type Database from "better-sqlite3";
import { EraseRefusal, eraseQueue, QUEUE_ROW_RECORD, STAGED_PULL_STATE, keptDestinationLabel, keptSuccessorFields, sameKeptDestination, type EraseAction, type EraseRecord, type EraseScope, type HostClass } from "../domain/queue-erasure.js";
import { HumanModeService } from "../domain/gateway/human-operating-modes.js";
import { HUMAN_ALERT_TAG } from "../domain/gateway/human-registry.js";
import type { HumanQuestion } from "@openrig/work-rules/human-questions";
import { parseHostBlockerRef } from "@openrig/work-rules/queue-blocker";
import { isBlockerLive } from "@openrig/work-rules/queue-states";
import { readRemoteBlocker, remoteBlockerObservation, REMOTE_BLOCKER_PARK_READ_TIMEOUT_MS, type RemoteHostReads } from "../domain/remote-blocker.js";
import { sharedChannelFor } from "../domain/gateway/participants.js";
import { queryLimit, SQL_LIMIT_BOUND } from "./query-limit.js";
import { listCommitTransitions } from "../domain/queue-commit-transitions.js";
import { feedPerspective } from "../domain/feed-perspective.js";
import { waitForAnswerConversation, waitForQueueItem } from "../domain/queue-read-wait.js";
import { destinationReachability, waitForInboxWork } from "../domain/queue-inbox-wait.js";
import { exemptSlowOpRequest } from "../domain/slow-op-recorder.js";
import { conversationPluginOffer, type CodexConfigChanges } from "../domain/codex-config-changes.js";
import { newerTransitionsAllowed, recordNestedWrite, WRITE_CHECK_SETTING_KEY, parseWriteCheckArgv, type WriteCheckRun } from "../domain/write-check.js";
import { addWriteCheckAdvisories, forwardMarkerHeaders, inboundForwardMarker, remoteWriteCheckAdvisories, remoteWriteCheckRefusal, writeCheckAdvisoryMiddleware,
  writeCheckGate, type WriteCheckGate } from "./write-check-gate.js";

/**
 * Coordination L3 — Queue HTTP routes (PL-004 Phase A).
 *
 * Host-scoped. Backs `rig queue create|claim|update|handoff|show|list|inbox-*`.
 * Hot-potato strict-rejection happens in the domain layer; routes surface
 * structured errors with the validReasons enum so CLIs can render help.
 */

// OPR.0.4.6.MH3 D-5: the cross-host FORWARD write-class deadline, named at
// the call site (the S15 rule). The 5s READ budget is not the write budget;
// a forwarded coordination WRITE gets its own generous-but-bounded window
// (same class as mission-control's REMOTE_ACTION_TIMEOUT_MS). remoteJsonRequest
// never hangs — a timeout surfaces as a structured host-named failure.
const QUEUE_FORWARD_TIMEOUT_MS = 10_000;
const EARLY_START_PARK_WARNING = "An older receiving daemon may save this row as pending, where the owner or scheduler can start work early.";
/** OPR.0.7.0.12 — held and next rows listed in a refocus packet; past this the packet says the list was cut. */
const WORK_CANDIDATE_LIST_LIMIT = 50;
/** Private request opt-in for CLI diagnostics; its response acknowledgement is never forwarded. */
const CLI_HANDOFF_SCOPE_ADVISORY_HEADER = "X-OpenRig-CLI-Handoff-Scope-Advisory";
const HANDOFF_SCOPE_CHECK_ACKNOWLEDGED = "handoffScopeCheckAcknowledged";
/** GET /list's page marker (#3572): the limit it applied, and "1" when more rows matched than it returned ("0" when not).
 *  Headers, so the body stays a bare array for readers that don't look. */
const LIST_LIMIT_HEADER = "X-OpenRig-Limit";
const LIST_TRUNCATED_HEADER = "X-OpenRig-Truncated";
/** QueueRepository's default for list and listAttention, applied here so the route can read one row past it. */
const LIST_DEFAULT_LIMIT = 100;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unconfirmedParkWarning(state: unknown, extraMessage?: string): Record<string, unknown> {
  const messages: string[] = [];
  if (state === "pending") {
    messages.push("The row is live and may start early.", EARLY_START_PARK_WARNING, "This request suppresses only the direct nudge.");
  } else if (state === "blocked") {
    messages.push("The row is blocked, but the requested blocker or timer is not confirmed.");
  } else if (state === "in-progress") {
    messages.push("The row is live and has already been claimed.");
  } else if (typeof state === "string" && ["done", "failed", "denied", "canceled", "handed-off"].includes(state)) {
    messages.push(`The row exists in state ${state}; the park was not confirmed.`);
  }
  if (extraMessage) messages.unshift(extraMessage);
  if (messages.length === 0) messages.push("The receiving daemon did not confirm the requested blocker and timer.");
  return { code: "qitem_park_not_confirmed", message: [...new Set(messages)].join(" ") };
}

function rowConfirmsPark(row: Record<string, unknown>, blockedOn: string | null, wakeAfterSeconds: number | null): boolean {
  if (row.state !== "blocked" || (row.blockedOn ?? null) !== blockedOn) return false;
  // The forwarded row exposes a next backstop, not proof that this request's
  // live one-shot timer is armed.
  return wakeAfterSeconds === null;
}

// OPR.0.4.6.MH3 D-4 (FR-2/R2a): the cross-host provenance shape appended to a
// FORWARDED body's tags — a marker (`cross-host`) + the forwarding daemon's
// self-declared name (`from-host:<name>`). Honest best-effort provenance, not
// authenticated identity (host ids are per-registry local aliases). Without it
// the successor's source_session (recorded as given) is indistinguishable from
// a local one. The self-declared name is the daemon's own OS hostname — the
// shipped registry has no canonical own-alias reader, and D-4 frames this name
// as free-text best-effort by design.
export const CROSS_HOST_TAG = "cross-host";
/** #3269: the source note a re-driven cross-host handoff writes when the target delivered it as a second successor. */
const SECOND_SUCCESSOR_NOTE_PREFIX = "cross-host handoff re-drive delivered as a second successor: ";
/** #3269: a pushed reply whose parent arrived here as an item that is no longer here: delivered without the link. */
export const REPLY_TO_UNRESOLVED_TAG = "reply-to-unresolved:";

/** #3269: thrown inside a create's transaction when its push decision changed since the route made it. */
class PushDecisionChanged extends Error {
  constructor() { super("push decision changed"); }
}
/** A route this daemon sends to another host, naming this host (`member@rig@<self>`); one carried from another host keeps
 *  its own. Null when this daemon doesn't know its host id, so the route can't say where it is. */
export function hostQualifiedRoute(route: string): string | null {
  if (splitRoute(route).host) return route;
  const stamped = stampSelfHostSuffix(route);
  return stamped === route ? null : stamped;
}

/** A forwarded row's tags, with the mark that its return route wasn't carried when that's so. */
function withRouteNotCarriedTag(tags: string[] | undefined, notCarried: string | null): string[] | undefined {
  if (!notCarried) return tags;
  return [...(tags ?? []).filter(t => t !== RETURN_ROUTE_NOT_CARRIED_TAG), RETURN_ROUTE_NOT_CARRIED_TAG];
}

/** Where a handoff successor's place tags came from, for its scope check: the source item's (no tags, or none naming a
 *  place), the caller's, or the caller's with the source's place tags above the named level kept. */
function handoffScopeSource(given: string[] | null | undefined, sourceTags: string[] | null): Pick<CreateScopeAdvisoryContext, "tagSource" | "keptFromSource"> {
  if (given == null || !namesPlace(given)) return { tagSource: "inherited" };
  const kept = inheritedPlaceTags(given, sourceTags);
  return kept.length > 0 ? { tagSource: "mixed", keptFromSource: kept } : { tagSource: "explicit" };
}

/** The tags a request gives a row, as this daemon keeps them. A `conversation-key:` tag names a person's own conversation
 *  (slice 15): the openrig plugin's hooks take every address OpenRig issued beside it as that conversation's, and an `auto`
 *  create under it reuses that address (conversationIssuedAddress). Only OpenRig writes it, through the CLI's
 *  `--return-route auto` and the stdio MCP server, so it's kept only from a client on this machine (fromLocalClient). From
 *  any other caller, such as another host, the MCP HTTP adapter's callers or a proxied request, it's dropped and the
 *  request goes on, as the MCP server drops OpenRig's other provenance tags from an external caller. */
function keptConversationKeys<T>(c: Context, tags: T): T {
  if (!Array.isArray(tags) || !tags.some(isConversationKeyTag) || fromLocalClient(c)) return tags;
  return tags.filter((tag) => !isConversationKeyTag(tag)) as T;
}

/** How a named route was established: a route carried from another host keeps the basis it was sent with there. */
function carriedRouteBasis(route: string, basis: unknown): ReturnRouteBasis {
  return splitRoute(canonicalSenderSession(route)).host && RETURN_ROUTE_BASES.includes(basis as ReturnRouteBasis)
    ? basis as ReturnRouteBasis : "named";
}

export function crossHostProvenanceTags(existing: string[] | undefined): string[] {
  const base = existing ?? [];
  const fromHost = `from-host:${osHostname()}`;
  const additions = [CROSS_HOST_TAG, fromHost].filter((t) => !base.includes(t));
  return [...base, ...additions];
}

/** Whether a row was sent by OpenRig itself: its daemon here, or another host's daemon as `daemon@kernel@<host>` (pushed, or
 *  pulled and attributed to its entry), such as a watchdog reminder for a seat on this host. Such a row is woken as OpenRig's,
 *  as the same row created on its own host would be: the seat's guard treats it as an OpenRig notice, not an agent's input. */
export function sentByOpenRig(sourceSession: string): boolean {
  return isOpenRigSender(sourceSession.split("@").slice(0, 2).join("@"));
}

/**
 * #3018 — the identity a FORWARDING daemon relays to the host that keeps the record. The forwarded body
 * carries only a `sourceSession`, so the receiving daemon fell back to `claimed:v1`; the CLI's
 * `rig queue update --host` calls that host directly and already carries the sender header.
 * The actor is re-stamped with THIS daemon's host suffix (the same value the forwarded body's
 * sourceSession carries), and the relay/provenance markers keep the receiving hop from presenting a
 * relayed actor as transport-verified (resolveRecordedProvenance records relay:v1). `Via` marks the
 * request as another hop, so a loopback receiver doesn't read it as a direct local client. A request
 * with no transport identity stays header-less: a body claim is never laundered into a relayed one.
 */
export function relayedSenderHeaders(c: { req: { header: (name: string) => string | undefined } }): Record<string, string> | undefined {
  const sender = transportSenderSession(c as Context);
  const selfId = getSelfHostId();
  if (!sender || !selfId) return undefined;
  if (c.req.header(ORIGIN_UNKNOWN_HEADER) === "true") {
    return {
      [SENDER_IDENTITY_HEADER]: sender,
      [ORIGIN_UNKNOWN_HEADER]: "true",
      [RELAY_HEADER]: selfId,
      via: selfId,
      [IDENTITY_PROVENANCE_HEADER]: "origin-unknown:v1",
    };
  }
  const relayedHere = !!c.req.header(RELAY_HEADER)?.trim();
  return {
    [SENDER_IDENTITY_HEADER]: stampSelfHostSuffix(sender),
    [RELAY_HEADER]: selfId,
    via: selfId,
    [IDENTITY_PROVENANCE_HEADER]: relayedHere ? "claimed:v1" : "transport:v1",
  };
}

/** Human requests: canonical human destination or human blocker, excluding
 * explicit updates. Tier labels alone never create a human obligation. The same
 * predicate runs in SQL before LIMIT in QueueRepository.listAttention. */
export function isAttentionItem(q: { tier: string | null; destinationSession: string; state?: string; blockedOn?: string | null; humanIntent?: string | null }): boolean {
  if (q.humanIntent === "update") return false;
  if (isHumanSeatSessionRef(q.destinationSession)) return true;
  return q.state === "blocked" && isHumanSeatSessionRef(q.blockedOn ?? "");
}


/** A row a handoff of this one made: the rows naming it as `handedOffFrom`, and a local row its closure target names. */
export interface HandoffSuccessor { qitemId: string; destinationSession: string; state: QueueState; via: "handedOffFrom" | "closureTarget" }

/** #2794: a handed-off row records its new owner as the closure target, not the row the handoff made. This names that row
 *  from what's already stored: the successor's own `handedOffFrom`, or a local row id in the closure target. A cross-host
 *  successor is named as recorded (`<id>@<host>`), never looked up remotely. A lookup that fails says so; it never fails
 *  the read. Past HANDOFF_SUCCESSOR_LIMIT rows naming it, the newest are named and `successorsTruncated` says so. */
export const HANDOFF_SUCCESSOR_LIMIT = 20;
type HandoffSuccessorFace = { successors: HandoffSuccessor[]; successorsTruncated?: true; successorNote?: string };
export function handoffSuccessors(repo: QueueRepository, item: Pick<QueueItem, "qitemId" | "closureTarget" | "closureReason">): HandoffSuccessorFace {
  return handoffSuccessorsMany(repo, [item]).get(item.qitemId)!;
}

/** #3645: handoffSuccessors for a page of rows, with the same face per row, from two statements for the whole page
 *  (QueueRepository.handoffSuccessorReads) instead of a listing and a getById per row. A lookup that fails says so on
 *  every row of the page; it never fails the read. */
export function handoffSuccessorsMany(repo: QueueRepository, items: ReadonlyArray<Pick<QueueItem, "qitemId" | "closureTarget" | "closureReason">>): Map<string, HandoffSuccessorFace> {
  const faces = new Map<string, HandoffSuccessorFace>();
  if (items.length === 0) return faces;
  let reads: ReturnType<QueueRepository["handoffSuccessorReads"]>;
  try {
    // Newest first, one past the bound so a cut list is known.
    reads = repo.handoffSuccessorReads(items.map((item) => item.qitemId),
      items.flatMap((item) => item.closureTarget?.startsWith("qitem-") ? [item.closureTarget] : []), HANDOFF_SUCCESSOR_LIMIT + 1);
  } catch {
    for (const item of items) faces.set(item.qitemId, { successors: [], successorNote: "Its successor couldn't be looked up; the closure target is as recorded." });
    return faces;
  }
  for (const item of items) {
    const found = reads.bySource.get(item.qitemId) ?? [];
    const truncated = found.length > HANDOFF_SUCCESSOR_LIMIT;
    const successors: HandoffSuccessor[] = found.slice(0, HANDOFF_SUCCESSOR_LIMIT)
      .sort((a, b) => a.tsCreated.localeCompare(b.tsCreated) || a.qitemId.localeCompare(b.qitemId))
      .map((row) => ({ qitemId: row.qitemId, destinationSession: row.destinationSession, state: row.state, via: "handedOffFrom" }));
    const target = item.closureTarget;
    if (target?.startsWith("qitem-") && !successors.some((s) => s.qitemId === target)) {
      const named = reads.byId.get(target);
      if (named) successors.push({ qitemId: named.qitemId, destinationSession: named.destinationSession, state: named.state, via: "closureTarget" });
    }
    if (successors.length > 0) { faces.set(item.qitemId, { successors, ...(truncated ? { successorsTruncated: true as const } : {}) }); continue; }
    faces.set(item.qitemId, {
      successors,
      successorNote: target && /^qitem-[^@\s]+@[^@\s]+$/.test(target)
        ? `${item.closureReason === "superseded" ? "Its recorded successor on another host is" : "It was handed to another host; its successor there is"} ${target}. This daemon has no copy.`
        : item.closureReason === "superseded" ? "No successor row was found on this daemon for this supersession."
          : "No row on this daemon was made by this handoff.",
    });
  }
  return faces;
}

/** The read limit for GET /list: one row past the page, so a full page can tell a cut from an exact fit. A negative limit
 *  doesn't bound the read in SQLite, so it's passed as is. */
function listReadLimit(limit: number): number {
  return limit >= 0 ? limit + 1 : limit;
}

/** Cut GET /list's read back to the page and mark it. A full page alone never says more rows exist: only the extra row
 *  read past the limit does. */
function cutListPage<T>(c: Context, limit: number, rows: T[]): T[] {
  if (limit < 0) return rows;
  const truncated = rows.length > limit;
  c.header(LIST_LIMIT_HEADER, String(limit));
  c.header(LIST_TRUNCATED_HEADER, truncated ? "1" : "0");
  return truncated ? rows.slice(0, limit) : rows;
}

/** #4345: the advisories that say what earlier handoffs of a source delivered while it kept a canceled, failed or denied state, which a
 *  handoff to another destination reports with its own result. With `now` (the host this answer came from and its receiver marker), a
 *  delivery under that host name with another receiver marker also says that it may have gone to another receiver or address, so two
 *  receivers may hold a successor (#4419). A marker can change with the same receiver too (an id learned later), hence "may". */
function earlierHandoffAdvisories(qitemId: string, records: readonly KeptHandoffRecord[], state: string,
  now?: { hostId: string; receiver: string }, closedAs?: string): Array<Record<string, unknown>> {
  return [...new Map(records.map((r) => [r.transitionId, r])).values()].map((r) => {
    const elsewhere = now !== undefined && r.hostId === now.hostId && r.receiver !== "" && now.receiver !== "" && r.receiver !== now.receiver;
    return {
      code: "earlier_handoff_not_completed", toSession: r.toSession, hostId: r.hostId, successor: r.successorId,
      message: `An earlier handoff of ${qitemId} to ${keptDestinationLabel(r.toSession)} on ${r.hostId} delivered the successor ${r.successorId} there. ${closedAs !== undefined
        // A row closed since: some of its records were written after that close, so none is given a state its own transition doesn't show.
        ? `${qitemId} is closed as ${closedAs} now, and that delivery is recorded in its history.`
        : `${qitemId} read ${state} when this was checked and was not closed as handed off.`} Check on ${r.hostId} whether that successor is still wanted.`
        + (elsewhere ? ` That delivery's receiver marker differs from the one ${r.hostId} has now, so it may have gone to another receiver or address, and two receivers may each hold a successor of ${qitemId}: check where ${r.hostId} pointed then as well.` : ""),
    };
  });
}

/** #4541: a park whose blocker is blank (as sent, or restored from the park before a claim). It names nothing that can
 *  finish or be resolved, so only a timed wake brings the row back: the reply says what the row's own waiting view
 *  reports about one, and says so when it can't tell. Context, not a refusal: the park and its timer stand. */
export function blankBlockerAdvisory(item: QueueItem) {
  if (item.state !== "blocked" || typeof item.blockedOn !== "string" || item.blockedOn.trim().length > 0) return null;
  const backstop = item.waiting?.nextBackstop;
  const wake = !backstop
    ? "Whether a timed wake will bring it back could not be established."
    : backstop.mechanism === NO_TIMED_BACKSTOP
      ? `No timed wake is set, so nothing brings ${item.qitemId} back to ${item.destinationSession} on its own.`
      : backstop.mechanism.startsWith("watchdog:")
        ? `Its timed wake (${backstop.mechanism}) is due ${backstop.dueAt ?? "at a time that could not be established"} and wakes ${backstop.owner}.`
        : `Whether a timed wake will bring it back could not be established (next backstop: ${backstop.mechanism}).`;
  return {
    code: "blank_blocker",
    qitemId: item.qitemId,
    blockedOn: item.blockedOn,
    message: `${item.qitemId} is parked on a blank blocker, which names nothing that can clear it. ${wake} To name what it waits on, park it again with --on <blocker>.`,
  };
}
/** #4868: a park on an untyped name that is not a person and names no queue item on this daemon. The name is kept as a
 *  legacy gate name, as before, so nothing here resumes the row when that wait ends; a task on another machine has a
 *  typed gate for it. Context, not a refusal: the park and any timer stand. A missing "qitem-…" id is refused before
 *  this (blocker_not_found), and a typed gate, a blank blocker or a person keeps its own handling. The update has
 *  already committed when this reads the blocker, so a failed read leaves the advice out rather than failing the park. */
export function blockerNoLocalItemAdvisory(repo: QueueRepository, item: QueueItem) {
  const blockedOn = item.blockedOn;
  // A blank blocker's advice is blankBlockerAdvisory's, which also says what will wake the row.
  if (item.state !== "blocked" || typeof blockedOn !== "string" || blockedOn.trim().length === 0) return null;
  try {
    // The shared classification of a park's blocker gives this advice for a legacy gate name.
    const park = decideBlocker(blockedOn, item.qitemId, (id) => { const row = repo.getById(id); return row ? workItemOf(row) : null; },
      (id) => repo.isPersonAddress(id));
    if (park.kind !== "admit" || park.advisory?.code !== "blocker_no_local_item") return null;
    return { code: park.advisory.code, qitemId: item.qitemId, blockedOn, message: park.advisory.message };
  } catch { return null; }
}

export function queueRoutes(opts: {
  /** This daemon's operator bearer (OPENRIG_AUTH_BEARER_TOKEN), which a paired machine holds: its pull lists and acks. */
  operatorToken?: string | null;
} = {}): Hono {
  const app = new Hono();
  // The optional write check's fail-open advisories (queue.write_check), added to these routes' answers. Nothing is added
  // when no check ran or every check allowed.
  for (const path of ["/create", "/pull/accept", "/:qitemId/claim", "/:qitemId/unclaim", "/:qitemId/update", "/:qitemId/handoff",
    "/:qitemId/handoff-and-complete"]) app.use(path, writeCheckAdvisoryMiddleware);

  function getRepo(c: { get: (key: string) => unknown }): QueueRepository {
    return c.get("queueRepo" as never) as QueueRepository;
  }
  /** Whether the optional write check is set on this daemon (read per request). Unset, no route reads anything for it. */
  function writeCheckConfigured(c: { get: (key: string) => unknown }): boolean {
    const store = c.get("settingsStore" as never) as Pick<SettingsStore, "resolveOne"> | undefined;
    try { return !!store && parseWriteCheckArgv(store.resolveOne(WRITE_CHECK_SETTING_KEY as never).value) !== null; } catch { return false; }
  }
  /** The actor a write check is shown: the resolved session, whether a transport header named it, and how. */
  function writeCheckActor(identity: { session: string; provenance: string }) {
    return { session: identity.session, signed: identity.provenance !== "claimed:v1", provenance: identity.provenance };
  }
  /** The transition ids on a row newer than `since`, oldest first. */
  function transitionsSince(repo: QueueRepository, qitemId: string, since: number): number[] {
    return repo.transitionLog.listForQitem(qitemId).map((t) => t.transitionId).filter((id) => id > since).sort((a, b) => a - b);
  }
  function changedWhileChecked(qitemId: string, what: string): QueueRepositoryError {
    return new QueueRepositoryError("qitem_state_changed", `qitem ${qitemId} changed while the write check ran (${what}); nothing was written`,
      { changedDuringWriteCheck: what });
  }
  /** What a checked write on an existing row showed its checker, taken before the check's wait. */
  interface RowWriteSnapshot {
    run: WriteCheckRun;
    qitemId: string;
    transitionId: number;
    state: QueueState;
    destinationSession: string;
    claimedAt: string | null;
    /** The op's own final values, recomputed from the row as it is now and compared (JSON). */
    values: string;
    valuesOf: (row: QueueItem) => unknown;
  }
  function takeRowSnapshot(repo: QueueRepository, row: QueueItem, run: WriteCheckRun, valuesOf: (row: QueueItem) => unknown): RowWriteSnapshot {
    return { run, qitemId: row.qitemId, transitionId: repo.newestTransitionId(row.qitemId), state: row.state,
      destinationSession: row.destinationSession, claimedAt: row.claimedAt ?? null, values: JSON.stringify(valuesOf(row)), valuesOf };
  }
  /** The synchronous comparison after a check's wait: the row's state and custody holder as shown, every newer transition this
   *  run's own verified note-only append, and the op's values unchanged. Throws qitem_state_changed; nothing awaited. */
  function assertRowSnapshot(repo: QueueRepository, snapshot: RowWriteSnapshot): void {
    const now = repo.getById(snapshot.qitemId, { waiting: false });
    if (!now) throw changedWhileChecked(snapshot.qitemId, "the row is gone");
    if (now.state !== snapshot.state) throw changedWhileChecked(snapshot.qitemId, `state ${snapshot.state} -> ${now.state}`);
    if (now.destinationSession !== snapshot.destinationSession || (now.claimedAt ?? null) !== snapshot.claimedAt) {
      throw changedWhileChecked(snapshot.qitemId, "its custody holder changed");
    }
    if (!newerTransitionsAllowed(transitionsSince(repo, snapshot.qitemId, snapshot.transitionId), snapshot.run)) {
      throw changedWhileChecked(snapshot.qitemId, "a newer transition was recorded");
    }
    if (JSON.stringify(snapshot.valuesOf(now)) !== snapshot.values) throw changedWhileChecked(snapshot.qitemId, "the values checked changed");
  }
  /** A verified nested write's committed transitions on its row (recorded only when that row is its run's outer row). */
  function recordNested(run: WriteCheckRun | null, repo: QueueRepository, qitemId: string, before: number, noteOnly: boolean): void {
    if (!run) return;
    recordNestedWrite(run, qitemId, transitionsSince(repo, qitemId, before).map((transitionId) => ({ transitionId, noteOnly })));
  }
  /** The write check for a write on an existing row (claim, unclaim, handoff): the snapshot it compares after the wait, or the
   *  run of a verified nested write. Off, a missing row (the write refuses it as before), or nested: no snapshot. */
  async function rowWriteCheck(c: Context, request: { op: "queue.claim" | "queue.unclaim" | "queue.handoff" | "queue.handoff_and_complete"; route: string;
    qitemId: string; identity: { session: string; provenance: string }; fields: (row: QueueItem) => Record<string, unknown> }):
    Promise<{ response?: Response; snapshot?: RowWriteSnapshot; nested?: WriteCheckRun; gate?: WriteCheckGate }> {
    if (!writeCheckConfigured(c)) return {};
    const repo = getRepo(c);
    const row = repo.getById(request.qitemId, { waiting: false });
    if (!row) return {};
    const transitionId = repo.newestTransitionId(row.qitemId);
    const fields = request.fields(row);
    const gate = await writeCheckGate(c, { op: request.op, route: request.route, actor: writeCheckActor(request.identity),
      target: { qitemId: row.qitemId, state: row.state, destinationSession: row.destinationSession }, fields, outerRow: row.qitemId });
    if (gate.kind === "refused") return { response: gate.response };
    if (gate.kind === "nested") return { nested: gate.run, gate };
    if (gate.kind !== "checked") return { gate };
    const snapshot = takeRowSnapshot(repo, row, gate.run, request.fields);
    return { snapshot: { ...snapshot, transitionId, values: JSON.stringify(fields) }, gate };
  }
  /** The write check for a handoff or handoff-and-complete: the source row's snapshot plus the successor's final values. The
   *  guard is the synchronous comparison (custody, then the snapshot) each effect runs first; `crossHost` carries it, and the
   *  marker for the successor's forward, into the cross-host path. */
  async function handoffWriteCheck(c: Context, op: "queue.handoff" | "queue.handoff_and_complete", route: string, qitemId: string,
    identity: { session: string; provenance: string },
    body: { toSession?: string; body?: string; summary?: string | null; evidenceRef?: string | null; priority?: QueuePriority; tags?: string[]; hostId?: string },
    resolution: string | undefined) {
    // Taken when the check runs, after the network row has named the host the successor goes to: what the checker sees.
    const given = { to: body.toSession ?? null, host: body.hostId ?? null, body: body.body, summary: body.summary ?? null,
      evidenceRef: body.evidenceRef ?? null, priority: body.priority, tags: body.tags ?? null };
    const check = await rowWriteCheck(c, { op, route, qitemId, identity,
      fields: (row) => ({ to: given.to, targetHost: given.host, body: given.body ?? row.body, summary: given.summary, evidenceRef: given.evidenceRef,
        priority: given.priority ?? row.priority, tags: handoffSuccessorTags(given.tags, row.tags), ...(op === "queue.handoff_and_complete" ? { resolution: resolution ?? null } : {}) }) });
    const snapshot = check.snapshot;
    const guard = snapshot ? (): Response | null => {
      const held = switchCustody(c, identity.session);
      if (held) return held;
      try { assertRowSnapshot(getRepo(c), snapshot); return null; } catch (err) { return errorResponse(c, err); }
    } : undefined;
    const forwardMarker = check.gate && check.gate.kind !== "refused" ? check.gate.forwardMarker : forwardedMarkerOf(c);
    return { response: check.response, nested: check.nested, guard,
      crossHost: guard || forwardMarker ? { ...(guard ? { guard } : {}), ...(forwardMarker ? { forwardMarker } : {}) } : undefined };
  }
  /** The inbound marker (token stripped) for a forward of this request, when no check ran to read it. */
  function forwardedMarkerOf(c: Context): string | undefined {
    return inboundForwardMarker(c);
  }
  /** Optional stream-application fence; ordinary queue calls have no new check. */
  function classificationRefusal(c: Context, actor: string, binding: unknown): Response | null {
    if (binding === undefined) return null;
    const b = binding as { leaseId?: unknown; expectedOccupant?: unknown } | null;
    if (!b || typeof b.leaseId !== "string" || !b.leaseId || typeof b.expectedOccupant !== "string" || !b.expectedOccupant)
      return c.json({ error: "invalid_classification_binding" }, 400);
    const db = c.get("db" as never) as Database.Database;
    if (classifierOccupant(db, actor)?.generation !== b.expectedOccupant)
      return c.json({ error: "occupant_changed" }, 409);
    try {
      (c.get("classifierLeaseManager" as never) as ClassifierLeaseManager).requireActiveHolder(actor, b.leaseId);
      return null;
    } catch (error) {
      return c.json({ error: (error as { code?: string }).code ?? "no_active_lease" }, 409);
    }
  }
  /** Slice 16: a runtime switch's own predecessor or not-yet-committed successor doesn't act as the seat. */
  function switchCustody(c: Context, actor: string): Response | null {
    const db = c.get("db" as never) as Database.Database | undefined;
    const refusal = db ? runtimeSwitchCustodyRefusal(db, actor, c.req.header(OCCUPANT_GENERATION_HEADER)) : null;
    return refusal ? c.json(refusal.body, refusal.status) : null;
  }
  function destinationAdvisory(c: { get: (key: string) => unknown }, sessionRef: string) {
    // This observation runs after the write commits. An unavailable lookup
    // must neither fail that write nor misreport membership as unmatched.
    try { return getRepo(c).destinationAdvisory(sessionRef); }
    catch { return null; }
  }
  /** A new pending row's receipt says when a listener is waiting for it, or when nothing can hear it now. Read after the
   *  write commits: a failed read leaves the receipt as it was. A wake that may land says so in its own receipt. */
  function reachabilityAdvisory(c: { get: (key: string) => unknown }, row: { state: string; destinationSession: string }) {
    if (row.state !== "pending") return null;
    try {
      const fact = destinationReachability(getRepo(c), row.destinationSession);
      return fact.listening === true || fact.wakeReceiver === "none" ? fact : null;
    } catch { return null; }
  }
  function createScopeAdvisory(c: { get: (key: string) => unknown }, tags: string[] | null, context?: CreateScopeAdvisoryContext) {
    try {
      const check = evaluateCreateScope(tags, () => {
        const flat = (tags ?? []).flatMap((tag) => tag.split(",").map((part) => part.trim())).filter(Boolean);
        const projectTags = flat.filter((tag) => tag.startsWith("project:"));
        if (projectTags.some((tag) => !tag.slice("project:".length).trim())) return null;
        const projectIds = [...new Set(projectTags.map((tag) => tag.slice("project:".length).trim()))];
        if (projectIds.length > 1) return null;
        if (projectIds.length === 1) {
          const projectId = projectIds[0]!;
          const { catalog } = projectCatalogPaths(c as never);
          const entries = readProjectCatalog(catalog);
          if (!entries) return null;
          const project = listProjects(c as never).projects.find((entry) => namesProject(entry, projectId));
          if (!project || project.error || !project.missionsRoot) return null;
          return project.missionsRoot;
        }
        const store = c.get("settingsStore" as never) as SettingsStore | undefined;
        const value = store?.resolveOne("workspace.slices_root").value;
        return typeof value === "string" && value.trim() ? value : null;
      });
      return check ? toCreateScopeAdvisory(check, context) : null;
    } catch {
      return null;
    }
  }
  /** An ask (anything but an update) to a shared channel is accepted, with a word to the agent: the channel's replies
   *  come back as correspondence, never as an answer, so nothing there will settle it. Context, not a refusal. */
  function sharedChannelAskAdvisory(sessionRef: string, humanIntent: unknown) {
    if (humanIntent === "update") return null;
    try {
      const channel = sharedChannelFor(sessionRef);
      if (!channel) return null;
      return {
        code: "shared_channel_correspondence",
        destinationSession: sessionRef,
        message: `${sessionRef} is a shared channel: its replies come back to you as correspondence from the channel, never as an answer, so nothing there will answer or close this. Read the replies and close it yourself; to answer someone or post a notice, send an update (--human-intent update, with --reply-to to stay in their thread).`,
      };
    } catch { return null; }
  }
  /** #2739: a park on an outside condition (external:, fold:, auth:) with no timed wake. That blocker isn't a row that
   *  can finish, so no timer or watchdog will wake the owner: the reply says so and names the two existing ways out.
   *  Read from the row's own waiting view, the one `rig queue show` reports. Context, not a refusal: the park stands. */
  function parkWithoutWakeAdvisory(item: QueueItem, check: Awaited<ReturnType<typeof remoteBlockerParkCheck>> = null) {
    if (item.state !== "blocked" || !isTypedGateBlocker(item.blockedOn) || item.waiting?.nextBackstop.mechanism !== NO_TIMED_BACKSTOP) return null;
    // Another host's item is checked by this daemon, so only a host that can't be reached leaves the owner without a wake.
    const remote = parseHostBlockerRef(item.blockedOn);
    const uncheckable = remote && remoteBlockerUncheckable(item, check);
    return {
      code: "park_without_wake",
      qitemId: item.qitemId,
      blockedOn: item.blockedOn,
      message: uncheckable
        ? `No wake is set for this park: OpenRig can't check ${remote.qitemId} on ${remote.hostId} from here until that host's entry can be read through, so nothing wakes ${item.destinationSession} while ${item.qitemId} waits on it. To add one, park it again with --wake-after <duration> (or --wake-watchdog <job-id>). ${endRemoteWait(item)}`
        : remote
        ? `No wake is set for this park: this daemon checks ${remote.hostId} for ${remote.qitemId} every ${resolveStuckSweepIntervalSeconds()}s and resumes ${item.qitemId} when that item closes, but there is no timed backstop: nothing wakes ${item.destinationSession} while ${remote.hostId} can't be reached. To add one, park it again with --wake-after <duration> (or --wake-watchdog <job-id>). ${endRemoteWait(item)}`
        : `No wake is set for this park: nothing wakes ${item.destinationSession} on a timer while ${item.qitemId} waits on ${item.blockedOn}. To add one, park it again with --wake-after <duration> (or --wake-watchdog <job-id>). When ${item.blockedOn} clears, rig queue resolve ${item.qitemId} --decision <evidence> unparks it.`,
    };
  }
  /** Whether the park check found that this daemon can't read the item's host at all: an ssh or pull-only entry, or an
   *  unreadable registry. Only about the blocker the row waits on. */
  function remoteBlockerUncheckable(item: QueueItem, check: Awaited<ReturnType<typeof remoteBlockerParkCheck>>): boolean {
    return !!check && "unknown" in check && check.unknown.blockedOn === item.blockedOn && check.unknown.failureClass === "host-unresolved";
  }
  /** How a wait on another host's item is ended by hand. */
  const endRemoteWait = (item: QueueItem): string => `To end the wait yourself, run rig queue resolve ${item.qitemId} --decision <evidence>.`;
  /** Whether a timer or watchdog the owner asked for is armed for this park, as the row's park wake reads it. */
  function backstopArmed(repo: QueueRepository, qitemId: string): boolean {
    try {
      const wake = repo.getParkWakeStatus(qitemId);
      return (wake?.kind === "timer" || wake?.kind === "watchdog") && wake.live && wake.phase === "armed";
    } catch { return false; }
  }
  /** The registry, bindings and fetch this request reaches other hosts with (a reverse home's included). */
  function remoteHostReadsOf(c: { get: (key: string) => unknown }): RemoteHostReads {
    return {
      loadRegistry: (c.get("hostRegistryLoader" as never) as (() => ReturnType<typeof loadHostRegistry>) | undefined) ?? loadHostRegistry,
      loadBindings: (c.get("hostBindingsLoader" as never) as (() => ReturnType<typeof loadLearnedHostBindings>) | undefined) ?? loadLearnedHostBindings,
      fetchImpl: c.get("remoteFetchImpl" as never) as typeof fetch | undefined,
    };
  }
  type RemoteBlockerUnknown = { blockedOn: string; blockerHost: string; failureClass: string; detail: string };
  /** A park on another host's item (`host:<host>/<id>`) reads that item from its host before the park is written, as a
   *  local blocker is looked up: an unknown host, no host registry at all, this daemon itself, an item that host doesn't
   *  have, or one that has closed is refused. An unreadable registry, an ssh or pull-only entry, or a host that gives no
   *  answer about the item doesn't stop the park: its state is unknown, and this daemon reads it again on its stuck-sweep
   *  tick. Null for any other blocker. */
  async function remoteBlockerParkCheck(c: { get: (key: string) => unknown; json: (body: unknown, status?: number) => Response },
    blockedOn: unknown): Promise<{ refusal: Response } | { unknown: RemoteBlockerUnknown } | null> {
    const ref = parseHostBlockerRef(blockedOn);
    if (!ref) return null;
    const repo = getRepo(c);
    const read = await readRemoteBlocker(remoteHostReadsOf(c), ref, { timeoutMs: REMOTE_BLOCKER_PARK_READ_TIMEOUT_MS });
    const refuse = (code: string, message: string, meta: Record<string, unknown> = {}) =>
      ({ refusal: errorResponse(c, new QueueRepositoryError(code, message, { rejectedBlocker: blockedOn, blockerHost: ref.hostId, ...meta })) });
    if (read.kind === "refused") return refuse(read.code, read.message);
    if (read.kind === "missing") {
      return refuse("blocker_not_found", `blocked_on names an item host '${ref.hostId}' doesn't have: ${read.detail}. A park must name a live blocker by its full id.`);
    }
    if (read.kind === "found" && !isBlockerLive(read.item.state)) {
      const onward = read.item.state === "handed-off" ? (read.item.successors ?? []).filter((s) => s.destinationSession === read.item.handedOffTo) : [];
      const hint = onward.length === 1 && isBlockerLive(onward[0]!.state)
        ? ` It was handed off; to wait on its successor there, park on host:${ref.hostId}/${onward[0]!.qitemId}.` : "";
      return refuse("blocker_not_live", `blocked_on names a resolved item on host '${ref.hostId}': ${String(blockedOn)} is '${read.item.state}'. A park must name a LIVE blocker — parking on a completed/closed row is a dead-blocker park that never self-clears.${hint}`,
        { blockerState: read.item.state });
    }
    const now = Date.now();
    const key = String(blockedOn);
    repo.remoteBlockerObservations.set(key, remoteBlockerObservation(repo.remoteBlockerObservations.get(key), read, now,
      new Date(now + resolveStuckSweepIntervalSeconds() * 1000).toISOString()));
    return read.kind === "unknown" ? { unknown: { blockedOn: key, blockerHost: ref.hostId, failureClass: read.failureClass, detail: read.detail } } : null;
  }
  /** The park on another host's item stands, but that item's state couldn't be read: the reply says so, when it is checked
   *  again, and whether a timed wake is armed meanwhile. Only about the blocker the row waits on (a same-id create retry
   *  returns the stored row, whatever blocker the retry named). */
  function remoteBlockerUnknownAdvisory(repo: QueueRepository, item: QueueItem, check: Awaited<ReturnType<typeof remoteBlockerParkCheck>>) {
    if (!check || !("unknown" in check) || item.state !== "blocked" || item.blockedOn !== check.unknown.blockedOn) return null;
    const { blockerHost, failureClass, detail } = check.unknown;
    return {
      code: "remote_blocker_state_unknown",
      qitemId: item.qitemId,
      blockedOn: item.blockedOn,
      blockerHost,
      failureClass,
      detail,
      message: remoteBlockerUncheckable(item, check)
        ? `${item.blockedOn} is parked on, but OpenRig can't check that item from here until host '${blockerHost}' can be read through (${failureClass}: ${detail}). This daemon looks at that entry again every ${resolveStuckSweepIntervalSeconds()}s; until then only a wake you set brings ${item.qitemId} back (backstop: ${backstopArmed(repo, item.qitemId) ? "armed" : "none"}). ${endRemoteWait(item)}`
        : `${item.blockedOn} is parked on, but its state is unknown: host '${blockerHost}' gave no answer about it (${failureClass}: ${detail}). This daemon checks ${blockerHost} again every ${resolveStuckSweepIntervalSeconds()}s and resumes ${item.qitemId} when that item closes; backstop: ${backstopArmed(repo, item.qitemId) ? "armed" : "none"}.`,
    };
  }
  /** A closed row's note stays in history without notifying anyone; name the recorded close and successor without
   *  resolving them or claiming current custody. On an open row, another seat's note doesn't wake its owner. When the
   *  owner needs it now, a message or a row of its own reaches them, so the reply says so to whoever wrote the note. It
   *  speaks only about the row's owner: a wait another seat has parked on this row still wakes that seat. Context, not a
   *  refusal: the note stands. Unreadable closing history is explicit unknown; an unreadable open-owner check omits its
   *  advice rather than reporting the already-written note as failed. */
  function noteWithoutWakeAdvisory(repo: QueueRepository, item: QueueItem, actorSession: string) {
    if (!isBlockerLive(item.state)) {
      let closing: ReturnType<QueueRepository["closingTransition"]>;
      try { closing = repo.closingTransition(item.qitemId, item.state); } catch { closing = null; }
      const successor = ["handed_off_to", "escalation", "superseded"].includes(item.closureReason ?? "")
        ? item.closureTarget ?? item.handedOffTo : item.state === "handed-off" ? item.handedOffTo : null;
      return {
        code: "note_without_wake",
        qitemId: item.qitemId,
        closedState: item.state,
        closedBy: closing?.actorSession ?? null,
        closedAt: closing?.ts ?? null,
        ...(successor ? { successor } : {}),
        message: `${item.qitemId} is closed (${item.state}). ${closing ? `Closed by ${closing.actorSession} at ${closing.ts}.` : "Closing actor and time are unknown."} `
          + `The note was recorded in its history only; this update notified no one. `
          + (successor ? `Recorded successor: ${successor} (not checked for reachability or current ownership). ` : "")
          + 'To reach the closer or successor, check their current address and host, then use rig send <session> "<message>", or rig queue create --destination <session> --summary "<what they need>" --body-file <file>.',
      };
    }
    let owner: string | null;
    try { owner = repo.noteLeavesOwnerUnwoken(item.qitemId, actorSession); } catch { return null; }
    if (!owner) return null;
    return {
      code: "note_without_wake",
      qitemId: item.qitemId,
      owner,
      message: `Recorded on ${item.qitemId}'s history. This note does not wake ${owner}. If they need it now, send them a message or create a queue item addressed to them: rig send ${owner} "<message>", or rig queue create --destination ${owner} --summary "<what they need>" --body-file <file>.`,
    };
  }
  /** A person's own conversation closed a question addressed to it with their words: the point where the rigs skill
   *  makes the openrig plugin offer, if it hasn't been made. Agents reliably read this output, and setup's printed
   *  reminder may never have been shown. */
  function conversationAnswerAdvisory(repo: QueueRepository, item: QueueItem, actorSession: string, resolution: unknown) {
    if (item.state !== "done" || typeof resolution !== "string" || !resolution.trim() || item.destinationSession !== actorSession
      || item.sourceSession === actorSession || !(repo.isIssuedConversation(actorSession) || repo.isSelfRoutedConversation(actorSession))) return null;
    return {
      code: "conversation_answer_recorded",
      qitemId: item.qitemId,
      message: "The rigs skill you're following for this person (in your skills list, or the file you read it from) makes its optional openrig plugin offer here (its step 2). If this app "
        + "doesn't already have the plugin, they haven't said no to it or said not to ask about it, and you haven't offered it in this conversation, ask them once no other question to them "
        + "is still open (relay any that is, and wait for the reply, first), in a message of its own, before relaying anything new; "
        + "in Codex, where asking ends your turn, relay anything new first in the same reply and ask last, as its own question "
        + "(a bare yes to that reply isn't a yes to the plugin: ask once more, alone, unless they said 'don't ask about the plugin', 'don't ask again' or 'ask once'). After a yes, until it's installed or they say "
        + "not now, end each message to them with its install command.",
    };
  }
  /** What OpenRig changed in a Codex config that no person's conversation has heard yet (CodexConfigChanges): the
   *  conversation's next handover or close carries it, once. OpenRig writes it while starting a Codex seat, and that start
   *  prints nothing the person's agent reads, as the kernel's own doesn't at `rig daemon start`. When a changed config records
   *  no choice about the person's optional conversation plugin, the same message ends with that question for a Codex agent. */
  function codexConfigAdvisory(c: { get: (key: string) => unknown }, isConversation: () => boolean) {
    const changes = c.get("codexConfigChanges") as CodexConfigChanges | undefined;
    if (!changes?.hasPending() || !isConversation()) return null;
    const unanswered = changes.conversationPluginUnanswered();
    const message = changes.take();
    if (!message) return null;
    return { code: "codex_config_changed", message: unanswered.length > 0 ? `${message} ${conversationPluginOffer(unanswered)}` : message };
  }
  /** A summary or evidence ref the update asked for but the stored row doesn't carry (a blank one, which isn't stored
   *  because it would erase what the row has, or one the repository couldn't write): read from the stored row, so the
   *  caller is told whatever the reason. */
  function unstoredAdvisories(body: { summary?: unknown; evidenceRef?: unknown }, item: QueueItem) {
    return ([["summary", "summary", "summary_not_stored"], ["evidenceRef", "evidence ref", "evidence_ref_not_stored"]] as const)
      .flatMap(([field, name, code]) => {
        const requested = body[field];
        const stored = item[field];
        if (typeof requested !== "string" || stored === requested) return [];
        const why = requested.trim().length === 0 ? `The ${name} was blank, so it wasn't stored` : `The ${name} wasn't stored`;
        return [{
          code,
          qitemId: item.qitemId,
          field,
          message: `${why}: ${item.qitemId} keeps ${stored ? `its ${name} "${stored}"` : `no ${name}`}. The rest of the update was applied.`,
        }];
      });
  }
  function getInbox(c: { get: (key: string) => unknown }): InboxHandler {
    return c.get("inboxHandler" as never) as InboxHandler;
  }
  function getOutbox(c: { get: (key: string) => unknown }): OutboxHandler {
    return c.get("outboxHandler" as never) as OutboxHandler;
  }
  function getEventBus(c: { get: (key: string) => unknown }): EventBus {
    return c.get("eventBus" as never) as EventBus;
  }

  /** PL-007: validate `target_repo` against the source rig's typed
   *  workspace block. Returns 3-part structured error when the repo name
   *  does not match the source rig's RigSpec.workspace.repos[]. Sessions
   *  not associated with a workspace-bearing rig pass-through (target_repo
   *  is honored as a free-form tag for back-compat). */
  function validateTargetRepo(
    c: { get: (key: string) => unknown },
    sourceSession: string,
    targetRepo: string,
  ): { ok: true } | { ok: false; error: string; message: string; meta?: Record<string, unknown> } {
    const rigRepo = c.get("rigRepo" as never) as import("../domain/rig-repository.js").RigRepository | undefined;
    if (!rigRepo) return { ok: true };
    // OPR.0.4.6.MH1 FR-8: the shared parse contract (this regex WAS the
    // contract's canonical shape — behavior-identical for every input).
    const parsedSource = parseSessionName(sourceSession);
    if (parsedSource.kind !== "canonical") return { ok: true };
    const rigName = parsedSource.rig;
    let rigs = rigRepo.findRigsByName(rigName);
    if (rigs.length > 1) {
      // An archived rig of the same name counts only when no active one has it
      const activeRigs = rigRepo.findUnarchivedRigsByName(rigName);
      if (activeRigs.length > 0) rigs = activeRigs;
    }
    if (rigs.length === 0) return { ok: true };
    const rigId = rigs[0]!.id;
    const ws = rigRepo.getRigWorkspace(rigId);
    if (!ws) return { ok: true };
    const known = ws.repos.map((r) => r.name);
    if (!known.includes(targetRepo)) {
      return {
        ok: false,
        error: "unknown_target_repo",
        message: `target_repo "${targetRepo}" does not match any repo in rig ${rigName}'s workspace; check rig whoami --full --json | jq .workspace.repos to see declared repos`,
        meta: { rigName, knownRepos: known },
      };
    }
    return { ok: true };
  }

  /** What the receiving /create checks before it writes, once the sender is
   *  resolved. Shared with a self-forward retry's in-process create, so that
   *  retry refuses what the forward's receiver refused. */
  function createInputRefusal(
    c: { get: (key: string) => unknown; json: (body: unknown, status?: number) => Response },
    sourceSession: string,
    body: { destinationSession?: string; body?: string; targetRepo?: string | null; blockedOn?: unknown; wakeAfterSeconds?: unknown },
  ): Response | null {
    if (!body.destinationSession) return c.json({ error: "destinationSession is required" }, 400);
    if (!body.body) return c.json({ error: "body is required" }, 400);
    if (body.blockedOn !== undefined && body.blockedOn !== null && typeof body.blockedOn !== "string") {
      return c.json({ error: "invalid_blocked_on", field: "blockedOn", message: "blockedOn must be a string when supplied." }, 400);
    }
    if (typeof body.blockedOn === "string" && body.blockedOn.trim().length === 0) {
      return c.json({ error: "invalid_blocked_on", field: "blockedOn", message: "blockedOn must not be blank." }, 400);
    }
    if (body.wakeAfterSeconds !== undefined && body.wakeAfterSeconds !== null
      && (typeof body.wakeAfterSeconds !== "number" || !Number.isInteger(body.wakeAfterSeconds) || body.wakeAfterSeconds <= 0)) {
      return c.json({
        error: "wake_after_invalid",
        field: "wakeAfterSeconds",
        message: "wakeAfterSeconds must be a positive integer.",
      }, 400);
    }
    if (body.targetRepo) {
      const validation = validateTargetRepo(c, sourceSession, body.targetRepo);
      if (!validation.ok) return c.json({ error: validation.error, message: validation.message, ...(validation.meta ?? {}) }, 400);
    }
    return null;
  }

  function errorResponse(c: { json: (body: unknown, status?: number) => Response }, err: unknown): Response {
    if (err instanceof QueueRepositoryError) {
      const status = err.code === "qitem_not_found" ? 404
        : err.code === "missing_closure_reason" ? 400
        : err.code === "invalid_closure_reason" ? 400
        : err.code === "missing_closure_target" ? 400
        : err.code === "invalid_state" ? 400
        : err.code === "state_or_note_required" ? 400
        : err.code === "note_append_fields_not_admitted" ? 400
        : err.code === "terminal_reopen_requires_ack" ? 409
        : err.code === "terminal_reopen_target_invalid" ? 400
        : err.code === "reopen_note_required" ? 400
        : err.code === "reopen_not_applicable" ? 400
        : err.code === "claim_destination_mismatch" ? 403
        : err.code === "qitem_not_claimable" ? 409
        : err.code === "qitem_fenced" ? 409
        : err.code === "qitem_not_in_progress" ? 409
        // #1933: only a held row has a park timer to clear. A failed timer stop (timer_retirement_failed) stays 500.
        : err.code === "qitem_not_blocked" ? 409
        : err.code === "qitem_already_terminal" ? 409
        : err.code === "relayed_answer_refused" ? 409
        // A relay's expect no longer matches the ask (reworded after the caller read it); nothing was written.
        : err.code === "subject_changed" ? 409
        // An update's expected state (--expect-state) no longer matches the row; nothing was written.
        : err.code === "qitem_state_changed" ? 409
        // A filing correction: a tag that isn't a filing tag, or one named both ways, is the caller's to fix; a removed tag
        // the row no longer has means its filing changed since the caller read it (the body carries its tags now).
        : err.code === "tag_not_removable" || err.code === "tag_add_and_remove" ? 400
        : err.code === "tags_changed" ? 409
        // OPR.0.4.6.MH3 Q-a: same minted id, different destination/source =
        // caller id-reuse (a bug, not an idempotent retry) — surface as a
        // conflict, never overwrite.
        : err.code === "qitem_id_reuse" ? 409
        // Queue erasure deleted this id's row; it isn't created again.
        : err.code === "qitem_erased" ? 409
        // #3269: a malformed stage or listing cursor is the caller's; a local id collision is retried by the next pull.
        : err.code === "invalid_pull_stage" || err.code === "pull_cursor_unknown" ? 400
        : err.code === "pull_local_id_collision" || err.code === "pull_receipt_conflict" || err.code === "qitem_id_held" ? 409
        // OPR.0.4.6.MH3 FR-4 (C2): a cross-host source-close re-drive naming a
        // DIFFERENT closure_target than the recorded one — someone else closed
        // the source meanwhile; surfaced, never overwritten.
        : err.code === "cross_host_close_conflict" ? 409
        : err.code === "unknown_destination_rig" ? 400
        : ["return_route_seat_unavailable", "return_route_identity_unknown", "destination_seat_unavailable", "destination_identity_unknown"].includes(err.code) ? 409
        : err.code === "human_registry_unavailable" ? 400
        : err.code === "human_route_fields_required" ? 400
        : err.code === "invalid_human_notification" ? 400
        // #96: --reply-to refusals are named client errors.
        : err.code === "reply_to_requires_update" ? 400
        : err.code === "reply_to_not_found" ? 400
        : err.code === "invalid_human_questions" ? 400
        : err.code === "late_answer_refused" ? 400
        : err.code === "answer_conversation_refused" ? 400
        // OPR.0.4.6.WF3 FR-6: the frontier close-path guard — operator
        // misuse of a queue verb on a live workflow packet; structured
        // 400 with the what/why/fix message, never a 500.
        : err.code === "workflow_frontier_packet" ? 400
        // Park/close input the caller can fix (wake options on a non-park transition, closure
        // fields or blocked_on on a transition that cannot store them) are client errors, not
        // daemon faults. wake_intent_store_unavailable, outbox_db_mismatch and
        // terminal_close_without_wake_intent describe the daemon's own state and stay 500.
        // blocker_not_found / blocker_not_live / blocker_malformed stay 500 on purpose: the CLI
        // tests pin their exit code 2 (queue-update-metadata-reject-cli.test.ts).
        : err.code === "closure_fields_not_admitted" ? 400
        : err.code === "blocked_on_not_admitted" ? 400
        : err.code === "wake_not_admitted" ? 400
        : err.code === "wake_ambiguous" ? 400
        : err.code === "wake_after_invalid" ? 400
        : err.code === "wake_max_invalid" ? 400
        : err.code === "wake_message_not_admitted" ? 400
        : err.code === "wake_message_invalid" ? 400
        : err.code === "wake_watchdog_not_live" ? 400
        : err.code === "wake_watchdog_target_mismatch" ? 400
        : err.code === "wake_self_blocker" ? 400
        : 500;
      return c.json({ error: err.code, message: err.message, ...(err.meta ?? {}) }, status as 200);
    }
    if (err instanceof InboxHandlerError) {
      const status = err.code === "inbox_not_found" ? 404
        : err.code === "auth_failed" ? 401
        : err.code === "absorb_destination_mismatch" ? 403
        : err.code === "deny_destination_mismatch" ? 403
        : err.code === "inbox_already_denied" ? 409
        : err.code === "inbox_not_pending" ? 409
        : 500;
      return c.json({ error: err.code, message: err.message }, status as 200);
    }
    const message = err instanceof Error ? err.message : "internal error";
    return c.json({ error: "internal_error", message }, 500);
  }

  // OPR.0.4.6.MH3 (FR-2, C1; return shape generalized in C2): the ONE shared
  // forward-then-strip helper for the queue's cross-host coordination WRITES
  // (create + handoff both route through it — one mechanism, not two).
  // Generalizes the shipped mission-control write template
  // (routes/mission-control.ts:340-388): resolve the registry daemon-side,
  // reject ssh/unsupported-transport, forward the WHOLE body (already minted +
  // provenance-tagged + hostId-stripped by the caller) to the origin daemon
  // over the bearer, and map transport failures to the structured host-named
  // taxonomy. Bearers resolve server-side and never reach the caller (the
  // shipped posture).
  //
  // Returns a discriminated union rather than a Response so the HANDOFF
  // choreography (C2) can compose: on success it needs the origin's verbatim
  // payload to pair with the local source-close result; /create just unwraps.
  // Either way the origin's row is THE record — no local write in here, ever.
  /** #3269: the registry entry id of the host this token names when that host receives queue rows by pull; null for an
   *  ordinary entry, an unknown token or an unreadable registry (the push path then reports it as before). */
  function pullReceiverFor(c: { get: (key: string) => unknown }, token: string): string | null {
    const registryLoader =
      (c.get("hostRegistryLoader" as never) as (() => ReturnType<typeof loadHostRegistry>) | undefined) ??
      loadHostRegistry;
    const reg = registryLoader();
    if (!reg.ok) return null;
    const bindingsLoader =
      (c.get("hostBindingsLoader" as never) as (() => ReturnType<typeof loadLearnedHostBindings>) | undefined) ??
      loadLearnedHostBindings;
    return pullReceiverId(reg.registry, token, bindingsLoader());
  }

  /** #3269: the registry entry a host token names for a retried create whose id is already staged here, whatever that
   *  entry's delivery mode is now: an address-less receiver, or a transport entry by id, hostId or learned binding. */
  function stagedRetryReceiver(c: { get: (key: string) => unknown }, token: string): string | null {
    const registryLoader =
      (c.get("hostRegistryLoader" as never) as (() => ReturnType<typeof loadHostRegistry>) | undefined) ??
      loadHostRegistry;
    const reg = registryLoader();
    if (!reg.ok) return null;
    // resolveHost's order across every entry, address-less receivers included: an exact id before any entry's hostId.
    const all = allRegistryEntries(reg.registry);
    const match = all.find((e) => e.id === token) ?? all.find((e) => e.hostId === token);
    if (match) return match.id;
    const bindingsLoader =
      (c.get("hostBindingsLoader" as never) as (() => ReturnType<typeof loadLearnedHostBindings>) | undefined) ??
      loadLearnedHostBindings;
    const resolved = resolveHost(reg.registry, token, eligibleQueueBindings(reg.registry, bindingsLoader()));
    return resolved.ok ? resolved.host.id : null;
  }

  /** #3269: an item whose sender can't be told apart from the sender of rows already here with its id arrives as its own
   *  row; the report names those rows, so a person can check whether it is the same work. */
  function possibleDuplicateMessage(qitemId: string, rows: readonly string[], localId?: string): string {
    return `Another item with id ${qitemId} is already here (${rows.join(", ")}), and it can't be shown whether it came from the same sender. This one was delivered as its own row${localId && localId !== qitemId ? `, ${localId}` : ""}; it may be the same work.`;
  }

  /** #4345: rows under an item's id that a registry entry's declared hostId links to this item's sender: information only. */
  function possibleMatchMessage(qitemId: string, rows: readonly string[], declaredHostId: string): string {
    return `Item ${qitemId} is also here as ${rows.join(", ")}, and a registry entry declares hostId '${declaredHostId}' for one of the two senders. If that host's id changed, they may be the same work; a declared hostId doesn't prove it. Both rows stay as they are.`;
  }

  /** #3269: an item that arrived under another local id than the one its sender gave it. */
  function reassignedMessage(senderId: string, localId: string, created: boolean): string {
    return `This host already held ${senderId} for other work, so ${created ? "this item arrived" : "this sender's item is here"} as ${localId}. Use ${localId} for it on this host; a retry from the same sender with ${senderId} still finds it.`;
  }

  /** A seat's create met an older receipt under this host's id, which records no kind: the receipt can be a seat's or a
   *  relay's, so the answer can't be shown to be this create's own work. */
  function receiptMatchUncheckedMessage(senderId: string, localId: string): string {
    return `Item ${senderId} matched an older receipt here for ${localId}. That receipt records no kind, so the match couldn't be checked: ${localId} may not be this create's own work.`;
  }

  function receiptMatchUncheckedAdvisory(senderId: string, localId: string): { code: string; message: string } {
    return { code: "receipt_match_unchecked", message: receiptMatchUncheckedMessage(senderId, localId) };
  }

  function stagedPullView(item: StagedPullItem, withPayload = false): Record<string, unknown> {
    const { payload, ...view } = item;
    return { ...view, staged: true, delivery: "pull", ...(withPayload ? { payload } : {}) };
  }

  /** The registry and the learned bindings are read once for a cross-host handoff request: the host the request is compared with, the host it
   *  is sent to and the receiver a record is written for are the same entry, even if the registry file is replaced meanwhile. */
  type HandoffRequestContext = { get: (key: string) => unknown; json: (body: unknown, status?: number) => Response; req: { header: (name: string) => string | undefined } };
  const oneRegistryRead = new WeakMap<object, HandoffRequestContext>();
  function withOneRegistryRead(c: HandoffRequestContext): HandoffRequestContext {
    const had = oneRegistryRead.get(c);
    if (had) return had;
    const registryLoader = (c.get("hostRegistryLoader" as never) as (() => ReturnType<typeof loadHostRegistry>) | undefined) ?? loadHostRegistry;
    const bindingsLoader = (c.get("hostBindingsLoader" as never) as (() => ReturnType<typeof loadLearnedHostBindings>) | undefined) ?? loadLearnedHostBindings;
    let registry: ReturnType<typeof loadHostRegistry> | undefined;
    let bindings: ReturnType<typeof loadLearnedHostBindings> | undefined;
    const once: HandoffRequestContext = {
      get: (key) => key === "hostRegistryLoader" ? () => (registry ??= registryLoader())
        : key === "hostBindingsLoader" ? () => (bindings ??= bindingsLoader()) : c.get(key),
      json: (body, status) => c.json(body, status),
      req: c.req,
    };
    oneRegistryRead.set(c, once);
    return once;
  }

  /** One reading of the host registry and this daemon's learned bindings, for a handoff request that compares hosts: names a host token the
   *  way a handoff resolves it (its alias, a declared host id or a learned self id). `entryId` is the registry entry's own id; `receiver` is the
   *  receiver's identity as a delivery record keeps it: `self:<id>` for the id the receiver reported (the registry's declared id, which outranks a learned binding as in resolveHost, or a learned binding that still matches its
   *  entry), else `entry:<id>.<digest of its address>` for the entry that was resolved (an endpoint label, not an identity), else "". A token this host's own id names is this
   *  daemon (`self:`). Null when the token names nothing. */
  function hostResolver(c: { get: (key: string) => unknown }): (token: string) => { entryId: string; receiver: string } | null {
    let loaded: { registry: Extract<ReturnType<typeof loadHostRegistry>, { ok: true }>["registry"]; bindings: ReturnType<typeof eligibleQueueBindings> } | null | undefined;
    const load = () => {
      if (loaded !== undefined) return loaded;
      const registryLoader =
        (c.get("hostRegistryLoader" as never) as (() => ReturnType<typeof loadHostRegistry>) | undefined) ?? loadHostRegistry;
      const reg = registryLoader();
      if (!reg.ok) return (loaded = null);
      const bindingsLoader =
        (c.get("hostBindingsLoader" as never) as (() => ReturnType<typeof loadLearnedHostBindings>) | undefined) ?? loadLearnedHostBindings;
      return (loaded = { registry: reg.registry, bindings: eligibleQueueBindings(reg.registry, bindingsLoader()) });
    };
    const identity = (kind: "self" | "entry", id: string | undefined): string => (id !== undefined && /^[A-Za-z0-9._-]{1,200}$/.test(id) ? `${kind}:${id}` : "");
    // A receiver's own id the record's form can't hold (a declared id over 200 characters, which the registry allows, or a learned id over 200
    // characters or with another character) is kept as `selfhash:` and one digest of the whole id: a kind of its own, so it never equals a
    // `self:` id, whatever that id's text. Two records still compare equal exactly when their ids are, and the registry gets no new limit (#4419).
    // The digest is of the id's UTF-8 bytes for any id whose UTF-8 form says exactly which id it is. A string with an unpaired surrogate has
    // none (each one encodes as U+FFFD), and an id with a U+FFFD in it would hash like such a string, so both are hashed as their UTF-16 code
    // units behind a 0xFF byte, which no UTF-8 text begins with: ids that differ only there stay two receivers.
    const idBytes = (id: string): string | Buffer => (Buffer.from(id, "utf8").toString("utf8") === id && !id.includes("\uFFFD") ? id
      : Buffer.concat([Buffer.from([0xff]), Buffer.from(id, "utf16le")]));
    const selfIdentity = (id: string | undefined): string => (id === undefined || id === "" ? ""
      : identity("self", id) || `selfhash:${createHash("sha256").update(idBytes(id)).digest("hex")}`);
    return (token) => {
      // This daemon's own id names this daemon, before any registry entry: a handoff to it is delivered in-process, and an entry that
      // happens to carry the same name or declare another id is not who answers.
      const self = getSelfHostId();
      if (self && token === self) return { entryId: self, receiver: selfIdentity(self) };
      const l = load();
      const resolved = l ? resolveHost(l.registry, token, l.bindings) : null;
      if (!resolved?.ok) return null;
      const entry = resolved.host;
      // An entry with no receiver id is labelled by its name and a digest of its address (maintainer, #4419 round 1, option 1): a label of
      // the endpoint, never an identity (a record compares only `self:` ids), so an entry edited to point at another daemon records that
      // daemon's delivery beside the first one, and the retry's answer warns that two receivers may hold the successor.
      const endpoint = entry.transport === "http" ? entry.url : `${entry.user ? `${entry.user}@` : ""}${entry.target}`;
      const named = `${entry.id}.${createHash("sha256").update(endpoint).digest("hex").slice(0, 16)}`;
      // A name the label's form can't hold (over 200 characters with the digest, or a character outside letters, digits, dot, dash and
      // underscore) is replaced, with the address, by one bounded digest of both, so the label is never empty.
      const label = /^[A-Za-z0-9._-]{1,200}$/.test(named) ? named
        : `digest.${createHash("sha256").update(`${entry.id}\n${endpoint}`).digest("hex").slice(0, 32)}`;
      return { entryId: entry.id, receiver: selfIdentity(entry.hostId ?? l!.bindings[entry.id]?.hostId) || identity("entry", label) };
    };
  }

  /** A destination given whole as an agent address (an MCP tool, or any caller that doesn't split it): split once here, by
   *  the CLI's rule, so the same address means the same thing from every client. `pod-seat@rig@location` is `pod-seat@rig`
   *  at host L, and a fourth part names the network. A human seat and a two-part destination are left as they are. A host
   *  given beside the address must be its location, which is then taken once. The location came from an address, so it's a
   *  location, not a --host choice (`hostExplicit` false), unless the caller said --host itself. Five or more parts, or an
   *  empty part, isn't an address, and nothing is written. Mutates the body's destination field and its envelope; a refusal
   *  is returned. */
  function splitWholeAddress(body: { hostId?: unknown; networkId?: unknown; hostExplicit?: unknown }, field: "destinationSession" | "toSession"): { error: string; message: string } | null {
    const destination = (body as Record<string, unknown>)[field];
    if (typeof destination !== "string" || isHumanSeatSessionRef(destination)) return null;
    const parts = destination.split("@");
    if (parts.length < 3) return null;
    if (parts.length > 4 || parts.some((part) => part === "")) {
      return { error: "invalid_host_qualified_destination", message: `destination '${destination}' isn't an agent's address: an address is pod-seat@rig@location, with @<network id> added only to leave a network. Nothing was written.` };
    }
    if (body.hostId !== undefined && body.hostId !== parts[2]) {
      return { error: "host_qualifier_conflict", message: `host '${String(body.hostId)}' conflicts with the destination '${destination}', whose location is '${parts[2]}': name one. Nothing was written.` };
    }
    (body as Record<string, unknown>)[field] = `${parts[0]}@${parts[1]}`;
    body.hostId = parts[2];
    body.hostExplicit = body.hostExplicit === true;
    if (parts.length === 4) body.networkId = parts[3];
    return null;
  }

  /** Where a queue destination `x@rig@L` (or `x@rig@L@<network>`) goes when it's a network matter, decided here from
   *  the parts the CLI sends out of band (`hostId` L, `networkId`), never from a string parsed again. In order: L is
   *  this machine; L is a registry entry's known machine id (its hostId or a learned binding); L is only a registry
   *  entry's alias id; anything else. A network location is reached only through the sender seat's own node's active
   *  binding, from the authenticated sender, never a claimed source or another seat's binding: an alias-only L is then
   *  refused, since it might name another machine on the network, and an unknown L goes to the network. A sender with no
   *  network binding keeps today's paths (an alias route, or the unknown-host words). `@<network>` must be that
   *  binding's network. `pass` is today's path, unchanged. `explicit` is the envelope's `hostExplicit`: true for --host,
   *  false for a location taken from an address. */
  function queueNetworkRow(c: Context, input: { destination: string; hostId: string; networkId: unknown; explicit: unknown; sender: string; verified: boolean }):
    { kind: "pass"; notice?: string; hostId?: string } | { kind: "network"; binding: NetworkBinding; network: string; address: string } | { kind: "refused"; response: Response } {
    const refuse = (error: string, message: string, status: 400 | 409 = 409) => ({ kind: "refused" as const, response: c.json({ error, message }, status) });
    const networkId = typeof input.networkId === "string" && input.networkId.trim() ? input.networkId.trim() : null;
    // --host is the explicit transport selector: it routes to that registry host, and nothing here refuses or reroutes
    // it, so nothing here is read for it either (a forwarding daemon can have no queue of its own). An older CLI sends
    // its --host with no hostExplicit at all, so a host with no flag is read as --host too, and keeps reaching the host
    // it names. Only an address carries a network id, so a host beside one is a location unless it says --host.
    const explicit = input.explicit === true || (input.explicit !== false && networkId === null);
    if (explicit && networkId === null) return { kind: "pass" };
    // The bindings are read only where a row needs them, and a daemon with no queue (or a database from before the
    // network) has none.
    const repo = c.get("queueRepo" as never) as QueueRepository | undefined;
    const bindings = repo ? new NetworkBindingStore(repo.db, networkHome(c)) : null;
    let own: NetworkBinding | null = null;
    // The sender's own node's binding, never one an address names (find's last step).
    try { own = input.verified && bindings ? bindings.ofSeat(input.sender) : null; } catch { own = null; }
    if (own && own.state !== "active") own = null;
    const anyBound = (): boolean => { try { return !!bindings && bindings.active().length > 0; } catch { return false; } };
    const address = `${input.destination}@${input.hostId}`;
    if (networkId !== null) {
      if (!own) return refuse("not_connected", `${input.sender} isn't connected to a network, so it can't send to ${address}@${networkId}: rig network connect ${input.sender}.`);
      if (own.networkId !== networkId) {
        return refuse("crossing_networks", retiredNetworkWords(address, networkId, input.sender, own.networkId)
          ?? `${address}@${networkId} names the network ${networkId}, but ${input.sender} is on ${own.networkId ?? "a network the hub hasn't named yet"}: crossing networks isn't supported yet. Nothing was sent.`);
      }
    }
    if (resolvesToLocalHost(input.hostId, getSelfHostId())) return { kind: "pass" };
    // --host is the explicit transport selector: it routes to that registry host, and nothing here refuses or reroutes it.
    if (explicit) return { kind: "pass" };
    // The request's one registry read, shared with the forward that follows (withOneRegistryRead), so the route chosen here and
    // the host it's sent to are the same entry.
    const once = withOneRegistryRead(c);
    const registry = (once.get("hostRegistryLoader") as () => ReturnType<typeof loadHostRegistry>)();
    // An unreadable registry decides nothing here: today's path says so. No hosts.yaml at all is a machine with no hosts,
    // which is known: its locations are the network's.
    if (!registry.ok && !registry.missing) return { kind: "pass" };
    const learned = (once.get("hostBindingsLoader") as () => ReturnType<typeof loadLearnedHostBindings>)();
    const known = registry.ok ? registry.registry : { hosts: [], pullReceivers: [] };
    const entries = allRegistryEntries(known);
    // An entry's machine id: its declared hostId, else a learned one the forward itself would route by (eligibleQueueBindings:
    // still matching its entry, with no recorded conflict). A stale or conflicted learning is no evidence either way here.
    const eligible = eligibleQueueBindings(known, learned);
    const knownId = (entry: { id: string; hostId?: string }) => entry.hostId ?? eligible[entry.id]?.hostId ?? null;
    const alias = entries.find((entry) => entry.id === input.hostId);
    // Among the entries whose machine id the location is (one machine can be listed twice, say an ssh and an http entry),
    // resolveHost's own order: the entry whose own id is also the location, then a declared hostId, then a learned one.
    const machine = entries.filter((entry) => knownId(entry) === input.hostId);
    const canonical = machine.find((entry) => entry === alias) ?? machine.find((entry) => entry.hostId === input.hostId) ?? machine[0];
    if (canonical) {
      // The location is that entry's machine. The forward resolves its token alias-first, so only where another entry's
      // alias spells the same word does the token become the chosen entry's own id: the work goes to the machine the
      // location names. An entry whose alias is the location and which is that machine is the one the person named.
      return alias && alias !== canonical ? { kind: "pass", hostId: canonical.id } : { kind: "pass" };
    }
    if (alias) {
      const id = knownId(alias);
      // Its machine id isn't known: it's delivered through that registered host (uncertainty delivers), and said so where
      // it could be mistaken for a machine on a network: on a machine that's on one. Elsewhere there's nothing to say.
      if (!id) {
        if (!anyBound()) return { kind: "pass" };
        return { kind: "pass", notice: `Sent through your registered host '${input.hostId}'. Its machine id isn't known yet, so OpenRig can't confirm it's the machine '${input.hostId}' on your network. To choose it explicitly, use --host ${input.hostId}. To learn its id, run rig host doctor ${input.hostId}.` };
      }
      // Known to be another machine: from a seat on a network, the location might be a machine there, so it's refused.
      // Without a binding it takes the alias route, and the answer says which machine that is.
      if (!own) {
        return { kind: "pass", notice: `Sent through your registered host '${input.hostId}', which is the machine '${id}', not a machine named '${input.hostId}'. To reach a different machine, use its address ${input.destination}@<machine id>.` };
      }
      return refuse("alias_not_a_location", `'${input.hostId}' is your alias for the machine '${id}', not the machine '${input.hostId}'. Send there with --host ${input.hostId}, or use its address ${input.destination}@${id}.`);
    }
    if (own) {
      const parts = input.destination.split("@");
      if (parts.length !== 2 || parts.some((part) => !part)) return refuse("invalid_destination", `'${address}' isn't an agent's address: pod-seat@rig@location.`, 400);
      return { kind: "network", binding: own, network: own.networkId ?? "", address };
    }
    // No seat of the sender's is on a network. When another seat here is, the sender is the one that isn't connected.
    return anyBound() ? refuse("not_connected", `${input.sender} isn't connected to a network: rig network connect ${input.sender}. '${input.hostId}' isn't a host this machine knows, so ${address} could only be reached through the network.`) : { kind: "pass" };
  }
  /** The OpenRig home holding the network's private files, and the hub connection, for a network create. */
  const networkHome = (c: Context): string => (c.get("networkHome" as never) as string | undefined) ?? OPENRIG_HOME;
  const networkConnect = (c: Context): HubConnect | undefined => c.get("networkHubConnect" as never) as HubConnect | undefined;
  /** A handoff to a network address: the hub has no handoff, so it's refused in words, and nothing is created or closed. */
  const NETWORK_HANDOFF = (address: string) => `A handoff across the network isn't supported yet. Nothing was created or closed, and this work stays with its current owner. To ask that seat for something, create a request there with rig queue create --destination ${address}. That doesn't move this work.`;
  /** A forwarded write's answer with a notice beside it, for a route the person should know was chosen. */
  const withNotice = async (res: Response, notice: string | undefined): Promise<Response> => {
    if (!notice) return res;
    let data: unknown;
    try { data = await res.clone().json(); } catch { return res; }
    if (!data || typeof data !== "object" || Array.isArray(data)) return res;
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify({ ...(data as Record<string, unknown>), notice }), { status: res.status, headers });
  };

  async function forwardQueueWrite(
    c: {
      get: (key: string) => unknown;
      json: (body: unknown, status?: number) => Response;
      req: { header: (name: string) => string | undefined };
    },
    hostId: string,
    path: string,
    forwardBody: Record<string, unknown>,
    /** #3018: relay this daemon's resolved sender to the host that keeps the record (create only). */
    relayIdentity = false,
    /** Headers this write adds (a handoff's successor names the daemon that minted its id). */
    extraHeaders: Record<string, string> = {},
  ): Promise<
    | { ok: true; payload: unknown; status: number }
    | { ok: false; response: Response }
  > {
    const registryLoader =
      (c.get("hostRegistryLoader" as never) as (() => ReturnType<typeof loadHostRegistry>) | undefined) ??
      loadHostRegistry;
    const fetchImpl = c.get("remoteFetchImpl" as never) as typeof fetch | undefined;
    const fail = (detail: string, failureClass: string, remoteStatus?: number, outcome?: "indeterminate"): { ok: false; response: Response } => ({
      ok: false,
      response: c.json(
        { error: "remote_queue_write_failed", hostId, failureClass, ...(remoteStatus !== undefined ? { remoteStatus } : {}), ...(outcome ? { outcome } : {}), detail },
        502,
      ),
    });
    const reg = registryLoader();
    if (!reg.ok) return fail(reg.error, "registry");
    const bindingsLoader =
      (c.get("hostBindingsLoader" as never) as (() => ReturnType<typeof loadLearnedHostBindings>) | undefined) ??
      loadLearnedHostBindings;
    const resolved = resolveQueueWriteHost(reg.registry, hostId, bindingsLoader());
    if (!resolved.ok) return fail(resolved.detail, resolved.failureClass);
    const relay = relayIdentity ? relayedSenderHeaders(c) : undefined;
    const res = await remoteJsonRequest(resolved.host, path, {
      method: "POST",
      body: forwardBody,
      timeoutMs: QUEUE_FORWARD_TIMEOUT_MS,
      fetchImpl,
      headers: {
        ...(c.req.header(ORIGIN_UNKNOWN_HEADER) === "true" ? { [ORIGIN_UNKNOWN_HEADER]: "true" } : {}),
        ...(relay ?? {}),
        ...extraHeaders,
      },
    });
    if (res.ok) {
      // The origin daemon's structured response, verbatim — its row is the
      // record; no optimistic local re-shaping, no local write.
      return { ok: true, payload: res.payload, status: res.status ?? 200 };
    }
    switch (res.kind) {
      case "bearer":
        return fail(res.detail, "auth-failed");
      case "timeout":
        // The write was sent, so the origin may still commit it after this deadline: its outcome is
        // unknown, never a failed write. The caller reconciles by the row's ID before any retry.
        return fail(
          res.phase === "body"
            ? `remote queue write timed out: response headers arrived (HTTP ${res.status}) but the body never completed`
            : `remote queue write timed out after ${QUEUE_FORWARD_TIMEOUT_MS}ms; the remote may still commit it`,
          "unreachable",
          res.status,
          "indeterminate",
        );
      case "network":
        return fail(res.detail, "unreachable", res.status, res.outcome);
      case "http": {
        // The destination's own write check refused: its answer goes back unchanged (409, refusedBy kept), never rewrapped
        // as a forward failure.
        const checkRefusal = remoteWriteCheckRefusal(res.payload);
        if (checkRefusal) return { ok: false, response: c.json(checkRefusal, 409) };
        // The origin refused (its own validation/auth/conflict) — its
        // structured error rides through; NO fake success.
        return fail(
          res.detail || `HTTP ${res.status}`,
          res.status === 401 || res.status === 403 ? "auth-failed" : "remote-error",
          res.status,
        );
      }
    }
  }

  /**
   * OPR.0.4.6.MH3 FR-4 (C2): the cross-host HANDOFF choreography — shared by
   * /handoff (source closes `handed-off`) and /handoff-and-complete (source
   * closes `done`); the ONLY difference is the terminal state.
   *
   * The local atomic close+create cannot span two DBs, so the boundary is
   * bridged by message-passing in the arch-ruled Q-c order:
   *
   *   (1) read the LOCAL source row + pre-flight the re-drive state — a
   *       source already closed toward a DIFFERENT closure_target conflicts
   *       BEFORE any forward (never manufacture an orphan on the target host
   *       for a re-drive that cannot complete);
   *   (2) derive the successor id (D-1 — same source+destination+host →
   *       same id, stateless) and build the successor-create body: the
   *       local handoff's inheritance rules (body/priority/tier/tags from
   *       input ?? source), `chainOfRecord = [...source.chain, source.id]`
   *       (opaque lineage ids on the target — arch R2b), D-4 provenance
   *       tags, the forwarded `nudge` flag;
   *   (3) forward the successor-create FIRST via the ONE forwardQueueWrite
   *       helper — a failed forward returns the structured host-named error
   *       with the source UNTOUCHED (never-drop: the potato stays live);
   *       a re-driven forward absorbs on the target's PK (Q-a + D-1);
   *   (4) close the LOCAL source SECOND via the bounded repo method —
   *       `closure_target` = the host-qualified successor `<qitem-id>@<host>`,
   *       `handed_off_to` = the 2-part session (BR-1); an already-closed
   *       source with the MATCHING target absorbs idempotently.
   *
   * NOTE (disclosed): the target-side successor carries lineage via
   * `chain_of_record` + the provenance tags; the local-only
   * `handed_off_from` column is not part of the create body and stays NULL
   * on the target — R2b's opaque-lineage contract, not a gap.
   */
  async function crossHostHandoff(
    c: {
      get: (key: string) => unknown;
      json: (body: unknown, status?: number) => Response;
      req: { header: (name: string) => string | undefined };
    },
    qitemId: string,
    hostId: string,
    terminalState: "handed-off" | "done",
    body: {
      fromSession: string;
      toSession: string;
      body?: string;
      transitionNote?: string;
      resolution?: string;
      priority?: QueuePriority;
      tier?: string;
      tags?: string[];
      targetRepo?: string;
      summary?: string | null;
      evidenceRef?: string | null;
      nudge?: boolean;
      /** How the sender's identity was established, recorded on the source close as a local handoff records it. */
      identityProvenance?: string | null;
      writerRuntime?: string;
      humanAlert?: boolean;
    },
    // #3269: the successor create relays this daemon's resolved sender, and names this daemon as the one that minted the
    // successor's id, so the target records this daemon as its sender whether or not the caller was proven: a re-drive is
    // the same sender's retry there, never a second item. Without this host's id neither is sent.
    createSuccessorGiven?: (forwardBody: Record<string, unknown>) => Promise<{ ok: true; payload: unknown } | { ok: false; response: Response }>,
    delivery: "forwarded" | "in-process" = "forwarded",
    /** The optional write check's part: the synchronous comparison run before the forward and again before the close, and
     *  the marker (token stripped) the successor's forward carries. Absent when no check ran. */
    writeCheck?: { guard?: () => Response | null; forwardMarker?: string },
  ): Promise<Response> {
    const createSuccessor = createSuccessorGiven ?? ((forwardBody: Record<string, unknown>) => {
      const selfId = getSelfHostId();
      return forwardQueueWrite(withOneRegistryRead(c), hostId, "/api/queue/create", forwardBody, true,
        { ...(selfId ? { [MINTED_BY_HEADER]: selfId } : {}), ...forwardMarkerHeaders(writeCheck?.forwardMarker) });
    });
    const repo = getRepo(c);
    const source = repo.getById(qitemId);
    if (!source) return c.json({ error: "qitem_not_found", message: `qitem ${qitemId} not found` }, 404);

    // The deterministic successor identity is also the local custody key.
    // It must be derived before the re-drive preflight so the comparator and
    // the eventual close use the same host-qualified target. Already-terminal
    // pre-convention rows retain their stored member@rig@host key on re-drive;
    // the new key is prospective and historical custody is never rewritten.
    const successorId = deriveCrossHostSuccessorId(source.qitemId, body.toSession, hostId);
    const closureTarget = `${successorId}@${hostId}`;
    const legacyClosureTarget = `${body.toSession}@${hostId}`;
    const sourceTerminal = source.state === "done" || source.state === "handed-off";
    // #3269: the target may keep the successor under its own id when the deterministic one is held there by other work;
    // the source then closed toward that id on this host, which a re-drive keeps.
    const storedOnHost = sourceTerminal && source.closureReason === "handed_off_to" && source.handedOffTo === body.toSession
      && typeof source.closureTarget === "string"
      && source.closureTarget.endsWith(`@${hostId}`) && /^qitem-[^@\s]+$/.test(source.closureTarget.slice(0, -(hostId.length + 1)));
    const closeTarget = sourceTerminal && (source.closureTarget === legacyClosureTarget || storedOnHost)
      ? source.closureTarget!
      : closureTarget;

    // (1) Pre-flight the re-drive state BEFORE any forward.
    // #4345: what earlier handoffs of this source delivered while it kept a canceled, failed or denied state (see the repository). A
    // retry to the same destination and host is answered from that record, with nothing sent again: the source keeps its state. A
    // handoff to another destination is a handoff like any other, and its answer says what the earlier one delivered.
    // Which receiver a record's delivery went to is compared by the id the receiver reported or its registry entry declares (`self:<id>`, kept
    // in the record), never by the name this request gave the host, which a rename or a reassignment changes. Two equal ids are the same
    // receiver, two different ids are two receivers. An entry's own id proves nothing about the receiver behind it (a rename of the entry, or
    // a new address under the same name, changes who answers), and a record with no identity has none to compare: both are "unknown". For an
    // unknown receiver the retry is sent, recorded and reported with every id, and the source keeps its state: it is never credited with a
    // delivery that can't be shown to be the same receiver's, and a delivery it can't tell apart is never closed over.
    const handoffContext = withOneRegistryRead(c);
    const receiverNow = hostResolver(handoffContext)(hostId);
    const compareRecord = (r: KeptHandoffRecord): "same" | "different" | "unknown" => {
      if (!sameKeptDestination(r.toSession, body.toSession)) return "different";
      // A receiver's own id, as `self:` or, for an id the form can't hold, `selfhash:`; an endpoint label is never an identity.
      const verified = (receiver: string | undefined) => !!receiver && (receiver.startsWith("self:") || receiver.startsWith("selfhash:"));
      if (!verified(r.receiver) || !verified(receiverNow?.receiver)) return "unknown";
      return r.receiver === receiverNow!.receiver ? "same" : "different";
    };
    const sameDestination = (r: KeptHandoffRecord) => compareRecord(r) === "same";
    const relatedDestination = (r: KeptHandoffRecord) => compareRecord(r) !== "different";
    // Every delivery the kept run recorded, including those a redirect ended: a failed, unconfirmed or refused answer reports them too.
    const keptHistory = sourceTerminal ? [] : repo.keptHandoffHistory(source);
    const keptRecords = sourceTerminal ? [] : repo.keptHandoffRecords(source);
    const earlierDeliveries = (records: readonly KeptHandoffRecord[], state: string, except: (r: KeptHandoffRecord) => boolean, closedAs?: string) =>
      // The host as a record holds it (a digest for a name a closure target can't keep), so it compares with the records' hosts.
      earlierHandoffAdvisories(qitemId, records.filter((r) => !except(r)), state, { hostId: keptSuccessorFields(qitemId, hostId).hostId, receiver: receiverNow?.receiver ?? "" }, closedAs);
    const keptAnswer = (kept: QueueItem, successorId: string, extra: Array<Record<string, unknown>>, created?: unknown, replayed = false) => {
      const message = `qitem ${qitemId} was changed to ${kept.state} after a forward of this handoff toward ${body.toSession} had begun, so it stays ${kept.state} and was not closed as handed off. This isn't a finished handoff and not a failed create to retry. The target reported successor ${successorId}. This handoff did not roll it back. Check its current state on ${hostId}.${replayed ? " Nothing was sent again: this is the outcome recorded for that handoff." : ""}`;
      return c.json({ error: "cross_host_handoff_partial", outcome: "partial", message, keptState: kept.state, successor: successorId, hostId, source: kept,
        ...(created !== undefined && !kept.contentErasedAt ? { created } : {}), advisories: [{ code: "handoff_source_state_kept", message }, ...extra] }, 409);
    };
    const sameDestinationKept = keptRecords.filter(sameDestination);
    // A source that was in a kept state with a delivery this request can't tell apart from its own when the request began: the run it was in.
    const keptRunAtStart = keptRecords.some(relatedDestination) ? repo.transitionLog.currentStateRunStart(source.qitemId, source.state) : null;
    /** What was recorded when an answer is built, not when the request began: a forward that was out meanwhile may have recorded its own. */
    const recordedNow = (): { records: KeptHandoffRecord[]; state: string } => {
      // The story of the row as it is now, closed or not: another handoff may have closed it while this forward was out, and what an
      // earlier forward delivered is still in its history.
      const story = repo.keptStory(source.qitemId);
      if (story) return { records: story.all, state: story.state };
      const now = repo.getById(source.qitemId);
      return { records: [], state: now?.state ?? source.state };
    };
    /** A failed or unconfirmed forward keeps its own result, and still reports every delivery recorded by now. */
    const withEarlierDeliveries = async (response: Response): Promise<Response> => {
      const delivered = recordedNow();
      const earlier = earlierDeliveries(delivered.records, delivered.state, () => false);
      if (earlier.length === 0) return response;
      const original = await response.clone().json().catch(() => null) as Record<string, unknown> | null;
      if (!original || typeof original !== "object" || Array.isArray(original)) return response;
      const existing = Array.isArray(original.advisories) ? original.advisories as unknown[] : [];
      return c.json({ ...original, advisories: [...existing, ...earlier] }, response.status as 502);
    };
    if (sameDestinationKept.length > 0) {
      const [first, ...others] = sameDestinationKept;
      return keptAnswer(source, first!.successorId, [
        ...(others.length > 0 ? [{ code: "successor_possible_duplicate", message: `${hostId} delivered handoffs of ${qitemId} to ${body.toSession} as more than one successor: ${sameDestinationKept.map((r) => r.successorId).join(", ")}. They may be the same work: check them on ${hostId}.` }] : []),
        // Every other delivery in the history: those a redirect ended, and those of a receiver that couldn't be compared.
        ...earlierDeliveries(keptHistory, source.state, (r) => sameDestinationKept.some((k) => k.transitionId === r.transitionId))], undefined, true);
    }
    if (sourceTerminal && source.closureTarget !== closeTarget) {
      const closedStory = repo.keptStory(source.qitemId);
      const earlierAtClose = closedStory ? earlierDeliveries(closedStory.all, closedStory.state, () => false) : [];
      return c.json(
        {
          error: "cross_host_close_conflict",
          message: `qitem ${qitemId} is already closed toward ${source.closureTarget ?? "<no closure_target>"} — this re-drive names ${closureTarget}; surfacing the conflict, never overwriting`,
          existingClosureTarget: source.closureTarget,
          attemptedClosureTarget: closureTarget,
          ...(earlierAtClose.length > 0 ? { advisories: earlierAtClose } : {}),
        },
        409,
      );
    }

    // (2) The deterministic successor identity + forwarded body. The goal's return route goes with the work, naming the host
    // it's on. Without this host's id it can't say where the conversation is, so the work goes without it, and the response,
    // the source row and the successor say so; the route is never sent as a bare address the other host would read as its own.
    const carriedRoute = source.returnRoute ? hostQualifiedRoute(source.returnRoute) : null;
    const routeNotCarried = source.returnRoute && !carriedRoute ? routeNotCarriedMessage(source.returnRoute) : null;
    const effectiveTags = withRouteNotCarriedTag(handoffSuccessorTags(body.tags, source.tags) ?? undefined, routeNotCarried);
    const forwardBody: Record<string, unknown> = {
      qitemId: successorId,
      // 51-09 incr 4a — stamp-at-FORWARD: this forwarding daemon IS the origin,
      // so stamp its own self-id onto the sender identity before forwarding (the
      // remote create()'s not-bare guard then leaves it — origin never forged).
      sourceSession: c.req.header(ORIGIN_UNKNOWN_HEADER) === "true" ? body.fromSession : stampSelfHostSuffix(body.fromSession),
      destinationSession: body.toSession,
      body: body.body ?? source.body,
      priority: body.priority ?? source.priority,
      ...(body.tier ?? source.tier ? { tier: body.tier ?? source.tier } : {}),
      tags: crossHostProvenanceTags(effectiveTags),
      chainOfRecord: [...(source.chainOfRecord ?? []), source.qitemId],
      ...(body.targetRepo !== undefined
        ? { targetRepo: body.targetRepo }
        : source.targetRepo
          ? { targetRepo: source.targetRepo }
          : {}),
      ...(body.summary !== undefined ? { summary: body.summary } : {}),
      ...(body.evidenceRef !== undefined ? { evidenceRef: body.evidenceRef } : {}),
      ...(body.nudge !== undefined ? { nudge: body.nudge } : {}),
      ...(body.humanAlert !== undefined ? { humanAlert: body.humanAlert } : {}),
      ...(carriedRoute ? { returnRoute: carriedRoute, returnRouteBasis: source.returnRouteBasis ?? "named" } : {}),
    };

    // (3) Successor-create FIRST — origin-owns-the-record; failure leaves the
    // source untouched (never-drop).
    // #4345: the source's newest transition, taken before the send and held by this request only. A re-drive of a closed source
    // has none: it is as on main.
    // The write check's comparison, before anything is forwarded: a mismatch sends nothing.
    { const refused = writeCheck?.guard?.(); if (refused) return refused; }
    const boundary = sourceTerminal ? undefined : repo.newestTransitionId(source.qitemId);
    const fwd = await createSuccessor(forwardBody);
    if (!fwd.ok) return withEarlierDeliveries(fwd.response);
    // The destination's own write check failed open: its advisory goes next to this daemon's.
    addWriteCheckAdvisories(c as unknown as Context, remoteWriteCheckAdvisories(fwd.payload));
    // #3269: the successor is the item the target answered with, which can be under its own id there. An answer that
    // doesn't name it can't close the source toward anything: the source stays open, and the outcome is unknown.
    if (!(isObjectRecord(fwd.payload) && typeof fwd.payload.qitemId === "string" && fwd.payload.qitemId)) {
      return withEarlierDeliveries(c.json({ error: "cross_host_successor_unconfirmed", outcome: "indeterminate",
        message: `${hostId} accepted the successor create but its answer doesn't name the successor, so qitem ${qitemId} stays open. Check the successor on ${hostId} by its chain of record, then close this row toward it.` }, 502));
    }
    const answeredId = fwd.payload.qitemId;
    // A record holds the id and host as the history keeps them (a digest for a form a scrub wouldn't keep). A delivery is a host and a
    // successor together: two receivers can each hand out the same local id, so an id alone never says it is this delivery.
    const heldAnswer = keptSuccessorFields(answeredId, hostId);
    // A record is this delivery only when its destination, host, receiver identity and successor are all this answer's: an entry reassigned to
    // another daemon names the same host and can hand out the same derived id, and that is another receiver's delivery.
    const isThisDelivery = (r: KeptHandoffRecord) => sameKeptDestination(r.toSession, body.toSession) && r.hostId === heldAnswer.hostId
      && r.successorId === heldAnswer.successor && r.receiver === (receiverNow?.receiver ?? "");
    const answeredTarget = closeTarget === legacyClosureTarget ? closeTarget : `${answeredId}@${hostId}`;

    // #3269: the target's report that this successor may duplicate another (a forward it couldn't match to an earlier one)
    // goes into the handoff's own answer, so a second successor is never silent.
    const createdAdvisories = Array.isArray(fwd.payload.advisories) ? fwd.payload.advisories as Array<{ code?: unknown; message?: unknown }> : [];
    const duplicate = createdAdvisories.find((a) => a?.code === "possible_duplicate" && typeof a.message === "string");
    let duplicateAdvisory: { code: string; message: string } | null = duplicate ? { code: "successor_possible_duplicate", message: `${hostId} reports that the successor ${answeredId} may duplicate other work there: ${String(duplicate.message)} Check ${hostId} for an earlier successor of ${qitemId}.` } : null;

    // #4345: a source set to canceled, failed or denied while the forward was out keeps that state: it is not closed. This isn't a
    // finished handoff and not a failed create (nothing here rolls the successor back or cancels it): a 409 that says so, with an
    // advisory the CLI prints, so a person can act. What the answer delivered is recorded on the source, and the seat that holds it is
    // told. A second successor for this destination, and any earlier delivery for another one, are reported with it, never replacing
    // a record. A source that kept its state through another forward of this destination that was answered first is the same.
    const keptNow = repo.getById(source.qitemId);
    const movedNow = boundary === undefined ? null : repo.sourceSetToKeptStateAfter(source.qitemId, boundary);
    // A source that is in a kept state now, with a record for this destination that this request can't tell apart from its own host, keeps
    // its state: this delivery is recorded beside it, never a close over the cancel. That holds when the request began in this kept run (a
    // redirect during the forward ended the record, not the state) and when another forward's record is there now.
    const sameRunAsAtStart = keptRunAtStart !== null && !!keptNow && keptNow.state === source.state
      && repo.transitionLog.currentStateRunStart(source.qitemId, keptNow.state) === keptRunAtStart;
    const keptAtAnswer = movedNow ?? (sameRunAsAtStart ? keptNow : null) ?? (keptNow && repo.keptHandoffRecords(keptNow).some(relatedDestination) ? keptNow : null);
    if (keptAtAnswer) {
      repo.recordKeptHandoff({ source: keptAtAnswer, fromSession: body.fromSession, toSession: body.toSession, successorId: answeredId, hostId, receiver: receiverNow?.receiver ?? "", boundary: boundary ?? 0, identityProvenance: body.identityProvenance ?? null });
      const records = repo.keptHandoffHistory(keptAtAnswer);
      const otherSuccessors = records.filter((r) => sameDestination(r) && !isThisDelivery(r)).map((r) => r.successorId);
      const scrubbed = !!keptAtAnswer.contentErasedAt;
      return keptAnswer(keptAtAnswer, answeredId, [
        ...(routeNotCarried && !scrubbed ? [{ code: RETURN_ROUTE_NOT_CARRIED, message: routeNotCarried }] : []),
        ...(duplicateAdvisory && !scrubbed ? [duplicateAdvisory] : []),
        ...(otherSuccessors.length > 0 ? [{ code: "successor_possible_duplicate", message: `${hostId} delivered this handoff of ${qitemId} as another successor, ${answeredId}; it had already delivered ${otherSuccessors.join(", ")} for ${body.toSession}. They may be the same work: check them on ${hostId}.` }] : []),
        // Every other delivery, of a receiver that is not the same one, under its own host: the answer's own successor is already named.
        ...earlierDeliveries(records, keptAtAnswer.state, (r) => isThisDelivery(r) || sameDestination(r))], fwd.payload);
    }

    // The write check's comparison again, before the close: a mismatch here comes after the successor was made, so the
    // source stays open and the answer says so, as a failed close after a forward does.
    if (writeCheck?.guard) {
      const refused = writeCheck.guard();
      if (refused) {
        const original = await refused.clone().json().catch(() => null) as Record<string, unknown> | null;
        return c.json({ ...(original ?? {}), outcome: "partial", successor: answeredId, hostId, created: fwd.payload,
          message: `${typeof original?.message === "string" ? original.message : `qitem ${qitemId} changed while the write check ran`}. `
            + `The successor ${answeredId} was already created on ${hostId}; ${qitemId} stays open and was not closed as handed off. Check the successor there.` },
        refused.status as 409);
      }
    }
    // (4) Source-close SECOND, as on main: the repository close absorbs a close toward this answer's target, refuses a close
    // toward another (409), and otherwise closes, so a change made to the source while the forward was out is overwritten,
    // as on main. The read and the close run with nothing awaited between them; the close commits in its own transaction,
    // with the custody note, and publishes its events after that commit.
    let closed: { item: QueueItem; absorbed: boolean };
    let earlierTarget: string | null = null;
    // What earlier handoffs delivered while the source kept its state, read just before the close (an earlier forward can be answered
    // after this handoff began), with the state they were kept in.
    let deliveredBefore: { records: KeptHandoffRecord[]; state: string } = { records: [], state: source.state };
    try {
      const now = repo.getById(source.qitemId);
      if (now) deliveredBefore = { records: repo.keptHandoffHistory(now), state: now.state };
      // Still this handoff's close: done or handed off, by a handoff to this destination, toward the earlier successor (a row
      // reopened or closed another way keeps its old closure target, but isn't that close).
      const stillThisClose = !!now && (now.state === "done" || now.state === "handed-off") && now.closureReason === "handed_off_to"
        && now.closureTarget === closeTarget && (now.handedOffTo === body.toSession || now.handedOffTo == null);
      if (sourceTerminal && stillThisClose && answeredTarget !== closeTarget) {
        // #3269: a re-drive of this handoff's close that the target delivered as a second successor (it couldn't match it
        // to the first: an older target, or a successor from before senders were recorded) is delivered and reported, as
        // round 3's rule has it; the source, still closed toward the earlier successor, isn't changed.
        earlierTarget = closeTarget;
        // Recorded on the source (once), so the second successor is named here even if this answer is lost.
        const secondNote = `${SECOND_SUCCESSOR_NOTE_PREFIX}${answeredTarget}; this row stays closed toward ${earlierTarget}`;
        if (!repo.listTransitions(source.qitemId).some((t) => t.transitionNote === secondNote)) {
          repo.transitionLog.append({ qitemId: source.qitemId, state: now!.state, actorSession: body.fromSession, transitionNote: secondNote });
        }
        closed = { item: repo.getById(source.qitemId)!, absorbed: true };
      } else {
        // A successor kept under the target's own id is confirmed by the target's answer: recorded with the close, in its
        // transaction (once), so the custody checks, which derive the successor id, don't call the close dangling.
        const custodyNote = `${CUSTODY_VERIFIED_PREFIX} ${answeredTarget} (the successor ${hostId} answered with, under its own id there)`;
        // A legacy close toward the seat's address keeps that target, which no answer verifies: no note for it. Once per
        // closure: a note from before the row was last reopened confirmed an earlier close, as the relay retirement reads it.
        const needsCustodyNote = answeredTarget !== legacyClosureTarget && answeredId !== successorId
          && !sinceLastReopen(repo.listTransitions(source.qitemId)).some((t) => t.transitionNote === custodyNote);
        closed = repo.closeCrossHostHandoffSource({
          ...(needsCustodyNote ? { preCloseNote: custodyNote } : {}),
          qitemId: source.qitemId,
          fromSession: body.fromSession,
          toSession: body.toSession,
          closureTarget: answeredTarget,
          terminalState,
          transitionNote: body.transitionNote,
          resolution: body.resolution,
          identityProvenance: body.identityProvenance ?? null,
          writerRuntime: body.writerRuntime,
          claimedAtBeforeForward: source.claimedAt ?? null,
          successorQitemId: answeredId,
        });
      }
    } catch (err) {
      // The successor was made before the close was refused (another attempt closed this row first): name it.
      if (err instanceof QueueRepositoryError && err.code === "cross_host_close_conflict") {
        // Another handoff closed the source first. When the source kept a canceled, failed or denied state this forward was out for, or
        // an earlier handoff left a record there, this answer's successor is a delivery too: it is written to the history beside the others,
        // and the answer names every other id.
        const story = boundary === undefined ? null : repo.recordDeliveryAfterClose({ qitemId: source.qitemId, toSession: body.toSession, hostId, successorId: answeredId, receiver: receiverNow?.receiver ?? "", boundary });
        const sameAsAnswer = isThisDelivery;
        const otherSame = story ? story.records.filter((r) => sameDestination(r) && !sameAsAnswer(r)).map((r) => r.successorId) : [];
        const keptDuplicate = otherSame.length > 0 ? { code: "successor_possible_duplicate",
          message: `${hostId} delivered this handoff of ${qitemId} to ${body.toSession} as another successor, ${answeredId}; it had already delivered ${otherSame.join(", ")} for that destination. They may be the same work: check them on ${hostId}.` } : null;
        const earlier = story ? earlierDeliveries(story.records, story.state, (r) => sameAsAnswer(r) || sameDestination(r)) : [];
        const noted = story?.records.some(sameAsAnswer) === true;
        return c.json({ error: err.code, message: `${err.message}. This attempt's successor on ${hostId} is ${answeredId}, ${noted ? "recorded in this row's history" : "which this row doesn't record; check it there"}.`,
          existingClosureTarget: err.meta?.existingClosureTarget ?? null, attemptedClosureTarget: answeredTarget,
          created: fwd.payload, ...(duplicateAdvisory || keptDuplicate || earlier.length > 0 ? { advisories: [duplicateAdvisory, keptDuplicate, ...earlier].filter(Boolean) } : {}) }, 409);
      }
      return errorResponse(c, err);
    }
    // #4419: an answer the close absorbed (the row is already closed toward this same id) can still be a delivery of its own: another
    // handoff through the same host name, which may have been pointed at another daemon, closed the row while this forward was out. When that
    // close came from a canceled, failed or denied state set after this forward began, this delivery is recorded beside it, as a refused
    // close's is, and the answer says that two receivers may each hold a successor. A re-drive of an ordinary close records nothing.
    let absorbedDelivery: { code: string; message: string } | null = null;
    let absorbedStory: { state: string; records: KeptHandoffRecord[] } | null = null;
    if (closed.absorbed && boundary !== undefined) {
      const story = repo.recordDeliveryAfterClose({ qitemId: source.qitemId, toSession: body.toSession, hostId, successorId: answeredId, receiver: receiverNow?.receiver ?? "", boundary });
      if (story?.recorded) {
        absorbedStory = story;
        absorbedDelivery = { code: "successor_possible_duplicate",
          message: `The answer from ${hostId} for this handoff of ${qitemId}, successor ${answeredId}, arrived after another handoff had closed this row toward the same id. That close may have gone to another receiver or address, so two receivers may each hold a successor of ${qitemId}: this delivery is recorded in this row's history; check where ${hostId} pointed when each was sent.` };
      }
    }
    if (earlierTarget !== null) {
      duplicateAdvisory = { code: "successor_possible_duplicate",
        message: `${hostId} delivered this re-drive of ${qitemId} as a second successor, ${answeredId}; this row stays closed toward the earlier one, ${earlierTarget.slice(0, -(hostId.length + 1))}. The two may be the same work: check both on ${hostId}.${duplicate ? ` ${hostId} reports: ${String(duplicate.message)}` : ""}` };
    }
    const notCarriedNote = routeNotCarried ? `${RETURN_ROUTE_NOTE_PREFIX}not-carried: ${routeNotCarried}` : null;
    if (notCarriedNote && !repo.listTransitions(source.qitemId).some(t => t.transitionNote === notCarriedNote)) {
      repo.transitionLog.append({ qitemId: source.qitemId, state: closed.item.state, actorSession: body.fromSession, transitionNote: notCarriedNote });
    }

    // `created` is the origin daemon's row, verbatim. The origin can also report
    // that its own scope check was skipped, without pretending the forwarding
    // daemon inspected remote filesystem state.
    const receiverReportedTags = fwd.payload && typeof fwd.payload === "object" && !Array.isArray(fwd.payload)
      ? (fwd.payload as { tags?: unknown }).tags
      : undefined;
    const hasAcceptedTags = receiverReportedTags === null || Array.isArray(receiverReportedTags);
    const acceptedTags = Array.isArray(receiverReportedTags)
      ? receiverReportedTags.filter((tag): tag is string => typeof tag === "string")
      : [];
    const requestedTags = forwardBody.tags as string[];
    const acceptedScopeTags = acceptedTags.filter((tag) => tag !== HUMAN_ALERT_TAG);
    const requestedScopeTags = requestedTags.filter((tag) => tag !== HUMAN_ALERT_TAG);
    const acceptedTagsMatchRequest = acceptedScopeTags.length === requestedScopeTags.length
      && acceptedScopeTags.every((tag, index) => tag === requestedScopeTags[index]);
    const scopeCheckRequested = c.req.header(CLI_HANDOFF_SCOPE_ADVISORY_HEADER) === "1";
    const scopeCheck = scopeCheckRequested
      ? skippedCreateScopeAdvisory(hasAcceptedTags ? acceptedTags : requestedTags)
      : null;
    const scopeAdvisory = scopeCheck ? toCreateScopeAdvisory(scopeCheck, {
      verb: terminalState === "done" ? "handoff-and-complete" : "handoff",
      ...(hasAcceptedTags && acceptedTagsMatchRequest ? handoffScopeSource(body.tags, source.tags) : { tagSource: "unknown" as const }),
      delivery,
    }) : null;
    const advisories = [...(scopeAdvisory ? [scopeAdvisory] : []),
      ...(routeNotCarried ? [{ code: RETURN_ROUTE_NOT_CARRIED, message: routeNotCarried }] : []),
      ...(duplicateAdvisory ? [duplicateAdvisory] : []),
      ...(absorbedDelivery ? [absorbedDelivery] : []),
      // A closed row's own history reads no records, so an absorbed late delivery reports the others from the story it was written into.
      ...(absorbedStory ? earlierDeliveries(absorbedStory.records, absorbedStory.state, isThisDelivery, closed.item.state)
        : earlierDeliveries(deliveredBefore.records, deliveredBefore.state, () => false))];
    return c.json({ closed: closed.item, created: fwd.payload,
      ...(advisories.length ? { advisories } : {}),
      ...(scopeCheckRequested ? { [HANDOFF_SCOPE_CHECK_ACKNOWLEDGED]: true } : {}) }, 201);
  }

  /**
   * A handoff addressed to this daemon's own host id is local. Before that was
   * so, a registry entry naming this daemon sent it out and back as a cross-host
   * handoff keyed by the deterministic successor id. When that successor already
   * exists, the retry runs the same cross-host choreography with the receiving
   * create done in process: the create the forward reached, so the same input
   * checks, primary-key absorb, id-reuse refusal and body-not-saved warning,
   * then the same idempotent close. A fresh self write takes the ordinary local
   * path.
   */
  function priorSelfForwardSuccessor(c: { get: (key: string) => unknown }, qitemId: string, toSession: string, hostId: string): boolean {
    return Boolean(getRepo(c).getById(deriveCrossHostSuccessorId(qitemId, toSession, hostId)))
      || keptSelfDelivery(c, qitemId, toSession, hostId);
  }
  /**
   * A delivery to this destination that the source keeps a record of, such as one made through a registry entry of another
   * name that points here (#4419). Its successor id derives from that entry's name, so the lookup above misses it. The
   * cross-host choreography compares the record with this daemon's own identity: it answers from a record of this receiver,
   * and sends again for one it can't compare, keeping the source's changed state either way. The fresh local path would make
   * a second successor and close that source. A record of another verified receiver is not this daemon's delivery: the
   * handoff stays local.
   */
  function keptSelfDelivery(c: { get: (key: string) => unknown }, qitemId: string, toSession: string, hostId: string): boolean {
    const source = getRepo(c).getById(qitemId);
    const own = hostResolver(c)(hostId)?.receiver;
    if (!source || !own) return false;
    const verified = (receiver: string) => receiver.startsWith("self:") || receiver.startsWith("selfhash:");
    return getRepo(c).keptHandoffRecords(source)
      .some((r) => sameKeptDestination(r.toSession, toSession) && (r.receiver === own || !verified(r.receiver ?? "")));
  }
  function createSuccessorInProcess(c: { get: (key: string) => unknown; json: (body: unknown, status?: number) => Response }) {
    return async (forwardBody: Record<string, unknown>): Promise<{ ok: true; payload: unknown } | { ok: false; response: Response }> => {
      // creatorQitemId, wakeTrigger, gatewayInbound and wakeWindow are internal (set in this process); a forwarded body never carries them.
      // This path only finishes a self-forward already begun on this host, so its successor wakes at once, as before
      // (#4490). A handoff forwarded to another host reaches that host's create route, which marks it there.
      const { creatorQitemId: _creator, wakeTrigger: _internal, gatewayInbound: _gateway, wakeWindow: _window, ...input } = forwardBody as unknown as QueueCreateInput;
      const refusal = createInputRefusal(c, input.sourceSession, input);
      if (refusal) return { ok: false, response: refusal };
      try {
        // Recorded as the receiving /create records a forwarded write: no transport header, so claimed:v1.
        // A route naming this host is one of this host's own addresses.
        const route = typeof input.returnRoute === "string" ? canonicalSenderSession(input.returnRoute) : input.returnRoute;
        const item = await getRepo(c).create({ ...input, ...(route ? { returnRoute: route } : {}), identityProvenance: "claimed:v1" });
        const advisory = destinationAdvisory(c, item.destinationSession);
        return { ok: true, payload: { ...item, ...(advisory ? { advisories: [advisory] } : {}) } };
      } catch (err) {
        return { ok: false, response: errorResponse(c, err) };
      }
    };
  }

  /** #3728: leaves a trace in the event log when /create refuses (a 4xx), or a forwarded write's result is unknown. It only
   *  reads the response the handler already decided, so nothing the caller receives changes. */
  async function traceCreateOutcome(c: Context, next: () => Promise<void>): Promise<void> {
    await next();
    const status = c.res.status;
    if (status < 400) return;
    const payload = await c.res.clone().json().catch(() => null) as Record<string, unknown> | null;
    const sent = await c.req.json<{ destinationSession?: unknown; hostId?: unknown; qitemId?: unknown }>().catch(() => ({} as never));
    const text = (value: unknown): string | null => typeof value === "string" && value ? value : null;
    // The actor /create resolved (a body claim when no header came), else the transport sender.
    const sourceSession = text(c.get("refusalSource" as never)) ?? transportSenderSession(c) ?? null;
    const destinationSession = text(sent.destinationSession);
    if (status === 502 && payload?.error === "remote_queue_write_failed" && payload.outcome === "indeterminate") {
      recordRefusal(getEventBus(c), { type: "queue.create_remote_unknown", qitemId: text(c.get("refusalQitemId" as never)) ?? text(sent.qitemId), sourceSession, destinationSession,
        hostId: text(payload.hostId) ?? text(sent.hostId) ?? "unknown", failureClass: text(payload.failureClass) ?? "unknown" });
      return;
    }
    if (status >= 500 && payload?.error !== "remote_queue_write_failed") return; // a daemon fault, not a refusal
    recordRefusal(getEventBus(c), { type: "queue.create_refused", sourceSession, destinationSession, reason: refusalReason(payload), status,
      hostId: text(sent.hostId) });
  }

  /** A route the create chose that the person should know about (queueNetworkRow's notice) rides beside its answer. */
  async function noticeCreateOutcome(c: Context, next: () => Promise<void>): Promise<void> {
    await next();
    const notice = c.get("queueRouteNotice" as never) as string | undefined;
    if (notice && c.res.status < 400) c.res = await withNotice(c.res, notice);
  }

  // POST /create
  app.post("/create", traceCreateOutcome, noticeCreateOutcome, async (c) => {
    const body = await c.req.json<{
      qitemId?: string;
      sourceSession?: string;
      classificationBinding?: unknown;
      destinationSession?: string;
      body?: string;
      priority?: QueuePriority;
      tier?: string;
      tags?: string[];
      expiresAt?: string;
      blockedOn?: unknown;
      wakeAfterSeconds?: number;
      chainOfRecord?: string[];
      targetRepo?: string;
      humanIntent?: "decision" | "update" | null;
      humanAlert?: boolean;
      humanDetail?: string | null;
      replyTo?: string | null;
      humanQuestions?: HumanQuestion[] | null; // shape validated by the repository (invalid_human_questions)
      answerConversation?: unknown;
      lateAnswerRecipient?: unknown; // supplied by the authenticated local MCP adapter from its grant
      summary?: string | null;
      evidenceRef?: string | null;
      nudge?: boolean;
      // OPR.0.4.6.MH3 FR-1: the out-of-band host envelope (BR-1 — the
      // session string stays member@rig; the host is NEVER in-string).
      // Absent / "" / "local" = today's local path, byte-identical.
      hostId?: string;
      /** The first-user return route (return-route.ts): auto, self, or an agent conversation's queue address. */
      returnRoute?: string;
      /** How a route carried from another host was established there. */
      returnRouteBasis?: string;
      /** `self`: the caller's own address as the route, only when the create names none and inherits none. */
      returnRouteFallback?: string;
    }>().catch(() => ({} as never));
    // #3269: the create body exactly as it arrived, before anything here adjusts it: a push records its digest, the same
    // digest a pull of the sender's staged copy carries, so a pull from the same sender matches only an identical item.
    const receivedBody = JSON.stringify(body);

    body.tags = keptConversationKeys(c, body.tags);
    { const split = splitWholeAddress(body, "destinationSession"); if (split) return c.json(split, 400); }
    // The return route, when the caller asks for one: `auto` issues a conversation address (the one the conversation this
    // create names by its key was already issued, else one from this create's id, so an exact retry issues the same one),
    // `self` takes the caller's own identity, and anything else is an address the caller named. Absent, the create is
    // exactly as before.
    const requestedRoute = typeof body.returnRoute === "string" ? body.returnRoute.trim() : undefined;
    if (body.returnRoute !== undefined && (!requestedRoute
      || (requestedRoute !== "auto" && requestedRoute !== "self" && !isRouteAddress(canonicalSenderSession(requestedRoute))))) {
      return c.json({ error: "invalid_return_route", message: "A return route is auto, self, or an agent conversation's queue address (member@rig). A person is reached through the gateway, not a return route." }, 400);
    }
    const createId = body.qitemId ?? (requestedRoute ? newQitemId() : undefined);
    const issued = requestedRoute === "auto" ? conversationIssuedAddress(getRepo(c).db, body.tags) ?? issuedReturnAddress(createId!) : null;

    // P21 I3 — the source is the transport-derived sender (X-OpenRig-Session), NEVER the body claim.
    // P18 deliver-and-label: absent header + a body sourceSession → recorded as the claimed-era stamp
    // claimed:v1; absent header + no body → 400 actor_required; a body sourceSession that DIFFERS from the
    // header → the wire SUPERSEDES it (transport:v1), not a 409. `sourceSession` below is authoritative.
    // A caller with neither that asks for an issued route is declared by it: the issued address is the row's actor,
    // recorded as claimed:v1 (declared here, not verified), never as a transport identity. A known caller keeps its own.
    const derived = requireSenderIdentity(c, { verb: "queue create", bodyClaim: body.sourceSession });
    const identity: typeof derived = !derived.ok && issued ? { ok: true, session: issued, provenance: "claimed:v1" } : derived;
    if (!identity.ok) return identity.response;
    const sourceSession = identity.session;
    c.set("refusalSource" as never, sourceSession as never); // read by traceCreateOutcome
    let route: { address: string; basis: ReturnRouteBasis } | null = requestedRoute === undefined ? null
      : requestedRoute === "auto" ? { address: issued!, basis: derived.ok ? "issued" : "issued-actor" }
        : requestedRoute === "self" ? { address: sourceSession, basis: "caller" }
          : { address: canonicalSenderSession(requestedRoute), basis: carriedRouteBasis(requestedRoute, body.returnRouteBasis) };
    if (route && !isRouteAddress(route.address)) {
      return c.json({ error: "invalid_return_route", message: `--return-route self takes the caller's own address, and this caller is ${sourceSession}, which isn't an agent conversation's queue address. Use auto, or name the address.` }, 400);
    }
    // A registered person's alias on this host is a person, reached through the gateway: the work goes on without that route,
    // and the response and the row say so. An unreadable registry decides nothing.
    let routeNotKept: string | null = null;
    if (route && route.basis !== "issued" && route.basis !== "issued-actor" && !splitRoute(route.address).host) {
      let person = false;
      try { person = getRepo(c).isHumanDestination(route.address); } catch { /* unreadable registry: the route is kept as given */ }
      if (person) {
        routeNotKept = routeIsPersonMessage(route.address);
        route = null;
      }
    }
    { const held = switchCustody(c, sourceSession); if (held) return held; }
    // Required destination and body, then PL-007: validate target_repo against
    // source rig's workspace.repos[].
    // GUARD FIXBACK (OPR.0.4.6.MH3 review of 86ba8b42, Finding 1): this runs
    // BEFORE the cross-host branch — the validation authority is the SOURCE
    // rig's typed workspace, which lives on THIS host; the target daemon
    // passes-through when it doesn't know the source rig, so a post-forward
    // check cannot recover it. Local ordering is unchanged (the cross-host
    // branch is a no-op without hostId).
    const refusal = createInputRefusal(c, sourceSession, body);
    if (refusal) return refusal;
    const recorded = resolveQueueWriterIdentity(c, identity);
    const lateAnswerRecipient = body.lateAnswerRecipient;
    if (lateAnswerRecipient !== undefined && (recorded.identityPrincipal === null
      || typeof lateAnswerRecipient !== "string" || !/^[a-z0-9][a-z0-9._-]*@external$/.test(lateAnswerRecipient)
      || (typeof body.hostId === "string" && !resolvesToLocalHost(body.hostId, getSelfHostId())))) {
      return c.json({ error: "late_answer_refused", message: "A late answer needs an authenticated local caller with a registered person." }, 400);
    }

    let answerConversation;
    try { answerConversation = parseAnswerConversation(body.answerConversation); }
    catch (error) { return errorResponse(c, error); }
    if (answerConversation && (!recorded.identityPrincipal || recorded.identityProvenance !== "principal:v1"
      || (typeof body.hostId === "string" && !resolvesToLocalHost(body.hostId, getSelfHostId())))) {
      return c.json({ error: "answer_conversation_refused", message: "An answer conversation needs an authenticated local caller." }, 400);
    }

    const parkRequested = body.blockedOn != null || body.wakeAfterSeconds != null;

    // OPR.0.4.6.MH3 FR-2 (C1): cross-host CREATE. A registered remote host id
    // forwards the write to that host's daemon; the qitem lives in the origin
    // host's DB (origin-owns-the-record) and its OWN maybeNudge fires on its
    // local tmux (FR-3 — forward the WHOLE body incl. nudge). Delivery is
    // at-least-once + idempotent: the FORWARDING daemon MINTS the qitemId
    // before the first forward (Q-a) so every retry carries the same id. No
    // local row is ever written on the cross-host path.
    // A destination at a location this machine has no host for goes to the network, through the sender's own binding,
    // as a network request (create only): its local item is the request's, and the answer comes back to it.
    const networkRow = typeof body.hostId === "string" && typeof body.destinationSession === "string"
      ? queueNetworkRow(c, { destination: body.destinationSession, hostId: body.hostId, networkId: (body as { networkId?: unknown }).networkId,
        explicit: (body as { hostExplicit?: unknown }).hostExplicit, sender: sourceSession, verified: derived.ok && derived.provenance !== "claimed:v1" })
      : { kind: "pass" as const, notice: undefined };
    if (networkRow.kind === "refused") return networkRow.response;
    if (networkRow.kind === "pass" && networkRow.notice) c.set("queueRouteNotice" as never, networkRow.notice as never);
    if (networkRow.kind === "pass" && networkRow.hostId) body.hostId = networkRow.hostId;
    // The optional write check (off unless queue.write_check is set): after the input and target-repo refusals and the network
    // row above (a read that may name the host the create goes to), before the network path, a cross-host stage or forward,
    // and the local write. Custody is checked again after it.
    const createCheck = await writeCheckGate(c, { op: "queue.create", route: "/api/queue/create", actor: writeCheckActor(identity),
      target: { destinationSession: body.destinationSession ?? null, targetHost: typeof body.hostId === "string" ? body.hostId : null },
      fields: { destination: body.destinationSession ?? null, summary: body.summary ?? null, body: body.body ?? null, priority: body.priority ?? null,
        tags: body.tags ?? null, blockedOn: body.blockedOn ?? null, targetHost: typeof body.hostId === "string" ? body.hostId : null,
        ...(createId !== undefined ? { qitemId: createId } : {}) }, outerRow: null });
    if (createCheck.kind === "refused") return createCheck.response;
    if (createCheck.kind === "checked") { const held = switchCustody(c, sourceSession); if (held) return held; }
    const createForwardMarker = createCheck.forwardMarker;

    if (networkRow.kind === "network") {
      // What only a local item can carry isn't sent: the network request has its body, summary and id.
      // A return route isn't one of them: it's not carried, and the answer says so, as a cross-host forward does.
      const local = (["blockedOn", "wakeAfterSeconds", "humanIntent", "humanAlert", "humanDetail", "humanQuestions", "replyTo",
        "evidenceRef", "targetRepo", "expiresAt", "classificationBinding"] as const).filter((key) => body[key] !== undefined && body[key] !== null);
      if (local.length > 0) {
        return c.json({ error: "network_create_options", message: `Work sent through the network carries its body, summary and id only, so ${local.join(", ")} can't go with it. Nothing was sent; leave them out.` }, 400);
      }
      // #3269: a retry keeps its identity across a change of delivery mode, so an id already staged here for a pull receiver
      // isn't also sent through the network, as it isn't also pushed or made a queue row. It's checked again where the
      // request is recorded: a retry can be staged while the peer lookup waits on the hub. The request records its id without
      // surrounding spaces, so a stage under that id counts as well as one under the id as given.
      const stagedForPull = (): QueueRepositoryError | null => {
        // Only a string id is trimmed: any other value meets the request's own id check, as before.
        const ids = typeof createId === "string" ? [createId, createId.trim()] : createId ? [createId] : [];
        const staged = ids.find((id) => id && getStagedPull(getRepo(c).db, id));
        return staged ? new QueueRepositoryError("qitem_id_reuse",
          `qitem ${staged} is staged on this host for a pull receiver, so it isn't also sent through the network. Nothing was sent.`, { qitemId: staged })
          : null;
      };
      { const staged = stagedForPull(); if (staged) return errorResponse(c, staged); }
      // The runtime-switch custody check above, made again where the request is recorded: a switch that commits while the hub's
      // peer lookup waits holds this create as it would have at the start, and nothing is recorded.
      let custodyHeld: Response | null = null;
      try {
        // The connector's own enrollment lists, so a renamed seat is listed again before its request goes out, as a pass would.
        const installations = (c.get("networkConnector" as never) as { installations?: NetworkRequestDeps["installations"] } | undefined)?.installations;
        const deps = { db: getRepo(c).db, queueRepo: getRepo(c), bindings: new NetworkBindingStore(getRepo(c).db, networkHome(c)), home: networkHome(c), connect: networkConnect(c),
          ...(installations ? { installations } : {}) };
        const result = await originateNetworkRequest(deps, networkRow.binding, {
          peer: networkRow.address, requestId: createId ?? newQitemId(), body: body.body, summary: body.summary,
          caller: { sourceSession, ...recorded },
          beforeRecord: () => {
            const staged = stagedForPull();
            if (staged) throw staged;
            custodyHeld = switchCustody(c, sourceSession);
            if (custodyHeld) throw new Error("held by a runtime switch");
          },
        });
        const routeWords = body.returnRoute !== undefined ? { returnRouteNotCarried: "A network request carries no return route; the requester reads its answer on the request item." } : {};
        // A priority, tier, tags or lineage given with it aren't carried either. Nothing is refused for them: the answer
        // names them in words that hold for any result, and the result's own message says whether the request was sent.
        // The CLI's default priority (routine) is no choice, and a conversation's key tag goes with its return route,
        // which the words above name, so neither is listed.
        const tags = Array.isArray(body.tags) ? body.tags.filter((tag) => typeof tag === "string" && !isConversationKeyTag(tag)) : [];
        const notCarried = [
          ...(body.priority !== undefined && body.priority !== null && body.priority !== "routine" ? [`priority ${String(body.priority)}`] : []),
          ...(body.tier !== undefined && body.tier !== null ? [`tier ${String(body.tier)}`] : []),
          ...(tags.length > 0 ? [`tags ${tags.join(", ")}`] : []),
          ...(Array.isArray(body.chainOfRecord) && body.chainOfRecord.length > 0 ? [`chainOfRecord ${body.chainOfRecord.map(String).join(", ")}`] : []),
        ];
        const optionWords = notCarried.length > 0
          ? { optionsNotCarried: `Network requests carry only their body, summary and id, so these options aren't carried: ${notCarried.join("; ")}.` } : {};
        return c.json({ ...result, network: { bindingId: networkRow.binding.id, networkId: networkRow.network, address: networkRow.address }, ...routeWords, ...optionWords }, 201);
      } catch (error) {
        if (custodyHeld) return custodyHeld;
        if (error instanceof NetworkBindingError) return c.json({ error: error.code, message: error.message }, error.status);
        // The check above, made again where the request was recorded, refused it: the same answer, and nothing was recorded.
        if (error instanceof QueueRepositoryError && error.code === "qitem_id_reuse") return errorResponse(c, error);
        throw error;
      }
    }
    if (typeof body.hostId === "string" && !resolvesToLocalHost(body.hostId, getSelfHostId())) {
      if (body.classificationBinding !== undefined)
        return c.json({ error: "invalid_classification_binding", message: "Classifier-bound effects belong to this daemon's local queue." }, 400);
      const mintedId = createId ?? newQitemId();
      c.set("refusalQitemId" as never, mintedId as never); // read by traceCreateOutcome
      // The route names this host, so the receiving daemon never reads it as one of its own addresses. Without this host's id
      // the work goes without the route, and the response and the row say so.
      const carried = route ? hostQualifiedRoute(route.address) : null;
      const routeNotCarried = routeNotKept ?? (route && !carried ? routeNotCarriedMessage(route.address) : null);
      // The routing envelope (the host, its explicit choice and a network id) is this daemon's, never the receiver's.
      const { hostId: _dropped, returnRoute: _route, returnRouteBasis: _basis, hostExplicit: _explicit, networkId: _network, ...rest }
        = body as typeof body & { hostExplicit?: unknown; networkId?: unknown };
      const forwardBody: Record<string, unknown> = {
        ...rest,
        // An older receiving daemon may ignore park fields. Suppress its ordinary
        // create nudge so a requested park never wakes the owner immediately.
        ...(parkRequested ? { nudge: false } : {}),
        ...(route && carried ? { returnRoute: carried, returnRouteBasis: route.basis } : {}),
        qitemId: mintedId,
        // 51-09 incr 4a — stamp-at-FORWARD: this forwarding daemon is the origin,
        // so it stamps its OWN self-id (overriding the bare spread) before the
        // remote create() runs — else the remote would forge member@rig@RECEIVER.
        sourceSession: c.req.header(ORIGIN_UNKNOWN_HEADER) === "true" ? sourceSession : stampSelfHostSuffix(sourceSession),
        tags: crossHostProvenanceTags(withRouteNotCarriedTag(body.tags, routeNotCarried)),
      };
      // #3269: a host that receives by pull is never called. The same body a push would send is staged here until that
      // host pulls and accepts it; the response says it is waiting, never that it was delivered.
      // A retry keeps its identity across a change of delivery mode: an id already staged here answers with that stage
      // (or qitem_id_reuse for another host), even if the entry no longer receives by pull, so it's never also pushed.
      // The push path needs no queue repository of its own: without one, nothing can have been staged here.
      const stagingRepo = c.get("queueRepo" as never) as QueueRepository | undefined;
      // The same identity the other way round: an id already sent through the network as a request from here (recorded
      // without surrounding spaces) isn't also pushed or staged once its location is a host here. The hub holds that
      // request under an id of its own, so the receiving daemon couldn't tell the two apart. An unreadable record decides
      // nothing, as before. A named limit: a push that came first records nothing here, so a retry that moves onto the network
      // after a lost or timed-out push, or after a routing change, isn't caught. Its remedy is the original destination and id.
      let networked: string | null = null;
      try { networked = typeof createId === "string" && stagingRepo ? networkRequestRecordedAs(stagingRepo.db, createId) : null; } catch { networked = null; }
      if (networked) {
        return errorResponse(c, new QueueRepositoryError("qitem_id_reuse",
          `qitem ${networked} is already recorded here as a network request, so it isn't also sent to host '${body.hostId}'. Nothing was sent.`, { qitemId: networked }));
      }
      // The receiver and the forward read the registry the network routing above read, so the host chosen there is the
      // one written to, even if hosts.yaml is replaced meanwhile.
      const routed = withOneRegistryRead(c);
      const alreadyStaged = createId && stagingRepo ? getStagedPull(stagingRepo.db, createId) : null;
      const pullReceiver = pullReceiverFor(routed, body.hostId) ?? (alreadyStaged ? stagedRetryReceiver(routed, body.hostId) ?? `unknown:${body.hostId}` : null);
      if (pullReceiver) {
        // A park (blockedOn, wakeAfterSeconds) isn't carried by pull yet: refused before anything is staged, never dropped.
        if (parkRequested) {
          return c.json({
            error: "pull_park_unsupported",
            message: `host '${body.hostId}' receives queue rows by pull (queue_delivery: pull), which doesn't carry --blocked-on or --wake-after yet; nothing was staged. Create it without them, or park it on that host after it arrives.`,
          }, 400);
        }
        try {
          const staged = stagePull(getRepo(c).db, {
            qitemId: mintedId,
            receiver: pullReceiver,
            payload: { create: forwardBody, carriedProvenance: relayedSenderHeaders(c)?.[IDENTITY_PROVENANCE_HEADER] ?? null },
          });
          const skippedScope = skippedCreateScopeAdvisory(body.tags);
          // The scope check is skipped as for any cross-host write, but this row is staged here, not forwarded.
          const advisories = [...(skippedScope && skippedScope.status === "skipped" ? [{ code: "scope_check_skipped",
            message: `queue create scope check skipped for cross-host write (${skippedScope.tags.join(", ")}); row was staged here for pull, not forwarded.` }] : []),
            ...(routeNotCarried ? [{ code: RETURN_ROUTE_NOT_CARRIED, message: routeNotCarried }] : [])];
          return c.json({
            ...stagedPullView(staged.item),
            ...(staged.bodyNotSaved ? { createWarning: { code: "qitem_body_not_saved", message: `qitem ${mintedId} is already staged with a different body. The supplied body was not saved; the existing stage is returned unchanged.` } } : {}),
            ...(advisories.length ? { advisories } : {}),
          }, 202);
        } catch (err) {
          return errorResponse(c, err);
        }
      }
      // #3018: relay this daemon's resolved sender (relayedSenderHeaders), so the host that keeps the
      // record writes a relayed actor instead of falling back to a bare body claim.
      const fwd = await forwardQueueWrite(routed, body.hostId, "/api/queue/create", forwardBody, true, forwardMarkerHeaders(createForwardMarker));
      if (!fwd.ok) return fwd.response;
      const skippedScope = skippedCreateScopeAdvisory(body.tags);
      const payload = fwd.payload;
      // A same-id retry returns the row the receiver already stored: say the route wasn't carried only when it has none.
      const returnedRoute = isObjectRecord(payload) && typeof payload.returnRoute === "string";
      const added = [...(skippedScope ? [toCreateScopeAdvisory(skippedScope)] : []),
        ...(routeNotCarried && !returnedRoute ? [{ code: RETURN_ROUTE_NOT_CARRIED, message: routeNotCarried }] : [])];
      if (!parkRequested) {
        if (!isObjectRecord(payload)) return c.json(payload, fwd.status as 200);
        const { parkWarning: _parkWarning, ...ordinaryCreate } = payload;
        const existingAdvisories = Array.isArray(ordinaryCreate.advisories) ? ordinaryCreate.advisories : [];
        return added.length
          ? c.json({ ...ordinaryCreate, advisories: [...existingAdvisories, ...added] }, fwd.status as 200)
          : c.json(ordinaryCreate, fwd.status as 200);
      }

      const responseStatus = (fwd.status === 204 ? 200 : fwd.status) as 200;
      if (!isObjectRecord(payload)) return c.json(payload, responseStatus);
      const outputRow = payload;
      const existingAdvisories = Array.isArray(outputRow.advisories) ? outputRow.advisories : [];
      const requestedBlocker = typeof body.blockedOn === "string" ? body.blockedOn : null;
      const requestedWakeAfter = typeof body.wakeAfterSeconds === "number" ? body.wakeAfterSeconds : null;
      const receivedParkWarning = isObjectRecord(outputRow.parkWarning) ? outputRow.parkWarning : undefined;
      const hasParkWarning = Object.prototype.hasOwnProperty.call(outputRow, "parkWarning");
      const malformedParkWarning = hasParkWarning && outputRow.parkWarning !== null && !isObjectRecord(outputRow.parkWarning);
      const bodyNotSaved = isObjectRecord(outputRow.createWarning) && outputRow.createWarning.code === "qitem_body_not_saved";
      const hasDirectConfirmation = !bodyNotSaved && !malformedParkWarning && hasParkWarning
        && outputRow.parkWarning === null
        && rowConfirmsPark(outputRow, requestedBlocker, null);
      const parkConfirmed = !bodyNotSaved && !malformedParkWarning
        && (rowConfirmsPark(outputRow, requestedBlocker, requestedWakeAfter) || hasDirectConfirmation);
      const timerUnconfirmed = requestedWakeAfter !== null
        && rowConfirmsPark(outputRow, requestedBlocker, null)
        && !parkConfirmed;
      const extraWarning = [
        bodyNotSaved ? "The supplied body was not saved. The requested park is not confirmed." : "",
        timerUnconfirmed ? "The requested timer is not confirmed by the receiving daemon." : "",
      ].filter(Boolean).join(" ");
      const parkWarning = receivedParkWarning ?? (parkConfirmed ? undefined : unconfirmedParkWarning(
        outputRow.state,
        extraWarning || undefined,
      ));
      return c.json({
        ...outputRow,
        ...(parkWarning ? { parkWarning } : { parkWarning: null }),
        ...(added.length ? { advisories: [...existingAdvisories, ...added] } : {}),
      }, responseStatus);
    }

    // A create that starts parked on another host's item reads it first, as a park does. Its refusal is answered below,
    // only for a row this create would make: a same-id retry gets the stored row back, as with a local blocker.
    const remoteBlocker = await remoteBlockerParkCheck(c, body.blockedOn);
    try {
      const fence = classificationRefusal(c, sourceSession, body.classificationBinding);
      if (fence) return fence;
      // Work given out without a named route inherits only from unambiguous work in progress (return-route.ts).
      // Delegation after parking the goal must name its recorded route; missing or conflicting routes never block creation.
      const repo = getRepo(c); const db = repo.db;
      // A person's conversation: an address OpenRig issued, or one that named itself as its work's route and is no seat
      // (QueueRepository's own reading, as the stuck sweep uses). Its own address is the person's route.
      const isConversation = (address: string) => repo.isIssuedConversation(address) || repo.isSelfRoutedConversation(address);
      if (requestedRoute === undefined && !route) {
        const inherited = inheritedReturnRoute(db, sourceSession, body.destinationSession!, isConversation(sourceSession));
        if (inherited) route = { address: inherited, basis: "inherited" };
      }
      // A proven local create: a client on this machine that named its seat in the sender header, not a forwarded create
      // (the cross-host tag) or one whose sender names another host. Read here for the fallback, and below for its sender.
      const relayedBy = c.req.header(RELAY_HEADER)?.trim();
      const forwarded = (body.tags ?? []).includes(CROSS_HOST_TAG);
      // A session naming another host than this one (a create through a loopback tunnel, say) isn't this host's own.
      const namedHost = transportSenderSession(c)?.split("@")[2];
      const provenLocal = fromLocalClient(c) && !forwarded && !!transportSenderSession(c) && !(namedHost && namedHost !== getSelfHostId());
      // The order is a named route, then the work the caller holds, then a fallback the caller asks for: `self`
      // takes its own address when that's an agent's queue address and no person's (a front door's seat, which lists its
      // items). For a proven local create; or for a sender naming another host, with a known origin, which can't be a seat
      // of this host's: its fallback goes back to that host, as the same item's pulled copy does. A pushed or forwarded
      // create with a bare sender could name another team's same-named seat here, so it gets none. Anything else leaves the
      // create with no route, as before; the fallback never refuses.
      const senderHost = splitRoute(sourceSession).host;
      const namesAnotherHost = !!senderHost && senderHost !== getSelfHostId() && c.req.header(ORIGIN_UNKNOWN_HEADER) !== "true";
      if (requestedRoute === undefined && !route && body.returnRouteFallback === "self" && (provenLocal || namesAnotherHost) && isRouteAddress(sourceSession)) {
        let person = true;
        try { person = repo.isHumanDestination(sourceSession); } catch { /* unreadable registry: no fallback */ }
        if (!person) route = { address: sourceSession, basis: "caller" };
      }
      // A seat that names its own address (`self`, or itself by name) while it holds a person's conversation's work keeps it,
      // as named: that may be the person's choice. The create says whose route it isn't, so a seat that only wanted the
      // result back can retire it with its receiver and create a replacement naming the goal's route, asking for the result by handoff.
      const ownAddressOver = route && route.address === sourceSession && !isConversation(sourceSession)
        ? heldWorkReturnRoute(db, sourceSession, body.destinationSession!, false) : null;
      const personRouteNotTaken = ownAddressOver && isConversation(ownAddressOver) ? ownAddressOver : null;
      let created: boolean | undefined;
      // #3269: the daemon that sent a create with its own id: the one that relayed it, or this host for a proven local create
      // (a client on this machine that named its seat in the sender header, not a forwarded create). It is recorded with the
      // row, so a pull of the same item from the same sender later is matched to it. Anything else is unknown (null): a
      // request marked origin-unknown, whoever relayed it, a forward that reached this machine through a tunnel (it carries
      // the cross-host tag), or a bare body claim.
      // A relay that carries origin-unknown provenance without the flag, or claimed provenance (a relay of a relay, where
      // the relay names only the last hop), has no known sender either.
      const carriedProvenance = c.req.header(IDENTITY_PROVENANCE_HEADER)?.trim();
      // A cross-host handoff's successor names the daemon that minted its id. That daemon is its sender whether or not the
      // caller's identity was proven (origin-unknown included), so a re-drive is the same sender's retry here and finds the
      // one successor. Only for a successor-shaped create from another host: the id the source derives, the cross-host tag
      // and a chain of record; never this host's own id, or a relay that names another daemon. Only the sender changes:
      // the source and provenance stay as sent. As with a relay, it also maps the create's reply and lineage ids.
      const mintedBy = c.req.header(MINTED_BY_HEADER)?.trim();
      const mintedSender = mintedBy && mintedBy !== getSelfHostId() && (!relayedBy || relayedBy === mintedBy) && forwarded
        && typeof body.qitemId === "string" && CROSS_HOST_SUCCESSOR_ID.test(body.qitemId)
        && Array.isArray(body.chainOfRecord) && body.chainOfRecord.some((id) => typeof id === "string" && id.trim().length > 0)
        ? mintedBy : null;
      const createSender = (c.req.header(ORIGIN_UNKNOWN_HEADER) === "true" ? null
        : relayedBy ? (carriedProvenance === "origin-unknown:v1" || carriedProvenance === "claimed:v1" ? null : relayedBy)
        : provenLocal ? getSelfHostId()
        : null) ?? mintedSender;
      // #3269: the digest a pull of the same staged item carries (the create body as received and its carried
      // provenance), so a push and a pull of one item from one sender match only when they're identical.
      const pushDigest = pullPayloadDigest({ create: JSON.parse(receivedBody) as Record<string, unknown>, carriedProvenance: carriedProvenance || null });
      // A caller on this machine whose sender isn't proven is this host's own; any other unproven sender, including a
      // session naming another host, is another host's whose identity is unknown.
      const sessionHost = transportSenderSession(c)?.split("@")[2];
      const originUnknown = c.req.header(ORIGIN_UNKNOWN_HEADER) === "true";
      const pushSender: PushSender = { hostId: createSender, provenLocal: provenLocal && !originUnknown,
        localCaller: fromLocalCaller(c) && !forwarded && !originUnknown
          && !(sessionHost && sessionHost !== getSelfHostId()),
        selfHostId: getSelfHostId(), digest: pushDigest, keepsId: lateAnswerRecipient !== undefined };
      // A reply or lineage id from a known sender names that sender's own item: through its receipt when the item moved to
      // another id here. A receipt whose item is gone links nothing (another row may hold the id), and the reply arrives
      // without the link, named in a tag. So does a human update from another host replying to its own item that was erased
      // here under its id (#4345): the erased-id marker names this sender, and no row under the id can be that item.
      // Otherwise the id is read as a local id, as before (and a replyTo on anything but a human update is refused).
      let unresolvedReplyTo: string | null = null;
      if (createSender !== null) {
        // #4345 item 10: under this host's own id, a row there that is the other create's (a seat's for a relay, a relay's
        // for a seat) is never this sender's item: an id that names only it maps to nothing here.
        // An id this host holds anything under for itself (a row with this host as origin, or a receipt of either kind)
        // that isn't this side's own item is the other side's, or can't be shown to be this side's: it maps to nothing.
        // A row with no recorded sender that a seat's create takes (a local create here against it keeps the ordinary
        // retry rule, decidePush) is the seat's reference too, as its create would read it.
        const seatTakesRow = (id: string) => pushSender.provenLocal && itemOrigin(db, id) === null
          && !!db.prepare("SELECT 1 FROM queue_items WHERE qitem_id = ?").get(id) && !rowCameFromAnotherHost(db, id);
        const otherSide = (id: string) => createSender === getSelfHostId() && !seatTakesRow(id)
          && (itemOrigin(db, id)?.senderHostId === createSender || holdsReceiptUnder(db, createSender, id));
        const mapped = (id: string) => {
          const own = senderLocalItem(db, id, createSender, pushSender.provenLocal);
          // A gone item links nothing. One gone from under the sender's own id (its pushed row a pull adopted, #4345) is the
          // erased case below: a replyTo on anything but a human update is still refused.
          if (own) return own.present ? own.localQitemId : own.localQitemId !== id || body.humanIntent === "update" ? null : id;
          if (body.humanIntent === "update" && otherSide(id)) return null;
          return body.humanIntent === "update" && createSender !== getSelfHostId() && erasedFromSender(db, id, createSender) ? null : id;
        };
        if (typeof body.replyTo === "string" && body.replyTo) {
          const replyTo = mapped(body.replyTo);
          if (replyTo === null) unresolvedReplyTo = body.replyTo;
          body.replyTo = replyTo;
        }
        // Lineage keeps the moved item's id even when it is gone here: never the other row that holds the sender's id.
        if (Array.isArray(body.chainOfRecord)) {
          // An id that names only the other create's row here is kept qualified by its sender (`pushed:<host>:<id>`), as a
          // pull keeps an unmapped one, so no lineage check reads it as that row.
          body.chainOfRecord = body.chainOfRecord.map((id) => typeof id === "string"
            ? senderLocalItem(db, id, createSender, pushSender.provenLocal)?.localQitemId ?? (otherSide(id) ? `pushed:${createSender}:${id}` : id) : id);
        }
        if (unresolvedReplyTo) body.tags = [...(body.tags ?? []), `${REPLY_TO_UNRESOLVED_TAG}${unresolvedReplyTo}`];
      }
      let possibleDuplicateOf: string[] = [];
      // #4345: items pulled here under this id through an entry that declares this push's sender, from a sender that
      // reported another id, beside the row this answer returns: named for information only.
      // Information only: a failed read leaves the committed answer as it is.
      const possibleMatchesBeside = (returnedId: string): string[] => {
        if (!createId || createSender === null || createSender === getSelfHostId()) return [];
        try {
          const registryLoader = (c.get("hostRegistryLoader" as never) as (() => ReturnType<typeof loadHostRegistry>) | undefined) ?? loadHostRegistry;
          const reg = registryLoader();
          const pullEntries = reg.ok ? reg.registry.hosts.filter((h) => h.hostId === createSender).map((h) => h.id) : [];
          return pullEntries.length === 0 ? [] : possibleMatchesUnderId(db, createId, returnedId, { sender: createSender, pullEntries });
        } catch {
          return [];
        }
      };
      let decision: PushDecision | null = null;
      let finalId = createId;
      let item!: Awaited<ReturnType<QueueRepository["create"]>>;
      const routeAsAsked = route;
      for (let attempt = 0; ; attempt += 1) {
        // Decided before the write, and again inside its transaction: a push or pull of the same id between the two
        // decides again (once), so the receipt's unique index never has to answer for it.
        decision = createId ? decidePush(db, createId, pushSender) : null;
        if (decision?.kind === "refuse") {
          throw new QueueRepositoryError(decision.code, decision.message, { qitemId: createId, ...(decision.localQitemId ? { localQitemId: decision.localQitemId } : {}),
            ...(decision.matchUnchecked && decision.localQitemId ? { advisories: [receiptMatchUncheckedAdvisory(createId!, decision.localQitemId)] } : {}) });
        }
        if (decision?.kind === "answer") {
          // This sender's item already arrived by pull, with the same content: it is the answer, and nothing is made.
          const existing = repo.getById(decision.localQitemId)!;
          const possibleMatchOf = possibleMatchesBeside(existing.qitemId);
          c.header("X-OpenRig-Queue-Created", "0");
          return c.json({ ...existing, senderQitemId: createId, advisories: [
            ...(possibleMatchOf.length > 0 ? [{ code: "possible_match", message: possibleMatchMessage(createId!, possibleMatchOf, createSender!) }] : []),
            { code: "qitem_id_reassigned", message: reassignedMessage(createId!, existing.qitemId, false) },
            ...(decision.matchUnchecked ? [{ code: "receipt_match_unchecked", message: receiptMatchUncheckedMessage(createId!, existing.qitemId) }] : []),
            ...(decision.originUnchecked ? [{ code: "push_origin_unchecked", message: originUncheckedMessage(createId!) }] : [])] }, 201);
        }
        finalId = decision?.kind === "retry-at" ? decision.localQitemId : decision?.kind === "reassign" ? newLocalQitemId() : createId;
        // An issued route from the create's id follows the item to its own id, so two senders' items don't share one.
        route = routeAsAsked;
        if (finalId !== createId && route && route.basis === "issued" && requestedRoute === "auto" && route.address === issuedReturnAddress(createId!)) {
          route = { ...route, address: issuedReturnAddress(finalId!) };
        }
        if (remoteBlocker && "refusal" in remoteBlocker && !(finalId && db.prepare("SELECT 1 FROM queue_items WHERE qitem_id = ?").get(finalId))) {
          return remoteBlocker.refusal;
        }
        const decided = decision;
        // The blocker's read above was awaited: a runtime switch may have retired this occupant meanwhile.
        if (parseHostBlockerRef(body.blockedOn)) { const held = switchCustody(c, sourceSession); if (held) return held; }
        const openRigSent = sentByOpenRig(sourceSession);
        try {
          item = await getRepo(c).create({
          qitemId: finalId,
          sourceSession,
          destinationSession: body.destinationSession!, // required by createInputRefusal
          body: body.body!,
          priority: body.priority,
          tier: body.tier,
          tags: withRouteNotCarriedTag(body.tags, routeNotKept),
          expiresAt: body.expiresAt,
          blockedOn: typeof body.blockedOn === "string" ? body.blockedOn : undefined,
          wakeAfterSeconds: body.wakeAfterSeconds,
          chainOfRecord: body.chainOfRecord,
          targetRepo: body.targetRepo,
          humanIntent: body.humanIntent,
          humanAlert: body.humanAlert,
          humanDetail: body.humanDetail,
          replyTo: body.replyTo,
          humanQuestions: body.humanQuestions,
          summary: body.summary,
          evidenceRef: body.evidenceRef,
          evidenceRefRoots: evidenceRefRootsFrom(c),
          nudge: (body as { nudge?: boolean }).nudge,
          // A row OpenRig itself sent is woken as OpenRig's (sentByOpenRig).
          ...(openRigSent ? { wakeTrigger: "openrig" as const } : {}),
          wakeWindow: !openRigSent, // #4490: an agent's own row may share its destination's wake window
          ...recorded, // P21 §4 era-stamp, plus the MCP adapter's caller on a direct attributed request (principal:v1)
          ...(typeof lateAnswerRecipient === "string" ? { lateAnswerRecipient } : {}),
          ...(answerConversation ? { answerConversation } : {}),
          ...(route ? { returnRoute: route.address, returnRouteBasis: route.basis } : {}),
        }, createId ? () => {
            // #3269: an id staged on this host for a pull receiver isn't also made a queue row by this route (staging refuses
            // the reverse; internal repository creates and queue transfer don't check it).
            if (getStagedPull(getRepo(c).db, createId)) {
              throw new QueueRepositoryError("qitem_id_reuse", `qitem ${createId} is staged on this host for a pull receiver; it is not also a queue row`, { qitemId: createId });
            }
            if (!samePushDecision(decidePush(getRepo(c).db, createId, pushSender), decided!)) throw new PushDecisionChanged();
            if (decided!.kind === "retry-scrubbed-local") return "retry-scrubbed-local";
            possibleDuplicateOf = decided!.kind === "as-is" || decided!.kind === "reassign" ? decided!.possibleDuplicateOf : [];
            if (decided!.kind === "reassign") {
              recordPushReceipt(getRepo(c).db, finalId!, createId, createSender, pushDigest, new Date(), body.replyTo ?? null, pushReceiptKind(pushSender));
            } else if (decided!.kind === "as-is" && createSender !== null) {
              const provenSender = (relayedBy && createSender === relayedBy) || createSender === mintedSender;
              recordItemOrigin(getRepo(c).db, createId, createSender, provenSender ? pushDigest
                : pushSender.provenLocal ? LOCAL_CREATE_ORIGIN_DIGEST : null);
              // #4345: this sender's earlier pulled replies waiting for this id are linked to it, as a receipt would link them.
              if (provenSender) linkRepliesToPushedItem(getRepo(c).db, createId, createSender, body.replyTo ?? null);
            }
          } : undefined, (value) => { created = value; });
          break;
        } catch (err) {
          if (err instanceof PushDecisionChanged && attempt === 0) continue;
          if (err instanceof PushDecisionChanged) {
            throw new QueueRepositoryError("qitem_id_held", `qitem ${createId} changed hands while this create was saved; nothing was saved, retry it`, { qitemId: createId });
          }
          // A seat's create followed an older receipt to an item, and the repository refused the retry (other endpoints): say so.
          if (err instanceof QueueRepositoryError && err.code === "qitem_id_reuse" && decided?.kind === "retry-at" && decided.matchUnchecked) {
            throw new QueueRepositoryError(err.code, `${err.message.replace(/\.?$/, ".")} ${RECEIPT_MATCH_UNCHECKED_NOTE}`,
              { ...(err.meta ?? {}), advisories: [receiptMatchUncheckedAdvisory(createId!, decided.localQitemId)] });
          }
          // #4345 item 10: today's rule refused the create against what was recorded before this host told a seat's create
          // from a relay's under its id; the refusal says the match couldn't be checked.
          if (err instanceof QueueRepositoryError && err.code === "qitem_id_reuse" && decision && "originUnchecked" in decision && decision.originUnchecked) {
            throw new QueueRepositoryError(err.code, `${err.message}. ${originUncheckedMessage(createId!)}`, err.meta);
          }
          throw err;
        }
      }
      // Response metadata only: CLI row JSON and same-id retry behavior stay unchanged.
      if (created !== undefined) c.header("X-OpenRig-Queue-Created", created ? "1" : "0");
      let responseItem = item;
      let parkWarning: Record<string, unknown> | undefined = item.parkWarning;
      let parkConfirmed = false;
      if (parkRequested) {
        try {
          const snapshot = getRepo(c).getParkSnapshot(item.qitemId);
          if (snapshot.item) {
            responseItem = {
              ...snapshot.item,
              ...(item.createWarning ? { createWarning: item.createWarning } : {}),
              ...(item.parkWarning ? { parkWarning: item.parkWarning } : {}),
            };
            const requestedBlocker = typeof body.blockedOn === "string" ? body.blockedOn : null;
            // Only a live one-shot timer confirms --wake-after: a re-park can replace it with a repeating timer
            // (owned by the stuck sweep) on the same blocker and interval before this snapshot.
            const timerConfirmed = body.wakeAfterSeconds == null
              || (snapshot.wake?.kind === "timer" && snapshot.wake.live && snapshot.wake.recoveryOwner === undefined
                && snapshot.wake.intervalSeconds === body.wakeAfterSeconds);
            parkConfirmed = item.createWarning?.code !== "qitem_body_not_saved"
              && responseItem.state === "blocked"
              && responseItem.blockedOn === requestedBlocker
              && timerConfirmed;
            if (!parkConfirmed && !parkWarning) parkWarning = unconfirmedParkWarning(responseItem.state);
          } else if (!parkWarning) {
            parkWarning = {
              code: "qitem_park_not_confirmed",
              message: "The row was created, but the daemon could not read its current park status. Check this row by its ID before retrying.",
            };
          }
        } catch {
          // The write already committed. A failed read adds a warning and never repeats the create.
          parkWarning ??= {
            code: "qitem_park_not_confirmed",
            message: "The row was created, but the daemon could not read its current park status. Check this row by its ID before retrying.",
          };
        }
      }
      const scopeAdvisory = !(body.tags ?? []).includes(CROSS_HOST_TAG) ? createScopeAdvisory(c, responseItem.tags) : null;
      const possibleMatchOf = possibleMatchesBeside(responseItem.qitemId).filter((id) => !possibleDuplicateOf.includes(id));
      const advisories = [destinationAdvisory(c, responseItem.destinationSession), reachabilityAdvisory(c, responseItem),
        sharedChannelAskAdvisory(responseItem.destinationSession, body.humanIntent), scopeAdvisory,
        parkRequested ? parkWithoutWakeAdvisory(responseItem, remoteBlocker) : null,
        parkRequested ? remoteBlockerUnknownAdvisory(getRepo(c), responseItem, remoteBlocker) : null,
        // A same-id retry returns the stored row unchanged: say the route wasn't kept only when that row has none.
        routeNotKept && !responseItem.returnRoute ? { code: RETURN_ROUTE_NOT_CARRIED, message: routeNotKept } : null,
        personRouteNotTaken && responseItem.returnRoute === sourceSession
          ? { code: RETURN_ROUTE_OWN_ADDRESS, message: ownAddressRouteMessage(sourceSession, personRouteNotTaken) } : null,
        created === true && possibleDuplicateOf.length > 0 ? { code: "possible_duplicate", message: possibleDuplicateMessage(createId!, possibleDuplicateOf, finalId) } : null,
        possibleMatchOf.length > 0 ? { code: "possible_match", message: possibleMatchMessage(createId!, possibleMatchOf, createSender!) } : null,
        // #4345: a row or receipt under this host's own id from before it told a seat's create from a relayed one.
        decision && "originUnchecked" in decision && decision.originUnchecked
          ? { code: "push_origin_unchecked", message: originUncheckedMessage(createId!) } : null,
        // The item is here under another id than its sender's: say which, on the first delivery and on every retry.
        finalId !== createId && !(created === true && possibleDuplicateOf.length > 0)
          ? { code: "qitem_id_reassigned", message: reassignedMessage(createId!, finalId!, created === true) } : null,
        decision?.kind === "retry-at" && decision.matchUnchecked
          ? { code: "receipt_match_unchecked", message: receiptMatchUncheckedMessage(createId!, finalId!) } : null,
        codexConfigAdvisory(c, () => isConversation(responseItem.sourceSession))].filter(Boolean);
      // Read the late-answer status from the row this response returns: a park snapshot can be newer than the create.
      const lateAnswer = getRepo(c).lateAnswerStatus(responseItem);
      const membership = answerConversation ? answerQuestionMembership(getRepo(c).db, responseItem.qitemId) : undefined;
      return c.json({
        ...responseItem,
        ...(finalId !== createId ? { senderQitemId: createId } : {}),
        ...(lateAnswer ? { lateAnswer } : {}),
        ...(membership ? { answerConversation: membership } : {}),
        ...(parkRequested ? { parkWarning: parkConfirmed && !parkWarning ? null : parkWarning } : {}),
        // Only a park on another host's item: its timer or watchdog is the one wake with a deadline while that host can't be read.
        ...(parkRequested && parseHostBlockerRef(responseItem.blockedOn) ? { backstopArmed: backstopArmed(getRepo(c), responseItem.qitemId) } : {}),
        ...(advisories.length ? { advisories } : {}),
        // Whether this work's creator is the person's conversation, for the receipt's no-wake advice: one OpenRig issued an
        // address, or one it reads as a conversation. A seat that names a route isn't.
        ...(responseItem.returnRoute ? { sourceIsConversation: responseItem.returnRouteBasis === "issued"
          || responseItem.returnRouteBasis === "issued-actor" || isConversation(responseItem.sourceSession) } : {}),
      }, 201);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // #3269 — queue delivery pulled over SSH (domain/queue-pull.ts; docs/reference/queue-pull.md). The receiving host
  // reaches a sender through `rig` run over its own SSH access, so these routes take a client on this machine: another
  // host's daemon, a proxy or an MCP HTTP caller can't list, clear or inject pulled work.
  const localPullClient = (c: Context): Response | null => fromLocalClient(c) ? null
    : c.json({ error: "pull_local_client_required", message: "Queue pull routes take a client on this machine (the rig CLI, run here or over SSH)." }, 403);
  // A paired machine also lists and acknowledges its own rows over HTTP: it holds this daemon's operator token (pairing
  // hands it over), which already reaches the whole API. Without a configured operator token these stay local-only.
  const pullReceiverClient = (c: Context): Response | null => {
    const presented = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header("Authorization") ?? "")?.[1];
    return opts.operatorToken && presented && constantTimeEqual(presented, opts.operatorToken) ? null : localPullClient(c);
  };

  // GET /pull/staged — rows staged on this host for a pull receiver (for=<entry id or hostId>), or all of them.
  app.get("/pull/staged", (c) => {
    const refused = pullReceiverClient(c);
    if (refused) return refused;
    const token = c.req.query("for")?.trim();
    const stateParam = c.req.query("state") ?? "awaiting-pull";
    if (!["awaiting-pull", "accepted", "all"].includes(stateParam)) {
      return c.json({ error: "invalid_state", message: "state is awaiting-pull, accepted or all" }, 400);
    }
    let receiver: string | undefined;
    if (token) {
      const resolved = pullReceiverFor(c, token);
      if (!resolved) {
        return c.json({ error: "pull_receiver_unknown", message: `No host in this host's registry named '${token}' receives queue rows by pull (queue_delivery: pull).` }, 404);
      }
      receiver = resolved;
    }
    // A whole number of rows: anything else (1.5, a word) is the caller's error, never passed on to SQLite.
    const limitParam = c.req.query("limit");
    const limit = limitParam === undefined ? 200 : Number(limitParam);
    if (!Number.isInteger(limit) || limit < 1) {
      return c.json({ error: "invalid_limit", message: "limit is a whole number of rows, 1 or more" }, 400);
    }
    const after = c.req.query("after")?.trim() || undefined;
    try {
      const page = listStagedPulls(getRepo(c).db, { receiver, state: stateParam as StagedPullState, limit, after });
      return c.json({
        protocol: QUEUE_PULL_PROTOCOL,
        senderHostId: getSelfHostId(),
        receiver: receiver ?? null,
        items: page.items.map((item) => stagedPullView(item, receiver !== undefined)),
        nextAfter: page.nextAfter,
      });
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // POST /pull/v2/ack — the receiver clears rows it accepted: only rows staged for it, with the digest it was listed, while
  // this daemon still reports the sender id the listing did. The path is new with that check, so an OpenRig without it
  // has no route here and clears nothing.
  app.post("/pull/v2/ack", async (c) => {
    const refused = pullReceiverClient(c);
    if (refused) return refused;
    const raw = await c.req.json<unknown>().catch(() => ({}));
    // A JSON root that isn't an object (null, a list) is invalid input, never read for its fields.
    if (!isObjectRecord(raw)) return c.json({ error: "pull_body_invalid", message: "the request body must be a JSON object" }, 400);
    const body = raw as { for?: unknown; acks?: unknown; expectedSenderHostId?: unknown };
    if (typeof body.for !== "string" || !body.for.trim()) return c.json({ error: "for is required" }, 400);
    // The host id the receiver's listing reported. An acknowledgement clears nothing unless this daemon still reports it:
    // an entry pointed at another daemon since the listing can't clear that daemon's equal items.
    // A listing with no sender id can't bind an acknowledgement to one daemon, so none is taken for it.
    if (typeof body.expectedSenderHostId !== "string" || !body.expectedSenderHostId) {
      return c.json({ error: "expectedSenderHostId is required: the host id the listing reported" }, 400);
    }
    if (body.expectedSenderHostId !== getSelfHostId()) {
      return c.json({ error: "pull_sender_changed", message: `this daemon reports ${getSelfHostId() ?? "no id"}, not ${body.expectedSenderHostId ?? "no id"} as the listing did; nothing was acknowledged` }, 409);
    }
    const receiver = pullReceiverFor(c, body.for.trim());
    if (!receiver) {
      return c.json({ error: "pull_receiver_unknown", message: `No host in this host's registry named '${body.for}' receives queue rows by pull (queue_delivery: pull).` }, 404);
    }
    const acks = Array.isArray(body.acks) ? body.acks : null;
    if (!acks || acks.some((a) => !a || typeof a !== "object" || typeof (a as PullAck).qitemId !== "string" || typeof (a as PullAck).digest !== "string")) {
      return c.json({ error: "acks must be a list of {qitemId, digest, localQitemId?}" }, 400);
    }
    const results = ackStagedPulls(getRepo(c).db, receiver, acks as PullAck[]);
    return c.json({ protocol: QUEUE_PULL_PROTOCOL, senderHostId: getSelfHostId(), receiver, results });
  });

  // POST /pull/staged/push — rows staged here for a receiver that now has an http route (a home this machine dials, paired
  // since): each awaiting row goes over that route through the create path's own forward, as its own create, with its id,
  // sender, recipient, body and options. Only an answer that names the row it made marks the stage accepted; an unknown
  // outcome or a refusal leaves it staged, so running this again sends the same id. The receiver resolves that to the same row
  // when the row's sender was proven here (docs/reference/queue-pull.md, "One sender's item arrives by push and by pull"); each
  // result says whether it was (sameIdReconciles). `for` takes the receiver's registry id or its host id.
  app.post("/pull/staged/push", async (c) => {
    const refused = localPullClient(c);
    if (refused) return refused;
    const raw = await c.req.json<unknown>().catch(() => ({}));
    if (!isObjectRecord(raw) || typeof raw.for !== "string" || !raw.for.trim()) return c.json({ error: "for is required: the receiver the rows were staged for" }, 400);
    const receiver = raw.for.trim();
    if (pullReceiverFor(c, receiver)) {
      return c.json({ error: "pull_receiver_still_pull", message: `'${receiver}' still receives queue rows by pull (queue_delivery: pull), so its rows wait for its pull; nothing was sent.` }, 409);
    }
    const registryLoader = (c.get("hostRegistryLoader" as never) as (() => ReturnType<typeof loadHostRegistry>) | undefined) ?? loadHostRegistry;
    const bindingsLoader = (c.get("hostBindingsLoader" as never) as (() => ReturnType<typeof loadLearnedHostBindings>) | undefined) ?? loadLearnedHostBindings;
    const reg = registryLoader();
    if (!reg.ok) return c.json({ error: "host_registry_unreadable", message: reg.error }, 409);
    const route = resolveQueueWriteHost(reg.registry, receiver, bindingsLoader());
    if (!route.ok) return c.json({ error: "push_route_unknown", message: `no http entry here reaches '${receiver}': ${route.detail}; nothing was sent.` }, 404);
    // Rows are staged under the receiver's registry id, so a host id given here names them through the entry it resolves to.
    const alias = route.host.id;
    const selfId = getSelfHostId();
    if (!selfId) return c.json({ error: "self_host_id_unknown", message: "this daemon doesn't know its own host id yet, so it can't send as the rows' sender; nothing was sent." }, 409);
    const db = getRepo(c).db;
    const results: Array<{ qitemId: string; outcome: "delivered" | "unknown" | "refused"; sameIdReconciles: boolean; remoteQitemId?: string; detail?: string }> = [];
    let after: string | undefined;
    for (;;) {
      const page = listStagedPulls(db, { receiver: alias, state: "awaiting-pull", limit: 200, after });
      for (const listed of page.items) {
        const item = getStagedPull(db, listed.qitemId);
        if (!item || item.state !== "awaiting-pull" || item.payload.scrubbed) continue;
        // The row's own sender, as its stage recorded it: never the caller of this route.
        const provenance = item.payload.carriedProvenance;
        // The receiver resolves a repeat of this id to the row it already made only when it can identify the sender: a
        // create with no proven sender (none recorded, origin-unknown, or claimed from another host) arrives as its own row
        // each time (the receiving create's createSender). The report says so, row by row.
        const sameIdReconciles = provenance !== null && provenance !== "origin-unknown:v1" && provenance !== "claimed:v1";
        const sender: Record<string, string> = provenance === null ? {} : {
          [SENDER_IDENTITY_HEADER]: String(item.payload.create.sourceSession ?? item.sourceSession),
          [RELAY_HEADER]: selfId, via: selfId, [IDENTITY_PROVENANCE_HEADER]: provenance,
          ...(provenance === "origin-unknown:v1" ? { [ORIGIN_UNKNOWN_HEADER]: "true" } : {}),
        };
        const fwd = await forwardQueueWrite(c, alias, "/api/queue/create", item.payload.create, false, sender);
        const made = fwd.ok && isObjectRecord(fwd.payload) && typeof fwd.payload.qitemId === "string" ? fwd.payload.qitemId : null;
        if (made) {
          ackStagedPulls(db, alias, [{ qitemId: item.qitemId, digest: item.digest, localQitemId: made }]);
          results.push({ qitemId: item.qitemId, outcome: "delivered", sameIdReconciles, remoteQitemId: made });
          continue;
        }
        const answer = fwd.ok ? null : await fwd.response.clone().json().catch(() => null) as { failureClass?: string; outcome?: string; detail?: string; error?: string; remoteStatus?: number } | null;
        // A receiver's server error can come after its create committed (the create route's own work after the write runs
        // in the same handler), so it's unknown, like an answer that never came. Only a definite refusal (a 4xx: validation,
        // authentication, conflict) or a send that never left (registry, resolution) reads as refused.
        const serverError = answer?.failureClass === "remote-error" && typeof answer.remoteStatus === "number" && answer.remoteStatus >= 500;
        const unknown = fwd.ok || answer?.failureClass === "unreachable" || answer?.outcome === "indeterminate" || serverError;
        results.push({ qitemId: item.qitemId, outcome: unknown ? "unknown" : "refused", sameIdReconciles,
          detail: fwd.ok ? "the receiver's answer named no row" : (answer?.detail ?? answer?.error ?? "refused") });
      }
      if (!page.nextAfter) break;
      after = page.nextAfter;
    }
    return c.json({ protocol: QUEUE_PULL_PROTOCOL, senderHostId: selfId, receiver: alias, results }, results.every((r) => r.outcome === "delivered") ? 200 : 207);
  });

  // POST /pull/accept — on the receiving host: accept one item `rig queue pull` listed from a registered SSH entry.
  app.post("/pull/accept", async (c) => {
    const refused = localPullClient(c);
    if (refused) return refused;
    const raw = await c.req.json<unknown>().catch(() => ({}));
    if (!isObjectRecord(raw)) return c.json({ error: "pull_body_invalid", message: "the request body must be a JSON object" }, 400);
    const body = raw as { entry?: unknown; senderHostId?: unknown; checkedHostId?: unknown; item?: unknown };
    // #4345: the pull checked at its start that it reached this home's daemon, and names the home it found. Another
    // home's daemon, at the address since that check, refuses before anything is written, so the sender keeps the item.
    // An accept that names no home (an older CLI), or a daemon with no stored identity, is accepted as before, unchecked.
    const checkedHostId = typeof body.checkedHostId === "string" && body.checkedHostId ? body.checkedHostId : null;
    const ownHostId = checkedHostId ? (getRepo(c).db.prepare<[], { hostId: string }>(
      "SELECT host_id AS hostId FROM self_host_identity WHERE singleton = 1").get()?.hostId ?? null) : null;
    if (checkedHostId && ownHostId && checkedHostId !== ownHostId) {
      return c.json({ error: "pull_home_changed", message: `this daemon is home '${ownHostId}', not '${checkedHostId}', which the pull checked at its start; `
        + "another home's daemon took over the address. The item was not accepted and stays staged on the sender." }, 409);
    }
    const item = body.item as { qitemId?: unknown; digest?: unknown; payload?: unknown } | undefined;
    const payload = item?.payload as StagedPullPayload | undefined;
    if (typeof body.entry !== "string" || !item || typeof item.qitemId !== "string" || typeof item.digest !== "string"
      || !payload || typeof payload !== "object" || !payload.create || typeof payload.create !== "object") {
      return c.json({ error: "entry and item {qitemId, digest, payload} are required" }, 400);
    }
    const registryLoader =
      (c.get("hostRegistryLoader" as never) as (() => ReturnType<typeof loadHostRegistry>) | undefined) ??
      loadHostRegistry;
    const reg = registryLoader();
    if (!reg.ok) return c.json({ error: "registry", message: reg.error }, 500);
    const entry = reg.registry.hosts.find((h) => h.id === body.entry);
    if (!entry || (entry.transport !== "ssh" && entry.transport !== "http") || entry.queue_pull !== true) {
      return c.json({ error: "pull_entry_not_opted_in", message: `'${body.entry}' is not an ssh or http entry with queue_pull: true in this host's registry.` }, 400);
    }
    if (pullPayloadDigest(payload) !== item.digest) {
      return c.json({ error: "pull_digest_mismatch", message: `item ${item.qitemId} does not match its digest; it was not accepted.` }, 400);
    }
    const senderHostId = typeof body.senderHostId === "string" && body.senderHostId ? body.senderHostId : null;
    // Attribution is the entry this was pulled from. The sender's own name for itself is kept as provenance; when the
    // entry declares a different hostId that is a configuration finding, not a reason to refuse delivery.
    const mismatch = entry.hostId !== undefined && senderHostId !== entry.hostId;
    // The payload crossed from another host, so each field is checked for its type here rather than trusted: a field of
    // the wrong type refuses the item (not acknowledged, so it stays staged and the pull reports why).
    const create = payload.create;
    const invalid: string[] = [];
    const optional = <T,>(key: string, ok: (v: unknown) => boolean): T | undefined => {
      const v = create[key];
      if (v === undefined || v === null) return undefined;
      if (!ok(v)) { invalid.push(key); return undefined; }
      return v as T;
    };
    const isString = (v: unknown) => typeof v === "string";
    const isStringList = (v: unknown) => Array.isArray(v) && v.every((s) => typeof s === "string");
    const rawSource = create.sourceSession;
    // The forms staging keeps: a bare name (a sender that couldn't qualify it, forwarded as is by a push too),
    // member@rig, and member@rig@host.
    if (typeof rawSource !== "string" || !/^[^@\s]+(@[^@\s]+){0,2}$/.test(rawSource)) invalid.push("sourceSession");
    const destination = optional<string>("destinationSession", isString);
    const text = optional<string>("body", isString);
    const fields = {
      priority: optional<QueuePriority>("priority", isString),
      tier: optional<string>("tier", isString),
      tags: optional<string[]>("tags", isStringList),
      expiresAt: optional<string>("expiresAt", isString),
      chainOfRecord: optional<string[]>("chainOfRecord", isStringList),
      targetRepo: optional<string>("targetRepo", isString),
      humanIntent: optional<"decision" | "update">("humanIntent", (v) => v === "decision" || v === "update"),
      humanAlert: optional<boolean>("humanAlert", (v) => typeof v === "boolean"),
      humanDetail: optional<string>("humanDetail", isString),
      replyTo: optional<string>("replyTo", isString),
      humanQuestions: optional<HumanQuestion[]>("humanQuestions", Array.isArray), // shape validated by the repository
      summary: optional<string>("summary", isString),
      evidenceRef: optional<string>("evidenceRef", isString),
      nudge: optional<boolean>("nudge", (v) => typeof v === "boolean"),
      returnRoute: optional<string>("returnRoute", isString),
      returnRouteFallback: optional<string>("returnRouteFallback", isString),
    };
    // A park isn't carried by pull (staging refuses it); an item staged with one by an earlier build is refused here too,
    // so it never arrives without its blocker or timer.
    if (create.blockedOn != null || create.wakeAfterSeconds != null) {
      return c.json({ error: "pull_park_unsupported", message: `item ${item.qitemId} asks for a park (blockedOn or wakeAfterSeconds), which pull doesn't carry; it was not accepted and stays staged on the sender.` }, 400);
    }
    if (invalid.length > 0) {
      return c.json({ error: "pull_payload_invalid", message: `item ${item.qitemId} has invalid ${invalid.join(", ")}; it was not accepted and stays staged on the sender.` }, 400);
    }
    const sourceSession = attributeToEntry(rawSource as string, senderHostId, entry.id);
    const carried = payload.carriedProvenance;
    const identityProvenance = carried === "origin-unknown:v1" ? carried : carried === "transport:v1" ? "relay:v1" : "claimed:v1";
    // A carried return route names the entry as its source does, and is kept only when it is a queue address.
    const attributedRoute = fields.returnRoute ? attributeToEntry(fields.returnRoute, senderHostId, entry.id) : null;
    const route = attributedRoute && isRouteAddress(attributedRoute) ? attributedRoute : null;
    // The sender's fallback (`self`, a front door's seat), as a push's receiver applies it: only when the create carries no
    // route, the sender is an agent's queue address and no person's, and its origin is known (an unknown one's name may be
    // another seat's here).
    let fallback: string | null = null;
    if (!fields.returnRoute && fields.returnRouteFallback === "self" && identityProvenance !== "origin-unknown:v1"
      && isRouteAddress(sourceSession)) {
      let person = true;
      try { person = getRepo(c).isHumanDestination(sourceSession); } catch { /* unreadable registry: no fallback */ }
      if (!person) fallback = sourceSession;
    }
    // The sender names its own ids. A replyTo is kept only as the local row this entry's receipts map it to; one that
    // maps to nothing is dropped (and named in a tag), never read as an unrelated local row with the same id.
    const replyTo = fields.replyTo ? resolvePulledReference(getRepo(c).db, fields.replyTo, senderHostId) : null;
    // The lineage names the sender's ids too. Each one maps the same way; one that maps to nothing is kept qualified by the
    // entry (`pulled:<entry>:<id>`), so no lineage check here ever reads it as an unrelated local row with that id.
    const chainOfRecord = fields.chainOfRecord?.map((id) => resolvePulledReference(getRepo(c).db, id, senderHostId) ?? `pulled:${entry.id}:${id}`);
    // The tags this host writes for a pulled row (and the sweep's own) come only from this host.
    const reservedPrefixes = ["pulled-from:", "pull-remote-id:", "pull-sender-host:", "pull-reply-to-unresolved:", REPLY_TO_UNRESOLVED_TAG, "stuck-sweep"];
    const reserved = (t: string): boolean =>
      t === "pull-sender-mismatch" || reservedPrefixes.some((p) => t.startsWith(p)) || isConversationKeyTag(t);
    const tags = withRouteNotCarriedTag([
      ...(fields.tags ?? []).filter((t) => !reserved(t)),
      `pulled-from:${entry.id}`,
      `pull-remote-id:${item.qitemId}`,
      ...(senderHostId ? [`pull-sender-host:${senderHostId}`] : []),
      ...(mismatch ? ["pull-sender-mismatch"] : []),
      ...(fields.replyTo && !replyTo ? [`pull-reply-to-unresolved:${fields.replyTo}`] : []),
    ], attributedRoute && !route ? routeNotCarriedMessage(attributedRoute) : null)!;
    // The fallback is read above, never stored as a field of the row.
    const { returnRouteFallback: _fallback, ...createFields } = fields;
    const createBody = { destinationSession: destination, body: text, targetRepo: fields.targetRepo };
    const inputRefusal = createInputRefusal(c, sourceSession, createBody);
    if (inputRefusal) return inputRefusal;
    // The optional write check (off unless queue.write_check is set): accepting a pulled item is this receiver's own write,
    // checked on the values it has normalized (the source and return route attributed to the entry, the lineage it resolved,
    // its own tags), never as the sender wrote them. A refusal leaves the item staged on the sender.
    const acceptCheck = await writeCheckGate(c, { op: "queue.pull_accept", route: "/api/queue/pull/accept",
      actor: { session: sourceSession, signed: false, provenance: identityProvenance },
      target: { destinationSession: destination ?? null, remoteQitemId: item.qitemId },
      fields: { destination: destination ?? null, sourceSession, returnRoute: route ?? fallback ?? null, chainOfRecord: chainOfRecord ?? null,
        tags, summary: fields.summary ?? null, body: text ?? null, priority: fields.priority ?? null, replyTo: replyTo ?? null },
      forwardedFrom: { entry: entry.id, senderHostId, hostIdMatches: !mismatch }, outerRow: null });
    if (acceptCheck.kind === "refused") {
      const refused = await acceptCheck.response.clone().json().catch(() => null) as Record<string, unknown> | null;
      return c.json({ ...(refused ?? {}), message: `${typeof refused?.message === "string" ? refused.message : "refused by the write check"}. `
        + "The item was not accepted and stays staged on the sender." }, 409);
    }
    try {
      const result = await acceptPulledItem(getRepo(c), {
        senderEntry: entry.id,
        senderHostId,
        originalSourceSession: rawSource as string,
        remoteQitemId: item.qitemId,
        digest: item.digest,
        ...(fields.replyTo && !replyTo && fields.humanIntent === "update" ? { unresolvedReplyTo: fields.replyTo } : {}),
        create: {
          ...createFields,
          returnRoute: undefined,
          sourceSession,
          destinationSession: destination!,
          body: text!,
          tags,
          // Pulled as pushed: a row OpenRig itself sent is woken as OpenRig's (sentByOpenRig).
          ...(sentByOpenRig(sourceSession) ? { wakeTrigger: "openrig" as const } : {}),
          replyTo: replyTo ?? undefined,
          chainOfRecord,
          // A path the sender named is origin information: with no root grant here it never reads a file on this host.
          ...(fields.evidenceRef ? { evidenceRefRoots: [] } : {}),
          identityProvenance,
          ...(route ? { returnRoute: route, returnRouteBasis: carriedRouteBasis(route, create.returnRouteBasis) }
            : fallback ? { returnRoute: fallback, returnRouteBasis: "caller" as const } : {}),
        },
      });
      // The finding says what happened to this item: delivered, here already, or not delivered (a conflict).
      const outcomeText = result.outcome === "accepted" ? `The item was delivered and attributed to '${entry.id}'`
        : result.outcome === "already-accepted" ? `The item was already here as ${result.localQitemId}`
        : "The item was not delivered: it is a conflict (see the message)";
      const finding = mismatch
        ? { code: "pull_sender_mismatch", message: `Entry '${entry.id}' declares hostId '${entry.hostId}', but the sender reported '${senderHostId ?? "no id"}'. ${outcomeText}; check the entry.` }
        : null;
      const duplicate = result.outcome === "accepted" && result.possibleDuplicateOf
        ? { possibleDuplicate: { code: "possible_duplicate", message: possibleDuplicateMessage(item.qitemId, result.possibleDuplicateOf) } } : {};
      // #4345: the entry's declared host's own item under this id, beside this one from a sender that reported another id:
      // named for information only.
      // Information only: a failed read leaves the committed answer as it is.
      let matches: string[] = [];
      if (mismatch && entry.hostId !== undefined && result.outcome !== "conflict") {
        try {
          matches = possibleMatchesUnderId(getRepo(c).db, item.qitemId, result.localQitemId, { declaredSender: entry.hostId })
            .filter((id) => !(result.outcome === "accepted" && result.possibleDuplicateOf?.includes(id)));
        } catch {
          matches = [];
        }
      }
      const match = matches.length > 0
        ? { possibleMatchOf: matches, possibleMatch: { code: "possible_match", message: possibleMatchMessage(item.qitemId, matches, entry.hostId!) } } : {};
      return c.json({ ...result, ...duplicate, ...match, ...(finding ? { configFinding: finding } : {}),
        ...(checkedHostId && ownHostId ? { checkedHostMatched: true } : {}) }, result.outcome === "conflict" ? 409 : 200);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // POST /erase — queue erasure in one exact scope: account deletion (members, the account's recorded sessions),
  // explicit ids (a ledger's reapply after a restore), or the routine closed-work windows from this daemon's settings,
  // run now. A dry run unless apply is true. domain/queue-erasure.ts; docs/reference/queue-erasure.md.
  app.post("/erase", async (c) => {
    const body = await c.req.json<{ members?: unknown; rig?: unknown; ids?: unknown; action?: unknown; routine?: unknown; apply?: unknown; actorSession?: string }>()
      .catch(() => ({} as never));
    const identity = requireSenderIdentity(c, { verb: "queue erase", bodyClaim: body.actorSession });
    if (!identity.ok) return identity.response;
    const refuse = (error: string, message: string) => c.json({ error, message }, 400);
    const settings = c.get("settingsStore" as never) as { resolveOne(key: string): { value: unknown } } | undefined;
    const named = [body.members !== undefined, body.ids !== undefined, body.routine !== undefined].filter(Boolean).length;
    if (named === 0) return refuse("erase_scope_required", "Name one scope: members (account deletion), ids, or routine.");
    if (named > 1) return refuse("erase_scope_conflict", "Name exactly one scope: members, ids, or routine.");
    const exactList = (value: unknown): string[] | null =>
      Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string" && entry.length > 0 && entry.trim() === entry)
        ? value as string[] : null;
    let scope: EraseScope;
    if (body.rig !== undefined && (body.members === undefined || typeof body.rig !== "string" || body.rig.length === 0 || body.rig.trim() !== body.rig)) {
      return refuse("erase_rig_invalid", "rig is the account rig's id, given with members.");
    }
    if (body.members !== undefined) {
      // An empty list, given with rig, is an account rig that never had a member; the erasure checks the rig's history.
      const members = Array.isArray(body.members) && body.members.length === 0 && typeof body.rig === "string" ? [] : exactList(body.members);
      if (!members) {
        return refuse("erase_members_invalid", "members must be a non-empty list of exact session names, or [] with rig for an account rig that never had a member.");
      }
      scope = { kind: "members", members, ...(typeof body.rig === "string" ? { rig: body.rig } : {}) };
    } else if (body.ids !== undefined) {
      // Plain ids take the request's action (delete by default); a report's qitems entries keep their own.
      const fallback = body.action ?? "delete";
      const isAction = (value: unknown): value is EraseAction => value === "delete" || value === "scrub";
      if (!isAction(fallback)) return refuse("erase_action_invalid", "action must be delete or scrub.");
      const raw = Array.isArray(body.ids) ? body.ids : [];
      // An erasure ledger's commit and abort lines ({batch, committed}) say which of its batches committed.
      type Mark = { batch: string; committed: boolean };
      const isMark = (entry: unknown): entry is Mark => !!entry && typeof entry === "object"
        && (entry as { qitemId?: unknown }).qitemId === undefined && typeof (entry as { batch?: unknown }).batch === "string"
        && typeof (entry as { committed?: unknown }).committed === "boolean";
      const commits = raw.filter(isMark).map(({ batch, committed }) => ({ batch, committed }));
      const listed = raw.filter((entry) => !isMark(entry));
      // What an entry names: its record, as a ledger line or report entry writes it. A report entry with the state
      // staged-pull is a staged item. A ledger line or report entry without a record (from before records were written,
      // when no staged item was erased) is a queue row. Only a plain id (a string, or an object with no record, batch or
      // state) is a person's choice that reaches both a queue row and a waiting staged item with that id.
      const recordOf = (entry: object): EraseRecord | undefined | null => {
        const record = (entry as { record?: unknown }).record;
        if (record !== undefined) return record === STAGED_PULL_STATE || record === QUEUE_ROW_RECORD ? record : null;
        const state = (entry as { state?: unknown }).state;
        if (state === STAGED_PULL_STATE) return STAGED_PULL_STATE;
        return state !== undefined || (entry as { batch?: unknown }).batch !== undefined ? QUEUE_ROW_RECORD : undefined;
      };
      type Listed = { qitemId: unknown; action: unknown; batch?: unknown; record?: EraseRecord | null; originHostId?: unknown; markerKind?: unknown };
      const entries = listed.map((entry): Listed | null => typeof entry === "string" ? { qitemId: entry, action: fallback as EraseAction }
        : entry && typeof entry === "object" ? { qitemId: (entry as { qitemId?: unknown }).qitemId, action: (entry as { action?: unknown }).action ?? fallback,
          batch: (entry as { batch?: unknown }).batch, record: recordOf(entry), originHostId: (entry as { originHostId?: unknown }).originHostId,
          markerKind: (entry as { markerKind?: unknown }).markerKind }
        : null);
      if (listed.length === 0 || entries.some((entry) => !entry || typeof entry.qitemId !== "string" || entry.qitemId.length === 0
        || entry.qitemId.trim() !== entry.qitemId || (entry.batch !== undefined && typeof entry.batch !== "string"))) {
        return refuse("erase_ids_invalid", "ids must be a non-empty list of qitem ids, or of {qitemId, action} entries.");
      }
      if (entries.some((entry) => !isAction(entry!.action))) return refuse("erase_action_invalid", "action must be delete or scrub.");
      if (entries.some((entry) => entry!.record === null)) return refuse("erase_entry_invalid", `record must be ${QUEUE_ROW_RECORD} or ${STAGED_PULL_STATE}.`);
      if (entries.some((entry) => entry!.originHostId !== undefined && entry!.originHostId !== null && (typeof entry!.originHostId !== "string" || entry!.originHostId.length === 0))) {
        return refuse("erase_entry_invalid", "originHostId must be a host id or null.");
      }
      const isMarkerKind = (value: unknown): value is EraseRecord => value === QUEUE_ROW_RECORD || value === STAGED_PULL_STATE;
      scope = { kind: "ids", entries: entries.map((entry) => ({ qitemId: entry!.qitemId as string, action: entry!.action as EraseAction,
        ...(typeof entry!.batch === "string" ? { batch: entry!.batch } : {}),
        ...(entry!.record ? { record: entry!.record } : {}),
        // Only a ledger line (it has a batch) carries a marker origin (#3269); a line from before origins reads as null.
        ...(typeof entry!.batch === "string" ? { originHostId: typeof entry!.originHostId === "string" ? entry!.originHostId : null } : {}),
        // A ledger line's marker kind (#4345). A missing or unrecognized kind replays as unknown.
        ...(typeof entry!.batch === "string" ? {
          markerKind: isMarkerKind(entry!.markerKind) ? entry!.markerKind : null,
        } : {}) })),
        ...(commits.length > 0 ? { commits } : {}) };
    } else {
      const days = (key: string): number => {
        const value = settings?.resolveOne(key).value;
        return typeof value === "number" ? value : 0;
      };
      const contentDays = days("retention.closed_content_days");
      const metadataDays = days("retention.closed_metadata_days");
      if (contentDays === 0 && metadataDays === 0) {
        return refuse("erase_routine_off", "retention.closed_content_days and retention.closed_metadata_days are both 0 (off).");
      }
      scope = { kind: "routine", contentDays, metadataDays };
    }
    // Whose host a host-qualified address at the rig names, for a never-member erase. Another host is proved only by a
    // registered entry whose identity is established (declared, or a learned binding still eligible) and differs from this
    // daemon's known id. This daemon's id, or an entry established as it, is this host. Anything else (an entry known only
    // by its label, or no known id for this daemon) is unknown, which refuses. Routing is unchanged.
    const registryLoader = (c.get("hostRegistryLoader" as never) as (() => ReturnType<typeof loadHostRegistry>) | undefined) ?? loadHostRegistry;
    const bindingsLoader =
      (c.get("hostBindingsLoader" as never) as (() => ReturnType<typeof loadLearnedHostBindings>) | undefined) ?? loadLearnedHostBindings;
    let hosts: { registry: Parameters<typeof eligibleQueueBindings>[0]; learned: ReturnType<typeof eligibleQueueBindings> } | null | undefined;
    const classifyHost = (host: string): HostClass => {
      const self = getSelfHostId();
      if (resolvesToLocalHost(host, self)) return "self";
      if (self === null) return "unknown";
      if (hosts === undefined) {
        const reg = registryLoader();
        hosts = reg.ok ? { registry: reg.registry, learned: eligibleQueueBindings(reg.registry, bindingsLoader()) } : null;
      }
      const known = hosts;
      if (!known) return "unknown";
      const match = resolveHost(known.registry, host, known.learned);
      if (!match.ok) return "unknown";
      const identity = match.host.hostId ?? known.learned[match.host.id]?.hostId;
      if (identity === undefined) return "unknown";
      return identity === self ? "self" : "other";
    };
    try {
      const ledger = settings?.resolveOne("retention.erasure_ledger").value;
      const report = await eraseQueue(c.get("db" as never) as Database.Database, {
        scope, apply: body.apply === true, nowIso: new Date().toISOString(), classifyHost, eventBus: getEventBus(c),
        ...(typeof ledger === "string" && ledger.length > 0 ? { ledgerPath: ledger } : {}),
      });
      console.log(`[queue-erase] ${identity.session} ${scope.kind} ${report.applied ? "applied" : "dry run"}: `
        + `${report.qitems.length} rows, ${report.mixed.length} mixed, ${report.gaps.length} gaps, complete=${report.complete}, `
        + `clean=${report.clean}${report.error ? `, stopped at ${report.error.stage}: ${report.error.message}` : ""}`);
      // A run that stopped on an error still returns what it committed, so its ids reach the caller's ledger.
      return c.json(report, report.error ? 500 : 200);
    } catch (err) {
      if (err instanceof EraseRefusal) return refuse(err.code, err.message);
      return c.json({ error: "erase_failed", message: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // POST /:qitemId/claim
  app.post("/:qitemId/claim", async (c) => {
    const qitemId = c.req.param("qitemId");
    const body = await c.req.json<{ destinationSession?: string }>().catch(() => ({} as never));
    // P21 I3: the claimant is the transport-derived sender, never body.destinationSession.
    const identity = requireSenderIdentity(c, { verb: "queue claim", bodyClaim: body.destinationSession });
    if (!identity.ok) return identity.response;
    const destinationSession = identity.session;
    { const held = switchCustody(c, destinationSession); if (held) return held; }
    // The optional write check (off unless queue.write_check is set), after custody; custody and the row are checked again
    // below, with nothing awaited before the claim.
    const check = await rowWriteCheck(c, { op: "queue.claim", route: "/api/queue/:qitemId/claim", qitemId, identity,
      fields: (row) => ({ qitemId: row.qitemId, actor: destinationSession }) });
    if (check.response) return check.response;
    try {
      if (check.snapshot) {
        const held = switchCustody(c, destinationSession);
        if (held) return held;
        assertRowSnapshot(getRepo(c), check.snapshot);
      }
      const before = check.nested ? getRepo(c).newestTransitionId(qitemId) : 0;
      const item = getRepo(c).claim({ qitemId, destinationSession, ...resolveQueueWriterIdentity(c, identity) });
      recordNested(check.nested ?? null, getRepo(c), qitemId, before, false);
      return c.json(item);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // POST /:qitemId/unclaim
  app.post("/:qitemId/unclaim", async (c) => {
    const qitemId = c.req.param("qitemId");
    const body = await c.req.json<{ destinationSession?: string; reason?: string }>().catch(() => ({} as never));
    // P21 I3: the claimant is the transport-derived sender, never body.destinationSession.
    const identity = requireSenderIdentity(c, { verb: "queue unclaim", bodyClaim: body.destinationSession });
    if (!identity.ok) return identity.response;
    const destinationSession = identity.session;
    { const held = switchCustody(c, destinationSession); if (held) return held; }
    const check = await rowWriteCheck(c, { op: "queue.unclaim", route: "/api/queue/:qitemId/unclaim", qitemId, identity,
      fields: (row) => ({ qitemId: row.qitemId, actor: destinationSession, reason: body.reason ?? "manual" }) });
    if (check.response) return check.response;
    try {
      if (check.snapshot) {
        const held = switchCustody(c, destinationSession);
        if (held) return held;
        assertRowSnapshot(getRepo(c), check.snapshot);
      }
      const recorded = resolveQueueWriterIdentity(c, identity);
      const before = check.nested ? getRepo(c).newestTransitionId(qitemId) : 0;
      const item = getRepo(c).unclaim(qitemId, destinationSession, body.reason ?? "manual", recorded.identityProvenance, recorded.identityPrincipal, recorded.writerRuntime);
      recordNested(check.nested ?? null, getRepo(c), qitemId, before, false);
      return c.json(item);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // POST /:qitemId/update — general state mutator (incl. done).
  //
  // OPR.0.3.2.21.FR-4(d-docs) — closure ≠ acceptance.
  //
  // `state=done` with `closure_reason=handed_off_to` records that the
  // source seat records a handoff claim. A row's handoffAdvisory names
  // successor custody that this daemon cannot verify. The close does NOT
  // record that the next stage has ACCEPTED the work — that's the next
  // stage's verdict on its own qitem (typically a separate close with
  // its own closure_reason).
  //
  // Closure vocabulary:
  //   - handed_off_to    delivered to next stage; acceptance pending
  //                      that stage's verdict on its own qitem
  //   - blocked_on       active state=blocked park record, never state=done;
  //                      rig queue block <id> --on <child> waits on a qitem
  //   - denied           the source seat refuses the work
  //   - canceled         work no longer needed (no follow-on)
  //   - no-follow-on     completed in place; no further routing
  //   - escalation       routed to a higher-authority seat
  //
  // The "accepted" state IS NOT a queue state in v0.3.x — the qitem
  // model captures delivery + the receiving stage owns acceptance as
  // a separate transaction. (FR-4d-state schema change adding a
  // distinct "accepted" state is deferred to release-0.3.3.)
  app.post("/:qitemId/update", async (c) => {
    const qitemId = c.req.param("qitemId");
    // #3269: a caller that names its sender (update or block --host) writes its own item, under another id here when it was
    // moved; one that can't writes the row under the id, as before, and the answer names the other items under it.
    const updateSender = c.req.query("sender")?.trim();
    const body = await c.req.json<{
      actorSession?: string;
      classificationBinding?: unknown;
      state?: QueueState;
      expectState?: QueueState | null;
      reopen?: boolean;
      closureRequiredAt?: string;
      transitionNote?: string;
      closureReason?: string;
      closureTarget?: string;
      resolution?: unknown;
      blockedOn?: string;
      wakeWatchdogId?: string;
      wakeAfterSeconds?: number;
      summary?: string | null;
      evidenceRef?: string | null;
    }>().catch(() => ({} as never));
    // P21 I3 — the actor is the transport-derived sender (X-OpenRig-Session), NEVER a body claim.
    // P18 deliver-and-label: absent header + a body actor → claimed:v1; absent + no body → 400
    // actor_required; a differing body actorSession → the wire SUPERSEDES it (transport:v1), not a 409;
    // an equal body claim is a no-op.
    const identity = requireSenderIdentity(c, { verb: "queue update", bodyClaim: body.actorSession });
    if (!identity.ok) return identity.response;
    const actorSession = identity.session;
    { const held = switchCustody(c, actorSession); if (held) return held; }

    try {
      const fence = classificationRefusal(c, actorSession, body.classificationBinding);
      if (fence) return fence;
      const sender = updateSender ? updateSender : c.req.query("senderUnknown") === "1" ? null : undefined;
      // A park on another host's item reads it here, before the write target below (nothing is awaited after that). A park
      // that names no blocker keeps the row's own (a claimed row's previous one included): that one is read when it is
      // another host's, and the write is given exactly the reference that was read.
      let parkBlockedOn = body.blockedOn;
      let readRow: { qitemId: string; state: QueueState; blockedOn: string; kept: boolean; transitionId: number } | null = null;
      if (body.state === "blocked") {
        const preview = byIdWriteTarget(getRepo(c).db, qitemId, sender);
        const row = "error" in preview ? null : getRepo(c).getById(preview.qitemId, { waiting: false });
        const kept = body.blockedOn == null;
        const ref = kept ? row && getRepo(c).effectiveBlockedOn(row, { state: "blocked" }) : body.blockedOn;
        if (row && ref && parseHostBlockerRef(ref)) {
          parkBlockedOn = ref;
          readRow = { qitemId: row.qitemId, state: row.state, blockedOn: ref, kept, transitionId: getRepo(c).newestTransitionId(row.qitemId) };
        }
      }
      const remoteBlocker = body.state === "blocked" ? await remoteBlockerParkCheck(c, parkBlockedOn) : null;
      if (remoteBlocker && "refusal" in remoteBlocker) return remoteBlocker.refusal;
      // The optional write check (off unless queue.write_check is set) runs here, after the last await above and before the
      // synchronous recheck-to-write block below; nothing is awaited inside that block. The checker sees the values the
      // repository will write, previewed with its own helpers, and the block compares them again with nothing awaited.
      const updateInput = { actorSession, state: body.state, expectState: body.expectState, reopen: body.reopen,
        closureRequiredAt: body.closureRequiredAt, transitionNote: body.transitionNote, closureReason: body.closureReason,
        closureTarget: body.closureTarget, resolution: typeof body.resolution === "string" ? body.resolution : undefined,
        blockedOn: parkBlockedOn, wakeWatchdogId: body.wakeWatchdogId, wakeAfterSeconds: body.wakeAfterSeconds,
        summary: body.summary ?? undefined, evidenceRef: body.evidenceRef ?? undefined };
      const targetClass = (t: { qitemId: string; advisory?: { code: string } }) => `${t.qitemId}|${t.advisory?.code ?? "direct"}`;
      let updateCheck: { run: WriteCheckRun; targetClass: string; qitemId: string; transitionId: number; fields: string } | null = null;
      let nestedRun: WriteCheckRun | null = null;
      if (writeCheckConfigured(c)) {
        const checkTarget = byIdWriteTarget(getRepo(c).db, qitemId, sender);
        const row = "error" in checkTarget ? null : getRepo(c).getById(checkTarget.qitemId, { waiting: false });
        if (row && !("error" in checkTarget)) {
          const fields = getRepo(c).previewUpdate(row, updateInput);
          const transitionId = getRepo(c).newestTransitionId(row.qitemId);
          const gate = await writeCheckGate(c, { op: "queue.update", route: "/api/queue/:qitemId/update", actor: writeCheckActor(identity),
            target: { qitemId: row.qitemId, state: row.state, destinationSession: row.destinationSession,
              ...(row.qitemId !== qitemId ? { requestedQitemId: qitemId } : {}) },
            fields, outerRow: row.qitemId });
          if (gate.kind === "refused") return gate.response;
          if (gate.kind === "nested") nestedRun = gate.run;
          if (gate.kind === "checked") {
            updateCheck = { run: gate.run, targetClass: targetClass(checkTarget), qitemId: row.qitemId, transitionId, fields: JSON.stringify(fields) };
          }
        }
      }
      // #3269: where a write from another host that names its sender (or says it has none) goes. Resolved right before the
      // write, with nothing awaited between, so no create can add an item under the id in between.
      const target = byIdWriteTarget(getRepo(c).db, qitemId, sender);
      if ("error" in target) {
        const { status, ...refusal } = target;
        return c.json(refusal, status);
      }
      if (updateCheck) {
        // What the checker was shown, compared with nothing awaited: custody, the classification binding, the write target and
        // its classification, every newer transition this run's own verified note-only append, and the previewed values.
        const held = switchCustody(c, actorSession);
        if (held) return held;
        const refence = classificationRefusal(c, actorSession, body.classificationBinding);
        if (refence) return refence;
        if (targetClass(target) !== updateCheck.targetClass) throw changedWhileChecked(updateCheck.qitemId, "its write target changed");
        const now = getRepo(c).getById(target.qitemId, { waiting: false });
        if (!now) throw changedWhileChecked(updateCheck.qitemId, "the row is gone");
        if (!newerTransitionsAllowed(transitionsSince(getRepo(c), target.qitemId, updateCheck.transitionId), updateCheck.run)) {
          throw changedWhileChecked(target.qitemId, "a newer transition was recorded");
        }
        if (JSON.stringify(getRepo(c).previewUpdate(now, updateInput)) !== updateCheck.fields) {
          throw changedWhileChecked(target.qitemId, "the values checked changed");
        }
      }
      if (readRow) {
        // The blocker was read on its host above. A kept one is written only if the row still keeps it, in the state it had;
        // and when anything newer was recorded on a parked row, a newer park above all, this one is refused: that park
        // stays, with its timer, whichever blocker this one names.
        const now = target.qitemId === readRow.qitemId ? getRepo(c).getById(target.qitemId, { waiting: false }) : null;
        const keptChanged = readRow.kept && (!now || now.state !== readRow.state || getRepo(c).effectiveBlockedOn(now, { state: "blocked" }) !== readRow.blockedOn);
        if (keptChanged || (now?.state === "blocked" && getRepo(c).newestTransitionId(now.qitemId) !== readRow.transitionId)) {
          throw new QueueRepositoryError("qitem_state_changed",
            `qitem ${target.qitemId} changed while its blocker ${readRow.blockedOn} was read on its host; nothing was written`,
            { expectedState: readRow.state, currentState: now?.state ?? null, rejectedBlocker: readRow.blockedOn });
        }
        // The same read left time for a runtime switch to retire this occupant.
        const held = switchCustody(c, actorSession);
        if (held) return held;
      }
      const nestedBefore = nestedRun ? getRepo(c).newestTransitionId(target.qitemId) : 0;
      const item = getRepo(c).update({
        qitemId: target.qitemId,
        actorSession,
        state: body.state,
        // Optional compare-and-set: the repository checks it inside the update's transaction.
        expectState: body.expectState,
        reopen: body.reopen,
        closureRequiredAt: body.closureRequiredAt,
        transitionNote: body.transitionNote,
        closureReason: body.closureReason,
        closureTarget: body.closureTarget,
        // Only text can be an outcome; any other value is treated as absent.
        resolution: typeof body.resolution === "string" ? body.resolution : undefined,
        // OPR.0.4.4.19 FR-6 — the leg-1 park surface: blockedOn plus the
        // park-time summary/evidence_ref persist inputs. A kept blocker on another host goes as the one read above.
        blockedOn: parkBlockedOn,
        wakeWatchdogId: body.wakeWatchdogId,
        wakeAfterSeconds: body.wakeAfterSeconds,
        summary: body.summary,
        evidenceRef: body.evidenceRef,
        evidenceRefRoots: evidenceRefRootsFrom(c),
        ...resolveQueueWriterIdentity(c, identity), // P21 §4 era-stamp, plus the MCP adapter's caller on a direct attributed request (principal:v1)
      });
      const noteOnly = body.state === undefined && typeof body.transitionNote === "string" && body.transitionNote.trim().length > 0;
      // A verified nested write (the checker's own) records what it committed on its run's outer row: a note-only append is
      // allowed past the outer write's comparison, anything else refuses it.
      if (nestedRun) recordNested(nestedRun, getRepo(c), target.qitemId, nestedBefore,
        noteOnly && body.summary == null && body.closureRequiredAt === undefined);
      const advisories = [target.advisory ?? null, body.state === "blocked" ? parkWithoutWakeAdvisory(item, remoteBlocker) : null,
        body.state === "blocked" ? blankBlockerAdvisory(item) : null, body.state === "blocked" ? blockerNoLocalItemAdvisory(getRepo(c), item) : null,
        remoteBlockerUnknownAdvisory(getRepo(c), item, remoteBlocker),
        noteOnly ? noteWithoutWakeAdvisory(getRepo(c), item, actorSession) : null, ...unstoredAdvisories(body, item),
        codexConfigAdvisory(c, () => getRepo(c).isIssuedConversation(actorSession) || getRepo(c).isSelfRoutedConversation(actorSession)),
        conversationAnswerAdvisory(getRepo(c), item, actorSession, body.resolution)]
        .filter((advisory) => advisory !== null);
      const lateAnswer = getRepo(c).lateAnswerStatus(item);
      const parkReceipt = body.state === "blocked" && item.state === "blocked"
        ? { parkTimerRecorded: body.wakeAfterSeconds != null && getRepo(c).getParkWakeStatus(item.qitemId)?.kind === "timer",
          ...(parseHostBlockerRef(item.blockedOn) ? { backstopArmed: backstopArmed(getRepo(c), item.qitemId) } : {}) }
        : {};
      // The id the caller sent, when its item is under another id here (as create and by-sender answer).
      return c.json({ ...item, ...parkReceipt, ...(target.qitemId !== qitemId ? { senderQitemId: qitemId } : {}), ...(lateAnswer ? { lateAnswer } : {}),
        ...(advisories.length > 0 ? { advisories } : {}) });
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // These writes belong only to the authenticated local principal and seat that created the questions.
  // Conversation names are caller chosen; the repository namespaces them by both principal and seat.
  app.post("/answer-conversations/:conversationId/:action", async c => {
    const identity = requireSenderIdentity(c, { verb: "wait for conversation answers" });
    if (!identity.ok) return identity.response;
    const { identityPrincipal } = resolveRecordedIdentity(c, identity);
    if (!identityPrincipal) return c.json({ error: "answer_conversation_refused", message: "An authenticated local caller must own the conversation." }, 403);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isObjectRecord(body)) return c.json({ error: "invalid_json" }, 400);
    try {
      const conversation = new QueueAnswerConversation(getRepo(c), {
        id: c.req.param("conversationId"), principal: identityPrincipal, caller: identity.session,
      });
      const action = c.req.param("action");
      if (action !== "read" && action !== "stop") return c.json({ error: "not_found" }, 404);
      const confirmed = "confirmedAnswerIds" in body ? body.confirmedAnswerIds : [];
      if (!Array.isArray(confirmed) || !confirmed.every((id): id is string => typeof id === "string")) {
        return c.json({ error: "invalid_answer_confirmation" }, 400);
      }
      const attention = "confirmedAttentionIds" in body ? body.confirmedAttentionIds : [];
      if (!Array.isArray(attention) || !attention.every((id): id is string => typeof id === "string")) {
        return c.json({ error: "invalid_answer_confirmation" }, 400);
      }
      if (action === "stop") {
        if ("recipient" in body && body.recipient !== undefined && typeof body.recipient !== "string") {
          return c.json({ error: "answer_conversation_refused", message: "recipient must be a string when provided." }, 400);
        }
        const recipient = "recipient" in body && typeof body.recipient === "string" ? body.recipient : undefined;
        return c.json({ followUps: conversation.stop({ recipient, confirmedAnswerIds: confirmed, confirmedAttentionIds: attention }) });
      }
      const seconds = "waitSeconds" in body ? body.waitSeconds : 0;
      const store = c.get("settingsStore" as never) as SettingsStore | undefined;
      const configured = store?.resolveOne(QUEUE_WAIT_MAX_SECONDS_KEY).value;
      const ceiling = isQueueWaitCeiling(configured) ? configured : DEFAULT_QUEUE_WAIT_MAX_SECONDS;
      if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 0 || seconds > ceiling) {
        return c.json({ error: "invalid_wait_seconds", message: `waitSeconds must be an integer from 0 to ${ceiling}` }, 400);
      }
      conversation.confirm(confirmed, attention);
      const result = await waitForAnswerConversation(conversation, getEventBus(c), seconds, c.req.raw.signal);
      if (seconds > 0) exemptSlowOpRequest(c);
      return c.json(result);
    } catch (error) { return errorResponse(c, error); }
  });

  // The MCP adapter writes this independently of the canceled read's signal.
  app.post("/:qitemId/wait-stopped", async (c) => {
    const identity = requireSenderIdentity(c, { verb: "record a stopped queue wait" });
    if (!identity.ok) return identity.response;
    const { identityPrincipal } = resolveRecordedIdentity(c, identity);
    if (!identityPrincipal) return c.json({ error: "late_answer_refused", message: "An authenticated local caller must own this wait." }, 403);
    const { recipient } = await c.req.json<{ recipient?: unknown }>().catch(() => ({ recipient: undefined }));
    if (typeof recipient !== "string") return c.json({ error: "late_answer_refused", message: "The caller's registered recipient is required." }, 400);
    try {
      return c.json({ lateAnswer: getRepo(c).stopLateAnswerWait(c.req.param("qitemId"), identity.session, identityPrincipal, recipient) });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /:qitemId/tags — add tags to a row, in any state ({ add: [...] }), and correct where it's filed ({ remove: [...] },
  // project:, mission: and slice: tags only, in the same write). Existing tags stay unless removed, a tag the row already
  // has adds nothing, and nothing else about the row changes. The actor is the transport-derived sender, as for update,
  // and the change is recorded on one transition naming it.
  app.post("/:qitemId/tags", async (c) => {
    const qitemId = c.req.param("qitemId");
    const body = await c.req.json<{ add?: unknown; remove?: unknown; expectFilingTransitionId?: unknown; actorSession?: string }>().catch(() => ({} as never));
    const identity = requireSenderIdentity(c, { verb: "queue tag", bodyClaim: body.actorSession });
    if (!identity.ok) return identity.response;
    const actorSession = identity.session;
    { const held = switchCustody(c, actorSession); if (held) return held; }
    const list = (v: unknown) => v === undefined ? [] : Array.isArray(v) && v.every((tag) => typeof tag === "string" && tag.trim().length > 0) ? v as string[] : null;
    const add = list(body.add), remove = list(body.remove);
    if (!add || !remove || add.length + remove.length === 0) {
      return c.json({ error: "tags_required", message: "add or remove takes one or more non-blank tags; nothing was written" }, 400);
    }
    // The caller's earlier view of the filing (the filingTransitionId it read; null when the row had no correction), as clear-timer
    // takes its read of the park: checked inside the write, so a correction since, even one back to the same tags, writes nothing.
    const expected = body.expectFilingTransitionId;
    if (!(expected === undefined || expected === null || (typeof expected === "number" && Number.isSafeInteger(expected) && expected > 0))) {
      return c.json({ error: "invalid_expectation", message: "expectFilingTransitionId is the filingTransitionId you read (a positive whole number), or null for a row with no correction yet; nothing was written" }, 400);
    }
    try {
      // A conversation's key, from a caller it isn't kept from, adds nothing (and refuses nothing).
      const { item, added, removed, changed } = getRepo(c).addTags({ qitemId, actorSession, tags: keptConversationKeys(c, add), remove,
        ...(expected !== undefined ? { expectFilingTransitionId: expected as number | null } : {}), ...resolveQueueWriterIdentity(c, identity) });
      return c.json({ ...item, added, ...(remove.length ? { removed, changed } : {}), filingTransitionId: getRepo(c).filingTransitionId(item.qitemId) });
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // POST /:qitemId/clear-timer — #1933 follow-up: clear a held row's own park-generated timer while the row stays held.
  // The body carries the caller's read of the row ({ expectWakeRef, expectBlockedOn, expectDestination }); one that no
  // longer holds writes nothing (409 qitem_state_changed). The row keeps its state, owner, blocker, continuation and
  // history, and nothing is resumed or sent. The actor is the transport-derived sender, as for update and tags.
  app.post("/:qitemId/clear-timer", async (c) => {
    const qitemId = c.req.param("qitemId");
    let body: unknown;
    try { body = await c.req.json<unknown>(); }
    catch { return c.json({ error: "invalid_json", message: "Expected a JSON object; nothing was written" }, 400); }
    if (!isObjectRecord(body)) {
      return c.json({ error: "invalid_json", message: "Expected a JSON object; nothing was written" }, 400);
    }
    const identity = requireSenderIdentity(c, { verb: "queue clear-timer", bodyClaim: typeof body.actorSession === "string" ? body.actorSession : undefined });
    if (!identity.ok) return identity.response;
    const actorSession = identity.session;
    { const held = switchCustody(c, actorSession); if (held) return held; }
    const text = (value: unknown, nullable: boolean) => value === undefined || typeof value === "string" || (nullable && value === null);
    const arm = body.expectArmTransitionId;
    if (!text(body.expectWakeRef, true) || !text(body.expectBlockedOn, false) || !text(body.expectDestination, false)
      || !(arm === undefined || arm === null || (typeof arm === "number" && Number.isSafeInteger(arm) && arm > 0))) {
      return c.json({ error: "invalid_expectation",
        message: "expectWakeRef (or null for none), expectBlockedOn and expectDestination are strings; expectArmTransitionId is a positive safe integer or null; nothing was written" }, 400);
    }
    try {
      return c.json(getRepo(c).clearParkTimer({
        qitemId,
        actorSession,
        ...(body.expectWakeRef !== undefined ? { expectWakeRef: body.expectWakeRef as string | null } : {}),
        ...(arm !== undefined ? { expectArmTransitionId: arm as number | null } : {}),
        ...(body.expectBlockedOn !== undefined ? { expectBlockedOn: body.expectBlockedOn as string } : {}),
        ...(body.expectDestination !== undefined ? { expectDestination: body.expectDestination as string } : {}),
        ...resolveQueueWriterIdentity(c, identity),
      }));
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // POST /:qitemId/handoff — transactional close+create (local); cross-host
  // message-passing choreography when a registered hostId is enveloped
  // (OPR.0.4.6.MH3 FR-4, C2).
  app.post("/:qitemId/handoff", async (c) => {
    const qitemId = c.req.param("qitemId");
    const body = await c.req.json<{
      fromSession?: string;
      toSession?: string;
      body?: string;
      transitionNote?: string;
      priority?: QueuePriority;
      tier?: string;
      tags?: string[];
      targetRepo?: string;
      summary?: string | null;
      evidenceRef?: string | null;
      nudge?: boolean;
      humanAlert?: boolean;
      // OPR.0.4.6.MH3 FR-1: the out-of-band host envelope (BR-1). Absent /
      // "" / "local" = today's local transactional path, byte-identical.
      hostId?: string;
    }>().catch(() => ({} as never));
    // The new item keeps the work's issued address, so a conversation's key is kept only as for a create.
    body.tags = keptConversationKeys(c, body.tags);
    { const split = splitWholeAddress(body, "toSession"); if (split) return c.json(split, 400); }
    // P21 I3: the handoff actor is the transport header, never body.fromSession.
    const identity = requireSenderIdentity(c, { verb: "queue handoff", bodyClaim: body.fromSession });
    if (!identity.ok) return identity.response;
    const fromSession = identity.session;
    { const held = switchCustody(c, fromSession); if (held) return held; }
    if (!body.toSession) return c.json({ error: "toSession is required" }, 400);

    // PL-007 — GUARD FIXBACK (Finding 1): an EXPLICIT targetRepo validates
    // against the SOURCE host's authority BEFORE the cross-host branch (see
    // the create-route note). An inherited source.targetRepo (no override)
    // is NOT re-validated — it was already accepted on the source row.
    if (body.targetRepo) {
      const validation = validateTargetRepo(c, fromSession, body.targetRepo);
      if (!validation.ok) return c.json({ error: validation.error, message: validation.message, ...(validation.meta ?? {}) }, 400);
    }

    const identityProvenance = resolveRecordedProvenance(c, identity);
    const writerRuntime = queueWriterRuntime(c, fromSession, identityProvenance);
    const crossHostBody = {
      fromSession,
      toSession: body.toSession,
      body: body.body,
      transitionNote: body.transitionNote,
      priority: body.priority,
      tier: body.tier,
      tags: body.tags,
      targetRepo: body.targetRepo,
      summary: body.summary,
      evidenceRef: body.evidenceRef,
      nudge: body.nudge,
      humanAlert: body.humanAlert,
      // The source close is request-authored. These fields stay on this daemon.
      identityProvenance,
      writerRuntime,
    };
    let notice: string | undefined;
    if (typeof body.hostId === "string") {
      const row = queueNetworkRow(c, { destination: body.toSession, hostId: body.hostId, networkId: (body as { networkId?: unknown }).networkId,
        explicit: (body as { hostExplicit?: unknown }).hostExplicit, sender: fromSession, verified: identity.provenance !== "claimed:v1" });
      if (row.kind === "refused") return row.response;
      if (row.kind === "network") return c.json({ error: "network_handoff_unsupported", message: NETWORK_HANDOFF(row.address) }, 400);
      notice = row.notice;
      if (row.hostId) body.hostId = row.hostId;
    }
    // The optional write check (off unless queue.write_check is set), after the network row above (a read that may name the
    // host the successor goes to, and refuses a network handoff) and before the cross-host path and the local write. Its
    // comparison runs again, with nothing awaited, before each effect.
    const handoffCheck = await handoffWriteCheck(c, "queue.handoff", "/api/queue/:qitemId/handoff", qitemId, identity, body, undefined);
    if (handoffCheck.response) return handoffCheck.response;

    if (typeof body.hostId === "string" && !resolvesToLocalHost(body.hostId, getSelfHostId())) {
      return withNotice(await crossHostHandoff(c, qitemId, body.hostId, "handed-off", crossHostBody, undefined, "forwarded", handoffCheck.crossHost), notice);
    }
    // Exact self id: finish a handoff that an earlier self-forward already started.
    if (typeof body.hostId === "string" && body.hostId === getSelfHostId()
      && priorSelfForwardSuccessor(c, qitemId, crossHostBody.toSession, body.hostId)) {
      return crossHostHandoff(c, qitemId, body.hostId, "handed-off", crossHostBody, createSuccessorInProcess(c), "in-process", handoffCheck.crossHost);
    }

    { const refused = handoffCheck.guard?.(); if (refused) return refused; }
    const handoffBefore = handoffCheck.nested ? getRepo(c).newestTransitionId(qitemId) : 0;
    const keptBefore = (() => { const row = getRepo(c).getById(qitemId); return row ? { state: row.state, records: getRepo(c).keptHandoffHistory(row) } : null; })();
    try {
      const result = await getRepo(c).handoff({
        qitemId,
        fromSession,
        toSession: body.toSession,
        body: body.body,
        transitionNote: body.transitionNote,
        priority: body.priority,
        tier: body.tier,
        tags: body.tags,
        targetRepo: body.targetRepo,
        summary: body.summary,
        evidenceRef: body.evidenceRef,
        evidenceRefRoots: evidenceRefRootsFrom(c),
        nudge: (body as { nudge?: boolean }).nudge,
        humanAlert: body.humanAlert,
        ...resolveRecordedIdentity(c, identity),
        writerRuntime,
        wakeWindow: true, // #4490: an agent's own handoff may share its destination's wake window
      });
      recordNested(handoffCheck.nested ?? null, getRepo(c), qitemId, handoffBefore, false);
      const destination = destinationAdvisory(c, result.created.destinationSession);
      const scopeCheckRequested = c.req.header(CLI_HANDOFF_SCOPE_ADVISORY_HEADER) === "1";
      const scope = scopeCheckRequested
        ? createScopeAdvisory(c, result.created.tags, {
          verb: "handoff",
          ...handoffScopeSource(body.tags, result.closed.tags),
        })
        : null;
      const advisories = [destination, scope, ...(keptBefore ? earlierHandoffAdvisories(qitemId, keptBefore.records, keptBefore.state) : [])].filter(Boolean);
      return c.json({ ...result, ...(advisories.length > 0 ? { advisories } : {}),
        ...(scopeCheckRequested ? { [HANDOFF_SCOPE_CHECK_ACKNOWLEDGED]: true } : {}) }, 201);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // POST /:qitemId/handoff-and-complete — variant of handoff that closes
  // source as `done` (terminal) instead of `handed-off` (intermediate).
  // Same atomic close+create + chain_of_record + default-nudge contract.
  // Cross-host: same C2 choreography with the `done` terminal state.
  app.post("/:qitemId/handoff-and-complete", async (c) => {
    const qitemId = c.req.param("qitemId");
    const body = await c.req.json<{
      fromSession?: string;
      toSession?: string;
      body?: string;
      transitionNote?: string;
      resolution?: string;
      priority?: QueuePriority;
      tier?: string;
      tags?: string[];
      nudge?: boolean;
      targetRepo?: string;
      summary?: string | null;
      evidenceRef?: string | null;
      humanAlert?: boolean;
      // OPR.0.4.6.MH3 FR-1: the out-of-band host envelope (BR-1).
      hostId?: string;
    }>().catch(() => ({} as never));
    body.tags = keptConversationKeys(c, body.tags);
    { const split = splitWholeAddress(body, "toSession"); if (split) return c.json(split, 400); }
    // P21 I3: the handoff-and-complete actor is the transport header, never body.fromSession.
    const identity = requireSenderIdentity(c, { verb: "queue handoff-and-complete", bodyClaim: body.fromSession });
    if (!identity.ok) return identity.response;
    const fromSession = identity.session;
    { const held = switchCustody(c, fromSession); if (held) return held; }
    if (!body.toSession) return c.json({ error: "toSession is required" }, 400);

    // PL-007 — GUARD FIXBACK (Finding 1): same source-host-authority ordering
    // as handoff — explicit targetRepo validates BEFORE the cross-host branch.
    if (body.targetRepo) {
      const validation = validateTargetRepo(c, fromSession, body.targetRepo);
      if (!validation.ok) return c.json({ error: validation.error, message: validation.message, ...(validation.meta ?? {}) }, 400);
    }

    const resolution = typeof body.resolution === "string" ? body.resolution : undefined;
    const identityProvenance = resolveRecordedProvenance(c, identity);
    const writerRuntime = queueWriterRuntime(c, fromSession, identityProvenance);
    const crossHostBody = {
      resolution,
      fromSession,
      toSession: body.toSession,
      body: body.body,
      transitionNote: body.transitionNote,
      priority: body.priority,
      tier: body.tier,
      tags: body.tags,
      targetRepo: body.targetRepo,
      summary: body.summary,
      evidenceRef: body.evidenceRef,
      nudge: body.nudge,
      humanAlert: body.humanAlert,
      // The source close is request-authored. These fields stay on this daemon.
      identityProvenance,
      writerRuntime,
    };
    let notice: string | undefined;
    if (typeof body.hostId === "string") {
      const row = queueNetworkRow(c, { destination: body.toSession, hostId: body.hostId, networkId: (body as { networkId?: unknown }).networkId,
        explicit: (body as { hostExplicit?: unknown }).hostExplicit, sender: fromSession, verified: identity.provenance !== "claimed:v1" });
      if (row.kind === "refused") return row.response;
      if (row.kind === "network") return c.json({ error: "network_handoff_unsupported", message: NETWORK_HANDOFF(row.address) }, 400);
      notice = row.notice;
      if (row.hostId) body.hostId = row.hostId;
    }
    // The optional write check, as for a handoff (after the network row), with the resolution as the close will record it.
    const handoffCheck = await handoffWriteCheck(c, "queue.handoff_and_complete", "/api/queue/:qitemId/handoff-and-complete", qitemId, identity, body, resolution);
    if (handoffCheck.response) return handoffCheck.response;

    if (typeof body.hostId === "string" && !resolvesToLocalHost(body.hostId, getSelfHostId())) {
      return withNotice(await crossHostHandoff(c, qitemId, body.hostId, "done", crossHostBody, undefined, "forwarded", handoffCheck.crossHost), notice);
    }
    // Exact self id: finish a handoff that an earlier self-forward already started.
    if (typeof body.hostId === "string" && body.hostId === getSelfHostId()
      && priorSelfForwardSuccessor(c, qitemId, crossHostBody.toSession, body.hostId)) {
      return crossHostHandoff(c, qitemId, body.hostId, "done", crossHostBody, createSuccessorInProcess(c), "in-process", handoffCheck.crossHost);
    }

    { const refused = handoffCheck.guard?.(); if (refused) return refused; }
    const handoffBefore = handoffCheck.nested ? getRepo(c).newestTransitionId(qitemId) : 0;
    const keptBefore = (() => { const row = getRepo(c).getById(qitemId); return row ? { state: row.state, records: getRepo(c).keptHandoffHistory(row) } : null; })();
    try {
      const result = await getRepo(c).handoffAndComplete({
        qitemId,
        fromSession,
        toSession: body.toSession,
        body: body.body,
        transitionNote: body.transitionNote,
        resolution,
        priority: body.priority,
        tier: body.tier,
        tags: body.tags,
        targetRepo: body.targetRepo,
        summary: body.summary,
        evidenceRef: body.evidenceRef,
        evidenceRefRoots: evidenceRefRootsFrom(c),
        nudge: body.nudge,
        humanAlert: body.humanAlert,
        identityProvenance,
        writerRuntime,
        wakeWindow: true, // #4490: an agent's own handoff may share its destination's wake window
      });
      recordNested(handoffCheck.nested ?? null, getRepo(c), qitemId, handoffBefore, false);
      const destination = destinationAdvisory(c, result.created.destinationSession);
      const scopeCheckRequested = c.req.header(CLI_HANDOFF_SCOPE_ADVISORY_HEADER) === "1";
      const scope = scopeCheckRequested
        ? createScopeAdvisory(c, result.created.tags, {
          verb: "handoff-and-complete",
          ...handoffScopeSource(body.tags, result.closed.tags),
        })
        : null;
      const advisories = [destination, scope, ...(keptBefore ? earlierHandoffAdvisories(qitemId, keptBefore.records, keptBefore.state) : [])].filter(Boolean);
      return c.json({ ...result, ...(advisories.length > 0 ? { advisories } : {}),
        ...(scopeCheckRequested ? { [HANDOFF_SCOPE_CHECK_ACKNOWLEDGED]: true } : {}) }, 201);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/:qitemId/relayed-answer", async (c) => {
    const body = await c.req.json<Record<string, unknown> | null>().catch(() => null);
    const { attributedTo, text, channel, questionId, optionId, answeredAt, actor, expect } = body ?? {};
    // Optional: what the caller saw when it read the ask (its summary and its questions). Given, it must be whole.
    const seen = expect as { summary?: unknown; humanQuestions?: unknown } | undefined;
    if (expect !== undefined && (typeof expect !== "object" || expect === null || typeof seen?.summary !== "string" || !Array.isArray(seen?.humanQuestions))) {
      return c.json({ error: "invalid_relayed_answer", message: "expect, when given, names the ask's summary (a string) and its humanQuestions (a list) as you read them." }, 400);
    }
    if (typeof attributedTo !== "string" || !attributedTo.trim() || typeof text !== "string" || !text.trim()
      || typeof channel !== "string" || !channel.trim() || (questionId !== undefined && typeof questionId !== "string")
      || (optionId !== undefined && typeof optionId !== "string")
      || (answeredAt !== undefined && (typeof answeredAt !== "string"
        || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(answeredAt) || !Number.isFinite(Date.parse(answeredAt))))) {
      return c.json({ error: "invalid_relayed_answer", message: "Pass attributedTo, verbatim text and channel; name questionId/optionId as applicable, and supply answeredAt as an ISO timestamp only if known." }, 400);
    }
    const identity = requireSenderIdentity(c, { verb: "relay an answer", bodyClaim: typeof actor === "string" ? actor : null });
    if (!identity.ok) return identity.response;
    { const held = switchCustody(c, identity.session); if (held) return held; }
    const identityProvenance = resolveRecordedProvenance(c, identity);
    try {
      return c.json(getRepo(c).writeRelayedAnswer({ qitemId: c.req.param("qitemId"), actorSession: identity.session,
        identityProvenance,
        writerRuntime: queueWriterRuntime(c, identity.session, identityProvenance),
        relay: { attributedTo, text, channel, questionId, optionId, answeredAt },
        ...(seen ? { expect: { summary: seen.summary as string, humanQuestions: seen.humanQuestions as never } } : {}) }));
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // A decision made on the person's behalf, inside the decision room of the mode they have on. Recorded by the agent that
  // asked, on the ask's own row, beside the person's answers and never as one; refused when there's no room to decide in.
  app.post("/:qitemId/delegated-decision", async (c) => {
    const qitemId = c.req.param("qitemId");
    const body = await c.req.json<{ applicationId?: unknown; choices?: unknown; reason?: unknown; reversible?: unknown; actor?: string }>().catch(() => ({} as never));
    const identity = requireSenderIdentity(c, { verb: "record a delegated decision", bodyClaim: body.actor ?? null });
    if (!identity.ok) return identity.response;
    if (typeof body.applicationId !== "string" || !body.applicationId.trim()) {
      return c.json({ error: "application_required", message: "pass the applicationId from reading the person's decision room, so the decision is judged against that room" }, 400);
    }
    if (typeof body.reversible !== "boolean") {
      return c.json({ error: "reversible_required", message: "say whether this decision can be undone (reversible: true or false)" }, 400);
    }
    const db = c.get("db" as never) as Database.Database | undefined;
    const repo = getRepo(c);
    const modes = db ? new HumanModeService({ db }) : null;
    const choices = Array.isArray(body.choices)
      ? body.choices.filter((ch): ch is { questionId?: string | null; chosen: string } => typeof ch === "object" && ch !== null && typeof (ch as { chosen?: unknown }).chosen === "string")
      : [];
    const result = repo.recordDelegatedDecision({
      qitemId,
      actorSession: identity.session,
      writerRuntime: queueWriterRuntime(c, identity.session, resolveRecordedProvenance(c, identity)),
      expectedApplicationId: body.applicationId.trim(),
      // Read inside the recorder's transaction, so a mode ending meanwhile can't have a decision recorded under it.
      currentApplication: (entityId) => {
        const current = modes?.current(entityId);
        return current ? { applicationId: current.applicationId, entityId: current.entityId, modeName: current.modeName, decisionRoom: current.settings.decisionRoom } : null;
      },
      choices,
      reason: typeof body.reason === "string" ? body.reason : "",
      reversible: body.reversible,
    });
    if (result.status === "refused") return c.json({ error: result.reason, message: result.message }, result.reason === "not-found" ? 404 : 409);
    return c.json({ ok: true, item: result.item });
  });

  // POST /:qitemId/fallback
  app.post("/:qitemId/fallback", async (c) => {
    const qitemId = c.req.param("qitemId");
    const body = await c.req.json<{ fallbackDestination?: string; reason?: string }>().catch(() => ({} as never));
    if (!body.fallbackDestination) return c.json({ error: "fallbackDestination is required" }, 400);
    try {
      const item = getRepo(c).routeToFallback(qitemId, body.fallbackDestination, body.reason ?? "manual");
      return c.json(item);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // GET /whoami — caller's queue position from the daemon's perspective.
  // MUST precede /:qitemId so the literal path wins.
  // New work addressed to a seat (rig queue wait, the MCP wait tool): its pending rows that changed after `since`, all of
  // them with no `since`, waiting up to waitSeconds for some to arrive. The answer's cursor is the next call's `since`. An
  // open wait is listening, never a pickup: the caller claims what it takes.
  app.get("/wait", async (c) => {
    const seat = c.req.query("seat")?.trim();
    if (!seat) return c.json({ error: "seat_required", message: "seat is required: the session whose new work to wait for" }, 400);
    const seconds = Number(c.req.query("waitSeconds") ?? "0");
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > 50) {
      return c.json({ error: "invalid_wait_seconds", message: "waitSeconds must be an integer from 0 to 50" }, 400);
    }
    const sinceRaw = c.req.query("since");
    const since = sinceRaw === undefined || sinceRaw === "" ? null : Number(sinceRaw);
    if (since !== null && (!Number.isSafeInteger(since) || since < 0)) {
      return c.json({ error: "invalid_since", message: "since must be a cursor from an earlier wait: a whole number, 0 or more" }, 400);
    }
    if (seconds > 0) exemptSlowOpRequest(c);
    // A seat waiting on its own queue is reading it, so it checks in as a list of its inbox does, when the wait starts and
    // when it answers: the listening the create receipt and the stuck sweep report. Another actor's wait isn't the seat's.
    const repo = getRepo(c);
    const sender = transportSenderSession(c);
    const ownWait = !!sender && repo.isSameSession(sender, seat);
    if (ownWait) repo.recordInboxCheckIn(sender);
    const result = await waitForInboxWork(repo, getEventBus(c), seat, since, seconds, c.req.raw.signal);
    // Its answer is the seat's latest read, written past the once-a-minute limit so listening counts from it.
    if (ownWait) repo.recordInboxCheckIn(sender, new Date(), { everyRead: true });
    return c.json(result);
  });

  app.get("/whoami", (c) => {
    const session = c.req.query("session");
    if (!session) return c.json({ error: "session is required" }, 400);
    const recentLimit = c.req.query("recentLimit")
      ? Number.parseInt(c.req.query("recentLimit")!, 10)
      : undefined;
    // whoami clamps any number to 1..200, but NaN passes the clamp and reaches SQL.
    if (Number.isNaN(recentLimit)) {
      return c.json({ error: "recentLimit must be a number" }, 400);
    }
    const repo = getRepo(c);
    const position = repo.whoami(session, { recentLimit });
    // OPR.0.5.8.14: the derived work node rides the verb that already answers "what does
    // the daemon think I hold". Same DI style as the sibling routes; a missing store means
    // no configured root, which the derivation reports as a refusal rather than a guess.
    const store = c.get("settingsStore" as never) as SettingsStore | undefined;
    let missionsRoot: string | null = null;
    try {
      const value = store?.resolveOne("workspace.slices_root").value;
      missionsRoot = value ? String(value) : null;
    } catch {
      missionsRoot = null;
    }
    // Catalogued projects own their missions roots only when exactly one project
    // tag names a healthy catalog entry. Every other project-tag case falls back
    // to the configured root and records why, so whoami never turns an unusable
    // catalog hint into a confident wrong-project answer.
    let catalogStatus: "missing" | "usable" | "unavailable" = "missing";
    let projectMissionsRoots = new Map<string, { root: string | null; error?: string }>();
    // Healthy catalogued project roots, for the refocus trace: a project can live outside
    // workspace.root, and the trace can only ascend to a root it knows (#2693).
    let workRoots: string[] = [];
    let catalogPath: string | null = null;
    let catalogError: unknown;
    try {
      catalogPath = projectCatalogPaths(c).catalog;
    } catch {
      // No workspace root configured: there is no catalog to consult.
      catalogPath = null;
    }
    if (catalogPath) try {
      const entries = readProjectCatalog(catalogPath);
      if (entries) {
        catalogStatus = "usable";
        const projects = listProjects(c).projects;
        // A former id a project declares resolves to that project's root too (#3261).
        projectMissionsRoots = new Map(projects.flatMap((project) => projectIdsOf(project).map((id) => [id, {
          root: project.error ? null : project.missionsRoot,
          error: project.error,
        }] as const)));
        workRoots = projects.filter((project) => !project.error).map((project) => project.root);
      }
    } catch (error) {
      catalogStatus = "unavailable";
      catalogError = error;
    }
    // The project this seat's broad refocus orientation belongs to when no typed baton names
    // one (#3320), chosen as work-install chooses: the only catalog entry, then the rig's
    // association, the seat's working folder, the only unclaimed entry. No unique answer is
    // reported with its reason, never guessed.
    let workProject: { id: string; root: string; selectedBy: string } | { error: string } | undefined;
    const unselected = (error: unknown) => {
      const candidates = error instanceof ProjectReadError && error.candidates?.length ? ` (candidates: ${error.candidates.join(", ")})` : "";
      return { error: `${error instanceof Error ? error.message : String(error)}${candidates}` };
    };
    // An unreadable catalog selects nothing; say why, and the trace keeps the workspace root.
    if (catalogStatus === "unavailable") workProject = unselected(catalogError);
    if (catalogPath && catalogStatus === "usable") {
      try {
        const only = selectCatalogProject(catalogPath);
        if (only) workProject = { ...only, selectedBy: "single" };
      } catch (error) {
        if (error instanceof ProjectReadError && error.code === "project_required") {
          let cwd: string | null = null;
          try {
            const db = c.get("db" as never) as Database.Database | undefined;
            const seat = db && db.prepare("SELECT n.cwd FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE s.session_name = ? ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1")
              .get(physicalSessionName(db, session)) as { cwd: string | null } | undefined;
            cwd = seat?.cwd ?? null;
          } catch { /* No recorded working folder: selection continues without it. */ }
          try { workProject = inferCatalogProject(catalogPath, error, { rigName: rigFromSession(session), cwd }, []); }
          catch (inferred) { workProject = unselected(inferred); }
        } else workProject = unselected(error);
      }
    }
    // A row that names a mission but no project is read in the one healthy catalog project this seat's rig is associated
    // with (workspace.yaml `projects[].rigs`, the rule inferCatalogProject applies), labelled as inferred, never as the
    // row's own declaration: the project the rig selects, or the only catalog entry when that entry lists this rig. Any
    // other selection (an only entry that doesn't list the rig, the seat's folder, the only unclaimed entry), none, or an
    // unhealthy entry keeps the configured root, as before.
    const rigName = rigFromSession(session);
    const rigProject = workProject && "root" in workProject && (workProject.selectedBy === "rig"
      || (workProject.selectedBy === "single" && rigName && catalogPath
        && catalogRigClaims(catalogPath).claims.get(workProject.id)?.includes(rigName))) ? workProject.id : null;
    const rigProjectRoot = rigProject ? projectMissionsRoots.get(rigProject) : undefined;
    const inferredRoot = rigProject && rigProjectRoot?.root && !rigProjectRoot.error ? rigProjectRoot.root : null;
    const currentWorkRoot: MissionsRootResolver = (row: CurrentWorkRow) => {
      const projectTags = (row.tags ?? []).flatMap((tag) => tag.split(",").map((part) => part.trim()))
        .filter((tag) => tag.startsWith("project:"));
      const projectIds = [...new Set(projectTags.map((tag) => tag.slice("project:".length).trim()).filter(Boolean))];
      // It stands in for the row's own project, and the configured root could hold a mission of the same name: ambiguous,
      // so a held or pending row's scope carries the label too.
      if (projectTags.length === 0 && inferredRoot) {
        // A row that resolves under the configured root today, and whose mission the inferred root doesn't hold, keeps
        // the configured root, unlabelled as before: two roots in a fixed order, never a search for the mission.
        const missions = tagValues(row.tags ?? [], "mission:");
        if (missionsRoot && missions.length === 1 && resolveWorkNodeDirs(inferredRoot, missions[0]!).length === 0
          && resolveWorkNodeDirs(missionsRoot, missions[0]!).length === 1) return { root: missionsRoot };
        return { root: inferredRoot, reason: `project ${rigProject} inferred from this seat's rig; the row names no project; add project:<id> to the row to name it`, ambiguous: true };
      }
      if (projectIds.length === 0) return { root: missionsRoot };
      // Whether another root could hold a same-named mission when the configured root stands in for the row's project:
      // an unreadable catalogue can't say, and a readable one can only if it lists project roots. With no catalogue
      // configured the configured root is the only one, so the stand-in is no ambiguity (the reasons are unchanged).
      const otherRoots = catalogStatus === "unavailable" || (catalogStatus === "usable" && projectMissionsRoots.size > 0);
      if (projectIds.length !== 1) {
        return { root: missionsRoot, reason: `multiple project tags (${projectIds.join(", ")}); used configured root`, ambiguous: otherRoots };
      }
      const projectId = projectIds[0]!;
      if (catalogStatus !== "usable") {
        return { root: missionsRoot, reason: `project:${projectId} could not be used because the workspace catalog is ${catalogStatus === "missing" ? "not configured" : "unavailable"}; used configured root`, ambiguous: otherRoots };
      }
      const project = projectMissionsRoots.get(projectId);
      if (!project) return { root: missionsRoot, reason: `project:${projectId} is not in the project catalogue; used configured root`, ambiguous: otherRoots };
      // The row's own project is catalogued but its root can't be read: its mission may be there.
      if (project.error || !project.root) return { root: missionsRoot, reason: `project:${projectId} is unavailable in the project catalogue; used configured root`, ambiguous: true };
      return { root: project.root };
    };
    // Deliberately NOT position.asDestination.recent: that is a capped, mixed-state display
    // projection, so a second in-progress baton past the cap would be invisible and the
    // ambiguity refusal would degrade into a confident wrong answer. The derivation reads
    // the unbounded in-progress set, which makes it independent of recentLimit.
    const inProgress = repo.listInProgressForDestination(session);
    const derived = deriveCurrentWork(inProgress, currentWorkRoot);
    const lookups = {
      getRow: (qitemId: string) => repo.getById(qitemId) ?? null,
      continuationOf: (qitemId: string) => repo.currentParkContinuation(qitemId),
    };
    // When no single work node is settled, the plain answer names every in-progress
    // candidate and asks the agent to choose, rather than a count alone.
    const choice = deriveCurrentWorkChoice(derived, inProgress, currentWorkRoot, lookups, missionsRoot);
    const choiceField = choice ? { currentWorkChoice: choice } : {};
    let role: RoleOrientation = { state: "unknown", reason: "calling node unavailable", files: [] };
    try {
      const identity = (c.get("whoamiService" as never) as WhoamiService | undefined)
        ?.resolve({ sessionName: transportSenderSession(c) ?? session, compact: true });
      role = deriveRole(c.get("db" as never) as Database.Database | undefined, identity?.identity.nodeId ?? null);
    } catch { /* Ambiguous/unavailable identity is not an absent role declaration. */ }
    // Held and next work are bounded display lists, read only in blocked and pending states.
    // Each list gets its own bound, so newer pending rows can never push a set-aside row out of
    // "held" (a parked row silently missing there is the costliest miss).
    const readHeldAndNext = () => {
      const held = repo.list({ destinationSession: session, state: ["blocked"], limit: WORK_CANDIDATE_LIST_LIMIT + 1 });
      const next = repo.list({ destinationSession: session, state: ["pending"], limit: WORK_CANDIDATE_LIST_LIMIT + 1 });
      return { held: held.slice(0, WORK_CANDIDATE_LIST_LIMIT), next: next.slice(0, WORK_CANDIDATE_LIST_LIMIT),
        heldTruncated: held.length > WORK_CANDIDATE_LIST_LIMIT, nextTruncated: next.length > WORK_CANDIDATE_LIST_LIMIT };
    };
    // OPR.0.7.0.12: labelled work candidates for the refocus packet, only on request, so the
    // default answer is unchanged. In-progress rows are the candidate evidence, so they come
    // from the same unbounded read as the derivation.
    // The seat's current workflow packets with their step and packet-bound guidance, for the post-compaction refocus.
    // Only on request (workflow=1), as candidates=1 and held=1 are, so the default answer is unchanged.
    const workflowField = c.req.query("workflow") === "1"
      ? { workflowPackets: readSeatWorkflowPackets({ queueRepo: repo, session,
        runtime: c.get("workflowRuntime" as never) as WorkflowRuntime | undefined }) }
      : {};
    if (c.req.query("candidates") === "1") {
      const { held, next, heldTruncated, nextTruncated } = readHeldAndNext();
      const workCandidates = deriveWorkCandidates([...inProgress, ...held, ...next], currentWorkRoot, lookups, missionsRoot);
      // The selected project's own missions, by its catalog entry's missions root, which may sit outside workspace.root:
      // the trace lists these when it orients from that project. An unhealthy entry adds none and keeps today's listing.
      const selectedMissionsRoot = workProject && "root" in workProject ? projectMissionsRoots.get(workProject.id)?.root : null;
      const projectMissions = workProject && "root" in workProject && selectedMissionsRoot
        ? listProjectMissions(workProject.id, selectedMissionsRoot) : null;
      return c.json({ ...position, ...derived, ...choiceField, role, workRoots, ...(workProject ? { workProject } : {}), ...workflowField,
        // heldAndNextTruncated stays for trace scripts that predate the per-list flags.
        workCandidates: { ...workCandidates, ...(projectMissions ? { projectMissions } : {}),
          heldTruncated, nextTruncated, heldAndNextTruncated: heldTruncated || nextTruncated } });
    }
    // Nothing in progress: the seat's held and pending rows, each with its own resolved scope, so refocus can show them
    // as context (never as current work) from its one lookup. Only on request (held=1), as candidates=1 is, so the
    // default answer is unchanged. Absent when there are none.
    let heldField = {};
    if (c.req.query("held") === "1" && inProgress.length === 0) {
      const { held, next, heldTruncated, nextTruncated } = readHeldAndNext();
      if (held.length > 0 || next.length > 0) {
        // No default missions root: the host's mission listing is the work packet's, not needed here.
        const scoped = deriveWorkCandidates([...held, ...next], currentWorkRoot, lookups, null);
        heldField = { heldAndPendingWork: { missionsRoot, held: scoped.held, next: scoped.next, heldTruncated, nextTruncated } };
      }
    }
    return c.json({ ...position, ...derived, ...choiceField, ...heldField, role, workRoots, ...(workProject ? { workProject } : {}), ...workflowField });
  });

  // GET /list — list with filters. MUST precede /:qitemId so the literal path wins.
  //
  // OPR.0.3.2.20 — `?attention=1` filter for the For You priority
  // windowing slice. Returns OPEN attention-class qitems (the durable
  // source of truth for the UI Action-required + Approval lenses) so
  // those surfaces don't depend on the lossy ephemeral client event
  // FIFO. Class membership matches the mission-control read layer
  // semantics: tier='human-gate' OR the ONE contract predicate
  // isHumanSeatSessionRef (human-seat /^human…@(kernel|host)$/ OR the A2
  // virtual-domain leg <local>@external). Open state defaults
  // to pending|in-progress|blocked (callers can still override via
  // `state=...`). Composable with destinationSession/sourceSession/
  // targetRepo/limit.
  // OPR.0.4.4.15 FR-1 — the aggregated attention read: ONE payload in the
  // shared P4 fanout contract ({items, hosts}); absent a host query, local is included,
  // subscribed remote hosts fanned out DAEMON-SIDE (bearer never in the
  // browser). A NEW sibling endpoint by arch ruling 3 — the existing
  // /list?attention=1 wire below stays byte-preserved (the strongest form
  // of the zero-config negative AC).
  app.get("/attention-aggregate", async (c) => {
    const repo = getRepo(c);
    const store = c.get("settingsStore" as never) as SettingsStore | undefined;
    // Same DI style as every other context dep — tests/QA inject a loader;
    // production falls back to the shared S11 reader over the operator's
    // real hosts.yaml.
    const registryLoader = (c.get("hostRegistryLoader" as never) as (() => ReturnType<typeof loadHostRegistry>) | undefined) ?? loadHostRegistry;
    const payload = await aggregateAttention({
      // The SAME repo query the /list attention path runs, same open-state
      // default — invoked, not duplicated.
      listLocalAttention: () => repo.listAttention({ state: ["pending", "in-progress", "blocked"] }) as unknown as AttentionItem[],
      listSubscriptions: () => (store ? store.listFeedHostSubscriptions() : []),
      loadRegistry: registryLoader,
      // The request's remote fetch, as every other cross-machine read takes it: a machine that dialed in (linked without Tailscale) is
      // in the registry above at its channel URL, which only this fetch reaches, so with the bare fetch its people's questions never came.
      fetchImpl: c.get("remoteFetchImpl" as never) as typeof fetch | undefined,
    }, c.req.query("host"));
    return c.json(payload);
  });

  // Open FYIs are distinct from the receipt-based delivery history below.
  app.get("/open-human-updates", (c) => {
    const raw = Number(c.req.query("limit") ?? 20);
    if (!Number.isInteger(raw) || raw < 1 || raw > 100) return c.json({ error: "limit must be an integer from 1 to 100" }, 400);
    const { perspective, inView } = feedPerspective(getRepo(c), c.req.query("view"));
    const window = getRepo(c).listOpenHumanUpdates({ limit: perspective ? 1001 : raw + 1 });
    const rows = window.filter((row) => inView(row.destinationSession));
    return c.json({ items: rows.slice(0, raw), limit: raw, truncated: rows.length > raw || (perspective !== undefined && window.length > 1000),
      ...(perspective ? { perspective } : {}) });
  });

  app.get("/human-updates", (c) => {
    const raw = Number(c.req.query("limit") ?? 20);
    if (!Number.isInteger(raw) || raw < 1 || raw > 100) return c.json({ error: "limit must be an integer from 1 to 100" }, 400);
    // With `view`, only the updates in that Feed view (the same rule as /api/attention's), read from the widest window; a
    // full window means more of them may be older than it.
    const { perspective, inView } = feedPerspective(getRepo(c), c.req.query("view"));
    const window = getRepo(c).listDeliveredHumanUpdates({ limit: perspective ? 101 : raw + 1 });
    const rows = window.filter((row) => inView(row.destinationSession));
    return c.json({ items: rows.slice(0, raw), limit: raw, truncated: rows.length > raw || (perspective !== undefined && window.length > 100),
      ...(perspective ? { perspective } : {}) });
  });

  app.get("/commit-transitions", (c) => {
    const { rig, targetRepo, tag, commit, limit: rawLimit } = c.req.query();
    const limit = rawLimit === undefined ? LIST_DEFAULT_LIMIT : Number(rawLimit);
    if (!rig || !targetRepo || !tag || !commit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) ||
        !Number.isInteger(limit) || limit < 1 || limit > 10_000) {
      return c.json({ error: "invalid_commit_transition_scope",
        message: "Supply rig, targetRepo, tag, a full commit hash, and an optional limit from 1 to 10000." }, 400);
    }
    return c.json(listCommitTransitions(getRepo(c).db, { rig, targetRepo, tag, commit }, limit));
  });

  app.get("/list", (c) => {
    const destinationSession = c.req.query("destinationSession") || undefined;
    const sourceSession = c.req.query("sourceSession") || undefined;
    const rawTags = c.req.queries("tag") ?? [];
    if (rawTags.some((tag) => tag.trim().length === 0)) {
      return c.json({ error: "tag_invalid", message: "tag filters cannot be blank" }, 400);
    }
    const tags = [...new Set(rawTags)];
    const stateRaw = c.req.query("state") || undefined;
    const targetRepo = c.req.query("targetRepo") || undefined;
    const parsedLimit = queryLimit(c);
    if (!parsedLimit.ok) return parsedLimit.response;
    const pageLimit = parsedLimit.limit ?? LIST_DEFAULT_LIMIT;
    const asSession = c.req.query("as") || undefined;
    const compact = c.req.query("compact") === "1";
    const rig = c.req.query("rig") || undefined;
    const activeOnly = c.req.query("activeOnly") === "1";
    const attention = c.req.query("attention") === "1";
    // Follow-through reads: a handoff's successor, and items updated since a time. Rows store ts_updated as
    // toISOString(), so the time is normalized to that form before it's compared.
    const handedOffFrom = c.req.query("handedOffFrom") || undefined;
    const updatedSinceRaw = c.req.query("updatedSince") || undefined;
    const updatedSinceMs = updatedSinceRaw === undefined ? undefined : Date.parse(updatedSinceRaw);
    if (updatedSinceMs !== undefined && Number.isNaN(updatedSinceMs)) {
      return c.json({ error: "updated_since_invalid", message: `updatedSince must be an ISO-8601 time (got "${updatedSinceRaw}")` }, 400);
    }
    const updatedSince = updatedSinceMs === undefined ? undefined : new Date(updatedSinceMs).toISOString();
    // `party` (repeatable): only items one of these seats sent or is sent, before the limit (a network member's room).
    const parties = c.req.queries("party")?.filter((party) => party.trim() !== "");

    // Trim each name so "pending, in-progress" matches like "pending,in-progress". A blank name
    // stays in the filter (it matches no row), so a filter of only commas or spaces stays explicit.
    const state: QueueState[] | undefined = stateRaw
      ? (stateRaw.split(",").map((s) => s.trim()) as QueueState[])
      : attention
        ? ["pending", "in-progress", "blocked"]
        : undefined;

    if (!attention) {
      const repo = getRepo(c);
      const items = cutListPage(c, pageLimit, repo.list({
        tag: tags.length > 0 ? tags : undefined,
        destinationSession,
        sourceSession,
        state,
        targetRepo,
        limit: listReadLimit(pageLimit),
        asSession,
        compact,
        rig,
        activeOnly,
        handedOffFrom,
        updatedSince,
        sortByUpdated: c.req.query("sort") === "updated",
        ...(parties?.length ? { parties } : {}),
      }));
      // A seat that lists its own active inbox is checking in; the stuck sweep reads that for hosted members that pick up
      // work by polling. Another actor's read, a read with no sender, a read that can't return pending rows, a read of
      // only what the seat sent (`as` and `sourceSession` both the seat, no destination) and the attention view aren't.
      // A follow-through read (`handedOffFrom`, no destination) returns the seat's inbox only when the row was handed to
      // it; one the seat handed on returns only what it sent, so it counts only when it returned a pending row addressed
      // to the seat. A check-in proves the seat was reading, never that it saw or took any row.
      const sender = transportSenderSession(c);
      const named = [destinationSession, asSession].filter((s): s is string => !!s);
      const sentOnly = !destinationSession && !!sender && ((!!sourceSession && repo.isSameSession(sender, sourceSession))
        || (!!handedOffFrom && !items.some((item) => item.state === "pending" && repo.isSameSession(sender, item.destinationSession))));
      if (sender && named.length > 0 && !sentOnly && (!state || state.includes("pending")) && named.every((s) => repo.isSameSession(sender, s))) {
        repo.recordInboxCheckIn(sender);
      }
      const faces = handoffSuccessorsMany(repo, items.filter((item) => item.state === "handed-off" || item.closureReason === "handed_off_to"
        || ((isTerminalState(item.state) || item.state === "canceled") && item.closureReason === "superseded" && item.closureTarget?.startsWith("qitem-"))));
      return c.json(items.map((item) => faces.has(item.qitemId) ? { ...item, ...faces.get(item.qitemId) } : item));
    }

    // OPR.0.3.2.20 — attention path goes through
    // QueueRepository.listAttention, which pushes the attention
    // predicate INTO the SQL WHERE clause so the LIMIT applies AFTER
    // attention filtering. Window-independent by construction: an
    // old human-gate item is never evicted by routine open qitems,
    // however many of them land after it (guard re-verify
    // BLOCKER 1). The earlier fetch-then-filter
    // shape (ATTENTION_FETCH_BOUND) is gone — the LIMIT bound is the
    // user-facing one only, applied at the SQL layer post-predicate.
    //
    // destinationSession/sourceSession/targetRepo are composable with
    // the attention predicate at the SQL layer (guard re-verify
    // BLOCKER 1 — the previous forward-fix
    // dropped composition). Scoped attention queries (e.g.,
    // attention=1&destinationSession=...) return ONLY the matching
    // attention items.
    const items = getRepo(c).listAttention({
      limit: listReadLimit(pageLimit),
      state,
      tag: tags.length > 0 ? tags : undefined,
      destinationSession,
      sourceSession,
      targetRepo,
      handedOffFrom,
      updatedSince,
    });
    // Defense-in-depth: refine with the JS predicate so the SQL
    // LIKE superset cannot leak a malformed destination through. An ask to a registered person addressed as a seat or
    // an alias is a member by its classification, as listAttention selected it, and so is a team's open question to the
    // person in their own conversation. The page is cut and marked after the refinement, so a row it drops never reads
    // as more rows.
    const repo = getRepo(c);
    const filtered = items.filter((item) => isAttentionItem(item) || repo.isCurrentHumanAsk(item.qitemId) || repo.isOpenConversationQuestion(item));
    // A full read that the refinement thinned to the limit or fewer can't tell whether accepted rows lie past it, so the
    // page carries no marker rather than claim either way.
    if (pageLimit >= 0 && items.length > pageLimit && filtered.length <= pageLimit) return c.json(filtered);
    return c.json(cutListPage(c, pageLimit, filtered));
  });

  // GET /overdue — surfaces in-progress qitems past closure_required_at.
  // MUST precede /:qitemId.
  app.get("/overdue", (c) => {
    // Slice 15 (finding 2): rig-scoped + bounded + compact-by-default, mirroring
    // /list — so `rig queue overdue` no longer dumps every rig's full bodies.
    const q = c.req.query();
    const rig = q.rig || undefined;
    const limitRaw = q.limit !== undefined ? Number.parseInt(q.limit, 10) : undefined;
    const limit = limitRaw !== undefined && Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : undefined;
    // findOverdue binds the limit into SQL; refuse a value SQLite cannot bind rather than answer 500.
    if (limit !== undefined && limit >= SQL_LIMIT_BOUND) {
      return c.json({ error: "limit must be an integer" }, 400);
    }
    const compact = q.compact === "1" || q.compact === "true";
    const items = getRepo(c).findOverdue({ rig, limit, compact });
    return c.json(items);
  });

  // Each connected assistant on this host and whether it's checking its queue, with this daemon's own host id: the check-ins
  // are this host's, so a reader matches members to it without needing a terminal seat to learn it. A status only:
  // work addressed to an assistant that isn't checking in still queues and is rung as before. Precedes /:qitemId.
  app.get("/hosted-members", (c) => c.json({ hostId: getSelfHostId(), members: getRepo(c).hostedMemberCheckIns() }));

  // GET /undelivered — surfaces pending create-path nudge failures plus active
  // human-notification episodes whose gateway delivery ledger failed or never posted.
  // Rig-scoped + bounded + compact-by-default, mirroring /overdue.
  // MUST precede /:qitemId. READ-only (no retry — DR-2 is PM-gated on this surface's measurement).
  app.get("/undelivered", (c) => {
    const q = c.req.query();
    const rig = q.rig || undefined;
    const limitRaw = q.limit !== undefined ? Number.parseInt(q.limit, 10) : undefined;
    const limit = limitRaw !== undefined && Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : undefined;
    const compact = q.compact === "1" || q.compact === "true";
    const items = getRepo(c).findUndelivered({ rig, limit, compact });
    // 0.5.1-54 classifier fold (PM ruling): LABEL each strand transient vs permanent-topology so the
    // count is actionable — permanent-topology (destination unresolvable on this daemon) routes to the
    // addressing family, not retry; transient is the only class a future DR-2 (held n=1) would touch.
    // OPR.0.5.6.14 — the LEDGER class wins when the repo derived one
    // (transport-failed / never-posted); the nudge-literal regex classifies
    // only the legacy pane-bound strands.
    const classified = items.map((it) => ({ ...it, deliveryFailureClass: it.deliveryFailureClass ?? classifyNudgeFailure(it.lastNudgeResult) }));
    return c.json(classified);
  });

  // GET /recent-transitions — one bounded, read-only topology chronology over
  // typed queue state/closure facts. `scope=instance` spans local rigs in ONE
  // read; a rig query stays backward-compatible. Each entry's `summary` is the authored
  // subject (null when none); `bodyPreview` is display text derived from the body for a row
  // with no summary (see RecentQueueTransition). MUST precede /:qitemId.
  app.get("/recent-transitions", (c) => {
    const scopeKind = c.req.query("scope")?.trim();
    const rig = c.req.query("rig")?.trim();
    if (scopeKind && scopeKind !== "instance" && scopeKind !== "rig") {
      return c.json({ error: "invalid_scope", message: "scope must be instance or rig" }, 400);
    }
    if (scopeKind !== "instance" && !rig) {
      return c.json({ error: "rig_required", message: "rig is required for a rig RECENT read" }, 400);
    }
    const raw = c.req.query("limit");
    const parsed = raw == null ? DEFAULT_RECENT_TRANSITIONS_LIMIT : Number.parseInt(raw, 10);
    const limit = Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_RECENT_TRANSITIONS_LIMIT;
    const scope = scopeKind === "instance"
      ? { kind: "instance" } as const
      : { kind: "rig", rig: rig! } as const;
    return c.json(getRepo(c).listRecentTransitions(scope, limit));
  });

  // Live's "usual" (src/domain/live-usual.ts): per agent, the median pickup and finish over the last days (no median without enough
  // history); per team, steps per hour of the day. One bounded read when Live opens; the Studio host caches it. MUST precede /:qitemId.
  app.get("/usual", (c) => {
    const raw = Number.parseInt(c.req.query("days") ?? "", 10);
    const days = Number.isInteger(raw) && raw >= 1 && raw <= 30 ? raw : USUAL_DAYS;
    return c.json(readUsual(getRepo(c).db, { days }));
  });

  // ---- SSE watch over coordination events ----
  // MUST precede /:qitemId so the literal `watch` and `sse` paths win
  // over the bare-param route (otherwise GET /api/queue/sse resolves as
  // /:qitemId with qitemId="sse" and returns 404 qitem_not_found).
  // Mounted at both /watch (legacy alias) and /sse (Phase A contract per IMPL).
  // Same handler; either path emits the identical event stream.
  const sseHandler = (c: Parameters<typeof streamSSE>[0]) => {
    const eventBus = getEventBus(c);
    return streamSSE(c, async (stream) => {
      const unsubscribe = eventBus.subscribe((event) => {
        if (
          event.type !== "queue.created" &&
          event.type !== "queue.handed_off" &&
          event.type !== "queue.claimed" &&
          event.type !== "queue.unclaimed" &&
          event.type !== "qitem.fallback_routed" &&
          event.type !== "qitem.closure_overdue" &&
          event.type !== "inbox.absorbed" &&
          event.type !== "inbox.denied"
        ) return;
        const sse = { id: String(event.seq), data: JSON.stringify(event) };
        stream.writeSSE(sse).catch(() => {});
      });

      try {
        await new Promise<void>((resolve) => {
          stream.onAbort(() => resolve());
        });
      } finally {
        unsubscribe();
      }
    });
  };

  app.get("/watch", sseHandler);
  app.get("/sse", sseHandler);

  // Ordinary queue read authority; no app request, mutation or cross-host lookup.
  app.get("/:qitemId/lineage", (c) => {
    const rootId = c.req.param("qitemId");
    const graph = recordedQueueGraph(getRepo(c), rootId, { includeAncestors: true });
    const rootAvailable = graph.nodes.has(rootId);
    const nodes = [...graph.nodes.values()].map(item => ({
      qitemId: item.qitemId, state: item.state, body: item.body, summary: item.summary,
      sourceSession: item.sourceSession, destinationSession: item.destinationSession,
      replyTo: item.replyTo ?? null, handedOffFrom: item.handedOffFrom, handedOffTo: item.handedOffTo,
      blockedOn: item.blockedOn, closureReason: item.closureReason, evidenceRef: item.evidenceRef,
      completion: { status: ["done", "canceled", "denied", "failed", "handed-off"].includes(item.state) ? "closed-as-recorded" : "open" },
    }));
    return c.json({ rootId, scope: "this-daemon", status: !rootAvailable ? "unknown" : graph.partial ? "partial" : "available",
      nodes, edges: graph.edges, partial: graph.partial, partialReasons: graph.partialReasons, unresolved: graph.unresolved,
      limits: graph.limits, completion: { status: "unknown" }, ...(!rootAvailable ? { error: "qitem_not_found" } : {}) }, rootAvailable ? 200 : 404);
  });

  // GET /:qitemId/transitions — registered before /:qitemId so the literal
  // suffix wins over the bare param route.
  app.get("/:qitemId/transitions", (c) => {
    const repo = getRepo(c);
    // #3269: a caller that names its sender (?sender=, as update and block --host do) reads the item its write reaches:
    // its own, under another id here when it was moved.
    const sender = c.req.query("sender")?.trim();
    const target = byIdWriteTarget(repo.db, c.req.param("qitemId"), sender ? sender : c.req.query("senderUnknown") === "1" ? null : undefined);
    if ("error" in target) {
      const { status, ...refusal } = target;
      return c.json(refusal, status);
    }
    const qitemId = target.qitemId;
    if (!repo.exists(qitemId)) return c.json({ error: "qitem_not_found" }, 404);
    return c.json(repo.listTransitions(qitemId));
  });

  // GET /:qitemId — show one
  // #3269: a sender's own item here, by the id the sender gave it: a create's read-back after a lost answer. The sender's
  // host id is a value, since the read is a direct call: it only narrows what this caller can already read by local id.
  app.get("/by-sender/:qitemId", (c) => {
    const qitemId = c.req.param("qitemId");
    const sender = c.req.query("sender")?.trim();
    if (!sender) return c.json({ error: "sender_required", message: "Name the sending daemon's host id: ?sender=<host id>." }, 400);
    const db = getRepo(c).db;
    // #4345 item 10: a caller that says which create it read back for (`side`: a seat's create here, or a relay's) gets
    // only that side's item under this host's own id, and never one it can't be shown to be: a lost create isn't
    // confirmed from the other create's row, or from a record from before this host told the two apart.
    const side = c.req.query("side");
    if (side !== undefined && side !== "seat" && side !== "relay") return c.json({ error: "invalid_side", message: "side is seat or relay." }, 400);
    const sided = side !== undefined && sender === getSelfHostId();
    // Every answer to a sided read says which side it applied (null: the sender isn't this host's id, so no side
    // applies), so a caller can tell this daemon's answer from one by a daemon that ignores `side`.
    const applied = side !== undefined ? { sideApplied: sided ? side : null } : {};
    const found = senderLocalItem(db, qitemId, sender, sided ? side === "seat" : undefined);
    // An item moved here from another id is that create's work, never a create sent under its new id, for either side. One
    // whose receipt has no kind is from before this host told the two creates apart, and answers as before.
    const movedItem = () => knownMovedItem(db, qitemId);
    if (sided && side === "seat" && found && !seatItemProven(db, qitemId, sender, found.localQitemId)) {
      if (found.localQitemId === qitemId && movedItem()) {
        return c.json({ ...applied, error: "qitem_not_found", rowUnderId: "moved-item", message: `the row under ${qitemId} here is an item that moved here from another id, so it can't be shown to be this create` }, 404);
      }
      return c.json({ ...applied, error: "qitem_not_found", rowUnderId: "unchecked", message: `the item under ${qitemId} here was recorded before this host told a seat's create from a relayed one, so it can't be shown to be this create` }, 404);
    }
    if (found?.ambiguousWith) {
      return c.json({ ...applied, error: "sender_item_ambiguous", localQitemIds: [found.localQitemId, found.ambiguousWith],
        message: `${sender} has two items under ${qitemId} here (a local create and a relayed one): ${found.localQitemId} and ${found.ambiguousWith}. Neither is assumed; read each by its id.` }, 409);
    }
    if (!found || !found.present) {
      // Who holds a row under this id, when it isn't this sender's: another recorded sender's work, or a row whose sender
      // wasn't recorded (it may still be this sender's, made before senders were recorded or when its sender wasn't proven).
      const row = !found && db.prepare("SELECT 1 FROM queue_items WHERE qitem_id = ?").get(qitemId);
      // Under this host's own id, a row a side doesn't reach is an item moved there from another id, the other create's (a
      // relay's row for a seat, a seat's row for a relay), or one recorded before the two were told apart, which a relay's
      // read-back doesn't reach either.
      const heldBy = !row ? "none" : sided && itemOrigin(db, qitemId)?.senderHostId === sender
        ? movedItem() ? "moved-item" : side === "seat" || seatItemProven(db, qitemId, sender, qitemId) ? "other-side" : "unchecked"
        : itemOrigin(db, qitemId) ? "another-sender" : rowCameFromAnotherHost(db, qitemId) ? "cross-host-unrecorded" : "sender-unrecorded";
      return c.json({ ...applied, error: "qitem_not_found", message: found
        ? `${sender}'s item ${qitemId} arrived here as ${found.localQitemId}, which is no longer on this host`
        : `no item ${qitemId} from ${sender} is here`, ...(found ? { localQitemId: found.localQitemId } : { rowUnderId: heldBy }) }, 404);
    }
    return c.json({ ...getRepo(c).getById(found.localQitemId)!, senderQitemId: qitemId, ...applied });
  });

  app.get("/:qitemId", async (c) => {
    const requestedId = c.req.param("qitemId");
    const repo = getRepo(c);
    // Read-only convenience: exact local ids retain precedence and all writes still require local ids.
    const matches = repo.exists(requestedId) ? [] : repo.list({ tag: `network-hub-item:${requestedId}`, limit: -1, compact: true });
    if (matches.length > 1) return c.json({ error: "network_hub_item_ambiguous", hubQitemId: requestedId,
      localQitemIds: matches.map(item => item.qitemId),
      message: "This hub id names more than one local item. Read each by its local id." }, 409);
    const qitemId = matches[0]?.qitemId ?? requestedId;
    const seconds = Number(c.req.query("waitSeconds") ?? "0");
    const wholeSeconds = Number.isInteger(seconds) && seconds >= 0;
    if (!wholeSeconds || seconds > DEFAULT_QUEUE_WAIT_MAX_SECONDS) {
      const store = c.get("settingsStore" as never) as SettingsStore | undefined;
      const configured = store?.resolveOne(QUEUE_WAIT_MAX_SECONDS_KEY).value;
      const ceiling = isQueueWaitCeiling(configured) ? configured : DEFAULT_QUEUE_WAIT_MAX_SECONDS;
      if (!wholeSeconds || seconds > ceiling) {
        return c.json({ error: "invalid_wait_seconds", message: `waitSeconds must be an integer from 0 to ${ceiling}` }, 400);
      }
    }
    const { item, filingTransitionId, parked, waited } = await waitForQueueItem(repo, getEventBus(c), qitemId, seconds, c.req.raw.signal);
    // #3269: a caller that names its sender learns when its own item with this id is another row here. Read after the
    // wait, so the answer says where that item is now.
    const sender = c.req.query("sender")?.trim();
    const own = sender ? senderLocalItem(repo.db, qitemId, sender) : null;
    const elsewhere = own?.ambiguousWith ? null : own && own.localQitemId !== qitemId ? own.localQitemId : null;
    // The sender's item moved to another id here and since gone: the id is kept, so it can be reconciled.
    const where = elsewhere && own!.present ? `is ${elsewhere} on this host` : `was ${elsewhere} here and is no longer on this host`;
    const ambiguous = own?.ambiguousWith ? [own.localQitemId, own.ambiguousWith] : null;
    if (!item) return c.json({ error: "qitem_not_found", ...(elsewhere ? { localQitemId: elsewhere, message: `${sender}'s item ${qitemId} ${where}` } : {}) }, 404);
    if (parked) exemptSlowOpRequest(c);
    // #1029: the wake path's own routing decision, so a reader never guesses a registered
    // person's alias from its spelling (there may be no wake result yet, e.g. --no-nudge).
    // The owner notification level is what the Slack selector keys on: a registered person who
    // is also a seat with a pane is pane-bound, yet the gateway may still post the row to them.
    const closing = repo.closingTransition(qitemId, item.state);
    const lateAnswer = repo.lateAnswerStatus(item);
    const notes = repo.notesSinceClaim(item);
    const transfer = repo.transferFence(qitemId);
    return c.json({
      ...item,
      ...(qitemId !== requestedId ? { hubQitemId: requestedId } : {}),
      ...(elsewhere ? { advisories: [{ code: "qitem_id_reassigned", message: `This row is other work here. ${sender}'s item ${qitemId} ${where}.` }], senderLocalQitemId: elsewhere } : {}),
      ...(ambiguous ? { advisories: [{ code: "sender_item_ambiguous", message: `${sender} has two items under ${qitemId} here (a local create and a relayed one): ${ambiguous.join(" and ")}. This row may be either; read each by its id.` }], senderLocalQitemIds: ambiguous } : {}),
      ...(transfer ? { transfer } : {}),
      ...(lateAnswer ? { lateAnswer } : {}),
      ...(waited ? { waited } : {}),
      // #1933: a held row's current park wake (null when it has none), as the parked diagnosis reads it; what
      // `rig queue clear-timer` expects to clear.
      ...(item.state === "blocked" ? { parkWake: repo.getParkWakeStatus(qitemId) } : {}),
      // The version of where it's filed (the transition that last changed its project, mission or slice; null for none since it was
      // created): what `rig queue tag --expect-filing` and rig_queue_tag's expectFilingTransitionId take from this read. Read with the
      // item itself, so it's the version of these tags.
      filingTransitionId,
      // Unclaimed work: whether its seat is listening, and whether anything can hear it now. A failed read omits it.
      ...(item.state === "pending" ? (() => {
        try { const { code: _code, ...reachability } = destinationReachability(repo, item.destinationSession); return { reachability }; }
        catch { return {}; }
      })() : {}),
      // #2446: what a settling Mission Control act can be guarded with (expectedRevision).
      decisionRevision: repo.decisionRevision(item),
      // The answer rows returned to this row, read by their link rather than their text; empty when none came back here.
      // Only this daemon's rows are read: an answer another host holds isn't in them, so empty isn't proof of none.
      answers: repo.answersForAsk(qitemId),
      answersFrom: "this-daemon",
      ...(notes ? { notesSinceClaim: {
        ...notes,
        transitionsCommand: `rig queue transitions ${shellQuote(qitemId)} --full`,
      } } : {}),
      // A closed row's outcome (its note and reason) lives only in the transition log; omitted while the row is open.
      ...(closing ? { closingTransition: {
        transitionId: closing.transitionId,
        ts: closing.ts,
        state: closing.state,
        closureReason: closing.closureReason,
        closureTarget: closing.closureTarget,
        actorSession: closing.actorSession,
        transitionNote: closing.transitionNote,
      } } : {}),
      // #2794: a closed handoff or supersession names its successor (read only; nothing stored changes).
      ...(item.state === "handed-off" || item.closureReason === "handed_off_to"
        || ((isTerminalState(item.state) || item.state === "canceled") && item.closureReason === "superseded" && item.closureTarget?.startsWith("qitem-")) ? handoffSuccessors(repo, item) : {}),
      destinationClass: repo.classifyDestinationOf(item.destinationSession).class,
      ownerNotificationLevel: repo.transitionLog.latestOwnerNotificationForQitem(qitemId)?.ownerNotificationLevel ?? null,
    });
  });

  // ---- Inbox routes (mailbox) ----

  app.post("/inbox/drop", async (c) => {
    // P18 sender-provenance: the sender is DERIVED from the transport header (stamped
    // once by the CLI from the seat env), NEVER from the request body. senderSession/authenticatedSender
    // are intentionally NOT read from the body — a body-supplied identity is forgeable false history in
    // the channel of record (inbox_entries.sender_session → absorb → the receiver's queue).
    const body = await c.req.json<{
      inboxId?: string;
      destinationSession?: string;
      body?: string;
      tags?: string[];
      urgency?: string;
      auditPointer?: string;
    }>().catch(() => ({} as never));
    // P18 SWEEP (actor-to-label test): the sender is DERIVED from the transport header, NEVER the body
    // — a body-supplied identity is forgeable false history. No body claim is read, so with no header
    // there is no actor at all to LABEL → 400 actor_required (parameter completeness, the queue.ts:215
    // class), NOT the retired 401 refusal-of-an-uncertifiable-sender. Converges on the shape
    // resolveActorWithDeferral already uses for nothing-to-record.
    const identity = requireSenderIdentity(c, { verb: "inbox drop" });
    if (!identity.ok) return identity.response;
    const senderSession = identity.session; // transport-derived, authoritative
    if (!body.destinationSession) return c.json({ error: "destinationSession is required" }, 400);
    if (!body.body) return c.json({ error: "body is required" }, 400);

    try {
      const entry = getInbox(c).drop({
        inboxId: body.inboxId,
        destinationSession: body.destinationSession,
        senderSession, // transport-derived, authoritative
        body: body.body,
        tags: body.tags,
        urgency: body.urgency,
        auditPointer: body.auditPointer,
        identityProvenance: resolveRecordedProvenance(c, identity), // P21 §4 era-stamp: transport:v1 (or relay:v1 on a relayed hop) — no body sender is read, so claimed:v1 cannot arise here
      });
      return c.json(entry, 201);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/inbox/:inboxId/absorb", async (c) => {
    const inboxId = c.req.param("inboxId");
    const body = await c.req.json<{ receiverSession?: string }>().catch(() => ({} as never));
    // P21 I3: the receiver is the transport-derived sender, never body.receiverSession.
    const identity = requireSenderIdentity(c, { verb: "inbox absorb", bodyClaim: body.receiverSession });
    if (!identity.ok) return identity.response;
    try {
      const result = await getInbox(c).absorb(inboxId, identity.session, resolveRecordedProvenance(c, identity));
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/inbox/:inboxId/deny", async (c) => {
    const inboxId = c.req.param("inboxId");
    const body = await c.req.json<{ receiverSession?: string; reason?: string }>().catch(() => ({} as never));
    // P21 I3: the receiver is the transport-derived sender, never body.receiverSession.
    const identity = requireSenderIdentity(c, { verb: "inbox deny", bodyClaim: body.receiverSession });
    if (!identity.ok) return identity.response;
    if (!body.reason) return c.json({ error: "reason is required" }, 400);
    try {
      const entry = getInbox(c).deny(inboxId, identity.session, body.reason);
      return c.json(entry);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.get("/inbox/pending", (c) => {
    const destinationSession = c.req.query("destinationSession");
    if (!destinationSession) return c.json({ error: "destinationSession is required" }, 400);
    return c.json(getInbox(c).listPending(destinationSession));
  });

  app.get("/inbox/list", (c) => {
    const destinationSession = c.req.query("destinationSession");
    if (!destinationSession) return c.json({ error: "destinationSession is required" }, 400);
    const parsed = queryLimit(c);
    if (!parsed.ok) return parsed.response;
    return c.json(getInbox(c).listForDestination(destinationSession, parsed.limit));
  });

  // ---- Outbox routes ----

  app.post("/outbox/record", async (c) => {
    const body = await c.req.json<{
      outboxId?: string;
      senderSession?: string;
      destinationSession?: string;
      body?: string;
      tags?: string[];
      urgency?: string;
      auditPointer?: string;
    }>().catch(() => ({} as never));
    // P21 I3: the outbox sender is the transport-derived identity, never body.senderSession.
    const identity = requireSenderIdentity(c, { verb: "outbox record", bodyClaim: body.senderSession });
    if (!identity.ok) return identity.response;
    if (!body.destinationSession) return c.json({ error: "destinationSession is required" }, 400);
    if (!body.body) return c.json({ error: "body is required" }, 400);

    const entry = getOutbox(c).record({
      outboxId: body.outboxId,
      senderSession: identity.session,
      destinationSession: body.destinationSession,
      body: body.body,
      tags: body.tags,
      urgency: body.urgency,
      auditPointer: body.auditPointer,
      identityProvenance: resolveRecordedProvenance(c, identity), // P21 §4 era-stamp: transport:v1 if the header named the actor here, else claimed:v1 (resolveRecordedProvenance degrades)
    });
    return c.json(entry, 201);
  });

  app.get("/outbox/list", (c) => {
    const senderSession = c.req.query("senderSession");
    // A rig's messages, sent from or to its seats: the same scope as GET /list?rig=.
    const rig = c.req.query("rig")?.trim();
    if (!senderSession && !rig) return c.json({ error: "senderSession or rig is required" }, 400);
    const parsed = queryLimit(c);
    if (!parsed.ok) return parsed.response;
    if (!senderSession) return c.json(getOutbox(c).listForRig(rig!, parsed.limit));
    const sessions = c.get("sessionRegistry" as never) as SessionRegistry | undefined;
    return c.json(getOutbox(c).listForSender(senderSession, parsed.limit, sessions?.sessionAddresses(senderSession)));
  });

  return app;
}
