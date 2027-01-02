import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { Command, InvalidArgumentError } from "commander";
import { DaemonClient, DaemonConnectionError, DaemonTimeoutError, DaemonResponseError, operatorAuthHeaders, remoteDaemonClient, type DaemonResponse } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard, resolveOriginSelfHostId } from "../daemon-lifecycle.js";
import { readOpenRigEnv } from "../openrig-compat.js";
import { sessionRigOf, isHumanSeatSessionRef, parseSessionName } from "../session-name.js";
import { realDeps } from "./daemon.js";
import { enumArg, positiveIntArg, wakeDurationSeconds } from "../cli-error.js";
import type { StatusDeps } from "./status.js";
import { resolveContextRef } from "../context-resolve.js";
import { runCrossHostCommand, shellQuote } from "../cross-host-executor.js";
import { filePullCursorStore, formatQueuePullReport, runQueuePull, type PullCursorStore, type QueuePullDeps } from "../queue-pull.js";
import { hostRequestHeaders, loadHostRegistry, resolveHost, resolvePullReceiver } from "../host-registry.js";
import { loadHostBindings } from "../host-bindings.js";
import { eligibleQueueBindings, ineligibleBindingDetail } from "@openrig/daemon/learned-host-bindings";
import { omittedReadField, readView } from "../read-view.js";
import { buildWriteReceipt, compactOutputEnabled, noteAdvisoriesForHost, QUEUE_BLOCK_REMINDER_COMMAND, type ReceiptContext } from "../queue-receipt.js";
import { TRANSITIONS_SHOWN, compactShow, compactTransitions, showEmptyNotice, transitionsNotice } from "../queue-read-compact.js";
import { queueCommandWord, queueRecoveryCommand, quoteQueueRecoveryValue, withLocalEnv } from "../queue-recovery-command.js";
import { codeResultOf, planItemArtifact, type FileRead, type SharedRoot } from "../queue-artifact.js";
import { resolveSenderSession } from "../sender-identity.js";
import { readStdinText, resolveProseInput, type ProseFlags } from "../prose-input.js";
import { queueExportCommand } from "./queue-export.js";
import { queueImportCommand, queueStagingCommand } from "./queue-import.js";
import { queueTransferCommand } from "./queue-transfer.js";
import { printCommandError } from "../cli-error.js";

/**
 * `rig queue` — coordination primitive L3/inbox/outbox commands (PL-004 Phase A).
 *
 * Backed by `/api/queue`, except for the local read-only export.
 * Does NOT touch the POC `rigx-queue-proto` filesystem state.
 *
 * Hot-potato strict-rejection is enforced at the daemon; `update --state done`
 * without `--closure-reason` returns exit 1 with structured error naming the
 * 6 valid closure reasons.
 */

export interface DeliveryVerifyDeps {
  timeoutMs?: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Tags a caller gave for a row, less any `conversation-key:` tag: that key is OpenRig's own record of which conversation
 *  handed work over (slice 15), which the openrig plugin's hooks read, so only the key this command derives is recorded. A
 *  given one (another conversation's, copied off a row) is dropped, never refused. */
function withoutConversationKeys(tags: string[], prefix: string): string[] {
  return tags.filter((tag) => !tag.startsWith(prefix));
}

/** The conversation key lives in the hook bridge script, about 60 KB of CommonJS that Node reads for its exports at every
 *  load. Only the verbs that record or drop a key load it, so `rig queue list` and `rig queue show` start without it. */
const conversationKeys = () => import("@openrig/daemon/conversation-key");

export interface QueueDeps extends StatusDeps {
  deliveryVerify?: DeliveryVerifyDeps;
  /** The host registry `--host` resolves against on the verbs that name an existing row; tests give their own. */
  hostRegistryLoader?: () => ReturnType<typeof loadHostRegistry>;
  /** The key of the conversation this command runs in (`@openrig/daemon/conversation-key`); tests give their own. */
  conversationKey?: () => string | null;
  /** `rig queue pull` runs `rig` on each sender over its SSH entry; tests give their own. */
  crossHostRun?: QueuePullDeps["crossHostRun"];
  /** Where each entry's last `rig queue pull` stopped (default: queue-pull-cursors.json in this home); tests give their own. */
  pullCursorStore?: PullCursorStore;
  /** This host's id for `rig queue pull`; tests give their own. */
  selfHostId?: () => Promise<string | undefined>;
  /** stdin for `rig queue staged-ack`; tests give their own. */
  readStdin?: () => Promise<string>;
}

interface DeliveryResultBase {
  /** human: a human-seat or @external address, a row the gateway owns, or a seat the gateway also
   *  posts to (a registered person with a pane). agent: any other seat. */
  destinationKind: "agent" | "human";
  /** Human destinations only. No receipt can prove that a person read the message. */
  humanReadership?: "unknown";
  detail?: string;
  nextAction: string | null;
  /** A blocked create whose reply was lost and whose row was read back by its ID: the receipt is as
   *  recorded and may come from an earlier attempt with this ID. */
  recovered?: true;
  /** The recovered row's receipt couldn't be read again: the result is the receipt the read-back row recorded. */
  refreshFailed?: true;
}

/** The gateway connector (Slack, or a relay bridge) owns delivery; its ledger is the receipt. */
export interface GatewayDeliveryResult extends DeliveryResultBase {
  receiptSource: "gateway";
  /** not-alerted: an ask created without --alert to a person whose Slack subscription is urgent-only, so it's on Steering and the TUI and never sent to Slack.
   *  not-requested: a blocked same-ID retry returned an existing row and started no new delivery. */
  outcome: "posted" | "accepted" | "transport-failed" | "never-posted" | "still-pending" | "indeterminate" | "not-alerted" | "not-requested";
  /** null means no receipt can presently settle connector acceptance. */
  connectorAccepted: boolean | null;
  /** #96: present for a --reply-to update once posted; false = it posted top-level instead. */
  threaded?: boolean;
}

/** A terminal wake: the row's lastNudgeResult is the receipt, and a claim is the pickup.
 *  For a blocked create, both describe the recorded row state at verification. */
export interface TerminalDeliveryResult extends DeliveryResultBase {
  receiptSource: "terminal";
  /** The class of wakeResult: verified; delivered-ack-pending; claimed (a claimed row whose wake wasn't confirmed);
   *  retained:*; failed:*, unroutable:* or awaiting-pickup:* (failed); indeterminate:* or an unrecognised value (indeterminate); none yet
   *  (still-pending); or no immediate wake requested by --no-nudge or a blocked create (not-requested). */
  outcome: "verified" | "delivered-ack-pending" | "claimed" | "retained" | "failed" | "indeterminate" | "still-pending" | "not-requested";
  /** The row's lastNudgeResult as recorded; null before any wake result. */
  wakeResult: string | null;
  /** A claim shows the seat took the item; it does not prove the body was read.
   *  pickup is the daemon's derived pickup receipt state, as the row reports it. */
  claim: { observed: boolean; claimedAt: string | null; pickup: string | null };
  /** Present when the gateway may also post this row: a registered person who is also a seat with
   *  its own pane. The connector receipt, kept apart from the terminal side; neither posted nor accepted is read. */
  gateway?: GatewayReceipt;
}

export type VerifiedDeliveryResult = GatewayDeliveryResult | TerminalDeliveryResult;

export interface DeliveryVerifyTarget {
  destinationSession?: string;
  /** false when the create passed --no-nudge: no wake was requested, so none is awaited. */
  nudge?: boolean;
  /** A blocked create suppresses the immediate terminal wake; its blocker or timer owns the next wake. */
  parked?: boolean;
  /** A blocked create returned an existing row (same-ID retry) and started no new delivery. */
  existingRow?: boolean;
  /** A blocked create's row came from the read-back after its reply was lost, not from the create's reply. */
  recovered?: boolean;
  /** That read-back row: when the receipt can't be read again, the result reports from it. */
  recoveredRow?: QueueRow;
}

type QueueRow = Record<string, unknown>;

function isQueueRow(value: unknown): value is QueueRow {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A blocked create's reply says the row already existed: the body or the park wasn't this request's. */
function isAbsorbedParkedRetry(row: QueueRow): boolean {
  const createWarning = isQueueRow(row.createWarning) ? row.createWarning : undefined;
  if (createWarning?.code === "qitem_body_not_saved") return true;
  const parkWarning = isQueueRow(row.parkWarning) ? row.parkWarning : undefined;
  return parkWarning?.code === "qitem_park_not_confirmed"
    && typeof parkWarning.message === "string"
    && parkWarning.message.includes("already exists");
}

/** A read-back can't tell whether this attempt or an earlier one with the same ID committed the row. */
const RECOVERED_RECEIPT_NOTE = "This row was read back by its ID after the create's reply was lost. "
  + "Its receipt is as recorded and may come from an earlier attempt with this ID.";

function stringField(row: QueueRow, key: string): string | null {
  return typeof row[key] === "string" ? row[key] as string : null;
}

/** The row's own signals decide who owns delivery: the recorded wake result, then the daemon's
 *  destination class (present before any wake, e.g. --no-nudge), then a gateway receipt. The
 *  address pattern is only the fallback for a daemon that reports none of these. A gateway
 *  receipt beside a terminal signal adds a gateway side (gatewayAlsoPosts); it doesn't replace it. */
function receiptSourceOf(destination: string | null, row: QueueRow): "gateway" | "terminal" {
  const wakeResult = stringField(row, "lastNudgeResult");
  if (wakeResult !== null) return wakeResult.startsWith("gateway-owned:") ? "gateway" : "terminal";
  const destinationClass = stringField(row, "destinationClass");
  if (destinationClass !== null) return destinationClass === "gateway-routable" ? "gateway" : "terminal";
  if (stringField(row, "deliveryOutcome") !== null) return "gateway";
  return destination !== null && isHumanSeatSessionRef(destination) ? "gateway" : "terminal";
}

/** A terminal destination the gateway may also post to (a registered person who is also a seat
 *  with a pane): the row carries the owner notification level the Slack selector keys on, or a
 *  gateway receipt already exists. */
function gatewayAlsoPosts(row: QueueRow): boolean {
  const level = stringField(row, "ownerNotificationLevel");
  return (level !== null && level !== "RECORD") || stringField(row, "deliveryOutcome") !== null;
}

/** A terminal destination is a person when the gateway also posts to it or its address is a human seat's. */
function terminalDestinationKind(destination: string | null, gatewaySide: boolean): "agent" | "human" {
  return gatewaySide || (destination !== null && isHumanSeatSessionRef(destination)) ? "human" : "agent";
}

/** The gateway connector's receipt on the row (Slack's `posted`, or a relay bridge's `accepted`: it has custody, which is not posted), in one place for both result shapes. */
interface GatewayReceipt {
  outcome: "posted" | "accepted" | "transport-failed" | "never-posted" | "still-pending";
  connectorAccepted: boolean | null;
  detail?: string;
}

function gatewayReceiptOf(row: QueueRow): GatewayReceipt {
  const outcome = stringField(row, "deliveryOutcome");
  // Either is final success; they stay apart because a relay bridge's custody is not a Slack post.
  if (outcome === "posted" || outcome === "accepted") return { outcome, connectorAccepted: true };
  if (outcome === "transport-failed" || outcome === "never-posted") {
    const detail = stringField(row, "deliveryFailureDetail");
    return { outcome, connectorAccepted: false, ...(detail ? { detail } : {}) };
  }
  return { outcome: "still-pending", connectorAccepted: null };
}

function terminalWakeOutcome(wakeResult: string | null): TerminalDeliveryResult["outcome"] {
  if (wakeResult === null) return "still-pending";
  if (wakeResult === "verified" || wakeResult === "delivered-ack-pending" || wakeResult === "claimed") return wakeResult;
  if (wakeResult.startsWith("failed:") || wakeResult.startsWith("unroutable:") || wakeResult.startsWith("awaiting-pickup:")) return "failed";
  if (wakeResult.startsWith("retained:")) return "retained";
  return "indeterminate";
}

/** Only these known states mean "not delivered yet, nothing went wrong". An unknown value never gets that label. */
function isKnownUnconfirmed(wakeResult: string | null, outcome: TerminalDeliveryResult["outcome"]): boolean {
  if (outcome === "not-requested" || wakeResult === null || wakeResult === "delivered-ack-pending") return true;
  return wakeResult.startsWith("indeterminate:") || wakeResult.startsWith("retained:") || wakeResult.startsWith("wake-accepted:");
}

function terminalDeliveryResult(
  qitemId: string,
  destination: string | null,
  row: QueueRow,
  outcome: TerminalDeliveryResult["outcome"],
  waitedMs: number | null,
  parked = false,
  gatewayHistoryOnly = false,
  recovered = false,
): TerminalDeliveryResult {
  const wakeResult = stringField(row, "lastNudgeResult");
  const claimedAt = stringField(row, "claimedAt");
  const pickupState = typeof row.pickup === "object" && row.pickup !== null ? stringField(row.pickup as QueueRow, "state") : null;
  const claim = { observed: claimedAt !== null, claimedAt, pickup: pickupState };
  const currentOutcome = parked ? "not-requested" : outcome;
  const seat = destination ?? "<destination>";
  const receipt: Record<TerminalDeliveryResult["outcome"], string> = {
    "verified": "Terminal receipt confirmed: the wake rendered in the destination pane.",
    "delivered-ack-pending": "Terminal receipt unconfirmed (delivered-ack-pending): the wake was sent, but its render could not be confirmed.",
    "claimed": "Terminal receipt unconfirmed, but the seat has claimed the item (claimed).",
    "retained": wakeResult === "retained:draft_aware"
      ? `The wake is held (${wakeResult}): nothing was typed into the pane. It's tried again when the seat next reports idle while it's still in draft-aware mode, within the wake retry cap; if it's still held past that cap or the unconfirmed window, its sender and the seat's owner are told once. Inspect it with rig seat held-messages ${seat}.`
      : `The wake is held (${wakeResult}): nothing was typed into the pane. A held create wake is not retried automatically; if it's still held past the unconfirmed window, its sender and the seat's owner are told once. Inspect it with rig seat held-messages ${seat}.`,
    // A hosted member with no wake trigger: no wake exists to fail, and the work waits to be read.
    "failed": wakeResult?.startsWith("awaiting-pickup:")
      ? `No wake is sent (${wakeResult}): the work waits in the member's queue until it reads it.`
      : `The wake failed (${wakeResult}).`,
    "indeterminate": wakeResult?.startsWith("wake-accepted:")
      ? `The member's trigger accepted the ring (${wakeResult}). That isn't pickup: its claim is.`
      : `Terminal receipt unconfirmed (${wakeResult}).`,
    "still-pending": waitedMs === null ? "No terminal receipt was recorded before the claim." : `No terminal receipt was recorded within ${waitedMs}ms.`,
    "not-requested": parked
      ? "This request sent no immediate terminal wake. Wake and claim details reflect the recorded row state. Check the row's blocker and live timer."
      : "No terminal wake was requested (--no-nudge).",
  };
  const claimPrefix = parked ? "Recorded claim at " : "Claimed at ";
  const claimText = claim.observed
    ? `${claimPrefix}${claimedAt}${pickupState ? ` (pickup ${pickupState})` : ""}. A claim shows the seat took the item; it does not prove the body was read.`
    : waitedMs === null ? "No claim observed yet." : `No claim observed within ${waitedMs}ms.`;
  const gatewaySide = gatewayAlsoPosts(row);
  const gateway = gatewaySide ? gatewayReceiptOf(row) : null;
  // A blocked same-ID retry started no delivery: the row's Slack receipt is history, not this request's.
  const currentGateway = gatewayHistoryOnly ? null : gateway;
  const slackText = gateway === null ? ""
    : gatewayHistoryOnly
      ? gateway.outcome === "posted" ? " Row history: Slack receipt was posted."
        : gateway.outcome === "accepted" ? " Row history: a relay bridge accepted it."
        : gateway.outcome === "still-pending" ? " Row history: no connector receipt recorded."
          : ` Row history: delivery ${gateway.outcome}${gateway.detail ? `: ${gateway.detail}` : ""}.`
      : gateway.outcome === "posted" ? " Slack receipt: posted."
        : gateway.outcome === "accepted" ? " Relay receipt: accepted by the bridge."
        : gateway.outcome === "still-pending" ? (waitedMs === null ? " No connector receipt yet." : ` No connector receipt within ${waitedMs}ms.`)
          : ` Delivery ${gateway.outcome}${gateway.detail ? `: ${gateway.detail}` : ""}.`;
  const gatewayFailed = gateway !== null && gateway.connectorAccepted === false;
  const notFailed = !claim.observed && !gatewayFailed && isKnownUnconfirmed(wakeResult, currentOutcome) ? " This is not a failed handoff." : "";
  const destinationKind = terminalDestinationKind(destination, gatewaySide);
  const settled = !parked && claim.observed && (currentGateway === null || currentGateway.connectorAccepted === true);
  return {
    receiptSource: "terminal",
    destinationKind,
    ...(destinationKind === "human" ? { humanReadership: "unknown" as const } : {}),
    outcome: currentOutcome,
    wakeResult,
    claim,
    ...(currentGateway ? { gateway: currentGateway } : {}),
    ...(recovered ? { recovered: true as const } : {}),
    detail: `The qitem is saved. ${receipt[currentOutcome]}${slackText} ${claimText}${notFailed}${recovered ? ` ${RECOVERED_RECEIPT_NOTE}` : ""}`,
    nextAction: settled ? null : currentOutcome === "retained" ? `rig seat held-messages ${seat}` : `rig queue show ${qitemId} --json`,
  };
}

/** The receipt could not be read or correlated: say which part is unknown, nothing more. */
export function unreadableDeliveryResult(
  qitemId: string | null,
  destination: string | null,
  row: QueueRow,
  reason: string,
  parked = false,
): VerifiedDeliveryResult {
  const nextAction = qitemId ? `rig queue show ${qitemId} --json` : null;
  if (receiptSourceOf(destination, row) === "gateway") {
    return {
      receiptSource: "gateway",
      destinationKind: "human",
      humanReadership: "unknown",
      outcome: "indeterminate",
      connectorAccepted: null,
      detail: reason,
      nextAction,
    };
  }
  const result = terminalDeliveryResult(qitemId ?? "", destination, row, "indeterminate", null, parked);
  return { ...result, detail: parked ? `${result.detail} ${reason}` : reason, nextAction };
}

export async function waitForDeliveryOutcome(
  client: Pick<DaemonClient, "get">,
  qitemId: string,
  deps: DeliveryVerifyDeps = {},
  target: DeliveryVerifyTarget = {},
): Promise<VerifiedDeliveryResult> {
  const timeoutMs = deps.timeoutMs ?? 30_000;
  const intervalMs = deps.intervalMs ?? 500;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? (() => Date.now());
  const started = now();
  let row: QueueRow = {};
  for (;;) {
    try {
      const response = await client.get<QueueRow>(`/api/queue/${encodeURIComponent(qitemId)}`);
      if (response.status !== 200) throw new Error(`receipt lookup returned HTTP ${response.status}`);
      row = response.data ?? {};
    } catch (error) {
      const reason = `delivery receipt could not be read: ${(error as Error).message}`;
      // A recovered blocked create already holds the row its read-back returned: report the receipt that row recorded,
      // still flagged as recovered, and say the refresh failed, rather than classify an empty row.
      if (target.parked === true && target.recovered === true && target.recoveredRow) {
        const recorded = target.recoveredRow;
        const result = await waitForDeliveryOutcome({ get: async () => ({ status: 200, data: recorded }) } as unknown as Pick<DaemonClient, "get">,
          qitemId, { ...deps, timeoutMs: 0 }, { ...target, recoveredRow: undefined });
        return { ...result, refreshFailed: true, detail: `${result.detail ?? ""} The receipt couldn't be read again (${reason}); this is the receipt the read-back row recorded.`.trim(),
          nextAction: `rig queue show ${qitemId} --json` };
      }
      return unreadableDeliveryResult(qitemId, target.destinationSession ?? stringField(row, "destinationSession"), row,
        reason, target.parked === true);
    }
    const destination = target.destinationSession ?? stringField(row, "destinationSession");
    const timedOut = now() - started >= timeoutMs;
    // Only a blocked create's read-back is flagged: its row may have been committed by an earlier attempt with this ID.
    const recovered = target.parked === true && target.recovered === true;
    if (receiptSourceOf(destination, row) === "gateway") {
      const outcome = row.deliveryOutcome;
      const gateway = { receiptSource: "gateway" as const, destinationKind: "human" as const, humanReadership: "unknown" as const,
        ...(recovered ? { recovered: true as const } : {}) };
      const recoveredDetail = (detail?: string) => recovered ? { detail: detail ? `${RECOVERED_RECEIPT_NOTE} ${detail}` : RECOVERED_RECEIPT_NOTE }
        : detail ? { detail } : {};
      if (target.parked && target.existingRow) {
        const prior = gatewayReceiptOf(row);
        const historyText = prior.outcome === "posted"
          ? "Row history: Slack receipt was posted."
          : prior.outcome === "accepted"
            ? "Row history: a relay bridge accepted it."
            : prior.outcome === "still-pending"
              ? "Row history: no connector receipt recorded."
              : `Row history: delivery ${prior.outcome}${prior.detail ? `: ${prior.detail}` : ""}.`;
        return {
          ...gateway,
          outcome: "not-requested",
          connectorAccepted: null,
          detail: `This parked retry returned the existing row and started no new delivery. ${historyText}`,
          nextAction: `rig queue show ${qitemId} --json`,
        };
      }
      // An ask placed on Steering without an alert owes no post, so there's no receipt to wait for.
      if (outcome == null && stringField(row, "ownerNotificationLevel") === "RECORD") {
        return { ...gateway, outcome: "not-alerted", connectorAccepted: null,
          ...recoveredDetail("created without --alert, and the person's Slack subscription is urgent-only, so it's not sent there; it's on Steering and the TUI for them"), nextAction: null };
      }
      if (outcome === "posted" || outcome === "accepted") {
        // #96: a --reply-to update reports whether it joined the earlier item's thread.
        const replyTo = stringField(row, "replyTo");
        const fallback = stringField(row, "replyToFallback");
        return {
          ...gateway,
          outcome,
          connectorAccepted: true,
          // Slack thread semantics: a relay's receipt says nothing about threading, so none is reported for it.
          ...(replyTo && outcome === "posted" ? { threaded: fallback === null } : {}),
          ...recoveredDetail(replyTo && fallback && outcome === "posted" ? `posted as a new top-level message, not in ${replyTo}'s thread: ${fallback}` : undefined),
          nextAction: recovered ? `rig queue show ${qitemId} --json` : null,
        };
      }
      if (outcome === "transport-failed" || outcome === "never-posted") {
        const { detail } = gatewayReceiptOf(row);
        return { ...gateway, outcome, connectorAccepted: false, ...recoveredDetail(detail), nextAction: `rig queue show ${qitemId} --json` };
      }
      if (timedOut) {
        return {
          ...gateway,
          outcome: "still-pending",
          connectorAccepted: null,
          ...recoveredDetail(`no terminal connector receipt within ${timeoutMs}ms; the durable qitem remains intact`),
          nextAction: `rig queue show ${qitemId} --json`,
        };
      }
    } else {
      // --no-nudge requested no wake, and a blocked create sent none: there is no terminal receipt to wait for.
      // The verification read may see a wake or claim recorded after create, without this request sending an immediate wake.
      const wakeResult = stringField(row, "lastNudgeResult");
      const outcome = target.parked || target.nudge === false ? "not-requested" : terminalWakeOutcome(wakeResult);
      // Any recorded wake result (or an existing claim) settles the terminal side: a later pickup
      // is `rig queue show`'s to report. When the gateway may also post the row, its receipt is
      // awaited too. Only a missing receipt waits, up to the bound. Nothing here re-sends anything.
      const gatewaySide = gatewayAlsoPosts(row);
      const gatewayHistoryOnly = target.parked === true && target.existingRow === true;
      const terminalSettled = outcome === "not-requested" || wakeResult !== null || stringField(row, "claimedAt") !== null;
      const gatewaySettled = !gatewaySide || gatewayHistoryOnly || stringField(row, "deliveryOutcome") !== null;
      if (terminalSettled && gatewaySettled) {
        return terminalDeliveryResult(qitemId, destination, row, outcome, null, target.parked, gatewayHistoryOnly, recovered);
      }
      if (timedOut) return terminalDeliveryResult(qitemId, destination, row, outcome, timeoutMs, target.parked, gatewayHistoryOnly, recovered);
    }
    await sleep(intervalMs);
  }
}

async function withClient<T>(
  deps: QueueDeps,
  fn: (client: DaemonClient) => Promise<T>,
  attemptWhenProbeUnconfirmed = false,
  // D14 — names the cross-host target in transport-failure output.
  hostContext?: string,
  // A command that only reads has no write outcome to warn about.
  readOnly = false,
): Promise<T | undefined> {
  const status = await getDaemonStatus(deps.lifecycleDeps);
  // RULING 1ae863d2 — status is 3-state: hard-block ONLY on positive evidence
  // (stopped/stale). UNVERIFIED (timeout/wedged/wrong-home) proceeds to the
  // configured-target request as the authority — never a down assertion.
  // A running daemon whose health check failed or reported a starved loop is busy, not down: it gets
  // the request, under the request's own timeout.
  const positiveDown = status.state === "stopped" || status.state === "stale";
  if (positiveDown) {
    if (!attemptWhenProbeUnconfirmed) {
      // B8-1b: the ONE epistemic-matched guard renders both branches.
      daemonStatusGuard(status);
      return undefined;
    }
  }
  if (status.state === "unverified" && status.siblingHint) {
    console.error(`note: OPENRIG_HOME may be wrong — resolved ${status.siblingHint.resolvedHome}, live sibling ${status.siblingHint.siblingHome}`);
  }
  // Another home's daemon at this home's address is used too, through getDaemonUrl, which says whose it is.
  const baseUrl = (status.state === "running" || status.otherHome) && status.port !== undefined
    ? getDaemonUrl(status)
    : new DaemonClient().baseUrl;
  const client = deps.clientFactory(baseUrl);
  // D14 (accept-and-drop family #6): a THROWING transport must fail LOUD — the
  // classified error + host context on stderr, nonzero exit — never a silent exit.
  try {
    return await fn(client);
  } catch (err) {
    if (err instanceof DaemonConnectionError || err instanceof DaemonTimeoutError || err instanceof DaemonResponseError) {
      // D14 + B8 reconciliation (pre-existing main conflict, found at B8 A/B): the D14
      // context lines print here, then the typed error RETHROWS so the SHARED runProgram
      // render owns the 3-part fact/consequence/action + the io exit (response-integrity
      // contract). One render authority, layered context — never a swallowed exit.
      const where = hostContext ? ` (routing to host '${hostContext}')` : "";
      const what = err instanceof DaemonTimeoutError ? "queue request got no answer in time" : "queue transport failure";
      console.error(`${what}${where}: ${err.message}`);
      if (readOnly) (err as { readOnly?: boolean }).readOnly = true; // the shared render says nothing changed
      if (!readOnly) console.error("The write outcome is INDETERMINATE if the request may have reached a daemon — reconcile by ID before any retry.");
    }
    throw err;
  }
}

/** `withClient` for a command that only reads: a failure says nothing was changed and gives no write-outcome warning. */
function withReadClient<T>(
  deps: QueueDeps,
  fn: (client: DaemonClient) => Promise<T>,
  attemptWhenProbeUnconfirmed = false,
  hostContext?: string,
): Promise<T | undefined> {
  return withClient(deps, fn, attemptWhenProbeUnconfirmed, hostContext, true);
}

/** GET /api/queue/list's page marker (#3572): the limit the daemon applied, and whether more rows matched than it
 *  returned. null from a daemon that doesn't send it, or without an explicit 0 or 1, which says nothing either way. */
function queueListPage(headers: Headers | undefined): { limit: number; truncated: boolean } | null {
  const limit = headers?.get("X-OpenRig-Limit");
  const truncated = headers?.get("X-OpenRig-Truncated");
  if (!limit || !/^\d+$/.test(limit) || (truncated !== "0" && truncated !== "1")) return null;
  return { limit: Number(limit), truncated: truncated === "1" };
}

/** #3269: `rig queue staged` and `staged-ack` act for this account's own daemon only. A login profile or OPENRIG_URL that
 *  selects another instance on this machine would list and clear that instance's rows for a receiver that pulled from
 *  this account, so both refuse before any request when the daemon isn't this home's own. True when refused. */
async function pullSenderNotLocal(client: DaemonClient, json: boolean): Promise<boolean> {
  if (await client.isLocalInstance().catch(() => false)) return false;
  printResult(json, {
    error: "pull_sender_not_local",
    message: "The daemon this command reached isn't confirmed as this home's own daemon: it answered as another instance, or didn't answer /healthz within 1 s. It lists and clears nothing. Check OPENRIG_URL and this home's daemon, then pull again.",
  }, 409);
  return true;
}

function printResult(json: boolean, body: unknown, status: number): void {
  if (isIndeterminateRemoteWrite(status, body)) {
    console.error("The write outcome is INDETERMINATE if the request may have reached a daemon — reconcile by ID before any retry.");
  }
  if (json) {
    console.log(JSON.stringify(body));
  } else {
    console.log(JSON.stringify(body, null, 2));
  }
  if (status >= 400) process.exitCode = status >= 500 ? 2 : 1;
}

// Priority is matched exactly where it matters (the founder view, attention ranks), so "Critical" would quietly file
// the row as ordinary work. The daemon stores what it's given, so a documented value is normalized here. Other values
// are kept as given: `high`, `normal` and `background` are in real use, and the mission view ranks some of them.
const QUEUE_PRIORITIES = ["routine", "urgent", "critical"];
function queuePriorityArg(value: string): string {
  const lower = value.toLowerCase();
  if (QUEUE_PRIORITIES.includes(lower)) return lower;
  console.error(`Note: --priority '${value}' is outside the documented choices (${QUEUE_PRIORITIES.join(", ")}); keeping it as given.`);
  return value;
}

/** #2276: the daemon's checks of a new row's human-facing fields (missing summary or evidence for a person,
 *  notification, questions, reply-to). The queue repository raises them before the row's first write, inside the
 *  create's transaction. A remote host's refusal arrives as remote_queue_write_failed instead, so it isn't one of these. */
const PRE_WRITE_CREATE_REFUSALS = new Set([
  "human_route_fields_required", "invalid_human_notification", "invalid_human_questions", "reply_to_requires_update", "reply_to_not_found",
]);

/** #1642: why a create provably wrote nothing, for the refusals that come before any write: the
 *  selected daemon refused the forward before contacting another host (its registry was unreadable,
 *  the host unknown or SSH-declared), the receiving daemon refused ID reuse, or the local daemon
 *  refused the destination rig or the row's fields. Other failures may follow a commit. */
function provenCreateRefusal(status: number, body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const { error, failureClass, hostId, remoteStatus, detail } = body as Record<string, unknown>;
  if (status === 502 && error === "remote_queue_write_failed") {
    if (failureClass === "unknown-host" || failureClass === "unsupported-transport" || failureClass === "registry") {
      return `the daemon refused to forward it to host '${String(hostId)}' (${failureClass}) before contacting that host.`;
    }
    if (failureClass === "remote-error" && remoteStatus === 409 && detail === "qitem_id_reuse") {
      return `host '${String(hostId)}' refused to reuse the item ID.`;
    }
  }
  if (status === 400 && error === "unknown_destination_rig") {
    return "the daemon refused it because the destination's rig doesn't exist on that daemon.";
  }
  if (status === 400 && typeof error === "string" && PRE_WRITE_CREATE_REFUSALS.has(error)) {
    return `the daemon refused it before writing anything (${error}).`;
  }
  return null;
}

/** #1642: after the daemon refuses a host token it doesn't know, the substitution this CLI's own
 *  registry suggests, when it resolves the token (through an entry's declared hostId or a learned
 *  binding, as `rig send` does) to another entry id. Only a hint: the registry of the daemon this
 *  command reached may give that id to another host. Nothing is sent again. */
function hostSubstitutionHint(
  status: number,
  body: unknown,
  rawDestination: string,
  explicitHost: string | undefined,
  resolved: { destination: string; hostId?: string },
  keep = "",
): string | null {
  const token = resolved.hostId;
  const data = body as { error?: unknown; failureClass?: unknown; hostId?: unknown } | null;
  if (token === undefined || token === "local" || status !== 502 || data?.error !== "remote_queue_write_failed"
    || data.failureClass !== "unknown-host" || data.hostId !== token) return null;
  const registry = loadHostRegistry();
  const match = registry.ok ? resolveHost(registry.registry, token, loadHostBindings().bindings) : undefined;
  const entryId = match?.ok ? match.host.id : undefined;
  if (entryId === undefined || entryId === token) return null;
  const forms = [
    ...(rawDestination !== resolved.destination ? [`the destination ${shellQuote(`${resolved.destination}@${entryId}`)}`] : []),
    ...(explicitHost !== undefined ? [`--host ${shellQuote(entryId)}`] : []),
  ];
  return `Host '${token}' resolves to '${entryId}' in this CLI's host registry. That doesn't prove '${entryId}' names the same host in the registry of the daemon this command reached, which OPENRIG_URL can select. If it does, send the write again to the same daemon with ${forms.join(" and ")}${keep}.`;
}

interface WorkChoiceCandidate {
  qitemId?: string | null;
  projects?: string[];
  mission?: string;
  slice?: string | null;
  workNodePath?: string | null;
  unresolved?: string | null;
}

/** After the plain answer, the candidates the agent must choose between, one line each, so a
 *  refused current work is never just a count. Prints nothing when the daemon sent no choice
 *  (current work is settled, nothing is in progress, or the daemon predates the field).
 *  On stderr, so the answer on stdout still parses as JSON. */
export function printCurrentWorkChoice(data: unknown): void {
  const choice = (data as { currentWorkChoice?: { instruction?: string; candidates?: WorkChoiceCandidate[];
    unknown?: Array<{ qitemId?: string | null; reason?: string }> } } | null)?.currentWorkChoice;
  if (!choice) return;
  console.error("");
  console.error(choice.instruction ?? "OpenRig did not choose your current work.");
  for (const [index, c] of (choice.candidates ?? []).entries()) {
    const project = c.projects?.length ? `project ${c.projects.join(", ")}` : "no project tag";
    const where = c.workNodePath ?? "no folder found";
    const why = c.unresolved ? ` (${c.unresolved})` : "";
    console.error(`  ${index + 1}. ${project} · mission ${c.mission ?? "?"} · slice ${c.slice ?? "none"} · ${where}${why} · from row ${c.qitemId ?? "unknown"}`);
  }
  for (const u of choice.unknown ?? []) {
    console.error(`  - row ${u.qitemId ?? "unknown"}: work not named (${u.reason ?? "no reason given"})`);
  }
}

/** Slice 15: the receipt context when a write should print its receipt — the
 *  `output.compact` switch is on and `--full` was not given — else null (today's
 *  output). Error responses always print whole, whatever this returns. */
function writeReceipt(full: boolean | undefined, ctx: ReceiptContext): ReceiptContext | null {
  return !full && compactOutputEnabled() ? ctx : null;
}

/** 0.8.2: the daemon's words about how it routed a destination (an alias whose machine id it doesn't know yet), on stderr. */
function printDaemonNotice(data: unknown): void {
  const notice = data && typeof data === "object" ? (data as { notice?: unknown }).notice : undefined;
  if (typeof notice === "string" && notice.length > 0) console.error(notice);
}

/** A cross-host handoff whose return route couldn't go with the work says so, as a warning beside the result. */
function warnRouteNotCarried(status: number, data: unknown): void {
  const advisories = status < 400 ? (data as { advisories?: unknown } | null)?.advisories : undefined;
  for (const advisory of Array.isArray(advisories) ? advisories as Array<{ code?: unknown; message?: unknown }> : []) {
    if (advisory.code === "return_route_not_carried" && typeof advisory.message === "string") console.error(`Warning: ${advisory.message}`);
  }
}

/** A handoff whose outcome is unknown may have committed. This names the source row to read before any retry, on the
 *  daemon the command used, and where a successor would be. It never says the handoff failed, names a successor id, or
 *  asks for the handoff to be repeated. */
function handoffRecoveryHint(qitemId: string, hostId: string | undefined): string {
  const remote = remoteHostOf(hostId);
  return `Before any retry, read source row ${qitemId} at the same endpoint and OPENRIG_HOME: `
    + `rig queue show ${shellQuote(qitemId)} --full --json. Read its recorded outcome: a handed-off row names its successor`
    + (remote ? ` on host ${shellQuote(remote)}` : "")
    + ", or says why it can't. A row that still reads open doesn't show the handoff failed: it may still commit.";
}

/** A handoff whose answer was lost (no answer in time, a lost connection, or an unreadable response) carries the hint in
 *  its error. A pre-header disconnect can follow a committed handoff, as it can a create, so the shared renderer must not
 *  call it undelivered. */
function withHandoffRecovery(error: unknown, qitemId: string, hostId: string | undefined): unknown {
  if (!(error instanceof DaemonConnectionError || error instanceof DaemonResponseError)) return error;
  if (error instanceof DaemonConnectionError) error.writeOutcome = "unknown";
  error.message += ` ${handoffRecoveryHint(qitemId, hostId)}`;
  return error;
}

/** The selected daemon's forward to another host lost the remote's answer: the write was sent and may still commit. */
function isIndeterminateRemoteWrite(status: number, body: unknown): boolean {
  return status >= 400 && !!body && typeof body === "object"
    && (body as { error?: unknown }).error === "remote_queue_write_failed"
    && (body as { outcome?: unknown }).outcome === "indeterminate";
}

/** A `--host` id that may name another daemon. Empty and `local` never do; one that
 *  equals the selected daemon's own host id is settled by {@link settleReceiptHost}. */
function remoteHostOf(hostId: string | undefined): string | undefined {
  return hostId && hostId !== "local" ? hostId : undefined;
}

/** A cross-host queue write waits for the selected daemon's own answer. That daemon gives the remote 10 s
 *  (`QUEUE_FORWARD_TIMEOUT_MS` in the daemon's routes/queue.ts), so waiting only the client's 5 s default
 *  turns a slow remote's answer into an unknown outcome. */
const CROSS_HOST_QUEUE_WRITE_TIMEOUT_MS = 15_000;
const CLI_HANDOFF_SCOPE_ADVISORY_HEADER = "X-OpenRig-CLI-Handoff-Scope-Advisory";

function crossHostWriteOptions(hostId: string | undefined): { timeoutMs: number } | undefined {
  return remoteHostOf(hostId) ? { timeoutMs: CROSS_HOST_QUEUE_WRITE_TIMEOUT_MS } : undefined;
}

/** The daemon returns handoff scope advice only to this CLI diagnostic request; it is not in the write body. */
function handoffScopeDiagnosticOptions(hostId: string | undefined) {
  return {
    ...(crossHostWriteOptions(hostId) ?? {}),
    headers: { [CLI_HANDOFF_SCOPE_ADVISORY_HEADER]: "1" },
  };
}

/** The daemon's own rule (`resolvesToLocalHost`): a `--host` naming the selected
 *  daemon's selfHostId took the local path, so its receipt must not call the row
 *  remote. Read only for a receipt; an unreadable id leaves the host unconfirmed. */
async function settleReceiptHost(client: DaemonClient, receipt: ReceiptContext): Promise<ReceiptContext> {
  if (!receipt.remoteHost) return receipt;
  let selfHostId: string | undefined;
  try {
    const health = await client.get<{ selfHostId?: unknown }>("/healthz", { timeoutMs: 1_000 });
    if (health.status === 200 && typeof health.data?.selfHostId === "string" && health.data.selfHostId.trim()) selfHostId = health.data.selfHostId;
  } catch { /* An unreadable id must not change or fail the write's output. */ }
  if (selfHostId === receipt.remoteHost) return { ...receipt, remoteHost: undefined };
  return selfHostId === undefined ? { ...receipt, remoteHostUnconfirmed: true } : receipt;
}

/** How long the one read-back of a create with an unknown outcome waits for its answer. */
const CREATE_READ_BACK_TIMEOUT_MS = 10_000;

/** What a create sent, for telling its row from another with the same ID. `claimedSource` is the body's source, which the
 *  daemon records only when the request carries no sender; `remoteHost` is the host it was sent to with `--host`. */
interface SentCreate {
  destinationSession: string; claimedSource: string | undefined; body: string; remoteHost: string | undefined;
  /** #3269: every other field this create's request sent that the receiving daemon stores unchanged, compared on a
   *  read-back (derived from the request by readBackFieldsOf, never listed by hand). */
  fields: Record<string, unknown>;
  /** #3269: fields this request sent that the daemon stores in another form: a create that sent one can't be compared. */
  uncomparable: string[];
}

/** #3269: how a lost create's read-back treats the fields of its request. Compared on their own: the destination, the body
 *  and the source. Not stored as sent, so not compared: the id, tags (the relay adds its own), the park, the wake, the
 *  return route (host-qualified on the way), the host envelope and the alert (kept as a tag). Stored in another form, so a
 *  create that sent them can't be compared: the reply link (mapped through receipts) and the questions (normalized).
 *  Every other field the request sends is compared, so a field added to the request is compared too. */
export const CREATE_FIELDS_COMPARED_ON_THEIR_OWN = ["destinationSession", "body", "sourceSession"] as const;
export const CREATE_FIELDS_NOT_STORED_AS_SENT = ["qitemId", "tags", "blockedOn", "wakeAfterSeconds", "nudge", "returnRoute", "hostId", "hostExplicit", "networkId", "humanAlert"] as const;
export const CREATE_FIELDS_STORED_IN_ANOTHER_FORM = ["replyTo", "humanQuestions"] as const;

export function readBackFieldsOf(request: Record<string, unknown>): { fields: Record<string, unknown>; uncomparable: string[] } {
  const skipped = new Set<string>([...CREATE_FIELDS_COMPARED_ON_THEIR_OWN, ...CREATE_FIELDS_NOT_STORED_AS_SENT, ...CREATE_FIELDS_STORED_IN_ANOTHER_FORM]);
  const fields = Object.fromEntries(Object.entries(request).filter(([k, v]) => !skipped.has(k) && v !== undefined));
  const uncomparable = CREATE_FIELDS_STORED_IN_ANOTHER_FORM.filter((k) => request[k] !== undefined);
  return { fields, uncomparable };
}

/** The daemon's host id: null when it reports none, undefined when it can't be read. */
async function daemonSelfHostId(client: DaemonClient): Promise<string | null | undefined> {
  try {
    const health = await client.get<{ selfHostId?: unknown }>("/healthz", { timeoutMs: 1_000 });
    if (health.status !== 200) return undefined;
    return typeof health.data?.selfHostId === "string" && health.data.selfHostId ? health.data.selfHostId : null;
  } catch {
    return undefined;
  }
}

/** The source the daemon this client reached stores for the create, by its own rules: the sender this client sent, trimmed and
 *  without a trailing `@<that daemon's host id>` (canonicalSenderSession), or with no sender the body's claimed source, trimmed.
 *  A forwarded create's source then gains the forwarding daemon's host id (stampSelfHostSuffix), unless its origin was marked
 *  unknown. Undefined when that host id is needed and can't be read. */
async function storedSourceOf(client: DaemonClient, sent: SentCreate): Promise<string | undefined> {
  const { session, originUnknown } = await client.senderIdentity();
  const source = (session ?? sent.claimedSource)?.trim();
  if (!source) return undefined;
  const parts = source.split("@");
  const canonicalizes = session !== undefined && parts.length === 3 && parts.every(Boolean);
  const stamps = sent.remoteHost !== undefined && !originUnknown;
  if (!canonicalizes && !(stamps && parts.length === 2)) return source;
  const selfId = await daemonSelfHostId(client);
  if (selfId === undefined) return undefined;
  const canonical = canonicalizes && parts[2] === selfId ? `${parts[0]}@${parts[1]}` : source;
  // The daemon forwards only to another host (resolvesToLocalHost): a target naming its own id is a local create, unstamped.
  const forwarded = stamps && sent.remoteHost !== selfId;
  return forwarded && selfId && canonical.split("@").length === 2 ? `${canonical}@${selfId}` : canonical;
}

/** Which field shows a stored row isn't this create, by the rule the daemon applies to a create whose ID already exists
 *  (the same destination and source, compared exactly), plus the body, which that rule reports as not saved. "unread" when
 *  the source this create would have can't be established. Null when the row is this create. */
function notThisCreate(row: Record<string, unknown>, sent: SentCreate, storedSource: string | undefined, namedBySender = false): "destination" | "unread" | "source" | "body" | null {
  if (row.destinationSession !== sent.destinationSession) return "destination";
  if (storedSource === undefined) return "unread";
  // #3269: a pulled row's source names the receiver's entry it was pulled from, not the sender's host. Only a row the
  // daemon named as this sender's item (by-sender, or the receipt of a create that answered) is compared by seat and rig.
  const pulled = namedBySender && Array.isArray(row.tags) && row.tags.some((t) => typeof t === "string" && t.startsWith("pulled-from:"));
  const seatRig = (value: unknown) => typeof value === "string" ? value.split("@").slice(0, 2).join("@") : value;
  if (pulled ? seatRig(row.sourceSession) !== seatRig(storedSource) : row.sourceSession !== storedSource) return "source";
  if (row.body !== sent.body) return "body";
  return null;
}

/** Both reconciliation and --verify read the daemon that holds the row, with its own bearer. */
async function queueReadTarget(deps: QueueDeps, client: DaemonClient, hostId: string | undefined) {
  let remote = remoteHostOf(hostId);
  const requestedRemote = remote;
  const selfHostId = requestedRemote ? await daemonSelfHostId(client) : undefined;
  if (remote && selfHostId === remote) remote = undefined;
  const remoteConfirmed = requestedRemote !== undefined && typeof selfHostId === "string"
    && selfHostId.trim().length > 0 && selfHostId !== requestedRemote;
  let reader = client;
  let options: { timeoutMs: number; headers?: Record<string, string> } = { timeoutMs: CREATE_READ_BACK_TIMEOUT_MS };
  if (remote) {
    const registry = loadHostRegistry();
    const match = registry.ok ? resolveHost(registry.registry, remote, loadHostBindings().bindings) : undefined;
    if (!match?.ok || match.host.transport !== "http") {
      // A location no entry names may be a machine on the network rather than a host, so it isn't called one.
      return { error: match?.ok ? `from host '${remote}' (its entry in this CLI's host registry is SSH, not a daemon URL)` : `from '${remote}', which isn't in this CLI's host registry` };
    }
    const bearer = hostRequestHeaders(match.host);
    if (!bearer.ok) return { error: `from host '${remote}' (${bearer.error})` };
    reader = deps.clientFactory(match.host.url);
    // With the host's extra headers, a redirect isn't followed: it would carry them to another address.
    if (Object.keys(bearer.headers).length > 0) options = { ...options, headers: bearer.headers, ...(bearer.extra ? { redirect: "manual" as const } : {}) };
  }
  return { reader, options, remote, remoteConfirmed, selfHostId };
}

/** Where a verb that names an existing row (show, transitions, list, claim, update, block) sends its request with
 *  `--host`: the remote daemon itself, called by this CLI with the host's bearer, as `send --host` does (#2637). The
 *  selected daemon has no route that reads another host's queue, and a direct call lets the remote record the actor
 *  as `<seat>@<rig>@<this host>`, the provenance `send --host` gives. Without `--host`, `local`, or a `--host` naming
 *  the selected daemon's own host id, the selected daemon, unchanged. Explicit-only: never `rig host select`. */
interface QueueHostTarget {
  client: DaemonClient; options: { headers?: Record<string, string>; timeoutMs?: number }; remote?: string;
  /** The registry entry `remote` resolved to: its own id, which every `--host` resolves, where `remote` may be a learned self-id. */
  entry?: string;
  /** #3269: the selected daemon's host id, the sender that daemon relays creates as: a remote answers or refuses a by-id
   *  request for this sender's own item that it keeps under another id. */
  sender?: string;
  /** #3269: the selected daemon reports no host id, or it can't be read: the remote writes the row under the id and
   *  names the other items that arrived under it. */
  senderUnknown?: true;
}

const SHORT_ID_PATTERN = /^[0-9a-fA-F]{6,}$/;
const HEX_ONLY_PATTERN = /^[0-9a-fA-F]+$/;

/** The `?sender=` a by-id request to a remote host carries (#3269), `?senderUnknown=1` without a host id, or nothing. */
function senderQuery(target: QueueHostTarget): string {
  if (!target.remote) return "";
  return target.sender ? `?sender=${encodeURIComponent(target.sender)}` : target.senderUnknown ? "?senderUnknown=1" : "";
}

/** Query string for read-only `rig queue show`: combines remote sender identity with `allowShortId=1` for 6+ hex ids. */
function showQuery(target: QueueHostTarget, qitemId: string): string {
  const base = senderQuery(target);
  if (!SHORT_ID_PATTERN.test(qitemId)) return base;
  return base ? `${base}&allowShortId=1` : "?allowShortId=1";
}

async function queueHostTarget(deps: QueueDeps, local: DaemonClient, hostId: string | undefined, write: boolean): Promise<QueueHostTarget | { error: string; message: string }> {
  const remote = remoteHostOf(hostId);
  if (!remote) return { client: local, options: {} };
  // A --host naming the selected daemon's own id stays local, as create's does (the daemon's resolvesToLocalHost).
  const sender = await daemonSelfHostId(local);
  if (sender === remote) return { client: local, options: {} };
  const identity = typeof local.senderIdentity === "function" ? await local.senderIdentity().catch(() => null) : null;
  const unprovenClient = !!identity && (identity.originUnknown || identity.session === undefined);
  const registry = (deps.hostRegistryLoader ?? loadHostRegistry)();
  if (!registry.ok) return { error: "host_registry_unreadable", message: `--host ${remote}: this CLI's host registry can't be read (${registry.error}).` };
  // The queue forwarder's rule for learned bindings (one policy): a self-id resolves only through a binding learned at
  // its entry's current URL, with no recorded conflict, so a stale binding never sends a write to a replaced endpoint.
  const learned = loadHostBindings();
  const match = resolveHost(registry.registry, remote, eligibleQueueBindings(registry.registry, learned));
  if (!match.ok) {
    const unused = ineligibleBindingDetail(registry.registry, learned, remote);
    return { error: "unknown_host", message: `--host ${remote}: no such host in this CLI's host registry (see rig host list).${unused ? ` ${unused}` : ""}` };
  }
  if (match.host.transport !== "http") return { error: "host_not_http", message: `--host ${remote}: its registry entry is SSH, not a daemon URL; queue verbs need an http host.` };
  const bearer = hostRequestHeaders(match.host);
  if (!bearer.ok) return { error: "host_bearer_unavailable", message: `--host ${remote}: ${bearer.error}` };
  const client = remoteDaemonClient(deps.clientFactory, match.host.url, await resolveOriginSelfHostId(deps.lifecycleDeps));
  const headers = bearer.headers;
  return {
    client,
    options: { ...(Object.keys(headers).length > 0 ? { headers } : {}), ...(bearer.extra ? { redirect: "manual" as const } : {}),
      ...(write ? { timeoutMs: CROSS_HOST_QUEUE_WRITE_TIMEOUT_MS } : {}) },
    remote,
    entry: match.host.id,
    // #3269: a by-id request names its sender, so the remote finds this sender's item when it holds it under another id.
    // A client that marks its origin unknown, or names no seat, sends creates whose sender the remote couldn't record, and
    // a daemon whose host id is missing or can't be read (a busy daemon's status read can time out) names none: these
    // say the sender is unknown, so the remote decides on the items it has and never takes one of its rows as proven.
    ...(typeof sender === "string" && sender && !unprovenClient ? { sender } : { senderUnknown: true as const }),
  };
}

/** The row a by-id write reached (#3269): the id sent, unless the write named its sender and the answer says it went to
 *  that sender's item under another id there (its `senderQitemId` is the id sent). Any other answer keeps the id sent. */
function writtenQitemId(target: QueueHostTarget, data: unknown, qitemId: string): string {
  const answer = data as { qitemId?: unknown; senderQitemId?: unknown } | null;
  return target.sender !== undefined && answer?.senderQitemId === qitemId && typeof answer.qitemId === "string" && answer.qitemId
    ? answer.qitemId : qitemId;
}

/** #3269: a by-id write's answer says on stderr when it went to this sender's item under another id, or when other items
 *  arrived under the id it wrote. */
function emitByIdWriteNotes(data: unknown): void {
  const advisories = (data as { advisories?: unknown } | null)?.advisories;
  if (!Array.isArray(advisories)) return;
  for (const advisory of advisories as Array<{ code?: unknown; message?: unknown }>) {
    if ((advisory?.code === "qitem_id_reassigned" || advisory?.code === "other_items_under_id") && typeof advisory.message === "string") {
      console.error(`Note: ${advisory.message}`);
    }
  }
}

/** The ` --host <id>` a printed follow-up command needs to reach the same row again. */
function hostFlag(target: QueueHostTarget): string {
  return target.remote ? ` --host ${shellQuote(target.remote)}` : "";
}

/** A row read or written with `--host` carries its notes' `transitionsCommand` from the remote daemon, and that command is
 *  local to the daemon the CLI called. It gets the same `--host` as the row's other follow-up commands. #3269: when this
 *  sender's own item under the id is another row there, `transitions --host` reads that item, not the row, so no command
 *  is given for this row's history. */
function withHostTransitionsCommand<T>(item: T, qitemId: string, target: QueueHostTarget): T {
  if (!target.remote || !isRecordWithStringBody(item)) return item;
  const notes = item.notesSinceClaim;
  if (!notes || typeof notes !== "object" || !("transitionsCommand" in notes)) return item;
  const { transitionsCommand: _forThisRow, ...rest } = notes as Record<string, unknown>;
  const localId = typeof item.qitemId === "string" ? item.qitemId : qitemId;
  const senderItemElsewhere = "senderLocalQitemId" in item || "senderLocalQitemIds" in item;
  return {
    ...item,
    notesSinceClaim: senderItemElsewhere ? rest : {
      ...notes, transitionsCommand: `rig queue transitions ${shellQuote(localId)}${hostFlag(target)} --full`,
    },
  } as T;
}

/** A successful forward isn't a delivery receipt. Never accept a different remote row as this create's receipt. */
function createReceiptReader(deps: QueueDeps, client: DaemonClient, hostId: string | undefined, qitemId: string, sent: SentCreate): Pick<DaemonClient, "get"> {
  if (!remoteHostOf(hostId)) return client;
  let target: ReturnType<typeof queueReadTarget> | undefined;
  let source: ReturnType<typeof storedSourceOf> | undefined;
  return {
    get: async <T>(path: string) => {
      const selected = await (target ??= queueReadTarget(deps, client, hostId));
      if ("error" in selected) throw new Error(`receipt could not be read ${selected.error}`);
      const response = await selected.reader.get<T>(path, selected.options);
      const row = response.data as Record<string, unknown> | undefined;
      if (response.status === 200 && (!row || row.qitemId !== qitemId
        || notThisCreate(row, sent, await (source ??= storedSourceOf(client, sent)), true) !== null)) {
        throw new Error("receipt row does not match the created qitem");
      }
      return response;
    },
  };
}

type UnconfirmedCreate = { row: null; note: string; mayDeliverAgain: boolean };
type CreateReadBack = UnconfirmedCreate | { row: Record<string, unknown>; note: string; remoteConfirmed?: boolean };

function checkFirstCreateRetry(qitemId: string): string {
  return `The receiving daemon may not be able to match a retry to this create, so a retry may deliver it again: check that host first, then retry with the same --id ${shellQuote(qitemId)} only if it isn't there.`;
}

/** A create whose answer didn't arrive, or arrived unreadable, may still have committed. It is read back once, and is
 *  reported as committed only on positive proof for this exact write (#3269): the daemon that holds it names it as the
 *  item of the sender it recorded for this write, and every create field it stores unchanged equals what this create
 *  sent. Anything else leaves the outcome unknown, with the retry by the same id; this never sends the create again. */
async function readBackCreate(deps: QueueDeps, client: DaemonClient, hostId: string | undefined, qitemId: string, sent: SentCreate): Promise<CreateReadBack> {
  const remote = remoteHostOf(hostId);
  const where = remote ? ` on host '${remote}'` : "";
  let mayDeliverAgain = false;
  const unconfirmed = (note: string, includePlainRetry = false): UnconfirmedCreate => {
    const advice = mayDeliverAgain ? checkFirstCreateRetry(qitemId)
      : includePlainRetry ? `Retry with the same --id ${shellQuote(qitemId)}.` : "";
    return { row: null, mayDeliverAgain, note: advice ? `${note} ${advice}` : note };
  };
  const unknown = (why: string) => unconfirmed(`${why} The outcome is still unknown.`, true);
  const target = await queueReadTarget(deps, client, hostId);
  if ("error" in target) {
    // No read-back, so nothing shows whether a retry would be matched there: the advice follows what's known about the sender
    // the forward carried. A forward from a daemon with a readable host id, for a create naming its seat, carries it.
    try {
      const { session, originUnknown } = await client.senderIdentity();
      mayDeliverAgain = originUnknown || session === undefined || (await daemonSelfHostId(client)) == null;
    } catch {
      mayDeliverAgain = true;
    }
    return unknown(`This CLI couldn't read the row back ${target.error}.`);
  }
  try {
    // The sender that daemon recorded for this write: the daemon this CLI reached (it relays a forwarded create, and is
    // a proven local create's own host), when the create named its seat, wasn't marked origin-unknown, and that daemon's
    // host id could be read. A session naming another host than the daemon reached is a create sent straight to it
    // (OPENRIG_URL), which that daemon didn't relay and recorded no sender for.
    const { session, originUnknown } = await client.senderIdentity();
    // null: the daemon reports no host id; undefined: its host id couldn't be read (read once more for a create with a seat).
    let hostIdRead: string | null | undefined = target.selfHostId;
    if (session !== undefined && hostIdRead === undefined) hostIdRead = await daemonSelfHostId(client);
    const sender = hostIdRead ?? undefined;
    const sessionHost = session?.trim().split("@")[2];
    const direct = !target.remote && !!sessionHost && sender !== undefined && sessionHost !== sender;
    // No sender the receiving daemon could record: a retry isn't matched to this create there, except a local caller's.
    // #4345: a forward from a daemon with no host id (or whose id this CLI couldn't read) may carry no relay header either.
    // A session naming a host, with no host id to compare it with, can't be shown to have reached its own daemon. Nor can a
    // create with no seat that reached the endpoint by URL (OPENRIG_URL): only this home's own daemon matches its retry.
    const seatlessAtOtherEndpoint = session === undefined && !target.remote && !(await client.isLocalInstance().catch(() => false));
    mayDeliverAgain = originUnknown || direct || (session === undefined && !!target.remote) || seatlessAtOtherEndpoint
      || (sender === undefined && (!!target.remote || !!sessionHost));
    const noRecordedSender = originUnknown ? "This create's sender is marked unknown, so the daemon that holds it recorded no sender for it."
      : session === undefined ? "This create named no sender seat, so the daemon that holds it recorded no sender for it."
      : sender === undefined ? (hostIdRead === null ? "This daemon reports no host id, so no sender was recorded for this create."
        : "This CLI couldn't read this daemon's host id, so it can't name this create's sender.")
      : direct ? "This create was sent straight to another host's daemon, which recorded no sender for it."
      : null;
    let own: { status: number; data?: Record<string, unknown> };
    // #4345 item 10: which create this was, as the receiving daemon tells them apart under its own host id: a create
    // this CLI's own daemon took from its seat is a seat's; one forwarded to another host is relayed there.
    const side = target.remote ? "relay" : "seat";
    try {
      own = await target.reader.get<Record<string, unknown>>(`/api/queue/by-sender/${encodeURIComponent(qitemId)}?sender=${encodeURIComponent(noRecordedSender === null ? sender! : sessionHost ?? sender ?? "unknown")}&side=${side}`, target.options);
    } catch (err) {
      if (!(err instanceof DaemonResponseError)) throw err;
      // Only the plain-text 404 a daemon from before the route answers says the route is missing. An unreadable answer
      // (a lost or damaged body) says nothing.
      if (err.status === 404 && /^\s*404 Not Found\s*$/.test(err.bodySnippet)) {
        const legacy = await legacyReadBack(target, qitemId, where, sent, client);
        return legacy.mismatch ? unconfirmed(legacy.note) : unknown(legacy.note);
      }
      return unknown(`Reading this sender's row for ${qitemId}${where} back gave an unreadable answer (HTTP ${err.status}).`);
    }
    const answer = own.data as { error?: unknown; rowUnderId?: unknown; localQitemId?: unknown; qitemId?: unknown; senderQitemId?: unknown; sideApplied?: unknown } | undefined;
    // A daemon with the route from before it read `side` answers by sender alone, so under its own id that may be the
    // other create's item. Only an answer that says it applied this create's side (or that no side applies there: null)
    // can settle the outcome.
    const sideShown = !!answer && "sideApplied" in answer && (answer.sideApplied === side || answer.sideApplied === null);
    const sideNotShown = `The daemon${where} didn't say it read this create's side back (a daemon from before this version ignores it), so its answer can't be shown to be about this create.`;
    const fromRoute = own.status === 200 || own.status === 409 || (own.status === 404 && answer?.error === "qitem_not_found"
      && (typeof answer.rowUnderId === "string" || typeof answer.localQitemId === "string"));
    if (!fromRoute) return unknown(`Reading this sender's row for ${qitemId}${where} back answered ${own.status}.`);
    if (noRecordedSender !== null) return unknown(`${noRecordedSender} Its row${where} can't be told from another sender's with this ID.`);
    if (own.status === 409) return unknown(`This sender has more than one item under ${qitemId}${where}.`);
    if (own.status === 200) {
      if (answer?.senderQitemId !== qitemId || typeof answer.qitemId !== "string") {
        return unknown(`Reading this sender's row for ${qitemId}${where} back gave an answer that doesn't name it.`);
      }
      if (!sideShown) return unknown(sideNotShown);
      const row = own.data!;
      const localId = String(row.qitemId);
      // A pulled item arrived from this sender's staged copy, whose fields this CLI can't compare with this write.
      if (Array.isArray(row.tags) && row.tags.some((t) => typeof t === "string" && t.startsWith("pulled-from:"))) {
        return unknown(`This sender's item for ${qitemId}${where} arrived by pull as ${localId}; that can't be shown to be this write.`);
      }
      // A field the daemon stores in another form (the reply link, the questions) can't be compared with what was sent.
      if (sent.uncomparable.length > 0) return unknown(`This sender's row for ${qitemId}${where} is ${localId}, but this create's ${sent.uncomparable.join(" and ")} ${sent.uncomparable.length > 1 ? "are" : "is"} stored in another form there, so it can't be compared.`);
      const differs = notThisCreate(row, sent, await storedSourceOf(client, sent), true) ?? differingField(row, sent);
      if (differs === "unread") return unknown(`This sender's row for ${qitemId}${where} is ${localId}, but this CLI couldn't read this daemon's host id to tell whether its source is this create's.`);
      if (differs) {
        return unconfirmed(`This sender's row for ${qitemId}${where} is ${localId}, but it isn't this create (its ${differs} differs), so the outcome is still unknown. Don't reuse this ID for other work.`);
      }
      // As a create's own answer: the sender's id is named only when the item is under another id there.
      // `sideApplied` is the read-back's own answer, not part of the row: it isn't printed as the create's.
      const { senderQitemId: _sentAs, sideApplied: _side, ...unmoved } = row;
      const { sideApplied: _sideToo, ...moved } = row;
      return { row: localId === qitemId ? unmoved : moved, note: `An equal create from this sender is there: row ${localId}${where}${localId !== qitemId ? ` (this create was sent as ${qitemId})` : ""}, read back by its sender.`,
        remoteConfirmed: target.remoteConfirmed };
    }
    if (typeof answer?.localQitemId === "string") {
      if (!sideShown) return unknown(sideNotShown);
      return unconfirmed(`This sender's item ${qitemId} arrived${where} as ${answer.localQitemId}, which is no longer there (erased or moved); nothing was made again. Don't retry it as new work.`);
    }
    const heldBy = answer?.rowUnderId;
    // The receiver says the row under this id has no recorded sender (a request relayed by a proxy, for one): a retry isn't
    // matched to it there, whatever host id the daemon reported.
    // Both of the route's answers that mean no sender was recorded: a row with the cross-host tag (a forward that arrived without
    // its relay header, say) and any other.
    if (heldBy === "sender-unrecorded" || heldBy === "cross-host-unrecorded") mayDeliverAgain = true;
    if (heldBy === "none") return unknown(`No row for ${qitemId} from this sender${where} yet (read back once); it may still commit.`);
    // #4345 item 10: under the receiving host's own id, the row there is the other create's (a seat's or a relayed one), an
    // item moved there from another id, or was recorded before that host told them apart: none is shown to be this create.
    if (heldBy === "other-side") return unknown(`No row for ${qitemId} from this create's side${where} can be shown: the row with this ID there is the other create's under that host's own ID (a seat's or a relayed one), not this create. Don't reuse this ID for other work.`);
    if (heldBy === "moved-item") return unknown(`The row for ${qitemId}${where} is an item that moved there from another ID, not this create. Don't reuse this ID for other work.`);
    if (heldBy === "unchecked") return unknown(`The item for ${qitemId}${where} was recorded before that host told a seat's create from a relayed one, so it can't be shown to be this create. Don't reuse this ID for other work.`);
    return unknown(`No row for ${qitemId} from this sender${where} can be shown: a row with this ID there is ${heldBy === "another-sender" ? "another sender's work" : "work whose sender wasn't recorded"}, not shown to be this create. Don't reuse this ID for other work.`);
  } catch (err) {
    return unknown(`Reading row ${qitemId}${where} back didn't answer (${(err as Error).message}).`);
  }
}

/** A daemon from before the by-sender route (#3269): its read by id can't show which sender a row is from, so it never
 *  confirms the create. A row that matches is named, for a person to check; the outcome stays unknown. */
async function legacyReadBack(target: { reader: Pick<DaemonClient, "get">; options: { timeoutMs: number; headers?: Record<string, string> } },
  qitemId: string, where: string, sent: SentCreate, client: DaemonClient): Promise<{ note: string; mismatch?: true }> {
  const res = await target.reader.get<Record<string, unknown>>(`/api/queue/${encodeURIComponent(qitemId)}`, target.options);
  const prefix = `The daemon${where} is from before this version, so a row can't be read back as this sender's.`;
  if (res.status === 200 && res.data?.qitemId === qitemId) {
    const differs = notThisCreate(res.data, sent, await storedSourceOf(client, sent));
    if (differs === "unread") return { note: `${prefix} Row ${qitemId} exists; this CLI couldn't read this daemon's host id to compare its source.` };
    if (differs) return { note: `${prefix} Row ${qitemId} exists but isn't this create (its ${differs} differs), so the outcome is still unknown. Don't reuse this ID for other work.`, mismatch: true };
    return { note: `${prefix} Row ${qitemId} there matches this create's destination, source and body; check it before retrying.` };
  }
  if (res.status === 404) return { note: `${prefix} No row ${qitemId} yet (read back once by its ID); it may still commit.` };
  return { note: `${prefix} Reading row ${qitemId} back answered ${res.status}.` };
}

/** The first create field this write sent that the daemon stores unchanged and that differs on the row (#3269), or null.
 *  A field this create didn't send is the daemon's default and isn't compared. */
function differingField(row: Record<string, unknown>, sent: SentCreate): string | null {
  for (const [field, value] of Object.entries(sent.fields)) {
    if (value === undefined) continue;
    const stored = row[field];
    const same = typeof value === "object" ? JSON.stringify(stored) === JSON.stringify(value) : stored === value;
    if (!same) return field;
  }
  return null;
}

async function printWriteResult(client: DaemonClient, json: boolean, body: unknown, status: number, receipt: ReceiptContext | null, hostUsed = false): Promise<void> {
  // A direct --host write already settled its host when it chose the target: its receipt keeps the host it used.
  // create and handoff, which the selected daemon forwards, are settled here as before.
  const settled = receipt && status < 400 ? (hostUsed ? receipt : await settleReceiptHost(client, receipt)) : null;
  const projected = settled ? buildWriteReceipt(body, settled) : null;
  if (!projected) {
    printResult(json, body, status);
    return;
  }
  console.log(json ? JSON.stringify(projected.json) : projected.text);
}

// Recovery belongs to the selected daemon's reply; never infer a host from an ID.
/** Lines an agent must not lose to a filtered read, printed on stderr after the receipt once stdout has written it: an agent
 *  often reads a write's output as `2>&1 | tail -N`, which keeps only the end, or filters stdout alone, which passes stderr
 *  through. They always print and never hold the exit: the order is the best stdout allows (stdoutWritten). */
async function printAfterReceipt(lines: string[]): Promise<void> {
  if (lines.length === 0) return;
  await stdoutWritten();
  for (const line of lines) console.error(line);
}

/** How long the guidance waits for stdout before it prints anyway. */
const STDOUT_WRITTEN_WAIT_MS = 1000;

/** Settles once stdout has written everything before it: an empty write's callback comes after every earlier write, and a
 *  write to a pipe can still be pending below the high-water mark, so room in the buffer isn't enough. It also settles on
 *  stdout's error or close, or after STDOUT_WRITTEN_WAIT_MS, so a callback that never comes doesn't keep the command open. */
function stdoutWritten(): Promise<void> {
  return new Promise<void>((resolve) => {
    const out = process.stdout;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      out.off("close", settle);
      // A failed write calls back first and emits its error on a later turn. With no listener then, that error would end
      // the process before the guidance prints, so the listener stays until that turn has passed.
      setImmediate(() => out.off("error", settle));
      resolve();
    };
    const timer = setTimeout(settle, STDOUT_WRITTEN_WAIT_MS);
    out.on("error", settle);
    out.once("close", settle);
    try { out.write("", () => settle()); } catch { settle(); }
  });
}

/** The daemon's word to the person's conversation on what OpenRig changed in a Codex config (`codex_config_changed`). */
function isConfigChangeNotice(value: unknown): value is { code: string; message: string } {
  return typeof value === "object" && value !== null && (value as { code?: unknown }).code === "codex_config_changed"
    && typeof (value as { message?: unknown }).message === "string";
}

/** A create's reply without the advisories printed after its receipt instead. */
function receiptWithout(body: Record<string, unknown>, printed: unknown[]): Record<string, unknown> {
  if (!Array.isArray(body.advisories)) return body;
  const { advisories, ...rest } = body;
  const kept = (advisories as unknown[]).filter((advisory) => !printed.includes(advisory));
  return kept.length > 0 ? { ...rest, advisories: kept } : rest;
}

/** The daemon's plugin-offer cue on a conversation's close of a question (`conversation_answer_recorded`). */
function isPluginOfferCue(value: unknown): value is { code: string; message: string } {
  return typeof value === "object" && value !== null && (value as { code?: unknown }).code === "conversation_answer_recorded"
    && typeof (value as { message?: unknown }).message === "string";
}

async function printQueueItemResult(
  client: DaemonClient,
  qitemId: string,
  json: boolean,
  body: unknown,
  status: number,
  receipt: ReceiptContext | null = null,
  remoteHost?: string,
  fromShow = false,
): Promise<void> {
  if (status >= 400 && body && typeof body === "object"
    && (body as { error?: unknown }).error === "qitem_not_found") {
    let selfHostId: string | undefined;
    try {
      const health = await client.get<{ selfHostId?: unknown }>("/healthz", { timeoutMs: 1_000 });
      if (health.status === 200 && typeof health.data?.selfHostId === "string" && health.data.selfHostId.trim()) {
        selfHostId = health.data.selfHostId;
      }
    } catch { /* Identity enrichment must not replace the original queue failure. */ }
    const daemon = selfHostId ? `daemon ${JSON.stringify(selfHostId)}` : "the selected daemon (host ID unavailable)";
    const localNote = !fromShow
      ? ""
      : SHORT_ID_PATTERN.test(qitemId)
        ? (body as { shortIdChecked?: unknown }).shortIdChecked === true
          ? `No ${remoteHost ? "" : "local "}queue item matched short id ${JSON.stringify(qitemId)} (checked exact ids and trailing hex segments, including closed items).\n`
          : `This daemon did not check short id prefixes (it may be an older daemon that requires a full queue item id).\n`
        : HEX_ONLY_PATTERN.test(qitemId)
          ? `Short ids must be at least 6 hex characters; no short-id lookup was performed.\n`
          : "";
    body = {
      ...body,
      hint: `Queue item ${JSON.stringify(qitemId)} was not found on ${daemon}.\n`
        + localNote
        + `If it came from another host, run rig host list; replace <daemon-url> with its registered daemon URL and run: ${queueRecoveryCommand(qitemId, "<daemon-url>")}`
        + (remoteHost ? "" : `\nOr name that host: rig queue show ${quoteQueueRecoveryValue(qitemId)} --host <host-id> --full --json`),
    };
  }
  await printWriteResult(client, json, body, status, receipt && remoteHost ? { ...receipt, remoteHost } : receipt, remoteHost !== undefined);
}

const UPDATE_READ_BACK_FIELDS = [
  "state", "closureReason", "closureTarget", "closureRequiredAt", "resolution", "blockedOn", "summary", "evidenceRef",
] as const;

interface QueueTransitionReadBack {
  transitionId: number;
  transitionNote: string | null;
  actorSession: string;
}

function queueUpdateFieldMatches(field: (typeof UPDATE_READ_BACK_FIELDS)[number], requested: unknown, actual: unknown): boolean {
  if (field === "closureRequiredAt" && typeof requested === "string" && typeof actual === "string") {
    const requestedTime = Date.parse(requested);
    const actualTime = Date.parse(actual);
    return Number.isFinite(requestedTime) && Number.isFinite(actualTime) && requestedTime === actualTime;
  }
  if (field === "resolution" && typeof requested === "string" && typeof actual === "string") {
    return actual === requested || actual.endsWith(`\n${requested}`);
  }
  return Object.is(actual, requested);
}

/** Whether a recorded note is this update's note as the daemon records it (QueueRepository.update): as written, or with
 *  only what the daemon adds for this request, the reopen prefix, the summary suffix, or a revised deadline's receipt
 *  naming the new time and the accepting actor. Another writer's note that merely starts the same way isn't. */
function noteRecordedAs(actual: string, note: string, requested: Record<string, unknown>, actor: string, deadline: unknown): boolean {
  const bases = [note];
  if (requested.reopen === true) bases.push(`reopen acknowledged: ${note}`);
  if (typeof requested.summary === "string" && requested.summary.trim() && !note.includes("(summary updated)")) {
    bases.push(`${note} (summary updated)`);
  }
  if (requested.closureRequiredAt === undefined) return bases.includes(actual);
  // The receipt's earlier time isn't known here: it's one line between the fixed parts.
  const tail = ` -> ${String(deadline)}; accepted by ${actor}`;
  return bases.some((base) => {
    const head = `${base}\nclosure deadline re-estimated: `;
    if (!actual.startsWith(head) || !actual.endsWith(tail) || actual.length <= head.length + tail.length) return false;
    return !actual.slice(head.length, actual.length - tail.length).includes("\n");
  });
}

/** Who the daemon records as this write's actor: the sender header as sent, else the actor the body declares. Empty when
 *  neither is known. A daemon drops a sender's host suffix only when it's that daemon's own id, so the bare form is
 *  this write's only where the selected daemon answers with that id; nothing else (an absent --host included) shows it. */
async function updateActors(client: Pick<DaemonClient, "senderIdentity" | "get">, bodyActor: unknown): Promise<string[]> {
  const { session } = await client.senderIdentity();
  if (session) {
    const parts = session.split("@");
    if (parts.length !== 3) return [session];
    let daemonId: unknown;
    try {
      daemonId = (await client.get<{ selfHostId?: unknown }>("/healthz", { timeoutMs: 1_000 })).data?.selfHostId;
    } catch { /* Unanswered: the suffix stays unproven, so only the full actor counts. */ }
    return daemonId === parts[2] ? [session, `${parts[0]}@${parts[1]}`] : [session];
  }
  return typeof bodyActor === "string" && bodyActor.trim() ? [bodyActor.trim()] : [];
}

async function readQueueTransitionCursor(
  client: Pick<DaemonClient, "get">,
  qitemId: string,
  options: { headers?: Record<string, string>; timeoutMs?: number },
  /** #3269: the sender query of a --host write, so the cursor is read from the item that write reaches. */
  query = "",
): Promise<{ ok: true; latestTransitionId: number } | { ok: false; detail: string }> {
  let response: DaemonResponse<unknown>;
  try {
    response = await client.get<unknown>(`/api/queue/${encodeURIComponent(qitemId)}/transitions${query}`, options);
  } catch (error) {
    return { ok: false, detail: `canonical transition preflight did not answer: ${(error as Error).message}` };
  }
  if (response.status !== 200 || !Array.isArray(response.data)) {
    return { ok: false, detail: `canonical transition preflight returned HTTP ${response.status} without a transition list` };
  }
  const transitionIds = response.data.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const transitionId = (entry as { transitionId?: unknown }).transitionId;
    return typeof transitionId === "number" && Number.isSafeInteger(transitionId) ? [transitionId] : [];
  });
  if (transitionIds.length !== response.data.length) {
    return { ok: false, detail: "canonical transition preflight returned a malformed transition list" };
  }
  return { ok: true, latestTransitionId: Math.max(0, ...transitionIds) };
}

async function readBackQueueUpdate(
  client: Pick<DaemonClient, "get">,
  qitemId: string,
  requested: Record<string, unknown>,
  options: { headers?: Record<string, string>; timeoutMs?: number },
  transitionFloor?: number,
  /** Why the transition cursor wasn't taken before the write, when it wasn't. */
  floorUnknown?: string,
  /** Who the daemon records as this write's actor (updateActors). */
  actors: string[] = [],
  /** The write's `?sender=` (senderQuery), so the row's answer says when this sender's item is another row here. */
  sender = "",
): Promise<{ ok: true; row: Record<string, unknown> } | { ok: false; detail: string; noteUnproven?: true }> {
  let response: DaemonResponse<Record<string, unknown>>;
  try {
    response = await client.get<Record<string, unknown>>(`/api/queue/${encodeURIComponent(qitemId)}${sender}`, options);
  } catch (error) {
    return { ok: false, detail: `canonical read-back did not answer: ${(error as Error).message}` };
  }
  if (response.status !== 200 || !response.data || response.data.qitemId !== qitemId) {
    return { ok: false, detail: `canonical read-back returned HTTP ${response.status} without row ${qitemId}` };
  }
  const mismatches = UPDATE_READ_BACK_FIELDS.flatMap((field) => {
    if (requested[field] === undefined) return [];
    // A blank summary or evidence ref isn't stored (the daemon says so, summary_not_stored or evidence_ref_not_stored,
    // and keeps the row's own), so there's nothing of it to read back.
    if ((field === "summary" || field === "evidenceRef") && typeof requested[field] === "string" && !(requested[field] as string).trim()) return [];
    return queueUpdateFieldMatches(field, requested[field], response.data[field])
      ? []
      : [`${field}: requested ${JSON.stringify(requested[field])}, read ${JSON.stringify(response.data[field])}`];
  });
  if (mismatches.length > 0) {
    return { ok: false, detail: `canonical read-back mismatch (${mismatches.join("; ")})` };
  }

  const requestedNote = typeof requested.transitionNote === "string" && requested.transitionNote.trim().length > 0
    ? requested.transitionNote
    : null;
  if (requestedNote !== null) {
    // Without the cursor, a transition carrying the note can't be shown to be this write's: never accept an older one.
    if (transitionFloor === undefined) {
      return { ok: false, noteUnproven: true, detail: `the requested note can't be shown to be new, because the transition read before the write failed (${floorUnknown ?? "no cursor"})` };
    }
    if (actors.length === 0) {
      return { ok: false, noteUnproven: true, detail: "the requested note can't be tied to this write, because the actor it was sent as isn't known" };
    }
    let transitions: DaemonResponse<unknown>;
    try {
      transitions = await client.get<unknown>(`/api/queue/${encodeURIComponent(qitemId)}/transitions`, options);
    } catch (error) {
      return { ok: false, noteUnproven: true, detail: `canonical transition read-back did not answer: ${(error as Error).message}` };
    }
    if (transitions.status !== 200 || !Array.isArray(transitions.data)) {
      return { ok: false, noteUnproven: true, detail: `canonical transition read-back returned HTTP ${transitions.status} without a transition list` };
    }
    const matching = transitions.data.some((entry) => {
      if (!entry || typeof entry !== "object") return false;
      const transition = entry as Partial<QueueTransitionReadBack>;
      return typeof transition.transitionId === "number"
        && transition.transitionId > transitionFloor
        && typeof transition.transitionNote === "string"
        && typeof transition.actorSession === "string"
        && actors.includes(transition.actorSession)
        && noteRecordedAs(transition.transitionNote, requestedNote, requested, transition.actorSession, response.data.closureRequiredAt);
    });
    if (!matching) {
      return {
        ok: false,
        noteUnproven: true,
        detail: `no newer canonical transition carried requested note ${JSON.stringify(requestedNote)} from ${actors.map((actor) => JSON.stringify(actor)).join(" or ")}`,
      };
    }
  }
  return { ok: true, row: response.data };
}

/** `noteUnproven`: the requested note wasn't shown to be recorded. A note is in the row's transition log, which `queue show`
 *  doesn't print, so the action names that too. */
function emitQueueUpdateReadBackFailure(qitemId: string, detail: string, json: boolean, noteUnproven = false): void {
  const message = `Queue update response was not accepted as success: ${detail}. The write may have committed, but its requested state was not verified.`;
  const action = `Run rig queue show ${shellQuote(qitemId)} --full --json against the same daemon before retrying`
    + (noteUnproven ? `, and rig queue transitions ${shellQuote(qitemId)} --full --json to see whether the note was recorded.` : ".");
  if (json) console.error(JSON.stringify({ error: "queue_update_readback_failed", message, action }));
  else console.error(`${message}\n${action}`);
  process.exitCode = 1;
}

/** Advisories a handoff's answer carries that are always printed: a possible duplicate successor, a source that kept its state, and what an
 *  earlier handoff of the source delivered without completing (#4345). */
const HANDOFF_REPORT_CODES = new Set(["successor_possible_duplicate", "handoff_source_state_kept", "earlier_handoff_not_completed"]);

const HANDOFF_SCOPE_ADVISORY_CODES = new Set([
  "unresolved_scope",
  "ambiguous_scope",
  "empty_scope",
  "conflicting_scope",
  "scope_check_unavailable",
  "scope_check_skipped",
]);

/** Handoff diagnostics and the opt-in acknowledgement stay out of stdout projections. */
function emitHandoffScopeAdvisories(status: number, body: unknown): unknown {
  if (status >= 400) {
    // #3269: a close refused after the target made this attempt's successor still reports a possible duplicate there.
    // #4345: so does a source that kept its canceled, failed or denied state: the successor exists there (a partial result).
    const advisories = body && typeof body === "object" && Array.isArray((body as { advisories?: unknown }).advisories)
      ? (body as { advisories: Array<{ code?: unknown; message?: unknown }> }).advisories : [];
    for (const advisory of advisories) {
      if (HANDOFF_REPORT_CODES.has(String(advisory?.code)) && typeof advisory.message === "string") console.error(`Warning: ${advisory.message}`);
    }
    return body;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    console.error("Warning: this daemon didn't report a scope check; it may be older than this CLI");
    return body;
  }
  const record = body as Record<string, unknown>;
  const acknowledged = record.handoffScopeCheckAcknowledged === true;
  const projected = { ...record };
  delete projected.handoffScopeCheckAcknowledged;
  if (!acknowledged) console.error("Warning: this daemon didn't report a scope check; it may be older than this CLI");
  if (!Array.isArray(record.advisories)) return projected;

  const retained: unknown[] = [];
  let emitted = false;
  for (const value of record.advisories) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      retained.push(value);
      continue;
    }
    const advisory = value as { code?: unknown; message?: unknown };
    // #3269: the target reports that the successor may duplicate other work there: never silent.
    if (HANDOFF_REPORT_CODES.has(String(advisory.code)) && typeof advisory.message === "string") console.error(`Warning: ${advisory.message}`);
    if (!HANDOFF_SCOPE_ADVISORY_CODES.has(String(advisory.code)) || typeof advisory.message !== "string") {
      retained.push(value);
      continue;
    }
    emitted = true;
    if (advisory.code === "scope_check_skipped") console.error(`Note: ${advisory.message}`);
    else console.error(`Warning: ${advisory.message}`);
  }
  if (!emitted) return projected;

  if (retained.length > 0) projected.advisories = retained;
  else delete projected.advisories;
  return projected;
}

// OPR.0.4.3.03 — `rig queue show` body preview.
//
// Default `show` renders a BOUNDED body preview instead of dumping the whole
// qitem body into the agent's context; `--full` opts back into the complete
// body. The bound is a CODE-POINT count (delivery-set, adjustable) per
// IMPL-SPEC §2.3-2.4.
const SHOW_BODY_PREVIEW_MAX_CODEPOINTS = 512;

// A misspelled state ("in_progress") would otherwise read as an empty queue, not as a mistake: the list route matches
// names as given. Each name is checked and trimmed the way the route trims it. This warns rather than refuses, so the
// CLI's copy of the list doesn't stop it working with a newer daemon that knows more states.
const QUEUE_STATE_NAMES = ["pending", "in-progress", "done", "blocked", "failed", "denied", "canceled", "handed-off"];
function warnIfUnknownStates(value?: string): void {
  const names = (value ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  const unknown = names.filter((name) => !QUEUE_STATE_NAMES.includes(name));
  if (unknown.length === 0) return;
  const effect = unknown.length === names.length ? " Nothing is filed under these names, so an empty result doesn't mean an empty queue." : "";
  console.error(`Warning: unrecognized --state '${unknown.join("', '")}'. Supported states: ${QUEUE_STATE_NAMES.join(", ")}.${effect}`);
}

export interface BodyPreview {
  preview: string;
  bodyBytes: number;
  bodyTruncated: boolean;
}

// Multibyte-SAFE bounded preview (IMPL-SPEC §2.3-2.4). The preview is the first
// N CODE POINTS: `Array.from(body)` splits by code point (never a surrogate
// pair / multibyte char), so the slice is inherently multibyte-safe and never
// emits a partial/invalid UTF-8 sequence. `bodyTruncated` is CODE-POINT-count
// based (codePointCount > N). `bodyBytes` is the honest TRUE total UTF-8 byte
// length of the FULL body (never the truncated size).
export function previewBody(
  body: string,
  maxCodePoints = SHOW_BODY_PREVIEW_MAX_CODEPOINTS
): BodyPreview {
  const bodyBytes = Buffer.byteLength(body, "utf8");
  const codePoints = Array.from(body);
  if (codePoints.length <= maxCodePoints) {
    return { preview: body, bodyBytes, bodyTruncated: false };
  }
  return {
    preview: codePoints.slice(0, maxCodePoints).join(""),
    bodyBytes,
    bodyTruncated: true,
  };
}

// Mark the cut inside the body so readers that discard metadata or stderr can request the complete brief.
// Counts use code points, like the preview.
export function previewCutMarker(qitemId: string, shownCodePoints: number, totalCodePoints: number, host = ""): string {
  return `…[cut at ${shownCodePoints} of ${totalCodePoints} chars; rig queue show ${quoteQueueRecoveryValue(qitemId)}${host} --full]`;
}

function isRecordWithStringBody(v: unknown): v is Record<string, unknown> & { body: string } {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as Record<string, unknown>).body === "string"
  );
}

// OPR.0.3.2.21.FR-4(a) — body input resolution. Three accepted shapes:
//   --body "<text>"               inline (legacy; backtick-prone for raw
//                                 multiline content)
//   --body-file <path>            read body content from a file path
//                                 (kills the backtick-corruption class)
//   --body-file -    or  --body - read body from stdin (pipeline-friendly)
//
// Exactly one of --body / --body-file must be provided; the resolver throws
// a 3-part fact/consequence/action error otherwise.
//
// stdinReader is dependency-injected so tests can swap it without touching
// process.stdin. Default reads UTF-8 from process.stdin until EOF.
export interface ResolveBodyOpts {
  body?: string;
  bodyFile?: string;
}

export async function defaultStdinReader(): Promise<string> {
  return readStdinText();
}

/** What a queue command's refused input leaves undone. */
const QUEUE_NOT_RUN = "The queue command did not run; the daemon was not contacted.";

const PROSE_FAILED = Symbol("prose input failed");
/** A prose flag's text, inline or from its file or stdin form; a refused input is reported here and nothing is sent. */
async function proseInput(source: { inline?: string; file?: string }, flags: ProseFlags, json: boolean | undefined): Promise<string | undefined | typeof PROSE_FAILED> {
  try {
    return await resolveProseInput(source, { consequence: QUEUE_NOT_RUN, ...flags }, defaultStdinReader);
  } catch (err) {
    emitBodyResolveError(err as Error & { fact?: string; consequence?: string; action?: string }, json ?? false);
    return PROSE_FAILED;
  }
}
const NOTE_FLAGS: ProseFlags = { inline: "--note", file: "--note-file", noun: "note" };
const REASON_FLAGS: ProseFlags = { inline: "--reason", file: "--reason-file", noun: "reason" };
const TEXT_FLAGS: ProseFlags = { inline: "--text", file: "--text-file", noun: "text" };
const RESOLUTION_FLAGS: ProseFlags = { inline: "--resolution", file: "--resolution-file", noun: "resolution" };
/** `--body -` or `--body-file -` beside `--note-file -` would read stdin twice; refuse before reading either. */
function refuseDoubleStdin(opts: { body?: string; bodyFile?: string; noteFile?: string; json?: boolean }): boolean {
  if (opts.noteFile !== "-" || (opts.body !== "-" && opts.bodyFile !== "-")) return false;
  emitBodyResolveError(Object.assign(new Error("The body and the note both read stdin."), {
    fact: "Both the new body and --note-file read stdin (-), and stdin can be read only once.",
    consequence: QUEUE_NOT_RUN,
    action: "Read the body or the note from a file path instead of stdin.",
  }), opts.json ?? false);
  return true;
}
const NOTE_FILE_HELP = "Read the transition note from a file path (use - for stdin; mutually exclusive with --note). The file's text is never parsed by a shell";

export async function resolveQueueBody(
  opts: ResolveBodyOpts,
  stdinReader: () => Promise<string> = defaultStdinReader,
): Promise<string> {
  const hasInline = opts.body !== undefined && opts.body !== "";
  const hasFile = opts.bodyFile !== undefined && opts.bodyFile !== "";
  if (hasInline && hasFile) {
    const err = new Error("--body and --body-file are mutually exclusive.") as Error & { fact?: string; consequence?: string; action?: string };
    err.fact = "Both --body and --body-file were passed; the body source is ambiguous.";
    err.consequence = "The queue command did not run; the daemon was not contacted.";
    err.action = "Pass exactly one of --body or --body-file.";
    throw err;
  }
  if (!hasInline && !hasFile) {
    const err = new Error("Missing required body input.") as Error & { fact?: string; consequence?: string; action?: string };
    err.fact = "Neither --body nor --body-file was provided.";
    err.consequence = "The queue command did not run; the daemon was not contacted.";
    err.action = "Pass the body via --body \"<text>\" or --body-file <path> (use - for stdin).";
    throw err;
  }
  if (hasInline) {
    if (opts.body === "-") return requireNonEmptyResolvedBody(await stdinReader(), "stdin (--body -)");
    return opts.body!;
  }
  // hasFile path
  if (opts.bodyFile === "-") return requireNonEmptyResolvedBody(await stdinReader(), "stdin (--body-file -)");
  const absPath = opts.bodyFile!;
  if (!fs.existsSync(absPath)) {
    const err = new Error(`--body-file path does not exist: ${absPath}`) as Error & { fact?: string; consequence?: string; action?: string };
    err.fact = `--body-file path does not exist: ${absPath}`;
    err.consequence = "The queue command did not run; the daemon was not contacted.";
    err.action = "Check the path; pass an absolute path; or use --body-file - to read from stdin.";
    throw err;
  }
  const stat = fs.statSync(absPath);
  if (!stat.isFile()) {
    const err = new Error(`--body-file path is not a regular file: ${absPath}`) as Error & { fact?: string; consequence?: string; action?: string };
    err.fact = `--body-file path is not a regular file: ${absPath}`;
    err.consequence = "The queue command did not run; the daemon was not contacted.";
    err.action = "Pass a path to a readable file (not a directory, symlink-to-directory, or block device). Use --body-file - to read from stdin.";
    throw err;
  }
  return requireNonEmptyResolvedBody(fs.readFileSync(absPath, "utf8"), `--body-file ${absPath}`);
}

function requireNonEmptyResolvedBody(body: string, source: string): string {
  if (Buffer.byteLength(body, "utf8") > 0) return body;
  const err = new Error(`${source} resolved to 0 bytes.`) as Error & { fact?: string; consequence?: string; action?: string };
  err.fact = `${source} resolved to 0 bytes; an empty body is not a valid implicit queue payload.`;
  err.consequence = "The coordination command did not run, the daemon was not contacted, and nothing was persisted.";
  err.action = source.startsWith("stdin")
    ? "Pipe non-empty content to stdin, or pass a non-empty file with --body-file <path>."
    : "Add content to the file, or pass a different non-empty body source.";
  throw err;
}

export interface ResolveNoteOpts {
  note?: string;
  noteFile?: string;
}

/** `rig queue update --note` / `--note-file` (#3903, #3908), through the shared prose helper. */
export async function resolveQueueNote(
  opts: ResolveNoteOpts,
  stdinReader: () => Promise<string> = defaultStdinReader,
): Promise<string | undefined> {
  return resolveProseInput({ inline: opts.note, file: opts.noteFile },
    { inline: "--note", file: "--note-file", noun: "note", consequence: QUEUE_NOT_RUN }, stdinReader);
}

/** The states that close a row; `rig queue update --resolution` needs one of them. */
const CLOSING_STATES = ["done", "canceled", "denied", "failed", "handed-off"];
const CLOSING_STATES_PHRASE = "done, canceled, denied, failed or handed-off";

function emitBodyResolveError(err: Error & { fact?: string; consequence?: string; action?: string }, json: boolean): void {
  if (json) {
    console.log(JSON.stringify({ ok: false, error: { fact: err.fact ?? err.message, consequence: err.consequence ?? "", action: err.action ?? "" } }, null, 2));
  } else {
    process.stderr.write(`Error: ${err.fact ?? err.message}\n${err.consequence ?? ""}\n${err.action ?? ""}\n`);
  }
  process.exitCode = 1;
}

function resolveCurrentSession(explicit: string | undefined, optionName: string): string | undefined {
  const session = explicit ?? resolveSenderSession();
  if (session) return session;

  printCommandError(`--${optionName} is required when OPENRIG_SESSION_NAME is not set and reconciled tmux pane metadata does not resolve a session`, "session_required");
  return undefined;
}

/** For a verb whose actor is the seat's own identity (the X-OpenRig-Session header the CLI sets from managed identity),
 *  where the named flag is deprecated and ignored: the error names what actually sets the actor, never the flag. */
function requireSeatSession(ignoredFlag: string, personAnswer = false): string | undefined {
  const session = resolveSenderSession();
  if (session) return session;

  console.error(`OPENRIG_SESSION_NAME is not set, so there's no seat to act as, and reconciled tmux pane metadata does not resolve one. Run this from a managed seat. --${ignoredFlag} is ignored: the ` +
    "actor is the seat's own identity." +
    (personAnswer ? " If the ask is addressed to you as a person, answer as yourself through an MCP connection bound to you " +
      "(see 'A person answering the team's questions through their assistant' in docs/reference/hosted-members.md), " +
      "the TUI (rig tui, then attention) or Steering." : ""));
  process.exitCode = 1;
  return undefined;
}

/** The flags `rig queue update` takes that write more than a note. `--source` records a note (#2866), or withdraws a row. */
const UPDATE_STATE_WRITE_FLAGS = [
  ["state", "--state"], ["reopen", "--reopen"], ["closureReason", "--closure-reason"], ["closureTarget", "--closure-target"],
  ["closureRequiredAt", "--closure-required-at"], ["resolution", "--resolution"], ["resolutionFile", "--resolution-file"], ["blockedOn", "--blocked-on"],
  ["wakeWatchdog", "--wake-watchdog"], ["wakeAfter", "--wake-after"], ["summary", "--summary"], ["evidenceRef", "--evidence-ref"],
] as const;

/**
 * #2866: who appends a `rig queue update` note. Inside a managed seat it is the seat (the X-OpenRig-Session header the
 * DaemonClient stamps), whatever --source says. Outside one, a routine can name itself with --source <name>@external:
 * it rides the body as the declared actor, which the daemon records as claimed:v1 because no header names a seat, so
 * the note is attributed to an external actor and never to a seat, and OPENRIG_SESSION_NAME is never forged. The
 * external path records a note only, on the local daemon (the caller refuses a --host that resolves to another host).
 * Returns the body actor to send (undefined = the header decides), or false after printing why nothing was sent.
 */
function resolveUpdateActor(source: string | undefined, opts: Record<string, unknown>): { actorSession?: string; withdraw?: true } | false {
  const refuse = (message: string): false => { console.error(message); process.exitCode = 1; return false; };
  // The same resolver the DaemonClient header uses, so the preflight and transport can never disagree.
  const seat = resolveSenderSession();
  const hasNote = opts.note !== undefined || opts.noteFile !== undefined;
  if (source !== undefined) {
    const trimmed = source.trim();
    if (parseSessionName(trimmed).kind !== "external") {
      return refuse(`--source must be <name>@external (got '${source}'): it names a routine outside any seat, never a seat. Nothing was sent.`);
    }
    const writes = UPDATE_STATE_WRITE_FLAGS.filter(([key]) => opts[key] !== undefined).map(([, flag]) => flag);
    // A routine may also take back an ask: --state done --closure-reason canceled, with a note if it likes, and nothing else
    // that writes. Any row, as the daemon itself allows; one already closed is left as it is (below).
    const withdraw = opts.state === "done" && opts.closureReason === "canceled"
      && writes.every((flag) => flag === "--state" || flag === "--closure-reason");
    if (!withdraw && (!hasNote || writes.length > 0)) {
      return refuse(`--source records a note (--note or --note-file), or withdraws a row (--state done --closure-reason canceled), and nothing else that writes${writes.length > 0 ? ` (got ${writes.join(", ")})` : ""}. ` +
        "Any other change to a row needs a seat. Nothing was sent.");
    }
    if (seat) {
      process.stderr.write(`warning: --source ${trimmed} is ignored: this runs in the seat ${seat}, which is the actor.\n`);
      return {};
    }
    return { actorSession: trimmed, ...(withdraw ? { withdraw: true as const } : {}) };
  }
  if (seat) return {};
  const noteOnly = hasNote && UPDATE_STATE_WRITE_FLAGS.every(([key]) => opts[key] === undefined);
  return refuse(noteOnly
    ? "notes need a seat; an external routine can pass --source <name>@external. OPENRIG_SESSION_NAME is not set and reconciled " +
      "tmux pane metadata does not resolve a seat: run this from a managed seat, or add --source <name>@external to record the note as " +
      "that external routine (claimed, never a seat). --actor is ignored: the actor is the seat's own identity."
    : "OPENRIG_SESSION_NAME is not set, so there's no seat to act as, and reconciled tmux pane metadata does not resolve one. Run this from a managed seat, or set " +
      "OPENRIG_SESSION_NAME to the seat's session name (for example dev-impl@my-rig). --actor is ignored: the actor is " +
      "the seat's own identity. Changing a row needs a seat, and notes need a seat; an external routine can pass " +
      "--source <name>@external for a note only. A person answering an ask addressed to them (a host pairing approval, " +
      "say) does it in the TUI (rig tui, then attention) or in Steering, not with this command.");
}

function extractRigName(sessionName: string): string | undefined {
  // OPR.0.4.6.MH1 FR-8: the shared parse contract (greedy first-@ rig).
  return sessionRigOf(sessionName);
}

/**
 * OPR.0.4.6.MH3 D-3 (C3): resolve a queue DESTINATION operand + optional
 * explicit `--host` into the out-of-band request envelope (BR-1 — the session
 * string that leaves the CLI stays 2-part `member@rig`; the host rides
 * `hostId`; the 3-part string NEVER leaves the CLI edge).
 *
 * The queue parse rule (arch-ruled — deliberately DIFFERENT from the
 * interactive verbs' strip-iff-registered rule): queue destinations are
 * CANONICAL-ONLY by construction (the daemon's validateRig rejects any
 * non-canonical parse), so the strip is UNCONDITIONAL after the human-seat
 * classifier — a mistyped host dies loud with the HOST named (unknown-host)
 * instead of a misleading rig-shaped `unknown_destination_rig`:
 *
 *   1. human-seat classifier FIRST (the shipped archetype): a human-seat ref
 *      is never captured. `RESERVED_HOST_IDS` (kernel/host/local) guarantees
 *      no REGISTERED host can shadow the human-seat `@kernel`/`@host` family.
 *   2. fewer than two `@` → plain 2-part session, pass through untouched.
 *   3. `pod-seat@rig@location` → the location is stripped into `hostId`; the
 *      remainder is the destination session.
 *   4. `pod-seat@rig@location@<network id>` (0.8.2: the network part is added
 *      only to leave a network) → the location rides `hostId` and the network
 *      id rides `networkId`, both out of band beside the 2-part destination.
 *   5. more parts than that → refused here: it isn't an address.
 *
 * The DAEMON decides what a location means (this machine, a registered host,
 * an alias, or another machine on the network) and whether the network id is
 * this sender's own; this CLI only splits the address and prints the
 * daemon's answer. A host named with `--host` is the explicit transport
 * selector: `hostExplicit: true` tells the daemon so, and it never refuses or
 * reroutes one. A location taken from an address says `hostExplicit: false`.
 * Both are always sent beside a host: a daemon reads a host with no flag as
 * an older CLI's --host.
 *
 * D-2 (explicit-only): queue verbs NEVER consult the persisted host
 * selection — cross-host routing happens only via `--host <id>` or the
 * host-qualified destination form. Naming BOTH with different hosts is a
 * structured ambiguity error, never a silent precedence pick.
 */
export type QueueHostResolution =
  | { ok: true; destination: string; hostId?: string; hostExplicit?: boolean; networkId?: string }
  | { ok: false; error: string; message: string };

export function resolveQueueHostDestination(
  destination: string,
  explicitHost?: string,
): QueueHostResolution {
  const explicit = explicitHost !== undefined ? { hostExplicit: true as const } : {};
  if (isHumanSeatSessionRef(destination)) {
    return { ok: true, destination, hostId: explicitHost, ...explicit };
  }
  const parts = destination.split("@");
  if (parts.length < 3) {
    return { ok: true, destination, hostId: explicitHost, ...explicit };
  }
  if (parts.length > 4) {
    return {
      ok: false,
      error: "invalid_host_qualified_destination",
      message: `destination '${destination}' isn't an agent's address: an address is pod-seat@rig@location, with @<network id> added only to leave a network`,
    };
  }
  const head = parts.slice(0, 2).join("@");
  const tail = parts[2]!;
  const networkId = parts.length === 4 ? parts[3]! : undefined;
  if (networkId === "") {
    return {
      ok: false,
      error: "invalid_host_qualified_destination",
      message: `destination '${destination}' ends with an empty network segment — use pod-seat@rig@location@<network id> (or drop the trailing '@')`,
    };
  }
  if (!tail) {
    return {
      ok: false,
      error: "invalid_host_qualified_destination",
      message: networkId === undefined
        ? `destination '${destination}' ends with an empty location — use pod-seat@rig@location (or drop the trailing '@')`
        : `destination '${destination}' has an empty location before its network id — use pod-seat@rig@location@<network id>`,
    };
  }
  if (explicitHost !== undefined && explicitHost !== tail) {
    return {
      ok: false,
      error: "host_qualifier_conflict",
      message: `--host ${explicitHost} conflicts with the host-qualified destination '${destination}' (host '${tail}') — name ONE host (drop the flag or the qualifier)`,
    };
  }
  return { ok: true, destination: head, hostId: tail, hostExplicit: explicitHost !== undefined, ...(networkId !== undefined ? { networkId } : {}) };
}

/** Emit a D-3 resolution error (local, pre-daemon) in the house 3-part style. */
function emitHostResolutionError(res: { error: string; message: string }, json: boolean): void {
  if (json) {
    console.log(JSON.stringify({ error: res.error, message: res.message }));
  } else {
    console.error(res.message);
  }
  process.exitCode = 1;
}

/** Emit a local queue-list filter error without printing rows returned by a daemon that ignored it. */
function emitQueueListFilterError(res: { error: string; message: string }, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(res));
  } else {
    console.error(res.message);
  }
  process.exitCode = 1;
}

function queueTimeInterpretation(input: string): string {
  // Date.parse accepts both ISO strings and legacy dates. V8 ignores parenthesized comments.
  let commentDepth = 0;
  const text = input.replace(/[()]|[^()]+/g, (part) => {
    if (part === "(") commentDepth += 1;
    if (part === ")") commentDepth = Math.max(0, commentDepth - 1);
    return part === "(" || part === ")" || commentDepth > 0 ? " " : part;
  }).trim();
  const dateOnly = input === text && /^(?:\d{4}|[+-]\d{6})(?:-\d{2}(?:-\d{2})?)?$/.test(text);
  const hasZone = /(?:\dZ\b|:\d{2}(?:\.\d+)?(?:\s*[ap]m\b)?\s*[+-]\d{1,4}(?::\d{2})?(?![\d:]))/i.test(text)
    || /\d.*\b(?:Z|UT|UTC|GMT|[ECMP][SD]T)\b/is.test(text);
  const readAs = dateOnly
    ? "read it as midnight UTC"
    : hasZone ? "" : `read it as host local time (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
  // Compare just the spelled calendar day. A valid offset may cross a UTC day boundary.
  const day = /^(?<date>(?:\d{4}|[+-]\d{6})-\d{2}-\d{2})(?=T|\s|$)/i.exec(text)?.groups?.date;
  const dayMs = day ? Date.parse(`${day}T00:00:00Z`) : NaN;
  const normalized = day && Number.isFinite(dayMs) && !new Date(dayMs).toISOString().startsWith(`${day}T`);
  return [readAs, normalized ? "normalized the calendar date" : ""].filter(Boolean).join(" and ");
}

const QUEUE_HOST_OPTION_HELP =
  "Route this queue write to the REGISTERED host with this name in hosts.yaml (see rig host ls), as named: --host is the explicit choice, and OpenRig never reroutes it. Queue verbs never follow the persisted 'rig host select' selection. A destination's pod-seat@rig@location is different: its location is a machine's id, which is this machine, the registered host whose id it is, or a machine on your network.";

const QUEUE_HOST_ROW_OPTION_HELP =
  "#2637: read or act on a row held by a REGISTERED remote host (see rig host ls). This CLI calls that host's daemon directly with its bearer, as send --host does; a write is recorded there as <seat>@<rig>@<this host>. EXPLICIT-ONLY — queue verbs never follow the persisted 'rig host select' selection. A blocker, watchdog or row id given with it must exist on that host, except a host:<host>/<qitem-id> blocker, which that host reads from the host it names.";

export function queueCommand(depsOverride?: QueueDeps): Command {
  const cmd = new Command("queue").description("Coordination L3 — owned-work queue + inbox/outbox");
  cmd.addCommand(queueExportCommand());
  cmd.addCommand(queueImportCommand());
  cmd.addCommand(queueStagingCommand());
  const getDeps = (): QueueDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };
  cmd.addCommand(queueTransferCommand(({ path, body, host }) => {
    const deps = getDeps();
    return withClient(deps, async local => {
      const target = await queueHostTarget(deps, local, host, body !== undefined);
      if ("error" in target) return { status: 400, data: target };
      const options = { ...target.options, headers: target.remote ? target.options.headers : operatorAuthHeaders() };
      return body === undefined ? target.client.get(path, options) : target.client.post(path, body, options);
    }, remoteHostOf(host) !== undefined, host, body === undefined);
  }));

  cmd
    .command("create")
    .description("Create a new qitem")
    .option("--source <session>", "Declared source outside a managed seat (recorded as claimed:v1); the managed seat env takes precedence")
    .requiredOption("--destination <session>", "The seat that owns the work: pod-seat@rig for a seat on this machine, or pod-seat@rig@location for one on another machine or on your network. From a seat connected to a network, a location no registered host names goes there as a request")
    .option("--body <text>", "Qitem body inline (use - to read from stdin; mutually exclusive with --body-file)")
    .option("--body-file <path>", "Read qitem body from a file path (use - for stdin; mutually exclusive with --body). Kills the backtick-shell-corruption class for multiline bodies.")
    .option("--body-context <ref>", "Snapshot a context pack by its path-like ref into the qitem body (the resolved content rides the handoff + a body-context:<ref> provenance tag). Mutually exclusive with --body / --body-file.")
    .option("--mission <id>", "First-class mission scope; translated to a mission:<id> tag (composes with --tags)")
    .option("--slice <id>", "First-class slice scope; translated to a slice:<id> tag (composes with --tags)")
    .option("--gate <role>", "OPR.0.4.3.16: mark this as a gate qitem; translated to a gate:<role> tag (role e.g. guard | spec-review | pm-lead | qa | human). The idle-gate watchdog reads this predicate. Composes with --tags.")
    .option("--priority <priority>", "Priority: routine | urgent | critical", queuePriorityArg, "routine")
    .option("--tier <tier>", "Tier (e.g. fast, routine, deep, critical) — drives SLA")
    .option("--tags <tags>", "Comma-separated tags (composes with --mission and --slice)")
    .option("--expires-at <iso>", "Informational ISO timestamp with no effect on queue state")
    .option("--blocked-on <blocker>", "Create in state=blocked on a live qitem, a human seat, or a typed gate; uses the same blocker rules as queue update (host:<host>/<qitem-id> names an item on another registered host; --host still names where the new row goes). Not needed on an ask to a person: it already waits on their answer. To make your own work wait for that answer, create the ask, then block your work row on the ask's id (rig queue block <work-id> --on <ask-id>)")
    .option("--wake-after <duration>", "For a blocked create: atomically arm a timer (for example 90s, 15m, 2h)", wakeDurationSeconds)
    .option("--id <qitemId>", "Retry identity: reuse for the same create after an unknown outcome; otherwise generated and printed before sending")
    .option("--target-repo <name>", "PL-007: typed repo scope (must match a repo in the source rig's RigSpec.workspace.repos[])")
    .option("--summary <text>", "Short human-readable subject of the row, shown on every surface that lists it (RECENT, the story, the needs-you view). Say what the work is and why it needs this seat. For a human destination, --body-file is the complete decision brief or update; keep technical continuation in the owning agent row and evidence.")
    .option("--human-intent <intent>", "decision (default) or update: a quiet informational delivery, never an approval request. To a person's own conversation (a returnRoute), decision marks a question for the person, which also shows in their Needs you; a result sent there takes none")
    .option("--alert", "For an ask to a person that's urgent: something only they can do, or an approval whose wait costs now. It stands out in Slack (an interrupt with a mention). Without it the ask still posts to Slack for a person on the default Slack subscription (every-ask), and waits on Steering and the TUI for one on urgent-only")
    .option("--human-detail-file <path>", "One explicitly authored supplemental thread reply; keep the complete action/options in --body-file")
    .option("--reply-to <qitemId>", "Post this update into an earlier qitem's Slack thread (requires --human-intent update; posts as a new top-level message instead if that thread can't be used, e.g. it is missing or still has an open human decision; --verify reports why)")
    .option("--human-questions-file <path>", "#193: JSON array of 1-4 questions for a decision, each {id, question, options: [{id, label, recommended?, then?}]} with 2-4 options (then: one line on what happens next if picked); Slack shows them as buttons")
    .option("--evidence-ref <path>", "OPR.0.4.4.19 FR-5: pointer to the durable artifact a human judges (e.g. a PROOF.md path). Required by the daemon when the item is human-routed; optional otherwise.")
    .option("--host <id>", QUEUE_HOST_OPTION_HELP)
    .option("--return-route <route>", "For work a person answers from their own conversation: auto (OpenRig issues this conversation an address and prints it; use it from then on), self (this session's own address, for a session that joined), or an address you were given. The work carries it through handoffs, and a seat's prompt that isn't a choice dialog, and stuck steps, are sent to that address as tasks, ahead of the person's Slack connection, for this work only. Choice prompts and a route on another host keep their usual path; the conversation sees a task on its next turn. For a goal's delegated work, copy that goal's recorded returnRoute with --return-route <address>, even after blocking the goal. Without it, ordinary seats inherit only when all in-progress tasks carry the same usable route; pending/blocked work alone, an unrouted active task or an own-address active route supplies none. Conversation callers keep their existing route behavior. This does not establish that a new task belongs to active work. Naming your own address sends them to you instead. Don't do that to get a result back: ask the receiver to hand it back to you (rig queue handoff <its id> --to <you>)")
    .option("--no-nudge", "Suppress the default destination nudge (cold-queue)")
    .option("--verify", "Boundedly wait after persistence for the existing receipts: the gateway receipt for a person, or the wake result and any claim already present for a seat, plus the gateway receipt when the gateway may also post to that seat (a registered person with a pane; eligible to post, not guaranteed). Never retries the create or the wake, and never claims the message was read")
    .option("--full", "Print the whole response row(s) as today, even when output.compact is on (the receipt's waiting keeps only blocker and nextBackstop)")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `\nFor a reminder that wakes the owner to reassess, use\n  ${QUEUE_BLOCK_REMINDER_COMMAND}`)
    .action(async (opts: {
      source?: string;
      destination: string;
      body?: string;
      bodyFile?: string;
      bodyContext?: string;
      mission?: string;
      slice?: string;
      gate?: string;
      priority: string;
      tier?: string;
      tags?: string;
      expiresAt?: string;
      blockedOn?: string;
      wakeAfter?: number;
      id?: string;
      targetRepo?: string;
      humanIntent?: string;
      alert?: boolean;
      humanDetailFile?: string;
      replyTo?: string;
      humanQuestionsFile?: string;
      summary?: string;
      evidenceRef?: string;
      host?: string;
      returnRoute?: string;
      nudge?: boolean;
      verify?: boolean;
      json?: boolean;
      full?: boolean;
    }) => {
      // OPR.0.4.6.MH3 D-3 (C3): resolve the host qualifier at the CLI edge —
      // the 3-part form never leaves the CLI; the request carries the 2-part
      // destination + the out-of-band hostId envelope (BR-1).
      const hostResolved = resolveQueueHostDestination(opts.destination, opts.host);
      if (!hostResolved.ok) {
        emitHostResolutionError(hostResolved, opts.json ?? false);
        return;
      }
      // Atom 6b: --body-context snapshots a pack ref's whole content as the body
      // (the snapshot rule), resolved against the daemon library inside withClient
      // below. Mutually exclusive with the local --body / --body-file sources.
      if (opts.bodyContext !== undefined && (opts.body !== undefined || opts.bodyFile !== undefined)) {
        console.error("--body-context is mutually exclusive with --body / --body-file (choose one body source).");
        process.exitCode = 1;
        return;
      }
      // OPR.0.3.2.21.FR-4(a) — resolve a LOCAL body BEFORE contacting the daemon
      // so a missing/ambiguous body fails fast and locally.
      let resolvedBody = "";
      if (opts.bodyContext === undefined) {
        try {
          resolvedBody = await resolveQueueBody({ body: opts.body, bodyFile: opts.bodyFile });
        } catch (err) {
          emitBodyResolveError(err as Error & { fact?: string; consequence?: string; action?: string }, opts.json ?? false);
          return;
        }
      }
      // #96: a thread root routes replies to the item that opened it, so only an update
      // (which never takes a reply) may join another item's thread. Fail before the daemon.
      if (opts.replyTo !== undefined && opts.humanIntent !== "update") {
        const message = "reply_to_requires_update: --reply-to is accepted only with --human-intent update; a decision keeps its own thread so its reply stays unambiguous.";
        if (opts.json) console.error(JSON.stringify({ error: "reply_to_requires_update", message }));
        else console.error(message);
        process.exitCode = 1;
        return;
      }
      // #193 — read and parse the questions locally too; the daemon validates their shape.
      let humanQuestions: unknown;
      if (opts.humanQuestionsFile) {
        let text: string;
        try {
          text = await resolveQueueBody({ bodyFile: opts.humanQuestionsFile });
        } catch (err) {
          emitBodyResolveError(err as Error & { fact?: string; consequence?: string; action?: string }, opts.json ?? false);
          return;
        }
        try {
          humanQuestions = JSON.parse(text);
        } catch (err) {
          emitBodyResolveError(Object.assign(new Error(`--human-questions-file ${opts.humanQuestionsFile} is not valid JSON: ${(err as Error).message}`), {
            consequence: "The queue command did not run; the daemon was not contacted.",
            action: "Pass a JSON array of questions, each {id, question, options: [{id, label, recommended?, then?}]}.",
          }), opts.json ?? false);
          return;
        }
      }
      // OPR.0.4.1.18 (FR-7, warn-then-require grace): a summary SHOULD accompany
      // every new qitem (it feeds the Story node + helps humans skim). Warn — to
      // stderr so --json stdout stays clean — but do NOT hard-break existing
      // callers that omit it; hard-require is a future hardening.
      if (!opts.summary) {
        process.stderr.write(
          "warning: rig queue create called without --summary. Pass --summary <text> to set the new qitem's short human-readable summary; without it, the Story node falls back to a bounded body preview. The summary is the row's subject in RECENT, the story and the needs-you view. A good summary is 1-2 plain sentences a human skims — what the work is and why it needs this seat, not the agent-speak --body. Proceeding (pre-18 callers exempt).\n"
        );
      }
      // A managed seat keeps transport-derived identity; an external caller can
      // name the existing claimed:v1 body actor without forging a transport header.
      const managedSource = resolveSenderSession();
      // An OpenRig seat that asks for auto would get an address no conversation reads: the openrig plugin's hooks that read one exit
      // in a seat (claude-hook-bridge.cjs, the same seat test), and nothing wakes a seat there, so the team's questions would wait
      // unseen. The task goes without a route. A person's conversation that names its own issued address isn't a seat.
      const seatName = readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME")?.trim();
      const inSeat = !!readOpenRigEnv("OPENRIG_NODE_ID", "RIGGED_NODE_ID")?.trim()
        || (!!seatName && !/^conversation-[0-9a-f]{12}@kernel(?:@[^@\s]+)?$/.test(seatName));
      if (opts.returnRoute?.trim() === "auto" && inSeat) {
        console.error("--return-route auto wasn't used: this is an OpenRig seat, and an address issued to a seat has no conversation "
          + "reading it, so questions sent there would wait unseen. The task was created without a return route. For a question only "
          + "the person can answer, ask them: rig queue create --destination <their id>@external --human-intent decision (the "
          + "messaging-the-human skill). It shows in their Needs you.");
        opts.returnRoute = undefined;
      }
      // With --return-route auto, a session with no address of its own needs none: OpenRig issues one, and it's this task's source.
      const issuedActor = opts.returnRoute?.trim() === "auto" && managedSource === undefined && opts.source === undefined;
      const source = issuedActor ? undefined : resolveCurrentSession(managedSource ?? opts.source, "source");
      if (!source && !issuedActor) return;
      const deps = getDeps();
      // OPR.0.3.2.21.FR-4(b) — first-class --mission / --slice flags
      // translate to canonical mission:<id> / slice:<id> tags. Composes
      // with --tags (any flag-derived tags prepend; explicit --tags
      // append). De-duplicates so passing both --mission X and
      // --tags mission:X yields one mission:X tag.
      const fromTagsArg = opts.tags ? opts.tags.split(",").map((s) => s.trim()).filter(Boolean) : [];
      const fromFlags: string[] = [];
      if (opts.mission) fromFlags.push(`mission:${opts.mission}`);
      if (opts.slice) fromFlags.push(`slice:${opts.slice}`);
      // OPR.0.4.3.16 — first-class --gate <role> stamps a gate:<role> tag
      // (the queue-gate-predicate the idle-gate watchdog reads). Same
      // formalization + de-dup as --mission/--slice.
      if (opts.gate) fromFlags.push(`gate:${opts.gate}`);
      // Atom 6b snapshot provenance: record WHERE the body came from so the
      // handoff stays auditable even if the pack is edited later.
      if (opts.bodyContext) fromFlags.push(`body-context:${opts.bodyContext}`);
      // With --return-route auto on this host's daemon, the issued address is recorded with this conversation's key, so the
      // openrig plugin's hooks find it in OpenRig's own record and wake the conversation when a task arrives there. No key
      // (not run from Claude Code or Codex), no tag: nothing wakes, and no other conversation reads the address.
      const local = hostResolved.hostId === undefined || hostResolved.hostId === "local";
      const keys = await conversationKeys();
      const key = opts.returnRoute?.trim() === "auto" && local ? (deps.conversationKey ?? keys.conversationKey)() : null;
      const merged = [...withoutConversationKeys([...fromFlags, ...fromTagsArg], keys.CONVERSATION_KEY_TAG_PREFIX), ...(key ? [keys.conversationKeyTag(key)] : [])];
      const seen = new Set<string>();
      const dedupedTags = merged.filter((t) => { if (seen.has(t)) return false; seen.add(t); return true; });
      const tags = dedupedTags.length > 0 ? dedupedTags : undefined;
      await withClient(deps, async (client) => {
        // Atom 6b: resolve --body-context against the library (all-or-nothing —
        // a missing member aborts before the qitem is created). The RESOLVED
        // content is the body (a snapshot); the ref rides as a provenance tag,
        // so a later library edit never rewrites this handoff's history.
        if (opts.bodyContext !== undefined) {
          try {
            resolvedBody = (await resolveContextRef(client, opts.bodyContext)).text;
          } catch (err) {
            console.error((err as Error).message);
            process.exitCode = 1;
            return;
          }
        }
        // Allocate before the write: a timeout/abort cannot tell us whether the
        // daemon committed. The existing primary-key absorb makes a retry with
        // THIS id safe; a negative read is not permission to mint another one.
        // Keep timestamp-based fallback consumers, with 64 random bits so an
        // accidental collision is not mistaken for an intentional retry.
        const qitemId = opts.id ?? `qitem-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${randomBytes(8).toString("hex")}`;
        const show = queueRecoveryCommand(qitemId);
        // #3269: a create for a host that receives by pull is staged on the daemon this command reached, never sent there.
        // This CLI's registry is the hint's only evidence; an unreadable registry keeps the ordinary text.
        const remoteToken = hostResolved.hostId && hostResolved.hostId !== "local" ? hostResolved.hostId : undefined;
        const pullRegistry = remoteToken ? (deps.hostRegistryLoader ?? loadHostRegistry)() : undefined;
        const pullReceiver = remoteToken && pullRegistry?.ok ? resolvePullReceiver(pullRegistry.registry, remoteToken) : null;
        // 0.8.2: a location from the address that no entry in this CLI's registry names (or no registry at all) may be a
        // machine on the network. The daemon this command reached then sent the create there as a request, which it keeps
        // under this id, so it's read there. --host is never sent to the network, and an unreadable registry can't tell: both
        // keep the ordinary text.
        const unlisted = !!remoteToken && !pullReceiver && hostResolved.hostExplicit !== true && (pullRegistry?.ok
          ? !resolveHost(pullRegistry.registry, remoteToken, loadHostBindings().bindings).ok
          : pullRegistry?.missing === true);
        const networkRead = unlisted
          ? `${shellQuote(remoteToken!)} isn't a host in this CLI's registry, so the daemon this command reached may have sent this create to the network as a request, which it keeps under this id: at the same endpoint and OPENRIG_HOME, run ${show}. `
          : "";
        // The daemon this command reached decides by its own registry; this CLI's says only what it would do. Both read paths
        // are named, and a listing longer than one page is followed to its end.
        const reconcile = pullReceiver
          ? `This CLI's host registry says destination host ${shellQuote(remoteToken!)} receives by pull. If the daemon this command reached does too, this create is staged there, not sent: at the same endpoint and OPENRIG_HOME, run rig queue staged --state all --json, and while ${shellQuote(qitemId)} isn't listed and the answer names a nextAfter, run it again with --after <nextAfter>. If that daemon pushes to ${shellQuote(remoteToken!)} instead, replace <destination-daemon-url> with its registered daemon URL and run: ${queueRecoveryCommand(qitemId, "<destination-daemon-url>")}.`
          : remoteToken
          ? `${networkRead}For destination host ${shellQuote(remoteToken)}, replace <destination-daemon-url> with its registered daemon URL and run: ${queueRecoveryCommand(qitemId, "<destination-daemon-url>")}.`
          : `At the same endpoint and OPENRIG_HOME, run: ${show}.`;
        // #3269: a receiving daemon that can't identify this create's sender can't match a retry to it, and delivers each
        // one as its own item.
        const unknownSender = typeof client.senderIdentity === "function" && (await client.senderIdentity().catch(() => ({ originUnknown: false }))).originUnknown;
        const recovery = (mayDeliverAgain = unknownSender) => {
          const retry = mayDeliverAgain
            ? `${checkFirstCreateRetry(qitemId)} Keep the source, destination, body and options unchanged.`
            : `If retrying, repeat the same create with --id ${quoteQueueRecoveryValue(qitemId)} and unchanged source, destination, body and options.`;
          return `${reconcile} ${retry} A missing row does not rule out a pending commit; retrying without this ID creates new work.`;
        };
        // Keep the ID available if the caller interrupts the wait. Save the
        // detailed recovery directions for an outcome that is still unknown.
        console.error(`Queue create request ID: ${qitemId} (not proof of persistence). Check the result before retrying with this ID.`);
        // A blocked create sends no immediate wake: its blocker or timer owns the next one.
        const parkRequested = opts.blockedOn !== undefined || opts.wakeAfter !== undefined;
        const requestNudge = parkRequested ? false : opts.nudge;
        const receipt = writeReceipt(opts.full, {
          verb: "create", nudgeSuppressed: opts.nudge === false, parked: parkRequested, idGiven: opts.id !== undefined, remoteHost: remoteHostOf(hostResolved.hostId),
        });
        const humanDetail = opts.humanDetailFile ? await resolveQueueBody({ bodyFile: opts.humanDetailFile }) : undefined;
        const createRequest: Record<string, unknown> = {
          ...(managedSource === undefined ? { sourceSession: source } : {}),
          qitemId,
          destinationSession: hostResolved.destination,
          body: resolvedBody,
          humanIntent: opts.humanIntent,
          ...(opts.alert ? { humanAlert: true } : {}),
          humanDetail,
          replyTo: opts.replyTo,
          humanQuestions,
          summary: opts.summary,
          evidenceRef: opts.evidenceRef,
          priority: opts.priority,
          tier: opts.tier,
          tags,
          expiresAt: opts.expiresAt,
          blockedOn: opts.blockedOn,
          wakeAfterSeconds: opts.wakeAfter,
          targetRepo: opts.targetRepo,
          nudge: requestNudge,
          ...(opts.returnRoute !== undefined ? { returnRoute: opts.returnRoute } : {}),
          // OPR.0.4.6.MH3 FR-1: the out-of-band host envelope (omitted for
          // plain local writes — the local path stays byte-identical).
          ...(hostResolved.hostId !== undefined ? { hostId: hostResolved.hostId } : {}),
          // 0.8.2: whether the host is --host (the explicit transport selector, which the daemon never refuses or
          // reroutes) or a location taken from the address, said both ways, since a daemon reads a host with no flag as
          // an older CLI's --host; and a destination's @<network id> rides out of band beside hostId (when given).
          ...(hostResolved.hostExplicit !== undefined ? { hostExplicit: hostResolved.hostExplicit } : {}),
          ...(hostResolved.networkId !== undefined ? { networkId: hostResolved.networkId } : {}),
        };
        const res: DaemonResponse<Record<string, unknown>> | Error = await client.post<Record<string, unknown>>("/api/queue/create", createRequest,
          crossHostWriteOptions(hostResolved.hostId)).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
        const sent: SentCreate = { destinationSession: hostResolved.destination, claimedSource: managedSource === undefined ? source : undefined, body: resolvedBody,
          remoteHost: remoteHostOf(hostResolved.hostId), ...readBackFieldsOf(createRequest) };
        const emitScopeAdvisories = (created: Record<string, unknown>) => {
          const advisories = Array.isArray(created?.advisories) ? created.advisories : [];
          for (const value of advisories) {
            if (!value || typeof value !== "object" || Array.isArray(value)) continue;
            const advisory = value as { code?: unknown; message?: unknown };
            if (typeof advisory.message !== "string") continue;
            switch (advisory.code) {
              case "unmatched_destination_seat":
              case "destination_status":
                console.error(`Destination status: ${advisory.message}`);
                break;
              case "destination_reachability":
                console.error(`Reachability: ${advisory.message}`);
                break;
              case "scope_check_skipped":
                console.error(`Note: ${advisory.message}`);
                break;
              case "unresolved_scope":
              case "ambiguous_scope":
              case "empty_scope":
              case "conflicting_scope":
              case "scope_check_unavailable":
              case "return_route_not_carried":
                console.error(`Warning: ${advisory.message}`);
                break;
            }
          }
        };
        const emitRecoveredScopeAdvisory = (recoveredRemote: boolean) => {
          const recoveredTags: string[] = [];
          for (const raw of tags ?? []) {
            if (recoveredTags.length >= 8) break;
            if (!raw.startsWith("mission:") && !raw.startsWith("slice:")) continue;
            const prefix = raw.startsWith("mission:") ? "mission:" : "slice:";
            const body = raw.slice(prefix.length).replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 120);
            const sanitized = body ? `${prefix}${body}` : prefix;
            if (!recoveredTags.includes(sanitized)) recoveredTags.push(sanitized);
          }
          if (recoveredTags.length === 0) return;
          // Only a confirmed different host ID justifies "forwarded";
          // all other recovered outcomes remain neutral.
          if (recoveredRemote) {
            console.error(`Note: queue create scope check skipped for cross-host write (${recoveredTags.join(", ")}); row was forwarded.`);
          } else {
            console.error(`Warning: queue create scope check outcome unavailable after response recovery (${recoveredTags.join(", ")}): original scope check result was lost with the create response; row was created.`);
          }
        };
        // Every create that's answered with a row ends here: its warning, --verify's delivery, and the output.
        const finish = async (created: Record<string, unknown>, status: number, recovered?: "neutral" | "remote") => {
          if (status < 400) {
            if (recovered) emitRecoveredScopeAdvisory(recovered === "remote");
            else emitScopeAdvisories(created);
          }
          const createWarning = created?.createWarning as { code?: unknown; message?: unknown } | undefined;
          if (status < 400 && createWarning?.code === "qitem_body_not_saved" && typeof createWarning.message === "string") {
            console.error(`Warning: ${createWarning.message}`);
          }
          const parkWarning = created?.parkWarning as { message?: unknown } | undefined;
          if (status < 400 && typeof parkWarning?.message === "string") console.error(`Warning: ${parkWarning.message}`);
          // A row read back after a lost reply never confirms a park, and may come from an earlier attempt with this ID.
          const resultReceipt = receipt && recovered ? { ...receipt, recovered: true } : receipt;
          // The address this work's questions come to, and the line to read them by. They print after the receipt
          // (printAfterReceipt), where a tail of the merged output still keeps them.
          const routeLines: string[] = [];
          if (status < 400 && typeof created?.returnRoute === "string") {
            const route = created.returnRoute;
            // A route kept as member@rig@host names a conversation on another host than the work's (a daemon drops its own
            // host id from a route), and the work's host sends prompts only to a route on that same host.
            const windows = process.platform === "win32";
            const atRoute = (command: string) => withLocalEnv("OPENRIG_SESSION_NAME", route, command, process.platform, shellQuote);
            const runAtRoute = (command: string) => atRoute(windows
              ? `${command}; if ($LASTEXITCODE -ne 0) { throw "rig exited with code $LASTEXITCODE" }`
              : command);
            const checkRoute = runAtRoute(`rig queue list --owned --state ${windows ? "'pending,in-progress'" : "pending,in-progress"}`);
            const routeForOtherCommands = windows
              ? ". Use the same PowerShell wrapper for your other queue commands for this work."
              : `. Put OPENRIG_SESSION_NAME=${shellQuote(route)} in front of your other queue commands for this work.`;
            if (route.split("@").length === 3) {
              routeLines.push(`Return route: ${route} is recorded with this work. It names a conversation on another host, and the work's ` +
                `host sends prompts only to a route on its own host: this work's questions and its seats' prompts follow their usual path` +
                (created.returnRouteBasis === "issued-actor"
                  ? (windows ? `. To run queue commands at this address, use this PowerShell wrapper: ${checkRoute}` : routeForOtherCommands)
                  : "."));
            } else if (created.returnRouteBasis === "inherited") {
              routeLines.push(`Return route: ${route}, inherited from work addressed to you. When delegating a goal, copy its recorded route ` +
                `with --return-route <address>, including after blocking it. Questions use that route; ask for results by handoff.`);
            } else {
              // Slice 15: the wording proven in place on real runs: check the address at each wake, first, and start the wait
              // where the app wakes on a background command's end, with the openrig plugin too. #3964 left the wait out where
              // the plugin's hooks run, to spare a second wake for the same task, but in Claude Code the hooks check only for
              // two hours after each turn, so a later task waited for the person. A second wake costs a turn.
              // The wait is rig queue wait, not a loop over pending tasks: a question taken here and then answered
              // somewhere else (the person can answer it in Studio) closes without a pending task, and only a wait that
              // watches the tasks taken here ends on that. Each wait prints the next one, naming those tasks.
              // The wait names this request too: a seat answers a request by closing it, and nothing else wakes the sender then.
              const sentId = typeof created.qitemId === "string" ? created.qitemId : null;
              const wait = runAtRoute(`rig queue wait${sentId ? ` --claimed ${queueCommandWord(sentId)}` : ""}`);
              routeLines.push(`Return route: ${route}. This work's questions and its seats' prompts (not choice dialogs) come there as tasks. ` +
                `At each wake, before anything else, check that address first: ${checkRoute}` +
                (created.returnRouteBasis !== "issued-actor" ? "." : windows ? routeForOtherCommands
                  : `, and put OPENRIG_SESSION_NAME=${shellQuote(route)} in front of your other queue commands for this work.`) +
                ` Where your app wakes you when a background command ends, start this wait in the background now. It ends on any ` +
                `pending task there, so claim each one it brings first (claiming isn't answering). It also ends when someone else ` +
                `closes a task you took or sent, this one included (a seat answers a request by closing it, and the person can answer ` +
                `a question in Studio): read that task with rig queue show <id> --full ` +
                `and tell them what was recorded there and by whom, instead of asking again. After you handle what it brought, start ` +
                `the next wait it printed, at the same address. Keep it with the openrig plugin too (its hooks check only for two ` +
                `hours after each Claude Code turn): ` +
                wait);
              // A conversation nothing wakes between turns: the person hears that limit plainly, once, and no promise of more.
              // Not on a seat's create: the daemon says when the creator isn't the person's conversation (an older one doesn't say).
              if (created.sourceIsConversation !== false) routeLines.push(`If this is the person's conversation, your app doesn't wake you when a background command ends (Codex ` +
                `doesn't) and no openrig plugin is working here, tell them once, now: you can collect the team's questions while you're ` +
                `working in a turn, but nothing wakes this conversation between turns, so a question that comes later waits until they ` +
                `next write. Don't promise delivery in the background.`);
              // Agents reliably load this receipt; the skill's answer route for a question here may not have been read. Only a
              // person's conversation gets the answer's return when it closes a question, and the route alone doesn't say whether
              // this address is one, so the advice names when it applies. PowerShell reads a bare < as an operator, so on Windows
              // both placeholders are quoted.
              const file = "<a file holding their words>";
              const answer = `rig queue update ${windows ? "'<id>'" : "<id>"} --state done --closure-reason no-follow-on --resolution-file ${windows ? `'${file}'` : file}`;
              routeLines.push(`If this address is the person's conversation, record their answer to a question that arrives there by closing it, ` +
                `with the same OPENRIG_SESSION_NAME ${windows ? "in the PowerShell wrapper" : "in front"} ` +
                `(a seat's permission ask there is decided with rig seat decide-permission instead): ` +
                (windows ? runAtRoute(answer) : answer));
            }
          }
          // An ask to a shared channel was accepted; nothing there will answer it (0.7.3).
          const advisories = Array.isArray(created?.advisories) ? created.advisories as Array<{ code?: unknown; message?: unknown }> : [];
          for (const advisory of advisories) {
            if (status < 400 && advisory.code === "shared_channel_correspondence" && typeof advisory.message === "string") console.error(`Warning: ${advisory.message}`);
            // #3269: the item is held under another id than this create's on the receiving daemon, or may duplicate other work;
            // #4345: or may match an item from a host whose id changed (information only), or couldn't be checked against an older
            // row under this host's id.
            if (status < 400 && (advisory.code === "qitem_id_reassigned" || advisory.code === "possible_duplicate" || advisory.code === "possible_match"
              || advisory.code === "push_origin_unchecked")
              && typeof advisory.message === "string") {
              console.error(`Note: ${advisory.message}`);
            }
            // Last, after the route's own lines: a seat that named itself reads whose route this isn't.
            if (status < 400 && advisory.code === "return_route_own_address" && typeof advisory.message === "string") routeLines.push(`Note: ${advisory.message}`);
          }
          // What OpenRig changed in a Codex config, for the person: first among the lines printed after the receipt. In text it
          // leaves the receipt; --json keeps it in the advisories as well.
          const configNotice = status < 400 ? advisories.find(isConfigChangeNotice) : undefined;
          if (configNotice) routeLines.unshift(configNotice.message);
          const shown = configNotice && !opts.json ? receiptWithout(created, [configNotice]) : created;
          // #3269: a host that receives by pull isn't called; the row waits on this host until that host pulls it.
          // A same-id retry after the receiver accepted it returns the stage as accepted: say that, not the wait.
          if (status < 400 && created?.staged === true) {
            if (created.state === "accepted") {
              const local = typeof created.acceptedLocalQitemId === "string" ? created.acceptedLocalQitemId : "a row whose id the sender did not record";
              console.error(`Already accepted: ${String(created.qitemId)} was staged for pull, and ${String(created.receiver)} already accepted it ` +
                `as ${local}. Nothing new was staged.` + (opts.verify ? " --verify can't read delivery on that host from here." : ""));
            } else {
              console.error(`Staged for pull: ${String(created.qitemId)} waits on this host, awaiting ${String(created.receiver)}. It is not delivered ` +
                `until that host runs 'rig queue pull' and accepts it; 'rig queue staged' lists what is waiting.` +
                (opts.verify ? " --verify has no delivery to wait for yet." : ""));
            }
            // No write receipt: a staged answer is not a queue row, and a compact receipt would show it as a row on the receiver.
            await printWriteResult(client, opts.json ?? false, created, status, null);
            return;
          }
          if (opts.verify && status < 400) {
            const createdId = typeof created.qitemId === "string" ? created.qitemId : null;
            const delivery = createdId
              ? await waitForDeliveryOutcome(createReceiptReader(deps, client, hostResolved.hostId, createdId, sent), createdId, deps.deliveryVerify, { destinationSession: hostResolved.destination,
                nudge: requestNudge, parked: parkRequested, existingRow: parkRequested && isAbsorbedParkedRetry(created), recovered: recovered !== undefined,
                ...(recovered !== undefined ? { recoveredRow: created } : {}) })
              : unreadableDeliveryResult(null, hostResolved.destination, {}, "create response did not include a qitem id; delivery cannot be correlated");
            await printWriteResult(client, opts.json ?? false, { ...shown, qitemId: createdId, persisted: true, delivery }, status, resultReceipt);
            await printAfterReceipt(routeLines);
            return;
          }
          await printWriteResult(client, opts.json ?? false, shown, status, resultReceipt);
          await printAfterReceipt(routeLines);
        };
        if (res instanceof Error) {
          // A pre-header disconnect can follow a committed create. Preserve the
          // typed error, but do not let the shared renderer assert nondelivery.
          if (res instanceof DaemonConnectionError) res.writeOutcome = "unknown";
          // No answer in time, a lost connection, or a response lost or unreadable after its headers: the create may have
          // committed, so read it back once by its ID.
          if (res instanceof DaemonConnectionError || res instanceof DaemonResponseError) {
            const late = await readBackCreate(deps, client, hostResolved.hostId, qitemId, sent);
            console.error(late.note);
            if (late.row) {
              await finish(late.row, 200, late.remoteConfirmed ? "remote" : "neutral");
              return;
            }
            // Keep the shared typed error/exit path, including --json, while
            // supplying the identity missing from an unreadable/late response.
            res.message += ` ${recovery(late.mayDeliverAgain)}`;
          }
          throw res;
        }
        printDaemonNotice(res.data);
        // 0.8.2: the daemon sent this create to the network (a location no host here knows, from a seat with an active network
        // binding). No local row is addressed to the destination, so there's nothing to read back, verify or wait on here: the
        // local item (localQitemId) is from the seat to OpenRig, parked on the hub item. The daemon's words say what happened.
        const networkCreate = res.status < 400 ? res.data?.network : undefined;
        if (networkCreate !== null && typeof networkCreate === "object" && !Array.isArray(networkCreate)) {
          const refused = res.data.state === "refused";
          if (opts.json) {
            console.log(JSON.stringify(res.data));
          } else {
            const message = typeof res.data.message === "string" && res.data.message.length > 0 ? res.data.message : JSON.stringify(res.data, null, 2);
            if (refused) console.error(message); else console.log(message);
            // A return route given with it was delivered without: the daemon says so, beside the result.
            if (typeof res.data.returnRouteNotCarried === "string" && res.data.returnRouteNotCarried.length > 0) console.error(`Note: ${res.data.returnRouteNotCarried}`);
            // So is a priority, tier, tags or lineage given with it.
            if (typeof res.data.optionsNotCarried === "string" && res.data.optionsNotCarried.length > 0) console.error(`Note: ${res.data.optionsNotCarried}`);
            // And a possible second delivery: the daemon pushed this id to one of its hosts earlier, and may have delivered it there.
            const advisories = Array.isArray(res.data.advisories) ? res.data.advisories as Array<{ code?: unknown; message?: unknown }> : [];
            for (const advisory of advisories) {
              if (advisory.code === "possible_duplicate" && typeof advisory.message === "string") console.error(`Note: ${advisory.message}`);
            }
          }
          if (opts.verify && !refused) console.error("Note: --verify has no delivery to wait for here: this work went to the network.");
          if (refused) process.exitCode = 1;
          return;
        }
        if (res.status >= 400 && res.data?.outcome === "indeterminate") {
          // Forwarded writes may return a structured unknown outcome rather
          // than throw: read the row back once from the destination before reporting it.
          const late = await readBackCreate(deps, client, hostResolved.hostId, qitemId, sent);
          console.error(late.note);
          if (late.row) {
            await finish(late.row, 200, late.remoteConfirmed ? "remote" : "neutral");
            return;
          }
          // Preserve that failure and expose the same recovery ID.
          printResult(opts.json ?? false, { ...res.data, qitemId, recovery: recovery(late.mayDeliverAgain) }, res.status);
          return;
        }
        const refusal = res.status >= 400 ? provenCreateRefusal(res.status, res.data) : null;
        if (refusal) console.error(`No row was created: ${refusal}`);
        else if (res.status >= 500) console.error(`Queue create outcome is unknown. ${recovery()}`);
        const hint = hostSubstitutionHint(res.status, res.data, opts.destination, opts.host, hostResolved, `, keeping --id ${shellQuote(qitemId)}`);
        if (hint) console.error(hint);
        await finish(res.data, res.status);
      }, hostResolved.hostId !== undefined, hostResolved.hostId);
    });

  cmd
    .command("claim <qitemId>")
    .description("Claim a qitem (pending → in-progress); computes closure_required_at from tier")
    .option("--destination <session>", "(deprecated, ignored) the claimant is derived from the seat env (X-OpenRig-Session); P21 I3 made the claim route derive it from the transport header")
    .option("--full", "Print the whole response row(s) as today, even when output.compact is on (the receipt's waiting keeps only blocker and nextBackstop)")
    .option("--json", "JSON output for agents")
    .action(async (qitemId: string, opts: { destination?: string; json?: boolean; full?: boolean }) => {
      // P21 I3 reconcile: the claimant is DERIVED from the seat env — --destination deprecated + ignored,
      // no body claim. Verify the env (the header source) or the daemon returns 400 actor_required (no seat identity to record; P18 retired the 401 refusal).
      if (!requireSeatSession("destination")) return;
      const deps = getDeps();
      // No --host here (#2678 review): a row is claimed by its destination seat, on the host that holds it.
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>(`/api/queue/${encodeURIComponent(qitemId)}/claim`, {});
        await printQueueItemResult(client, qitemId, opts.json ?? false, res.data, res.status, writeReceipt(opts.full, { verb: "claim" }));
      });
    });

  cmd
    .command("unclaim <qitemId>")
    .description("Release a claimed qitem (in-progress → pending)")
    .option("--destination <session>", "(deprecated, ignored) the releaser is derived from the seat env (X-OpenRig-Session); the unclaim route derives it from the transport header")
    .option("--reason <text>", "Reason for unclaim (default: manual; mutually exclusive with --reason-file)")
    .option("--reason-file <path>", "Read the reason from a file path (use - for stdin; mutually exclusive with --reason)")
    .option("--full", "Print the whole response row(s) as today, even when output.compact is on (the receipt's waiting keeps only blocker and nextBackstop)")
    .option("--json", "JSON output for agents")
    .action(async (qitemId: string, opts: { destination?: string; reason?: string; reasonFile?: string; json?: boolean; full?: boolean }) => {
      // P21 I3 reconcile: the releaser is DERIVED from the seat env — --destination deprecated + ignored,
      // no body claim. Verify the env or the daemon returns 400 actor_required (no seat identity to record; P18 retired the 401 refusal).
      if (!requireSeatSession("destination")) return;
      const reason = await proseInput({ inline: opts.reason, file: opts.reasonFile }, REASON_FLAGS, opts.json);
      if (reason === PROSE_FAILED) return;
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>(`/api/queue/${encodeURIComponent(qitemId)}/unclaim`, {
          reason: reason ?? "manual",
        });
        await printQueueItemResult(client, qitemId, opts.json ?? false, res.data, res.status, writeReceipt(opts.full, { verb: "unclaim" }));
      });
    });

  cmd
    .command("update <qitemId>")
    .description("Append a note and/or mutate qitem state. A note without --state never changes row state. state=done REQUIRES --closure-reason (one of: handed_off_to, denied, canceled, no-follow-on, escalation, superseded). To cancel a row: --state done --closure-reason canceled. To wait for another qitem, use rig queue block <id> --on <child>. Closure ≠ acceptance: handed_off_to records delivery to the next stage; acceptance is the next stage's verdict on its own qitem, not this closure.")
    .option("--actor <session>", "(deprecated, ignored) the actor is derived from the seat env (X-OpenRig-Session); P21 I3 made the update route derive it from the transport header")
    .option("--state <state>", "New state: pending | in-progress | done | blocked | failed | denied | canceled | handed-off")
    .option("--expect-state <state>", "Apply the update only if the row is still in this state (the one you last read), checked in the same transaction as the write; otherwise nothing is written or triggered (no note, event or wake) and the command fails with qitem_state_changed and the current state. An older daemon that doesn't know --expect-state ignores it and applies the update unchecked, so the check holds only against a daemon that has it. A closer that read pending: --expect-state pending --state done --closure-reason no-follow-on. A withdraw by --source <name>@external expects the state it reads just before; this value is used only when that read fails.")
    .option("--reopen", "Explicitly acknowledge a deliberate terminal-to-active repair; requires --state and --note (or --note-file)")
    .option("--closure-reason <reason>", "Required for state=done. --state canceled takes no reason, except 'superseded' (with --closure-target = the successor), which records a supersession, distinct from an abandoned cancel")
    .option("--closure-target <target>", "Required for state=done with handed_off_to or escalation, and for state=canceled with superseded (the successor qitem); state=done with superseded does not require it. blocked_on park records use state=blocked with --blocked-on")
    .option("--closure-required-at <iso>", "Accept a revised closure deadline on an in-progress item; keeps the claim and records the old/new time and accepting actor")
    .option("--resolution <text>", "The outcome, stored on the row and shown by rig queue show. Needs --state done, canceled, denied, failed or handed-off, and non-blank text. Stored when the update closes an open row, after anything the row already has (a fallback line, an earlier outcome); a row that is already closed keeps what it has")
    .option("--resolution-file <path>", "Read the outcome from a file path (use - for stdin; mutually exclusive with --resolution), with the same rules as --resolution. The file's text is never parsed by a shell, so an answer can hold quotes, backticks or $( )")
    .option("--blocked-on <blocker>", "For state=blocked: the blocker — a qitem id (must exist and be live), a human seat (FR-6 park; requires summary + evidence_ref), or a typed non-qitem gate 'fold:<what>' / 'auth:<what>' / 'external:<what>'. 'host:<host>/<qitem-id>' waits on a live item another registered host keeps: this daemon checks it on its stuck-sweep tick and returns the row to pending when it closes, or moves the wait to its successor when it was handed off (--host still names where the row is). To wait on a person, ask them with a row to their registered address (rig gateway human list) and block on that row, which their answer resolves; an unregistered human seat such as human@host asks no one and doesn't close by itself")
    .option("--wake-watchdog <jobId>", "For state=blocked: attach an existing live watchdog id targeting the row owner")
    .option("--wake-after <duration>", "For state=blocked: atomically arm a timer (for example 90s, 15m, 2h)", wakeDurationSeconds)
    .option("--summary <text>", "Summary persisted onto the item, with or without a state change (a blank one isn't stored)")
    .option("--evidence-ref <path>", "Pointer to the durable artifact, persisted onto the item with a state change (a park, a done close; a blank one isn't stored). For a code result, a JSON file of kind openrig.code-result/v1 (repo, base and revision as full commit ids, paths) lets a reader diff it exactly")
    .option("--note <text>", "Transition note for the audit log (mutually exclusive with --note-file)")
    .option("--note-file <path>", "Read the transition note for the audit log from a file path (use - for stdin; mutually exclusive with --note)")
    .addHelpText("after", `
After reading an existing remote successor, record its exact closure target, including the host:
  rig queue update <source-id> --note "custody-verified: receiver@team@remote-host. Registered-host read confirmed the successor"
The note can accompany the closing update or be appended later; a separate note is not required.
A trailing period, comma, semicolon, colon or closing parenthesis is accepted; a longer or different target is not.
For a new cross-host transfer, prefer rig queue handoff --host <registered-host>.
`)
    .option("--source <name@external>", "Outside a managed seat: the external routine that appends the --note / --note-file, or withdraws a row (--state done --closure-reason canceled; a closed row is left as it is), recorded as an external actor (claimed:v1), never a seat; on this host's daemon (a --host that resolves to another host is refused). A managed seat stays the actor. Like any note, it resets the item's stall and notification timing (and its recovery and operator episodes) and advances a claimed item's last activity, but never resets how long an unclaimed item has waited")
    .option("--host <id>", QUEUE_HOST_ROW_OPTION_HELP)
    .option("--full", "Print the whole response row(s) as today, even when output.compact is on (the receipt's waiting keeps only blocker and nextBackstop)")
    .option("--json", "JSON output for agents")
    .action(async (qitemId: string, opts: {
      actor?: string;
      source?: string;
      state?: string;
      expectState?: string;
      reopen?: boolean;
      closureReason?: string;
      closureTarget?: string;
      closureRequiredAt?: string;
      resolution?: string;
      resolutionFile?: string;
      blockedOn?: string;
      wakeWatchdog?: string;
      wakeAfter?: number;
      summary?: string;
      evidenceRef?: string;
      note?: string;
      noteFile?: string;
      host?: string;
      json?: boolean;
      full?: boolean;
    }) => {
      if (opts.noteFile === "-" && opts.resolutionFile === "-") {
        emitBodyResolveError(Object.assign(new Error("The note and the resolution both read stdin."), {
          fact: "Both --note-file and --resolution-file read stdin (-), and stdin can be read only once.",
          consequence: QUEUE_NOT_RUN,
          action: "Read the note or the resolution from a file path instead of stdin.",
        }), opts.json ?? false);
        return;
      }
      // The outcome as given: inline, or from its file or stdin, byte for byte (a shell never reads the file form).
      const resolution = await proseInput({ inline: opts.resolution, file: opts.resolutionFile }, RESOLUTION_FLAGS, opts.json);
      if (resolution === PROSE_FAILED) return;
      // The resolution is checked here, before anything is sent: it names the outcome of a close, so it
      // needs a closing --state and some text. The daemon ignores it anywhere else.
      if (resolution !== undefined) {
        const flag = opts.resolutionFile !== undefined ? "--resolution-file" : "--resolution";
        const problem = opts.state === undefined || !CLOSING_STATES.includes(opts.state)
          ? { code: "resolution_needs_closing_state", message: `${flag} records the outcome of a close, so it needs --state ${CLOSING_STATES_PHRASE}${opts.state === undefined ? "" : ` (got '${opts.state}')`}. Nothing was sent.` }
          : resolution.trim().length === 0
            ? { code: "resolution_needs_text", message: `${flag} needs text; it is blank. Nothing was sent.` }
            : null;
        if (problem) {
          if (opts.json) console.error(JSON.stringify({ error: problem.code, message: problem.message }));
          else console.error(problem.message);
          process.exitCode = 1;
          return;
        }
      }
      let resolvedNote: string | undefined;
      try {
        resolvedNote = await resolveQueueNote({ note: opts.note, noteFile: opts.noteFile });
      } catch (err) {
        emitBodyResolveError(err as Error & { fact?: string; consequence?: string; action?: string }, opts.json ?? false);
        return;
      }
      // P21 I3 reconcile: the actor is DERIVED from the seat env (X-OpenRig-Session, stamped by
      // DaemonClient) — --actor is deprecated + ignored, no body actorSession. Verify the env (the
      // header source) or the daemon returns 400 actor_required (no seat identity to record; P18 retired the 401 refusal). Matches `resolve`.
      // #2866: outside a seat, --source <name>@external names the routine appending a note (the declared body actor).
      const actor = resolveUpdateActor(opts.source, opts);
      if (!actor) return;
      const deps = getDeps();
      await withClient(deps, async (local) => {
        const target = await queueHostTarget(deps, local, opts.host, true);
        if ("error" in target) return emitHostResolutionError(target, opts.json ?? false);
        if (actor.actorSession !== undefined && target.remote) {
          // #2866: the other host would record the routine bare, indistinguishable from a routine of its own (a
          // forwarded create stamps the origin; this path doesn't). A --host that resolves locally is fine.
          console.error(`--source with --host ${target.remote} is not supported: that host would record ${actor.actorSession} ` +
            "without the host it ran on. Run the routine on the host that holds the row. Nothing was sent.");
          process.exitCode = 1;
          return;
        }
        // A withdraw never relabels a row that's already closed (the person may have answered it first): it writes nothing
        // there and says how it closed. It goes with the state it read, so a close that lands meanwhile is refused by the
        // daemon's own check. A row that can't be read here is sent as asked, and the daemon decides, as for any update.
        let withdrawFrom: string | undefined;
        if (actor.withdraw) {
          const row = await local.get<{ state?: string; closureReason?: string | null }>(`/api/queue/${encodeURIComponent(qitemId)}`).catch(() => null);
          const read = row?.status === 200 ? row.data : undefined;
          if (typeof read?.state === "string" && CLOSING_STATES.includes(read.state)) {
            console.error(`${qitemId} is already closed (${read.state}${read.closureReason ? `, ${read.closureReason}` : ""}): nothing to withdraw. Nothing was sent.`);
            process.exitCode = 1;
            return;
          }
          // The state it read is the expectation; a caller's --expect-state stands in only when that read failed.
          if (typeof read?.state === "string") withdrawFrom = read.state;
        }
        const { withdraw: _withdraw, ...actorBody } = actor;
        const requested = {
          state: opts.state,
          ...(withdrawFrom !== undefined ? { expectState: withdrawFrom } : opts.expectState !== undefined ? { expectState: opts.expectState } : {}),
          reopen: opts.reopen,
          closureReason: opts.closureReason,
          closureTarget: opts.closureTarget,
          ...(opts.closureRequiredAt !== undefined ? { closureRequiredAt: opts.closureRequiredAt } : {}),
          resolution,
          blockedOn: opts.blockedOn,
          wakeWatchdogId: opts.wakeWatchdog,
          wakeAfterSeconds: opts.wakeAfter,
          summary: opts.summary,
          evidenceRef: opts.evidenceRef,
          transitionNote: resolvedNote,
          ...actorBody,
        };
        let transitionFloor: number | undefined;
        let floorUnknown: string | undefined;
        if (typeof requested.transitionNote === "string" && requested.transitionNote.trim().length > 0) {
          // The cursor proves the note is new afterwards. Without it the write still goes; the receipt says what's unproven.
          const cursor = await readQueueTransitionCursor(target.client, qitemId, target.options, senderQuery(target));
          if (cursor.ok) transitionFloor = cursor.latestTransitionId;
          else floorUnknown = cursor.detail;
        }
        const res = await target.client.post<unknown>(`/api/queue/${encodeURIComponent(qitemId)}/update${senderQuery(target)}`, requested, target.options);
        if (res.status < 400) {
          // #3269: this sender's item can be under another id on that host; the write answers with the row it reached.
          const writtenId = writtenQitemId(target, res.data, qitemId);
          emitByIdWriteNotes(res.data);
          // The write's own advisories (a park with no wake) come only with its response, and the daemon has already taken
          // what it reports on a Codex config. Read them before the read-back, so a read-back that fails still prints them.
          const advisories = (res.data as { advisories?: unknown } | null)?.advisories;
          // The plugin offer's cue prints on stderr after the receipt (printAfterReceipt), where a filter on the receipt's stdout
          // and a tail of the merged output both keep it. Only --json keeps it in the receipt's advisories as well.
          const cue = Array.isArray(advisories) ? advisories.find(isPluginOfferCue) : undefined;
          // What OpenRig changed in a Codex config prints the same way, ahead of the cue.
          const configNotice = Array.isArray(advisories) ? advisories.find(isConfigChangeNotice) : undefined;
          const after = [configNotice, cue].filter((advisory): advisory is { code: string; message: string } => advisory !== undefined);
          const actors = await updateActors(target.client, requested.actorSession);
          const verified = await readBackQueueUpdate(target.client, writtenId, requested, target.options, transitionFloor, floorUnknown, actors, senderQuery(target));
          if (!verified.ok) {
            // The update is unverified (exit 1), but the notices are this write's and nothing will repeat them.
            emitQueueUpdateReadBackFailure(writtenId, verified.detail, opts.json ?? false, verified.noteUnproven);
            await printAfterReceipt(after.map((advisory) => advisory.message));
            return;
          }
          // The canonical row's fields win. A --host note's advice names commands for that host's daemon; the writer runs
          // them here, so they carry --host, naming the registry entry, which send --host and create --host resolve as this
          // update did (a learned self-id routes queue verbs only; send reads the registry alone).
          const kept = after.length > 0 && !opts.json ? (advisories as unknown[]).filter((advisory) => !after.includes(advisory as never)) : advisories;
          const sentAs = writtenId !== qitemId ? { senderQitemId: qitemId } : {};
          // Whether a park on another host's item has a timed backstop comes with the write only; the stored row doesn't say.
          const armed = (res.data as { backstopArmed?: unknown } | null)?.backstopArmed;
          const hostRow = { ...withHostTransitionsCommand(verified.row, writtenId, target), ...(typeof armed === "boolean" ? { backstopArmed: armed } : {}) };
          const row = Array.isArray(kept) ? noteAdvisoriesForHost({ ...hostRow, ...sentAs, advisories: kept }, target.entry ?? target.remote) : { ...hostRow, ...sentAs };
          await printQueueItemResult(target.client, writtenId, opts.json ?? false, row, res.status, writeReceipt(opts.full, { verb: "update" }), target.remote);
          await printAfterReceipt(after.map((advisory) => advisory.message));
          return;
        }
        await printQueueItemResult(target.client, qitemId, opts.json ?? false, res.data, res.status, writeReceipt(opts.full, { verb: "update" }), target.remote);
      }, remoteHostOf(opts.host) !== undefined, remoteHostOf(opts.host));
    });

  cmd
    .command("relay-answer <qitemId>")
    .description("Record a person's verbatim answer given elsewhere, on an ask addressed to that person, and return it when the ask is fully answered (an ordinary question addressed to the person's own conversation is closed there with rig queue update --resolution instead; a seat's permission ask there is decided with rig seat decide-permission)")
    .requiredOption("--attributed-to <person>", "The person who actually answered (a human seat or @external address), e.g. reader@external")
    .requiredOption("--channel <channel>", "Where the person gave the answer")
    .option("--text <text>", "The person's verbatim words (this or --text-file is required)")
    .option("--text-file <path>", "Read the person's verbatim words from a file path (use - for stdin; mutually exclusive with --text)")
    .option("--question-id <id>", "Exact question ID (required for a structured ask)")
    .option("--option-id <id>", "Exact option ID, when they chose an option")
    .option("--answered-at <iso>", "When the person answered, only if known")
    .option("--json", "JSON output for agents")
    .action(async (qitemId: string, opts: { attributedTo: string; channel: string; text?: string; textFile?: string; questionId?: string; optionId?: string; answeredAt?: string; json?: boolean }) => {
      if (!requireSeatSession("actor", true)) return;
      const text = await proseInput({ inline: opts.text, file: opts.textFile }, TEXT_FLAGS, opts.json);
      if (text === PROSE_FAILED) return;
      if (text === undefined) {
        emitBodyResolveError(Object.assign(new Error("--text or --text-file is required."), {
          fact: "Neither --text nor --text-file was passed, so there are no words to record.", consequence: QUEUE_NOT_RUN,
          action: "Pass the person's words with --text <text> or --text-file <path|->." }), opts.json ?? false);
        return;
      }
      const json = opts.json;
      const submission = { attributedTo: opts.attributedTo, channel: opts.channel, text, questionId: opts.questionId, optionId: opts.optionId, answeredAt: opts.answeredAt };
      await withClient(getDeps(), async (client) => {
        const res = await client.post<{ replyQitemId: string | null; unanswered: string[] }>(`/api/queue/${encodeURIComponent(qitemId)}/relayed-answer`, submission);
        if (res.status >= 400 || !res.data) return printQueueItemResult(client, qitemId, json ?? false, res.data, res.status);
        if (json) console.log(JSON.stringify(res.data));
        else if (res.data.replyQitemId) console.log(`RELAYED answer returned as ${res.data.replyQitemId}`);
        else console.log(`RELAYED answer recorded; still open: ${res.data.unanswered.join(", ")}`);
      });
    });

  cmd
    .command("tag <qitemId>")
    .description("Add tags to a qitem in any state, and correct where it's filed, changing nothing else: its other tags stay, a tag it already has adds nothing, and a closed row stays closed. --remove takes away a project:, mission: or slice: tag in the same write as --add (no other tag can be removed), so a misfiled row moves on that same row. If a tag you remove is already gone, its filing changed since you read it: nothing is written, and you're told its tags now. A correction (with --remove) that also passes --expect-filing (the filingTransitionId from your read) is refused the same way after any filing change since that read, one back to the same tags included; an addition alone isn't checked. The change is recorded on the row's history with who made it.")
    .option("--add <tag>", "A tag to add, exact and case-sensitive; repeat for several (commas are literal)", (value: string, previous: string[] = []) => [...previous, value], [] as string[])
    .option("--remove <tag>", "A project:, mission: or slice: tag to take away in the same write; repeat for several", (value: string, previous: string[] = []) => [...previous, value], [] as string[])
    .option("--expect-filing <id>", "With --remove: the filingTransitionId from the rig queue show you decided on (none for a row with no correction yet). Then any change to the row's filing since that read, even one back to the same tags, means nothing is written; without it, only a removed tag that's already gone is caught. An addition alone isn't checked")
    .option("--json", "JSON output for agents")
    .action(async (qitemId: string, opts: { add: string[]; remove: string[]; expectFiling?: string; json?: boolean }) => {
      // The actor is the seat itself (X-OpenRig-Session, stamped by DaemonClient), as for update.
      if (!requireSeatSession("actor")) return;
      if (opts.add.length + opts.remove.length === 0) {
        console.error("Give --add <tag>, --remove <tag>, or both.");
        process.exitCode = 1;
        return;
      }
      const expectFiling = opts.expectFiling === undefined ? undefined : opts.expectFiling === "none" ? null
        : /^[1-9]\d*$/.test(opts.expectFiling) && Number.isSafeInteger(Number(opts.expectFiling)) ? Number(opts.expectFiling) : NaN;
      if (Number.isNaN(expectFiling)) {
        console.error("--expect-filing takes the filingTransitionId you read (a positive whole number), or none.");
        process.exitCode = 1;
        return;
      }
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<{ added?: unknown; removed?: unknown; changed?: unknown }>(`/api/queue/${encodeURIComponent(qitemId)}/tags`,
          { add: opts.add, ...(opts.remove.length ? { remove: opts.remove } : {}), ...(expectFiling !== undefined ? { expectFilingTransitionId: expectFiling } : {}) });
        const added = res.status < 400 && Array.isArray(res.data?.added) ? res.data.added as string[] : undefined;
        if (!added) return printQueueItemResult(client, qitemId, opts.json ?? false, res.data, res.status);
        // A daemon from before --remove adds the tags and answers without `removed`: the removal didn't happen, so say so, never "Changed".
        if (opts.remove.length && !Array.isArray(res.data?.removed)) {
          const notRemoved = `Not removed from ${qitemId}: ${[...new Set(opts.remove)].join(", ")}. This daemon doesn't take --remove (it's older than this CLI), so nothing was removed.`;
          if (opts.json) console.log(JSON.stringify(res.data));
          else console.log(added.length > 0 ? `Added to ${qitemId}: ${added.join(", ")}` : `Nothing added: ${qitemId} already has ${[...new Set(opts.add)].join(", ")}`);
          console.error(notRemoved);
          process.exitCode = 1;
          return;
        }
        if (opts.json) { console.log(JSON.stringify(res.data)); return; }
        if (opts.remove.length) {
          const removed = Array.isArray(res.data?.removed) ? res.data.removed as string[] : [];
          console.log(res.data?.changed === false
            ? `Already so: ${qitemId} has ${opts.add.length ? [...new Set(opts.add)].join(", ") : "none of the removed tags"}${opts.add.length ? ` and none of ${[...new Set(opts.remove)].join(", ")}` : ""}`
            : `Changed ${qitemId}: removed ${removed.join(", ") || "nothing"}; added ${added.join(", ") || "nothing"}`);
          return;
        }
        console.log(added.length > 0
          ? `Added to ${qitemId}: ${added.join(", ")}`
          : `Nothing added: ${qitemId} already has ${[...new Set(opts.add)].join(", ")}`);
      });
    });

  // #1933 follow-up (OPR.0.7.29.1): clear a held row's own park timer while it stays held. The CLI reads the row first
  // and sends that read as the clear's expectations, so a re-park or a change of blocker or owner in between writes
  // nothing. The actor is the seat itself (X-OpenRig-Session), as for tag and update.
  cmd
    .command("clear-timer <qitemId>")
    .description("Clear a HELD qitem's own park timer (the one --wake-after made) while it stays held: its owner, blocker, continuation and history stay, nothing is resumed or sent, and a hold on external:<event> then waits on that event alone. A timer only this qitem uses is stopped; one another qitem is attached to (--wake-watchdog) keeps running for that qitem. Other watchdogs are untouched, and a wake already sent isn't recalled.")
    .option("--json", "JSON output for agents")
    .action(async (qitemId: string, opts: { json?: boolean }) => {
      if (!requireSeatSession("actor")) return;
      await withClient(getDeps(), async (client) => {
        const read = await client.get<{ blockedOn?: string | null; destinationSession?: string; parkWake?: { ref?: string; armedTransitionId?: number } | null }>(
          `/api/queue/${encodeURIComponent(qitemId)}`);
        if (read.status >= 400 || !read.data) return printQueueItemResult(client, qitemId, opts.json ?? false, read.data, read.status);
        const row = read.data;
        const expectations = {
          // A daemon without this change has no parkWake field; then only the blocker and owner are expected.
          ...("parkWake" in row ? { expectWakeRef: row.parkWake?.ref ?? null } : {}),
          ...(row.parkWake?.armedTransitionId !== undefined ? { expectArmTransitionId: row.parkWake.armedTransitionId } : {}),
          ...(typeof row.blockedOn === "string" ? { expectBlockedOn: row.blockedOn } : {}),
          ...(typeof row.destinationSession === "string" ? { expectDestination: row.destinationSession } : {}),
        };
        const res = await client.post<{ cleared?: boolean; reason?: string; jobEffect?: string; wake?: { kind?: string; ref?: string } | null;
          item?: { blockedOn?: string | null } }>(`/api/queue/${encodeURIComponent(qitemId)}/clear-timer`, expectations);
        if (res.status >= 400) {
          return printQueueItemResult(client, qitemId, opts.json ?? false, res.data, res.status);
        }
        if (!res.data || typeof res.data.cleared !== "boolean") {
          console.error(`The clear-timer response for ${qitemId} has no boolean cleared field; the result is unknown.`);
          process.exitCode = 1;
          return;
        }
        if (opts.json) { console.log(JSON.stringify(res.data)); return; }
        const held = res.data.item?.blockedOn ?? row.blockedOn ?? "its blocker";
        if (res.data.cleared) {
          const effect = res.data.jobEffect === "stopped" ? "the timer is stopped"
            : res.data.jobEffect === "detached" ? "the timer keeps running for the other qitems attached to it"
            : "the timer had already ended";
          console.log(`Cleared ${qitemId}'s park timer ${res.data.wake?.ref}: ${effect}. It stays held on ${held}; nothing was resumed or sent.`);
        } else if (res.data.reason === "already_cleared") {
          console.log(`Nothing to clear: ${qitemId}'s park timer was already cleared. It stays held on ${held}.`);
        } else if (res.data.reason === "not_generated_timer") {
          console.log(`Nothing to clear: ${qitemId} waits on ${res.data.wake?.kind} ${res.data.wake?.ref}, not a park timer of its own; it's left as it is.`);
        } else {
          console.log(`Nothing to clear: ${qitemId} has no park timer. It stays held on ${held}.`);
        }
      });
    });

  // OPR.0.4.4.19 FR-6 — the first-class park affordance (C5 leg 1). One verb,
  // both blocker kinds: --on takes a qitem id (today's shipped blocked-on
  // usage, nothing new required) or a human-seat session (the leg-1 park —
  // summary + evidence_ref enforced by the daemon validator). A THIN client
  // of the same update write path — enforcement lives in the daemon domain
  // layer, never verb-only. The park is NON-TERMINAL: the owner keeps the
  // potato and no closure_reason is involved.
  cmd
    .command("block <qitemId>")
    .description("Park a qitem as HELD with a continuation and wake. Requires --on <blocker>. Choose --wake-watchdog, --wake-after, or a live blocker qitem for the wake.")
    .requiredOption("--on <blocker>", "The blocker: a live blocker qitem, typed gate, or human-seat session; host:<host>/<qitem-id> names a live item on another registered host (--host names where the row is, not the blocker). To wait on a person, block on a row you sent to their registered address (rig gateway human list), which their answer resolves; an unregistered human seat such as human@host asks no one")
    .option("--actor <session>", "(deprecated, ignored) the actor is derived from the seat env (X-OpenRig-Session); the park writes via the same P21 I3 header-deriving update route")
    .option("--summary <text>", "Plain-language summary of the decision owed (required for human-seat parks unless already on the item)")
    .option("--evidence-ref <path>", "Durable artifact the human judges (required for human-seat parks unless already on the item)")
    .option("--note <text>", "Transition note for the audit log (mutually exclusive with --note-file)")
    .option("--note-file <path>", NOTE_FILE_HELP)
    .option("--continuation <text>", "What resumes. Workspace deferred/not-imminent work belongs in a mission/slice")
    .option("--wake-watchdog <jobId>", "Attach an existing live watchdog id targeting the parked owner")
    .option("--wake-after <duration>", "Atomically arm a timer with the park (for example 90s, 15m, 2h)", wakeDurationSeconds)
    .option("--host <id>", QUEUE_HOST_ROW_OPTION_HELP)
    .option("--full", "Print the whole response row(s) as today, even when output.compact is on (the receipt's waiting keeps only blocker and nextBackstop)")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
--on <blocker> is always required; a wake option does not replace it.
Every deliberate HELD row should name its continuation and one live wake:
  --wake-watchdog <jobId>  attach a live watchdog id
  --wake-after <duration>  arm a timer atomically with the park

A live blocker qitem supplied with --on also wakes the row when resolved.
--on host:<host>/<qitem-id> waits on an item another registered host keeps:
this daemon checks that host on its stuck-sweep tick and wakes the row when
the item closes. When the item is handed off, the wait follows it to its
successor. Add --wake-after as a backstop in case that host can't be reached;
rig queue resolve <qitemId> --decision "..." ends the wait by hand.

--on external:<name> with no wake is an event-only hold: it stays visible, no
reminder fires, and rig queue resolve <qitemId> --decision "..." ends it.

HELD is only for a row that must stay on the queue while waiting. Work with a
workspace home that is deferred/not-imminent belongs in its mission/slice.`)
    .action(async (qitemId: string, opts: {
      noteFile?: string;
      on: string;
      actor?: string;
      summary?: string;
      evidenceRef?: string;
      note?: string;
      continuation?: string;
      wakeWatchdog?: string;
      wakeAfter?: number;
      host?: string;
      json?: boolean;
      full?: boolean;
    }) => {
      // P21 I3 reconcile: actor DERIVED from the seat env (X-OpenRig-Session) — --actor deprecated +
      // ignored, no body actorSession. Verify the env, else the daemon returns 400 actor_required (no seat identity to record). Matches `resolve`.
      if (!requireSeatSession("actor")) return;
      const note = await proseInput({ inline: opts.note, file: opts.noteFile }, NOTE_FLAGS, opts.json);
      if (note === PROSE_FAILED) return;
      const deps = getDeps();
      await withClient(deps, async (local) => {
        const target = await queueHostTarget(deps, local, opts.host, true);
        if ("error" in target) return emitHostResolutionError(target, opts.json ?? false);
        // Wake/refocus readers require the continuation prefix at the start of the park note.
        const transitionNote = opts.continuation?.trim()
          ? [`continuation: ${opts.continuation}`, note].filter(Boolean).join("\n\n")
          : (note ?? `parked on ${opts.on}`);
        const res = await target.client.post<unknown>(`/api/queue/${encodeURIComponent(qitemId)}/update${senderQuery(target)}`, {
          state: "blocked",
          blockedOn: opts.on,
          summary: opts.summary,
          evidenceRef: opts.evidenceRef,
          wakeWatchdogId: opts.wakeWatchdog,
          wakeAfterSeconds: opts.wakeAfter,
          transitionNote,
        }, target.options);
        let writtenId = qitemId;
        if (res.status < 400) {
          writtenId = writtenQitemId(target, res.data, qitemId);
          // #3269: an answer naming another row, not shown to be this sender's item there, doesn't confirm this block.
          const answered = (res.data as { qitemId?: unknown } | null)?.qitemId;
          if (typeof answered === "string" && answered !== writtenId) {
            emitQueueUpdateReadBackFailure(qitemId, `the answer names row ${answered}, not ${qitemId}, and doesn't show that it is this sender's item`, opts.json ?? false);
            return;
          }
          emitByIdWriteNotes(res.data);
        }
        await printQueueItemResult(target.client, writtenId, opts.json ?? false, res.data, res.status, writeReceipt(opts.full, { verb: "block" }), target.remote);
      }, remoteHostOf(opts.host) !== undefined, remoteHostOf(opts.host));
    });

  // OPR.0.4.4.19 FR-7 — the resolve verb's CLI wrapper: a THIN client of the
  // ONE write path (POST /api/mission-control/action, verb=resolve). Exists
  // so proof walks and the relay session are scriptable before the Packet-2
  // surface ships; the founder's path is the surface/feed card invoking the
  // same endpoint. Resolution returns to the PARKED OWNER (blocked →
  // in-progress on the SAME item) — never a closure, never a new owner.
  cmd
    .command("resolve <qitemId>")
    .description("Resolve a qitem blocked on a human seat or a typed gate (external:, fold:, auth:, or host:<host>/<qitem-id>, an item on another host): records the decision or satisfaction evidence durably, unparks blocked -> in-progress, and nudges the owner. Non-closure; a wait on a qitem of this daemon is not resolved by this command.")
    .requiredOption("--decision <text>", "The human decision or typed-gate satisfaction evidence (non-empty; lands in transition_note + the audit row)")
    .option("--actor <session>", "(deprecated, ignored) resolver is derived from the seat env (X-OpenRig-Session)")
    .option("--bearer <token>", "Operator bearer token for the mission-control write gate (or set OPENRIG_AUTH_BEARER_TOKEN; loopback daemons without a configured bearer need none)")
    .option("--no-notify", "Skip the best-effort owner nudge (the unpark still commits)")
    .option("--json", "JSON output for agents")
    .action(async (qitemId: string, opts: {
      decision: string;
      actor?: string;
      bearer?: string;
      notify?: boolean;
      json?: boolean;
    }) => {
      // P21: the resolver is DERIVED from the seat env (X-OpenRig-Session, stamped by DaemonClient) —
      // --actor is deprecated + ignored. The pre-check verifies the env (the header source); else the
      // daemon returns 400 actor_required (no seat identity to record; P18 retired the 401 refusal).
      if (!requireSeatSession("actor", true)) return;
      const deps = getDeps();
      const bearer = opts.bearer ?? process.env.OPENRIG_AUTH_BEARER_TOKEN;
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>(
          "/api/mission-control/action",
          {
            verb: "resolve",
            qitemId,
            // P21: no body actorSession — the daemon derives the resolver from the transport header.
            decision: opts.decision,
            notify: opts.notify,
          },
          bearer ? { headers: { Authorization: `Bearer ${bearer}` } } : undefined,
        );
        await printQueueItemResult(client, qitemId, opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("handoff <qitemId>")
    .description("Transactional handoff: closes source as handed-off + creates new qitem owned by --to")
    .option("--from <session>", "(deprecated, ignored) the handing-off seat is derived from the seat env (X-OpenRig-Session); P21 I3 made the handoff route derive it from the transport header")
    .requiredOption("--to <session>", "The seat receiving the new qitem: pod-seat@rig on this machine, or pod-seat@rig@location on another registered machine. A handoff doesn't cross the network: create work there with rig queue create --destination")
    .option("--body <text>", "New qitem body inline (use - to read from stdin; mutually exclusive with --body-file). Omit both to keep the source body.")
    .option("--body-file <path>", "Read the new qitem body from a file path (use - for stdin; mutually exclusive with --body). Kills the backtick-shell-corruption class.")
    .option("--note <text>", "Transition note (mutually exclusive with --note-file)")
    .option("--note-file <path>", NOTE_FILE_HELP)
    .option("--priority <priority>", "Override priority for the new qitem: routine | urgent | critical", queuePriorityArg)
    .option("--tier <tier>", "Override tier for the new qitem")
    .option("--tags <tags>", "Comma-separated tags for the new qitem. Replaces the source row's other tags; its project:, mission: and slice: tags stay unless these name a level, which replaces that level and the ones under it (a row in two missions keeps both and adds a named mission; a named project replaces both)")
    .option("--gate <role>", "OPR.0.4.3.16: mark the new qitem as gate work; translated to a gate:<role> tag (e.g. guard | spec-review). The idle-gate watchdog reads this predicate. Composes with --tags.")
    .option("--target-repo <name>", "PL-007: typed repo scope for the new qitem")
    .option("--summary <text>", "OPR.0.4.1.18: short human-readable 1-2 sentence subject of the new qitem — what it is and why this seat — shown on every surface that lists it (RECENT, the story, the needs-you view); --body stays source of truth. Not inherited from the source row. Warned-if-missing.")
    .option("--evidence-ref <path>", "OPR.0.4.4.19 FR-5: durable-artifact pointer for the new qitem. Required by the daemon when the new qitem is human-routed; optional otherwise.")
    .option("--alert", "For a handoff to a person that's urgent: something only they can do, or an approval whose wait costs now. It stands out in Slack (an interrupt with a mention). Without it the item still posts to Slack for a person on the default Slack subscription (every-ask), and waits on Steering and the TUI for one on urgent-only")
    .option("--host <id>", QUEUE_HOST_OPTION_HELP)
    .option("--no-nudge", "Suppress the default nudge to the new destination")
    .option("--full", "Print the whole response row(s) as today, even when output.compact is on (the receipt's waiting keeps only blocker and nextBackstop)")
    .option("--json", "JSON output for agents")
    .action(async (qitemId: string, opts: {
      noteFile?: string;
      from?: string;
      to: string;
      body?: string;
      bodyFile?: string;
      note?: string;
      priority?: string;
      tier?: string;
      tags?: string;
      gate?: string;
      targetRepo?: string;
      summary?: string;
      evidenceRef?: string;
      alert?: boolean;
      host?: string;
      nudge?: boolean;
      json?: boolean;
      full?: boolean;
    }) => {
      // P21 I3 reconcile: the handing-off seat is DERIVED from the seat env (X-OpenRig-Session) —
      // --from deprecated + ignored, no body fromSession. Verify the env or the daemon returns 400 actor_required (no seat identity to record; P18 retired the 401 refusal).
      if (!requireSeatSession("from")) return;
      if (refuseDoubleStdin(opts)) return;
      // slice-08 OPR.0.4.7.8 — body-input parity. Resolve through the shipped
      // resolveQueueBody ONLY when a body source is supplied; neither preserves
      // today's source-body default (POST body undefined). Both/invalid reject
      // BEFORE any daemon contact, mirroring create.
      let resolvedBody: string | undefined;
      if (opts.body !== undefined || opts.bodyFile !== undefined) {
        try {
          resolvedBody = await resolveQueueBody({ body: opts.body, bodyFile: opts.bodyFile });
        } catch (err) {
          emitBodyResolveError(err as Error & { fact?: string; consequence?: string; action?: string }, opts.json ?? false);
          return;
        }
      }
      // OPR.0.4.6.MH3 D-3 (C3): the host qualifier resolves at the CLI edge
      // (applies to the DESTINATION --to only; --from stays as given).
      const hostResolved = resolveQueueHostDestination(opts.to, opts.host);
      if (!hostResolved.ok) {
        emitHostResolutionError(hostResolved, opts.json ?? false);
        return;
      }
      // OPR.0.4.1.18 (FR-7): warn-on-author — a handoff authors a NEW qitem, so
      // it should carry its own summary. Warn to stderr; do not hard-break.
      if (!opts.summary) {
        process.stderr.write(
          "warning: rig queue handoff called without --summary. Pass --summary <text> to set the new qitem's short human-readable summary; without it, the Story node falls back to a bounded body preview. The summary is the row's subject in RECENT, the story and the needs-you view. A good summary is 1-2 plain sentences a human skims — what the work is and why it needs this seat, not the agent-speak --body. Proceeding.\n"
        );
      }
      const note = await proseInput({ inline: opts.note, file: opts.noteFile }, NOTE_FLAGS, opts.json);
      if (note === PROSE_FAILED) return;
      const deps = getDeps();
      // OPR.0.4.3.16 — --gate <role> stamps a gate:<role> tag (composes with
      // --tags, de-duplicated). Guard code-review + spec-review handoffs use
      // this so the idle-gate watchdog's predicate has a producer.
      const explicitTags = opts.tags ? opts.tags.split(",").map((s) => s.trim()).filter(Boolean) : [];
      const gateTags = opts.gate ? [`gate:${opts.gate}`] : [];
      // The new item keeps the work's return route, so it takes no conversation's key from here (only OpenRig records one).
      const mergedTags = withoutConversationKeys([...gateTags, ...explicitTags], (await conversationKeys()).CONVERSATION_KEY_TAG_PREFIX);
      const seenTags = new Set<string>();
      const dedupedTags = mergedTags.filter((t) => { if (seenTags.has(t)) return false; seenTags.add(t); return true; });
      const tags = dedupedTags.length > 0 ? dedupedTags : undefined;
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>(`/api/queue/${encodeURIComponent(qitemId)}/handoff`, {
          toSession: hostResolved.destination,
          body: resolvedBody,
          summary: opts.summary,
          evidenceRef: opts.evidenceRef,
          ...(opts.alert ? { humanAlert: true } : {}),
          transitionNote: note,
          priority: opts.priority,
          tier: opts.tier,
          tags,
          targetRepo: opts.targetRepo,
          nudge: opts.nudge,
          ...(hostResolved.hostId !== undefined ? { hostId: hostResolved.hostId } : {}),
          ...(hostResolved.hostExplicit !== undefined ? { hostExplicit: hostResolved.hostExplicit } : {}),
          ...(hostResolved.networkId !== undefined ? { networkId: hostResolved.networkId } : {}),
        }, handoffScopeDiagnosticOptions(hostResolved.hostId)).catch((error: unknown) => { throw withHandoffRecovery(error, qitemId, hostResolved.hostId); });
        printDaemonNotice(res.data);
        const hint = hostSubstitutionHint(res.status, res.data, opts.to, opts.host, hostResolved);
        if (hint) console.error(hint);
        warnRouteNotCarried(res.status, res.data);
        const output = emitHandoffScopeAdvisories(res.status, res.data);
        await printQueueItemResult(client, qitemId, opts.json ?? false, output, res.status, writeReceipt(opts.full, {
          verb: "handoff", nudgeSuppressed: opts.nudge === false, remoteHost: remoteHostOf(hostResolved.hostId),
        }));
        if (isIndeterminateRemoteWrite(res.status, res.data)) console.error(handoffRecoveryHint(qitemId, hostResolved.hostId));
      });
    });

  cmd
    .command("handoff-and-complete <qitemId>")
    .description(
      "Atomic close (state=done, closure_reason=handed_off_to) + create new qitem owned by --to. Variant of handoff that fully terminates the source qitem."
    )
    .option("--from <session>", "(deprecated, ignored) the handing-off seat is derived from the seat env (X-OpenRig-Session); P21 I3 made the handoff route derive it from the transport header")
    .requiredOption("--to <session>", "The seat receiving the new qitem: pod-seat@rig on this machine, or pod-seat@rig@location on another registered machine. A handoff doesn't cross the network: create work there with rig queue create --destination")
    .option("--body <text>", "New qitem body inline (use - to read from stdin; mutually exclusive with --body-file). Omit both to keep the source body.")
    .option("--body-file <path>", "Read the new qitem body from a file path (use - for stdin; mutually exclusive with --body). Kills the backtick-shell-corruption class.")
    .option("--note <text>", "Transition note on the source row for the audit log (mutually exclusive with --note-file)")
    .option("--note-file <path>", NOTE_FILE_HELP)
    .option("--resolution <text>", "The outcome stored on the closed source row and shown by rig queue show (requires source daemon support)")
    .option("--priority <priority>", "Override priority for the new qitem: routine | urgent | critical", queuePriorityArg)
    .option("--tier <tier>", "Override tier for the new qitem")
    .option("--tags <tags>", "Comma-separated tags for the new qitem. Replaces the source row's other tags; its project:, mission: and slice: tags stay unless these name a level, which replaces that level and the ones under it (a row in two missions keeps both and adds a named mission; a named project replaces both)")
    .option("--gate <role>", "OPR.0.4.3.16: mark the new qitem as gate work; translated to a gate:<role> tag (e.g. guard | spec-review). The idle-gate watchdog reads this predicate. Composes with --tags.")
    .option("--target-repo <name>", "PL-007: typed repo scope for the new qitem")
    .option("--summary <text>", "OPR.0.4.1.18: short human-readable 1-2 sentence subject of the new qitem — what it is and why this seat — shown on every surface that lists it (RECENT, the story, the needs-you view); --body stays source of truth. Not inherited from the source row. Warned-if-missing.")
    .option("--evidence-ref <path>", "OPR.0.4.4.19 FR-5: durable-artifact pointer for the new qitem. Required by the daemon when the new qitem is human-routed; optional otherwise.")
    .option("--alert", "For a handoff to a person that's urgent: something only they can do, or an approval whose wait costs now. It stands out in Slack (an interrupt with a mention). Without it the item still posts to Slack for a person on the default Slack subscription (every-ask), and waits on Steering and the TUI for one on urgent-only")
    .option("--host <id>", QUEUE_HOST_OPTION_HELP)
    .option("--no-nudge", "Suppress the default nudge to the new destination")
    .option("--full", "Print the whole response row(s) as today, even when output.compact is on (the receipt's waiting keeps only blocker and nextBackstop)")
    .option("--json", "JSON output for agents")
    .action(async (qitemId: string, opts: {
      noteFile?: string;
      from?: string;
      to: string;
      body?: string;
      bodyFile?: string;
      note?: string;
      resolution?: string;
      priority?: string;
      tier?: string;
      tags?: string;
      gate?: string;
      targetRepo?: string;
      summary?: string;
      evidenceRef?: string;
      alert?: boolean;
      host?: string;
      nudge?: boolean;
      json?: boolean;
      full?: boolean;
    }) => {
      // P21 I3 reconcile: the handing-off seat is DERIVED from the seat env (X-OpenRig-Session) —
      // --from deprecated + ignored, no body fromSession. Verify the env or the daemon returns 400 actor_required (no seat identity to record; P18 retired the 401 refusal).
      if (!requireSeatSession("from")) return;
      if (refuseDoubleStdin(opts)) return;
      // slice-08 OPR.0.4.7.8 — body-input parity (same contract as handoff):
      // resolve only when a body source is supplied; neither keeps the
      // source-body default; both/invalid reject before daemon contact.
      let resolvedBody: string | undefined;
      if (opts.body !== undefined || opts.bodyFile !== undefined) {
        try {
          resolvedBody = await resolveQueueBody({ body: opts.body, bodyFile: opts.bodyFile });
        } catch (err) {
          emitBodyResolveError(err as Error & { fact?: string; consequence?: string; action?: string }, opts.json ?? false);
          return;
        }
      }
      // OPR.0.4.6.MH3 D-3 (C3): same edge resolution as handoff.
      const hostResolved = resolveQueueHostDestination(opts.to, opts.host);
      if (!hostResolved.ok) {
        emitHostResolutionError(hostResolved, opts.json ?? false);
        return;
      }
      // OPR.0.4.1.18 (FR-7): warn-on-author — a handoff authors a NEW qitem, so
      // it should carry its own summary. Warn to stderr; do not hard-break.
      if (!opts.summary) {
        process.stderr.write(
          "warning: rig queue handoff called without --summary. Pass --summary <text> to set the new qitem's short human-readable summary; without it, the Story node falls back to a bounded body preview. The summary is the row's subject in RECENT, the story and the needs-you view. A good summary is 1-2 plain sentences a human skims — what the work is and why it needs this seat, not the agent-speak --body. Proceeding.\n"
        );
      }
      const note = await proseInput({ inline: opts.note, file: opts.noteFile }, NOTE_FLAGS, opts.json);
      if (note === PROSE_FAILED) return;
      const deps = getDeps();
      // OPR.0.4.3.16 — --gate <role> stamps a gate:<role> tag (composes with
      // --tags, de-duplicated). Guard code-review + spec-review handoffs use
      // this so the idle-gate watchdog's predicate has a producer.
      const explicitTags = opts.tags ? opts.tags.split(",").map((s) => s.trim()).filter(Boolean) : [];
      const gateTags = opts.gate ? [`gate:${opts.gate}`] : [];
      // The new item keeps the work's return route, so it takes no conversation's key from here (only OpenRig records one).
      const mergedTags = withoutConversationKeys([...gateTags, ...explicitTags], (await conversationKeys()).CONVERSATION_KEY_TAG_PREFIX);
      const seenTags = new Set<string>();
      const dedupedTags = mergedTags.filter((t) => { if (seenTags.has(t)) return false; seenTags.add(t); return true; });
      const tags = dedupedTags.length > 0 ? dedupedTags : undefined;
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>(`/api/queue/${encodeURIComponent(qitemId)}/handoff-and-complete`, {
          toSession: hostResolved.destination,
          body: resolvedBody,
          summary: opts.summary,
          evidenceRef: opts.evidenceRef,
          ...(opts.alert ? { humanAlert: true } : {}),
          transitionNote: note,
          resolution: opts.resolution,
          priority: opts.priority,
          tier: opts.tier,
          tags,
          targetRepo: opts.targetRepo,
          nudge: opts.nudge,
          ...(hostResolved.hostId !== undefined ? { hostId: hostResolved.hostId } : {}),
          ...(hostResolved.hostExplicit !== undefined ? { hostExplicit: hostResolved.hostExplicit } : {}),
          ...(hostResolved.networkId !== undefined ? { networkId: hostResolved.networkId } : {}),
        }, handoffScopeDiagnosticOptions(hostResolved.hostId)).catch((error: unknown) => { throw withHandoffRecovery(error, qitemId, hostResolved.hostId); });
        printDaemonNotice(res.data);
        const hint = hostSubstitutionHint(res.status, res.data, opts.to, opts.host, hostResolved);
        if (hint) console.error(hint);
        warnRouteNotCarried(res.status, res.data);
        const output = emitHandoffScopeAdvisories(res.status, res.data);
        await printQueueItemResult(client, qitemId, opts.json ?? false, output, res.status, writeReceipt(opts.full, {
          verb: "handoff-and-complete", nudgeSuppressed: opts.nudge === false, remoteHost: remoteHostOf(hostResolved.hostId),
        }));
        if (isIndeterminateRemoteWrite(res.status, res.data)) console.error(handoffRecoveryHint(qitemId, hostResolved.hostId));
      });
    });

  cmd
    .command("whoami")
    .description("Show the caller's queue position from the daemon's perspective")
    .option("--session <session>", "Caller's session name (defaults to OPENRIG_SESSION_NAME)")
    .option("--recent-limit <n>", "How many recent active qitems to include", "25")
    .option("--work-candidates", "Also list labelled work candidates (tags, handoff ancestry, held and next work) for the refocus packet")
    .option("--held-work", "With nothing in progress, also list held (blocked) and pending rows with their resolved mission and slice, as heldAndPendingWork, for refocus")
    .option("--workflow-packets", "Also list the seat's current workflow packets with their step and guidance, as workflowPackets, for refocus after compaction")
    .option("--json", "JSON output for agents")
    .action(async (opts: { session?: string; recentLimit: string; workCandidates?: boolean; heldWork?: boolean; workflowPackets?: boolean; json?: boolean }) => {
      const session = resolveCurrentSession(opts.session, "session");
      if (!session) return;
      const deps = getDeps();
      const params = new URLSearchParams({
        session,
        recentLimit: opts.recentLimit,
      });
      if (opts.workCandidates) params.set("candidates", "1");
      if (opts.heldWork) params.set("held", "1");
      if (opts.workflowPackets) params.set("workflow", "1");
      await withReadClient(deps, async (client) => {
        const res = await client.get<unknown>(`/api/queue/whoami?${params.toString()}`);
        printResult(opts.json ?? false, res.data, res.status);
        if (!opts.json && res.status < 400) printCurrentWorkChoice(res.data);
      });
    });

  cmd
    .command("wait")
    .description("Wait for new work addressed to this seat, print it, and exit (in Claude Code, a background wait's exit wakes the conversation)")
    .option("--seat <session>", "Seat whose new work to wait for (defaults to OPENRIG_SESSION_NAME)")
    .option("--since <cursor>", "The cursor an earlier wait printed: only rows that changed after it count as new")
    .option("--claimed <qitemIds...>", "Tasks you took or sent before this wait that are still open: the wait also ends when someone else closes one")
    .option("--timeout <seconds>", "Stop after this many seconds and say nothing new arrived (default: wait until work arrives)")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
New work is a pending row addressed to the seat. With no --since, work already waiting is printed at once.
The wait only listens: it claims nothing. Claim what you take with rig queue claim <qitemId>.
Run it again with the printed next wait, so a row is printed again only if it has changed since and is pending.
Someone else can close a task you took or sent (a person can answer a question in Studio, and a seat answers a request
by closing it), and the wait then ends and names who closed it: read it with rig queue show <qitemId> --full before you say anything about it or ask again. It
watches the tasks named with --claimed, the tasks this seat has in progress, and any it took that someone else closes
while it waits. The next wait names the open ones and the work it printed. A task you close yourself is just dropped.
A create with a return route prints a wait that names the request it created.
The tasks are read when the wait starts, at least every 20 seconds after, and before it says nothing new arrived. A read
that fails ends the wait with the error, and is never taken as a close. When you start a wait, name with --claimed any
task you took or sent since the last wait printed its next one, or after a restart, the ones still open.
An answer to a request you sent comes back the same way: block your own row on it (rig queue update <your row>
--state blocked --blocked-on <request id>), and when the request closes your row is pending again and the wait prints it.
Run as a background task, an open wait is a running command: Claude Desktop asks before quitting while one runs, and
Cancel is its default. Give --timeout so a wait nobody needs any more ends by itself.
Examples:
  rig queue wait                          # wait until work for this seat arrives
  rig queue wait --since 568700 --timeout 600 --json
  rig queue wait --claimed qitem-20260101120000-0123456789abcdef --since 568700`)
    .action(async (opts: { seat?: string; since?: string; claimed?: string[]; timeout?: string; json?: boolean }) => {
      const seat = resolveCurrentSession(opts.seat, "seat");
      if (!seat) return;
      let since: number | null = null;
      if (opts.since !== undefined) {
        since = Number(opts.since);
        if (!Number.isSafeInteger(since) || since < 0) { console.error("--since takes the cursor an earlier wait printed (a whole number)"); process.exitCode = 1; return; }
      }
      let timeoutMs = Infinity;
      if (opts.timeout !== undefined) {
        const seconds = Number(opts.timeout);
        if (!Number.isFinite(seconds) || seconds < 0) { console.error("--timeout takes a number of seconds, 0 or more"); process.exitCode = 1; return; }
        timeoutMs = seconds * 1000;
      }
      const deadline = Date.now() + timeoutMs;
      const deps = getDeps();
      // The tasks the next wait watches: those named here and the work each wait prints, less those closed since.
      let claimed = [...new Set(opts.claimed ?? [])];
      // A task this seat took and someone else closed after the wait started is reported even if no read saw it in progress:
      // the openrig plugin's hooks can bring a task that the conversation claims while this wait runs. One closed before the
      // wait started is reported only when named (the last wait's printed line names those open when it ended), so a close the
      // last wait already reported isn't reported again. Tasks found closed by this seat aren't read again.
      const startedAt = new Date().toISOString();
      const closedHere = new Set<string>();
      // A seat named with --seat is named again, so the next wait watches the same seat whatever the environment says.
      const nextWait = () => `rig queue wait${opts.seat !== undefined ? ` --seat ${queueCommandWord(seat)}` : ""}`
        + (claimed.length ? ` --claimed ${claimed.map((id) => queueCommandWord(id)).join(" ")}` : "")
        + (since !== null ? ` --since ${since}` : "");
      type ClosedTask = { qitemId: string; state: string; closedBy: string | null; closedAt: string | null };
      await withReadClient(deps, async (client) => {
        // A read that fails says nothing about a task: the wait ends with the error, never as a close.
        const failed = (res: { status: number; data: unknown }): undefined => {
          printResult(opts.json ?? false, res.data, res.status);
          if (res.status < 400) process.exitCode = 1;
          return undefined;
        };
        // The tasks this seat took: those named, those printed, those now in progress at its address, and those closed at its
        // address since the wait started that had been claimed. Returns the ones someone else closed; the open ones stay
        // watched. A close is the row's closing transition, which an open row (pending, in progress or blocked) doesn't have.
        const readTaken = async (): Promise<ClosedTask[] | undefined> => {
          // The whole list (limit -1): a page would end the watch at its last row, so an answer behind newer rows would be missed.
          const list = (query: Record<string, string>) => client.get<Array<{ qitemId?: string; claimedAt?: string | null }>>(
            `/api/queue/list?${new URLSearchParams({ destinationSession: seat, compact: "1", limit: "-1", ...query }).toString()}`);
          const open = await list({ state: "in-progress" });
          if (open.status >= 400 || !Array.isArray(open.data)) return failed(open);
          const recent = await list({ state: "done,handed-off,failed,denied,canceled", updatedSince: startedAt });
          if (recent.status >= 400 || !Array.isArray(recent.data)) return failed(recent);
          const ids = (rows: Array<{ qitemId?: string; claimedAt?: string | null }>, taken: boolean) =>
            rows.flatMap((row) => typeof row.qitemId === "string" && (!taken || row.claimedAt) ? [row.qitemId] : []);
          const candidates = [...new Set([...claimed, ...ids(open.data, false), ...ids(recent.data, true)])].filter((id) => !closedHere.has(id));
          const closedElsewhere: ClosedTask[] = [];
          const stillOpen: string[] = [];
          for (const qitemId of candidates) {
            const res = await client.get<{ state?: string; closingTransition?: { state?: string; actorSession?: string; ts?: string } }>(
              `/api/queue/${encodeURIComponent(qitemId)}`);
            if (res.status >= 400 || !res.data || typeof res.data.state !== "string") return failed(res);
            const closing = res.data.closingTransition;
            if (!closing) stillOpen.push(qitemId);
            // This seat's own close needs no wake: it knows.
            else if (closing.actorSession === seat) closedHere.add(qitemId);
            else closedElsewhere.push({ qitemId, state: closing.state ?? res.data.state, closedBy: closing.actorSession ?? null, closedAt: closing.ts ?? null });
          }
          claimed = stillOpen;
          return closedElsewhere;
        };
        const reportClosed = (closedElsewhere: ClosedTask[]) => {
          if (opts.json) console.log(JSON.stringify({ seat, items: [], cursor: since, outcome: "closed", closed: closedElsewhere, claimed }, null, 2));
          else {
            for (const task of closedElsewhere) {
              console.log(`${task.qitemId} was closed (${task.state}) by ${task.closedBy ?? "an unrecorded actor"}${task.closedAt ? ` at ${task.closedAt}` : ""}. `
                + `Read it before you say anything about it or ask again: rig queue show ${queueCommandWord(task.qitemId)} --full`);
            }
            console.log(`Next wait: ${nextWait()}`);
          }
        };
        // Each daemon wait is at most 20 seconds, with the tasks read before it, and once more before a timeout is reported:
        // one closed as the wait started ends it at once, and one closed during a daemon wait is seen when that wait
        // answers. The cursor carries across calls, so no new work is missed or printed twice.
        for (;;) {
          const closedBefore = await readTaken();
          if (!closedBefore) return;
          if (closedBefore.length > 0) return reportClosed(closedBefore);
          const left = deadline - Date.now();
          const waitSeconds = Math.max(0, Math.min(20, Math.ceil(left / 1000)));
          const params = new URLSearchParams({ seat, waitSeconds: String(waitSeconds), ...(since !== null ? { since: String(since) } : {}) });
          const res = await client.get<{ items?: Array<{ qitemId: string; sourceSession: string; summary: string | null }>; cursor?: number; error?: string; message?: string }>(
            `/api/queue/wait?${params.toString()}`, { timeoutMs: (waitSeconds + 15) * 1000 });
          if (res.status >= 400 || !res.data || typeof res.data.cursor !== "number") {
            printResult(opts.json ?? false, res.data, res.status);
            if (res.status < 400) process.exitCode = 1;
            return;
          }
          const { items = [], cursor } = res.data;
          since = cursor;
          if (items.length === 0 && Date.now() >= deadline) {
            // Before saying nothing new arrived, read the tasks once more: one closed during the last daemon wait is reported.
            const closedLast = await readTaken();
            if (!closedLast) return;
            if (closedLast.length > 0) return reportClosed(closedLast);
          }
          if (items.length > 0 || Date.now() >= deadline) {
            // The work printed now is watched by the next wait, as the tasks it brings are taken at once.
            claimed = [...new Set([...claimed, ...items.map((item) => item.qitemId)])];
            const next = nextWait();
            // A claim takes its claimant from OPENRIG_SESSION_NAME, so a seat named with --seat is named there.
            const claim = opts.seat !== undefined ? withLocalEnv("OPENRIG_SESSION_NAME", seat, "rig queue claim <qitemId>") : "rig queue claim <qitemId>";
            if (opts.json) console.log(JSON.stringify({ seat, items, cursor, outcome: items.length ? "work" : "timeout", claimed }, null, 2));
            else if (items.length) {
              console.log(`New work for ${seat}:`);
              for (const item of items) console.log(`  ${item.qitemId}  from ${item.sourceSession}${item.summary ? `  ${item.summary}` : ""}`);
              console.log(`Claim what you take: ${claim}. Next wait: ${next}`);
            } else console.log(`Nothing new for ${seat}. Next wait: ${next}`);
            return;
          }
        }
      });
    });

  cmd
    .command("fallback <qitemId>")
    .description("Reroute a qitem to a fallback destination (e.g. unreachable seat)")
    .requiredOption("--destination <session>", "Fallback destination seat")
    .option("--reason <text>", "Reason for fallback (default: manual; mutually exclusive with --reason-file)")
    .option("--reason-file <path>", "Read the reason from a file path (use - for stdin; mutually exclusive with --reason)")
    .option("--json", "JSON output for agents")
    .action(async (qitemId: string, opts: { destination: string; reason?: string; reasonFile?: string; json?: boolean }) => {
      const reason = await proseInput({ inline: opts.reason, file: opts.reasonFile }, REASON_FLAGS, opts.json);
      if (reason === PROSE_FAILED) return;
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>(`/api/queue/${encodeURIComponent(qitemId)}/fallback`, {
          fallbackDestination: opts.destination,
          reason: reason ?? "manual",
        });
        await printQueueItemResult(client, qitemId, opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("show <qitemId>")
    .description("Show one qitem and its derived waiting state (bounded preview; --full for complete body)")
    .option("--full", "Complete original record; may be large (use --full --json for lossless JSON)")
    .option("--json", "JSON preview with completeness, original byte size and exact full command")
    .option("--host <id>", QUEUE_HOST_ROW_OPTION_HELP)
    .action(async (qitemId: string, opts: { full?: boolean; json?: boolean; host?: string }) => {
      const deps = getDeps();
      await withReadClient(deps, async (local) => {
        const target = await queueHostTarget(deps, local, opts.host, false);
        if ("error" in target) return emitHostResolutionError(target, opts.json ?? false);
        const client = target.client;
        const res = await client.get<unknown>(`/api/queue/${encodeURIComponent(qitemId)}${showQuery(target, qitemId)}`, target.options);
        const json = opts.json ?? false;
        const resolvedId = res.status < 400 && res.data && typeof res.data === "object"
          && typeof (res.data as { qitemId?: unknown }).qitemId === "string"
          && (res.data as { qitemId: string }).qitemId
          ? (res.data as { qitemId: string }).qitemId
          : qitemId;
        const item = res.status < 400 ? withHostTransitionsCommand(res.data, resolvedId, target) : res.data;
        // --full preserves the complete record, with its host-aware follow-up command.
        // Also passthrough on error responses / non-object payloads, where there is
        // no string body to preview.
        if (opts.full || res.status >= 400 || !isRecordWithStringBody(item)) {
          await printQueueItemResult(client, qitemId, json, item, res.status, null, target.remote, true);
          return;
        }
        // The closing transition is for --full; the bounded preview prints the record as it did before.
        const { closingTransition, ...record } = item as typeof item & { closingTransition?: unknown };
        const { preview, bodyBytes, bodyTruncated } = previewBody(item.body);
        // Append-only additions: keep `body` in place (now the preview) and add
        // the honest size + truncation flag. Object otherwise unchanged.
        const fullCommand = `rig queue show ${quoteQueueRecoveryValue(resolvedId)}${hostFlag(target)} --full --json`;
        // Everything held back from this preview is declared, so a reader that trusts readView runs --full.
        const omitted = [
          ...(bodyTruncated ? [omittedReadField("body (after preview)", item.body.slice(preview.length))] : []),
          ...(closingTransition === undefined ? [] : [omittedReadField("closingTransition", closingTransition)]),
        ];
        const view = readView(item, fullCommand, omitted);
        const shownBody = bodyTruncated
          ? `${preview}${previewCutMarker(resolvedId, Array.from(preview).length, Array.from(item.body).length, hostFlag(target))}`
          : preview;
        const transformed = { ...record, body: shownBody, bodyBytes, bodyTruncated, readView: view };
        // Slice 15 P2: with output.compact on, the empty fields are left out and counted.
        const compact = compactOutputEnabled() ? compactShow(transformed) : null;
        printResult(json, compact ? compact.item : transformed, res.status);
        // Notices go to stderr, as transitions' does, so stdout stays one JSON document an agent can parse.
        if (!json && bodyTruncated) {
          console.error(`… (bounded preview — complete body is ${bodyBytes} bytes; full record ${view.fullJsonBytes} JSON bytes: ${fullCommand})`);
        }
        if (compact && compact.emptyOmitted.length > 0) console.error(showEmptyNotice(compact.emptyOmitted, fullCommand));
      }, remoteHostOf(opts.host) !== undefined, remoteHostOf(opts.host));
    });

  cmd
    .command("artifact <qitemId>")
    .description("Read a qitem's evidenceRef through the daemon's shared roots; a code-result manifest also comes back parsed as codeResult")
    .option("--root <name>", "The shared root a relative evidenceRef is under")
    .option("--json", "JSON output for agents")
    .action(async (qitemId: string, opts: { root?: string; json?: boolean }) => {
      const deps = getDeps();
      await withReadClient(deps, async (client) => {
        const json = opts.json ?? false;
        const item = await client.get<unknown>(`/api/queue/${encodeURIComponent(qitemId)}`);
        if (item.status >= 400) { await printQueueItemResult(client, qitemId, json, item.data, item.status); return; }
        const ref = ((item.data ?? {}) as { evidenceRef?: unknown }).evidenceRef;
        const rootsRes = await client.get<{ roots?: SharedRoot[] }>("/api/files/roots");
        if (rootsRes.status >= 400) { printResult(json, rootsRes.data, rootsRes.status); return; }
        const roots = rootsRes.data?.roots ?? [];
        // The same rule as rig_artifact_read: only a file in a shared root is read, through the daemon.
        const plan = planItemArtifact(ref, roots, opts.root);
        if ("unavailable" in plan) {
          if (json) console.log(JSON.stringify({ available: false, qitemId, reason: plan.unavailable, evidenceRef: typeof ref === "string" ? ref : null, roots: roots.map((entry) => entry.name) }));
          else console.error(`${qitemId}: ${plan.unavailable}`);
          process.exitCode = 1;
          return;
        }
        const res = await client.get<FileRead>(`/api/files/read?${new URLSearchParams({ root: plan.read.root, path: plan.read.path }).toString()}`);
        if (res.status >= 400) { printResult(json, res.data, res.status); return; }
        const read = res.data ?? {};
        const parsed = codeResultOf(read);
        if (json) {
          console.log(JSON.stringify({ available: true, qitemId, root: read.root, path: read.path, size: read.size, mtime: read.mtime, binary: read.binary === true,
            ...(read.binary ? {} : { text: read.content ?? "" }), truncated: read.truncated === true, ...parsed }));
          return;
        }
        if (read.binary) console.log(`A binary file (${read.root}:${read.path}): not shown as text.`);
        else process.stdout.write(read.content ?? "");
        // Notices go to stderr, so stdout stays the file.
        if (parsed && "codeResult" in parsed) console.error(`code result: ${parsed.codeResult.repo} ${parsed.codeResult.base}..${parsed.codeResult.revision}${parsed.codeResult.paths.length ? ` (${parsed.codeResult.paths.length} paths)` : ""}`);
        else if (parsed) console.error(parsed.codeResultIssue);
        if (read.truncated) console.error(`… cut at ${read.truncatedAtBytes} of ${read.totalBytes} bytes, as the daemon reads it`);
      });
    });

  cmd
    .command("transitions <qitemId>")
    .description("Show the append-only transition log for a qitem")
    .option("--json", "JSON output for agents")
    .option("--full", `The whole log, as today, even when output.compact is on (compact shows the latest transitions, ${TRANSITIONS_SHOWN} in all, always including the current disposition)`)
    .option("--host <id>", QUEUE_HOST_ROW_OPTION_HELP)
    .action(async (qitemId: string, opts: { json?: boolean; full?: boolean; host?: string }) => {
      const deps = getDeps();
      await withReadClient(deps, async (local) => {
        const target = await queueHostTarget(deps, local, opts.host, false);
        if ("error" in target) return emitHostResolutionError(target, opts.json ?? false);
        const client = target.client;
        // #3269: with --host, this sender's item, under another id there when it was moved (the item update --host writes).
        const res = await client.get<unknown>(`/api/queue/${encodeURIComponent(qitemId)}/transitions${senderQuery(target)}`, target.options);
        // Slice 15 P3: with output.compact on, the recent story; the notice goes to stderr so it stays
        // visible when the array is piped through jq.
        if (!opts.full && res.status < 400 && Array.isArray(res.data) && compactOutputEnabled()) {
          const { transitions, earlier } = compactTransitions(res.data as Record<string, unknown>[]);
          printResult(opts.json ?? false, transitions, res.status);
          if (earlier > 0) console.error(transitionsNotice(earlier, res.data.length, `rig queue transitions ${quoteQueueRecoveryValue(qitemId)}${hostFlag(target)} --full${opts.json ? " --json" : ""}`));
          return;
        }
        await printQueueItemResult(client, qitemId, opts.json ?? false, res.data, res.status, null, target.remote);
      }, remoteHostOf(opts.host) !== undefined, remoteHostOf(opts.host));
    });

  const listTagFiltersInArgumentOrder: string[] = [];
  const collectListTag = (value: string, previous: string[] = []): string[] => {
    listTagFiltersInArgumentOrder.push(value);
    return [...previous, value];
  };
  const collectMissionListTag = (value: string, previous: string[] = []): string[] => {
    listTagFiltersInArgumentOrder.push(`mission:${value}`);
    return [...previous, value];
  };
  const collectSliceListTag = (value: string, previous: string[] = []): string[] => {
    listTagFiltersInArgumentOrder.push(`slice:${value}`);
    return [...previous, value];
  };

  cmd.hook("preSubcommand", (_parent, subcommand) => {
    if (subcommand.name() === "list") listTagFiltersInArgumentOrder.length = 0;
  });

  cmd
    .command("list")
    .description("List qitems (default: active + compact + current-rig; like 'docker ps')")
    .option("-a, --all", "Include closed/done history (like 'docker ps -a')")
    .option("-A, --all-rigs", "Cross-rig breadth (like 'kubectl get --all-namespaces')")
    .option("--full", "Show complete per-item fields (body, chain-of-record)")
    .option("--owned", "Scope to obligations assigned to you (destination only)")
    .option("--mine", "Scope to items where you are source or destination, including rows you authored but do not own")
    .option("-o <format>", "Output format: json", enumArg(["json"]))
    .option("--destination <session>", "Filter by destination session")
    .option("--source <session>", "Filter by source session")
    .option("--state <state>", "Filter by state (comma-separated for multiple)")
    .option("--target-repo <name>", "PL-007: filter qitems by target_repo (exact match)")
    .option("--tag <tag>", "Exact, case-sensitive tag filter; repeat for AND (commas are literal)", collectListTag, [] as string[])
    .option("--mission <id>", "Filter by the exact mission:<id> tag; repeatable", collectMissionListTag, [] as string[])
    .option("--slice <id>", "Filter by the exact slice:<id> tag; repeatable", collectSliceListTag, [] as string[])
    .option("--updated-since <time>", "Include rows last updated at or after this time")
    .option("--limit <n>", "Result limit", positiveIntArg, 100)
    .option("--json", "JSON output (compact; use --full --json for complete fields)")
    .option("--host <id>", `${QUEUE_HOST_ROW_OPTION_HELP} With --host, the rows of every rig on that host unless --destination or --source narrows them; --owned and --mine name this host's seat and are refused.`)
    .addHelpText("after", `
Default: active items in your current rig, compact summary (like 'docker ps').
Current rig is derived from OPENRIG_SESSION_NAME's @<rig> suffix.

Four orthogonal axes (docker/kubectl pattern):
  -a, --all         Include closed/done history (state axis)
  -A, --all-rigs    Cross-rig breadth (scope axis)
  --full            Include body + chain-of-record (field axis)
  -o json            JSON output (compact; --full -o json for complete)

Active states: pending, in-progress, blocked.
History (-a adds): done, canceled, handed-off, failed, denied.
Use --state <states> to select specific states explicitly.
Use repeated --tag <tag> values to require every exact, case-sensitive tag; commas are literal. --mission <id> and --slice <id> add mission:<id> and slice:<id> filters. Exact duplicates collapse and blank values are refused. A returned row that lacks a requested tag reveals an older daemon that ignored the filter; an empty list cannot prove it applied it.

--updated-since <time> combines with the other filters before the page limit.
Use an ISO-8601 date and time ending in Z or an explicit numeric offset.
Date-only values, local times and legacy date formats also work, with a stderr notice for assumed zones or normalized dates.
A row claimed in the window and updated later still matches. Read 'rig queue transitions' for claim times.
A capped or timed-out read is still partial. Differences between host clocks can affect which rows match.
A clean or empty page cannot confirm that the daemon applied the time filter.

Depth: 'rig queue show <qitemId>' previews one body; add --full for the complete record.
Frontier source: 'rig queue list' is the default status surface.

Examples:
  rig queue list                          Active items in your rig (compact)
  rig queue list -a                       Include closed history in your rig
  rig queue list -A                       Active items across ALL rigs
  rig queue list -a -A                    Everything across all rigs
  rig queue list --full                   Active items with body/chain
  rig queue list -o json                  Compact JSON (same as --json)
  rig queue list --full -o json           Complete JSON (with body/chain)
  rig queue list --owned                  Obligations assigned to you (destination only)
  rig queue list --mine                   Items you own or authored (source-or-destination union)
  rig queue list --state pending          Only pending items in your rig
  rig queue list --full --all --all-rigs  Full firehose (pre-0.4.0 default)`)
    .action(async (opts: {
      all?: boolean;
      allRigs?: boolean;
      full?: boolean;
      owned?: boolean;
      mine?: boolean;
      o?: string;
      destination?: string;
      source?: string;
      state?: string;
      targetRepo?: string;
      tag?: string[];
      mission?: string[];
      slice?: string[];
      updatedSince?: string;
      limit: string;
      json?: boolean;
      host?: string;
    }) => {
      const useJson = opts.json || opts.o === "json";
      const orderedTags = listTagFiltersInArgumentOrder.splice(0);
      const invalidTag = [...(opts.tag ?? []), ...(opts.mission ?? []), ...(opts.slice ?? [])]
        .some((value) => value.trim().length === 0);
      if (invalidTag) {
        emitQueueListFilterError({ error: "tag_invalid", message: "tag filters cannot be blank" }, useJson);
        return;
      }
      let updatedSinceMs: number | undefined;
      if (opts.updatedSince !== undefined) {
        updatedSinceMs = Date.parse(opts.updatedSince);
        if (Number.isNaN(updatedSinceMs)) {
          emitQueueListFilterError({
            error: "updated_since_invalid",
            message: "--updated-since requires a parseable date or time, such as 2026-12-01T00:00:00Z",
          }, useJson);
          return;
        }
      }
      // Normalize once so this host and a daemon in another timezone compare against the same instant.
      const updatedSince = updatedSinceMs === undefined ? undefined : new Date(updatedSinceMs).toISOString();
      if (opts.updatedSince !== undefined && updatedSince !== undefined) {
        const interpretation = queueTimeInterpretation(opts.updatedSince);
        if (interpretation) {
          console.error(`--updated-since ${JSON.stringify(opts.updatedSince)}. The CLI ${interpretation}. Using ${updatedSince}.`);
        }
      }
      const tags = [...new Set(orderedTags)];
      const deps = getDeps();
      const remote = remoteHostOf(opts.host);
      // The seat env names a seat of THIS host. On another host's daemon (a --host that resolves remote) it scopes
      // nothing that daemon holds: no rig is derived from it, and --owned/--mine are refused.
      const seatScope = (onRemote: boolean): URLSearchParams | null => {
        const params = new URLSearchParams();
        const sessionName = onRemote ? undefined : readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME");
        if (onRemote && (opts.owned || opts.mine)) {
          emitHostResolutionError({ error: "host_scope_unsupported", message: `--host ${remote} lists another host's rows: --${opts.owned ? "owned" : "mine"} names this host's seat. Use --destination or --source with the address as that host stores it.` }, useJson);
          return null;
        }
        if (opts.owned && !sessionName) {
          console.error("Cannot use --owned: checked OPENRIG_SESSION_NAME and RIGGED_SESSION_NAME, but neither caller seat identity is set. Set one to a canonical seat@rig address, or use --destination <session>.");
          process.exitCode = 1;
          return null;
        }
        const hasExplicitScope = !!(opts.destination || opts.source || opts.owned);

        if (opts.owned && sessionName) {
          params.set("destinationSession", sessionName);
        } else if (opts.mine && sessionName) {
          params.set("as", sessionName);
        } else if (!opts.allRigs && !hasExplicitScope) {
          const rigName = sessionName ? extractRigName(sessionName) : undefined;
          if (rigName) {
            params.set("rig", rigName);
          }
        }

        if (!opts.all) {
          params.set("activeOnly", "1");
        }
        if (!opts.full) {
          params.set("compact", "1");
        }
        if (opts.destination) params.set("destinationSession", opts.destination);
        if (opts.source) params.set("sourceSession", opts.source);
        if (opts.state) params.set("state", opts.state);
        if (opts.targetRepo) params.set("targetRepo", opts.targetRepo);
        for (const tag of tags) params.append("tag", tag);
        if (updatedSince !== undefined) params.set("updatedSince", updatedSince);
        if (opts.limit) params.set("limit", String(opts.limit));
        return params;
      };
      // Without --host, the scope is settled before the daemon is contacted, as before.
      if (!remote && !seatScope(false)) return;
      warnIfUnknownStates(opts.state);
      await withReadClient(deps, async (local) => {
        const target = await queueHostTarget(deps, local, opts.host, false);
        if ("error" in target) return emitHostResolutionError(target, useJson);
        const params = seatScope(target.remote !== undefined);
        if (!params) return;
        if (opts.mine && !opts.owned && !params.has("as")) {
          console.error("Warning: --mine could not identify a seat: neither OPENRIG_SESSION_NAME nor RIGGED_SESSION_NAME is set, so this page is not filtered by caller identity. Set one to a canonical seat@rig address, or use --source <session> or --destination <session>.");
        }
        const res = await target.client.get<unknown>(`/api/queue/list?${params.toString()}`, target.options);
        if (res.status < 400 && tags.length > 0 && Array.isArray(res.data)) {
          const ignored = res.data.some((value) => {
            if (!value || typeof value !== "object") return true;
            const rowTags = (value as { tags?: unknown }).tags;
            return !Array.isArray(rowTags) || tags.some((tag) => !rowTags.includes(tag));
          });
          if (ignored) {
            emitQueueListFilterError({
              error: "filter_unsupported",
              message: "The daemon returned a queue row missing a requested exact tag; it may be too old to apply tag filters. Empty results cannot confirm tag filtering.",
            }, useJson);
            return;
          }
        }
        if (res.status < 400 && updatedSinceMs !== undefined) {
          const timestamps = Array.isArray(res.data) ? res.data.map((row: unknown) => {
            if (!row || typeof row !== "object" || !("tsUpdated" in row) || typeof row.tsUpdated !== "string") {
              return NaN;
            }
            return Date.parse(row.tsUpdated);
          }) : [NaN];
          if (timestamps.some((timestamp) => timestamp < updatedSinceMs)) {
            emitQueueListFilterError({
              error: "filter_unsupported",
              message: "The daemon returned a queue row updated before --updated-since. It may be too old to apply the time filter.",
            }, useJson);
            return;
          }
          if (timestamps.some(Number.isNaN)) {
            emitQueueListFilterError({
              error: "filter_unverifiable",
              message: "The daemon returned a queue list without readable update times. The --updated-since result cannot be verified.",
            }, useJson);
            return;
          }
        }
        printResult(useJson, res.data, res.status);
        // The rows stay on stdout as they were; only a page the daemon says it cut adds a line on stderr.
        const page = res.status < 400 ? queueListPage(res.headers) : null;
        if (page?.truncated) console.error(`this page stops at --limit ${page.limit} and more rows match; pass a larger --limit to see the rest`);
      }, remote !== undefined, remote);
    });

  cmd
    .command("overdue")
    .description("List in-progress qitems past their closure_required_at deadline (current rig, bounded, body-free by default)")
    .option("--rig <name>", "Scope to a specific rig (default: current rig from OPENRIG_SESSION_NAME)")
    .option("-A, --all-rigs", "Cross-rig breadth (default is current rig only)")
    .option("--full", "Include complete per-item fields (body, chain-of-record)")
    .option("--limit <n>", "Result limit", positiveIntArg, 50)
    .option("--json", "JSON output for agents")
    .addHelpText("after", "\nDefault: overdue items in your current rig, compact (no bodies), newest-deadline first.\nUse --full for bodies, -A for all rigs, --rig <name> to target another rig.")
    .action(async (opts: { rig?: string; allRigs?: boolean; full?: boolean; limit?: number; json?: boolean }) => {
      const deps = getDeps();
      const params = new URLSearchParams();
      // Rig scope: explicit --rig wins; else current-rig default unless -A (mirrors `list`).
      if (opts.rig) {
        params.set("rig", opts.rig);
      } else if (!opts.allRigs) {
        const sessionName = readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME");
        const rigName = sessionName ? extractRigName(sessionName) : undefined;
        if (rigName) params.set("rig", rigName);
      }
      if (!opts.full) params.set("compact", "1"); // body-free by default
      if (opts.limit) params.set("limit", String(opts.limit));
      await withReadClient(deps, async (client) => {
        const res = await client.get<unknown>(`/api/queue/overdue?${params.toString()}`);
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("undelivered")
    .description("List PENDING qitems whose create-path nudge FAILED (delivery never reached the destination; current rig, bounded, body-free by default)")
    .option("--rig <name>", "Scope to a specific rig (default: current rig from OPENRIG_SESSION_NAME)")
    .option("-A, --all-rigs", "Cross-rig breadth (default is current rig only)")
    .option("--full", "Include complete per-item fields (body, chain-of-record)")
    .option("--limit <n>", "Result limit", positiveIntArg, 50)
    .option("--json", "JSON output for agents")
    .addHelpText("after", "\nSurfaces the create-path delivery strands: pending rows whose nudge recorded failed:<reason> and which nothing else reconciles. Read-only; the sender believed delivery succeeded but the destination was never woken.\nUse --full for bodies, -A for all rigs, --rig <name> to target another rig.")
    .action(async (opts: { rig?: string; allRigs?: boolean; full?: boolean; limit?: number; json?: boolean }) => {
      const deps = getDeps();
      const params = new URLSearchParams();
      if (opts.rig) {
        params.set("rig", opts.rig);
      } else if (!opts.allRigs) {
        const sessionName = readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME");
        const rigName = sessionName ? extractRigName(sessionName) : undefined;
        if (rigName) params.set("rig", rigName);
      }
      if (!opts.full) params.set("compact", "1");
      if (opts.limit) params.set("limit", String(opts.limit));
      await withReadClient(deps, async (client) => {
        const res = await client.get<unknown>(`/api/queue/undelivered?${params.toString()}`);
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  // #3269 — queue delivery pulled over SSH (docs/reference/queue-pull.md).
  cmd
    .command("pull")
    .description("Collect the queue rows that registered senders staged for this host (over an ssh entry, or an http entry with its bearer), accept them here, and acknowledge them")
    .option("--host <id>", "Pull only this entry (repeatable); default: every ssh or http entry with queue_pull: true", (v: string, prev: string[] = []) => [...prev, v])
    .option("--json", "JSON output for agents")
    .addHelpText("after", [
      "",
      "This host opens every connection, over each entry's own SSH access or its http bearer; a sender never reaches",
      "back. Entries are pulled at the same time, so an unreachable or older sender is reported and the others go on. An",
      "item is acknowledged only after its row is committed here; a lost acknowledgement is acknowledged again on the next",
      "pull, with no second row.",
      "There is no periodic pull yet: run this from your own scheduler (cron, launchd, a systemd timer).",
      "Exit 1 when any entry or item needs attention.",
    ].join("\n"))
    .action(async (opts: { host?: string[]; json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const report = await runQueuePull({
          loadRegistry: deps.hostRegistryLoader ?? loadHostRegistry,
          crossHostRun: deps.crossHostRun ?? runCrossHostCommand,
          selfHostId: deps.selfHostId ?? (() => resolveOriginSelfHostId(deps.lifecycleDeps)),
          accept: (body) => client.post("/api/queue/pull/accept", body),
          localDaemonHostId: () => client.localInstanceId(),
          daemonUrl: client.baseUrl,
          cursorStore: deps.pullCursorStore ?? filePullCursorStore(),
        }, { hosts: opts.host });
        if (!("entries" in report)) {
          if (opts.json) console.log(JSON.stringify(report));
          else console.error(report.error);
          process.exitCode = 1;
          return;
        }
        console.log(opts.json ? JSON.stringify(report) : formatQueuePullReport(report));
        if (!report.ok) process.exitCode = 1;
      });
    });

  cmd
    .command("staged")
    .description("List the rows this host staged for hosts that receive by pull (queue_delivery: pull), awaiting their pull")
    .option("--for <host>", "Only rows for this receiver (its registry id or hostId); with --json, includes each row's payload for the receiver")
    .option("--state <state>", "awaiting-pull (default), accepted or all", enumArg(["awaiting-pull", "accepted", "all"]))
    .option("--limit <n>", "Result limit", positiveIntArg, 200)
    .option("--after <qitemId>", "Only rows staged after this one: the previous page's nextAfter")
    .option("--push", "With --for: send that receiver's waiting rows over its http entry now (after it was paired), each with its own id")
    .option("--json", "JSON output for agents")
    .addHelpText("after", "\nA staged row waits here until its receiver runs `rig queue pull`; awaiting-pull is that expected wait, not a delivery failure. accepted means the receiver committed it to its own queue, not that anyone claimed or finished it.\n\n" +
      "--push --for <receiver>: for a receiver that can't pull but has an http entry here now (a home this machine dials, once paired), " +
      "send its waiting rows over that entry, each as its own create with its id, sender, recipient, body and options. A row is marked " +
      "accepted only when the receiver's answer names the row it made. An unknown outcome or a refusal leaves the row staged, and " +
      "running this again sends the same id. The receiver resolves that to the same row when this machine proved the row's sender. " +
      "A row without a proven sender (staged with no seat, marked origin-unknown, or relayed here from another host) arrives as a " +
      "new row each time, so after an unknown outcome for one, check the receiver before running this again; the report names those rows.")
    .action(async (opts: { for?: string; state?: string; limit?: number; after?: string; json?: boolean; push?: boolean }) => {
      const deps = getDeps();
      if (opts.push) {
        if (!opts.for) { printResult(opts.json ?? false, { error: "--push needs --for <receiver>: the receiver the rows were staged for" }, 400); return; }
        await withClient(deps, async (client) => {
          if (await pullSenderNotLocal(client, opts.json ?? false)) return;
          // Each row is one forward of up to 10 s; a timeout here leaves each row as the daemon decided, and running this again is safe.
          const res = await client.post<Record<string, unknown>>("/api/queue/pull/staged/push", { for: opts.for }, { timeoutMs: 600_000 });
          const data = (res.data ?? {}) as { results?: Array<{ qitemId: string; outcome: string; sameIdReconciles?: boolean; remoteQitemId?: string; detail?: string }>; receiver?: string };
          if (opts.json || !Array.isArray(data.results)) { printResult(opts.json ?? false, res.data, res.status); if (res.status >= 400 || (Array.isArray(data.results) && data.results.some((r) => r.outcome !== "delivered"))) process.exitCode = 1; return; }
          if (data.results.length === 0) { console.log(`Nothing waiting for ${opts.for}.`); return; }
          // The receiver matches a repeat of an id only from a sender it can identify (sameIdReconciles); without one, the
          // advice is to check the receiver before sending again, never a promise of one row.
          const unproven = `its sender wasn't proven here, so ${data.receiver} can't match a repeat of it`;
          for (const r of data.results) {
            console.log(r.outcome === "delivered" ? `${r.qitemId}  delivered to ${data.receiver} as ${r.remoteQitemId}`
                + (r.sameIdReconciles === false ? ` (${unproven}: if a pull already took it, ${data.receiver} now has it twice)` : "")
              : r.outcome === "unknown" ? (r.sameIdReconciles === false
                ? `${r.qitemId}  outcome unknown (${r.detail}): still staged; ${unproven}, so check whether ${data.receiver} already has it before running this again`
                : `${r.qitemId}  outcome unknown (${r.detail}): still staged; run this again to send the same id, which ${data.receiver} resolves to the row it made`)
              : `${r.qitemId}  refused (${r.detail}): still staged`);
          }
          if (data.results.some((r) => r.outcome !== "delivered")) process.exitCode = 1;
        });
        return;
      }
      const params = new URLSearchParams();
      if (opts.for) params.set("for", opts.for);
      if (opts.state) params.set("state", opts.state);
      if (opts.limit) params.set("limit", String(opts.limit));
      if (opts.after) params.set("after", opts.after);
      await withReadClient(deps, async (client) => {
        if (await pullSenderNotLocal(client, opts.json ?? false)) return;
        const res = await client.get<Record<string, unknown>>(`/api/queue/pull/staged?${params.toString()}`);
        const data = (res.data ?? {}) as { error?: unknown; items?: unknown; nextAfter?: unknown };
        if (res.status === 404 && data.error !== "pull_receiver_unknown") {
          printResult(opts.json ?? false, { error: "pull_staging_unsupported", message: "This host's daemon does not support pull staging (it predates #3269)." }, 404);
          return;
        }
        if (opts.json || res.status >= 400 || !Array.isArray(data.items)) {
          printResult(opts.json ?? false, res.data, res.status);
          return;
        }
        const items = data.items as Array<{ qitemId: string; receiver: string; destinationSession: string; state: string; stagedAt: string; acceptedLocalQitemId?: string | null; summary?: string | null }>;
        if (items.length === 0) {
          console.log("Nothing staged.");
          return;
        }
        for (const i of items) {
          const state = i.state === "accepted" ? `accepted as ${i.acceptedLocalQitemId ?? "?"}` : `awaiting pull by ${i.receiver} since ${i.stagedAt}`;
          console.log(`${i.qitemId}  ${i.destinationSession}@${i.receiver}  ${state}${i.summary ? `  ${i.summary}` : ""}`);
        }
        if (typeof data.nextAfter === "string") console.log(`More rows may follow: add --after ${shellQuote(data.nextAfter)}`);
      });
    });

  cmd
    .command("staged-ack")
    .description("Clear staged rows a pull receiver accepted (run by `rig queue pull` over SSH; reads {acks} JSON on stdin)")
    .requiredOption("--for <host>", "The receiver (its registry id or hostId)")
    // Required, and unknown to an OpenRig whose acknowledgement doesn't check it: such a sender refuses the whole command.
    .requiredOption("--sender <hostId>", "The host id the listing reported: nothing is cleared unless this daemon still reports it")
    .option("--json", "JSON output for agents")
    .action(async (opts: { for: string; sender: string; json?: boolean }) => {
      const deps = getDeps();
      const raw = await (deps.readStdin ?? (async () => {
        // Whole buffers, decoded once: a multi-byte character split across two chunks stays one character.
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk as Buffer);
        return Buffer.concat(chunks).toString("utf8");
      }))();
      let parsed: { acks?: unknown } | undefined;
      try {
        parsed = JSON.parse(raw) as { acks?: unknown };
      } catch {
        parsed = undefined;
      }
      if (!parsed || !Array.isArray(parsed.acks)) {
        printResult(opts.json ?? false, { error: "stdin must be JSON {\"acks\": [{\"qitemId\", \"digest\", \"localQitemId\"}]}" }, 400);
        return;
      }
      if (!opts.sender.trim()) {
        printResult(opts.json ?? false, { error: "--sender is the host id the listing reported" }, 400);
        return;
      }
      await withClient(deps, async (client) => {
        if (await pullSenderNotLocal(client, opts.json ?? false)) return;
        // The v2 route: a daemon whose acknowledgement doesn't check the sender has no such route and answers 404.
        const res = await client.post<Record<string, unknown>>("/api/queue/pull/v2/ack", { for: opts.for, acks: parsed!.acks, expectedSenderHostId: opts.sender.trim() });
        const data = (res.data ?? {}) as { error?: unknown };
        if (res.status === 404 && data.error !== "pull_receiver_unknown") {
          printResult(opts.json ?? false, { error: "pull_staging_unsupported", message: "This host's daemon has no sender-checked acknowledgement (openrig.queue-pull/v2); nothing was cleared." }, 404);
          return;
        }
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("erase")
    .description("Erase queue rows in one exact scope: an account's rows, a list of ids, or the closed-work retention windows; a dry run unless --apply")
    .option("--members <file>", "Account deletion: the account's recorded session names (exact, departed seats included), one per line or a JSON array. Empty, with --rig, for an account rig that never had a session")
    .option("--rig <id>", "With --members: the account rig's id. Also erases the rig's own records that outlive it (events, snapshots, node and seat records); refused unless every member is a session of it")
    .option("--ids <file>", "These qitem ids, one per line or a JSON array; a report's qitems entries, or an erasure ledger's JSON lines, keep each one's action")
    .option("--action <action>", "With --ids: delete (default) removes each row and keeps only its id; scrub removes its content and keeps the row", enumArg(["delete", "scrub"]))
    .option("--routine", "Run this daemon's closed-work windows now (retention.closed_content_days, retention.closed_metadata_days)")
    .option("--apply", "Erase. Without it the command reports what would be erased and changes nothing")
    .option("--actor <session>", "Who is erasing, when OPENRIG_SESSION_NAME isn't set (recorded as a claimed identity)")
    .option("--json", "JSON output for agents")
    .addHelpText("after", [
      "",
      "Name exactly one scope. What each one erases:",
      "  --members  every row whose source and destination are both members, in any state, deleted with its transitions,",
      "             outbox and inbox copies, stream actions, events and audit rows; then member-to-member outbox and inbox",
      "             entries no row owns, and the members' stream items. OpenRig's own sessions (daemon@kernel, system:*)",
      "             belong to no account, so its wakes and notices to a member are erased too. A row with one member",
      "             endpoint and the other outside the account is reported under mixed and left untouched. With --rig,",
      "             also the rig's own events, snapshots and node and seat records.",
      "  --ids      the listed rows, deleted or scrubbed (a report's qitems entries keep their action); a deleted id",
      "             that's already gone keeps (or regains) its id marker.",
      "  --routine  closed rows (done, canceled, denied, handed-off) past the windows, aged from when they closed.",
      "A deleted row keeps only its id, and a create that reuses that id is refused (qitem_erased). A row a workflow still",
      "references is reported under gaps and left, and so, under --routine, is a row handed on or replaced whose work is",
      "open further down its handoffs (open-successor). Output is JSON: clean (true only when nothing was left), complete,",
      "qitems, mixed, gaps, alreadyAbsent, linked, unlinked and rig. Refusals: erase_scope_required, erase_scope_conflict,",
      "erase_members_invalid, erase_rig_invalid, erase_rig_mismatch, erase_rig_had_sessions, erase_rig_history_unknown,",
      "erase_ids_invalid, erase_action_invalid, erase_routine_off. A run that stops on an error returns what it",
      "committed, with error.stage, and exits 2.",
      "Reference: docs/reference/queue-erasure.md",
    ].join("\n"))
    .action(async (opts: { members?: string; rig?: string; ids?: string; action?: string; routine?: boolean; apply?: boolean; actor?: string; json?: boolean }) => {
      const list = (flag: string, path: string): unknown[] | undefined => {
        let text: string;
        try {
          text = fs.readFileSync(path, "utf8");
        } catch (err) {
          console.error(`--${flag} ${path}: can't be read (${err instanceof Error ? err.message : String(err)}). Nothing was erased.`);
          process.exitCode = 1;
          return undefined;
        }
        if (text.trimStart().startsWith("[")) {
          try {
            const parsed: unknown = JSON.parse(text);
            if (Array.isArray(parsed)) return parsed;
          } catch { /* reported below */ }
          console.error(`--${flag} ${path}: not a JSON array. Nothing was erased.`);
          process.exitCode = 1;
          return undefined;
        }
        // One entry per line: a plain id or session, or (an erasure ledger's line) a JSON object.
        const entries: unknown[] = [];
        for (const line of text.split(/\r?\n/).map((entry) => entry.trim()).filter((entry) => entry.length > 0 && !entry.startsWith("#"))) {
          if (!line.startsWith("{")) {
            entries.push(line);
            continue;
          }
          try {
            entries.push(JSON.parse(line));
          } catch {
            console.error(`--${flag} ${path}: a line isn't valid JSON (${line.slice(0, 60)}). Nothing was erased.`);
            process.exitCode = 1;
            return undefined;
          }
        }
        return entries;
      };
      const body: Record<string, unknown> = { apply: opts.apply === true };
      if (opts.members !== undefined) {
        const members = list("members", opts.members);
        if (!members) return;
        body.members = members;
      }
      // Sent as given: the daemon refuses a rig without members (erase_rig_invalid), never drops it.
      if (opts.rig !== undefined) body.rig = opts.rig;
      if (opts.ids !== undefined) {
        const ids = list("ids", opts.ids);
        if (!ids) return;
        body.ids = ids;
        if (opts.action) body.action = opts.action;
      }
      if (opts.routine) body.routine = true;
      if (!readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME")) {
        if (!opts.actor) {
          console.error("OPENRIG_SESSION_NAME is not set and --actor wasn't given, so there's no one to record as erasing. Nothing was erased.");
          process.exitCode = 1;
          return;
        }
        body.actorSession = opts.actor;
      }
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>("/api/queue/erase", body);
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  // ---- Inbox subcommands ----

  cmd
    .command("inbox-drop <destinationSession>")
    .description("Drop a mailbox-style entry into a destination's inbox")
    // P18: the sender is derived from the seat env (X-OpenRig-Session, stamped by the transport), not a
    // flag. --sender is deprecated + IGNORED (kept optional so existing callers don't break).
    .option("--sender <session>", "(deprecated, ignored) sender is derived from the authenticated seat env")
    .option("--body <text>", "Inbox body inline (use - to read from stdin; mutually exclusive with --body-file).")
    .option("--body-file <path>", "Read the inbox body from a file path (use - for stdin; mutually exclusive with --body). Kills the backtick-shell-corruption class.")
    .option("--tags <tags>", "Comma-separated tags")
    .option("--urgency <urgency>", "routine | urgent | critical", "routine")
    .option("--audit <pointer>", "Audit pointer reference")
    .option("--id <inboxId>", "Idempotent inbox_id")
    .option("--json", "JSON output for agents")
    .action(async (destinationSession: string, opts: {
      sender?: string; // P18: deprecated + ignored (sender derived from the seat env)
      body?: string;
      bodyFile?: string;
      tags?: string;
      urgency: string;
      audit?: string;
      id?: string;
      json?: boolean;
    }) => {
      // slice-08 OPR.0.4.7.8 — inbox-drop ALWAYS resolves body through the
      // shipped resolveQueueBody (no source-body default here): neither and
      // both reject BEFORE daemon contact; --body -/--body-file - read stdin.
      let resolvedBody: string;
      try {
        resolvedBody = await resolveQueueBody({ body: opts.body, bodyFile: opts.bodyFile });
      } catch (err) {
        emitBodyResolveError(err as Error & { fact?: string; consequence?: string; action?: string }, opts.json ?? false);
        return;
      }
      const deps = getDeps();
      const tags = opts.tags ? opts.tags.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      await withClient(deps, async (client) => {
        // P18: the sender is the transport-derived identity header (stamped once by DaemonClient from
        // the seat env), NOT a body claim/flag — the daemon ignores any body-supplied sender.
        const res = await client.post<unknown>("/api/queue/inbox/drop", {
          inboxId: opts.id,
          destinationSession,
          body: resolvedBody,
          tags,
          urgency: opts.urgency,
          auditPointer: opts.audit,
        });
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("inbox-absorb <inboxId>")
    .description("Absorb a pending inbox entry into the receiver's main queue")
    .requiredOption("--receiver <session>", "Receiver session (must match destination)")
    .option("--json", "JSON output for agents")
    .action(async (inboxId: string, opts: { receiver: string; json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>(`/api/queue/inbox/${encodeURIComponent(inboxId)}/absorb`, {
          receiverSession: opts.receiver,
        });
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("inbox-deny <inboxId>")
    .description("Deny a pending inbox entry with a recorded reason")
    .requiredOption("--receiver <session>", "Receiver session (must match destination)")
    .requiredOption("--reason <text>", "Reason for denial")
    .option("--json", "JSON output for agents")
    .action(async (inboxId: string, opts: { receiver: string; reason: string; json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>(`/api/queue/inbox/${encodeURIComponent(inboxId)}/deny`, {
          receiverSession: opts.receiver,
          reason: opts.reason,
        });
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("inbox-pending <destinationSession>")
    .description("List pending inbox entries for a destination seat")
    .option("--json", "JSON output for agents")
    .action(async (destinationSession: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      const params = new URLSearchParams({ destinationSession });
      await withReadClient(deps, async (client) => {
        const res = await client.get<unknown>(`/api/queue/inbox/pending?${params.toString()}`);
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  // ---- Outbox subcommands ----

  cmd
    .command("outbox-record")
    .description("Record an outbound dispatch in the sender's outbox")
    .option("--sender <session>", "(deprecated, ignored) the sender is derived from the seat env (X-OpenRig-Session); P21 I3 made the outbox-record route derive it from the transport header")
    .requiredOption("--destination <session>", "Destination session")
    .option("--body <text>", "Outbox body inline (use - to read from stdin; mutually exclusive with --body-file).")
    .option("--body-file <path>", "Read the outbox body from a file path (use - for stdin; mutually exclusive with --body). Kills the backtick-shell-corruption class.")
    .option("--tags <tags>", "Comma-separated tags")
    .option("--urgency <urgency>", "routine | urgent | critical", "routine")
    .option("--audit <pointer>", "Audit pointer reference")
    .option("--id <outboxId>", "Idempotent outbox_id")
    .option("--json", "JSON output for agents")
    .action(async (opts: {
      sender?: string;
      destination: string;
      body?: string;
      bodyFile?: string;
      tags?: string;
      urgency: string;
      audit?: string;
      id?: string;
      json?: boolean;
    }) => {
      // slice-08 OPR.0.4.7.8 — outbox-record ALWAYS resolves body through the
      // shipped resolveQueueBody (no source-body default): neither and both
      // reject BEFORE daemon contact; --body -/--body-file - read stdin.
      let resolvedBody: string;
      try {
        resolvedBody = await resolveQueueBody({ body: opts.body, bodyFile: opts.bodyFile });
      } catch (err) {
        emitBodyResolveError(err as Error & { fact?: string; consequence?: string; action?: string }, opts.json ?? false);
        return;
      }
      // P21 I3 reconcile: the sender is DERIVED from the seat env (X-OpenRig-Session) — --sender
      // deprecated + ignored, no body senderSession. Verify the env or the daemon returns 400 actor_required (no seat identity to record; P18 retired the 401 refusal).
      if (!requireSeatSession("sender")) return;
      const deps = getDeps();
      const tags = opts.tags ? opts.tags.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>("/api/queue/outbox/record", {
          outboxId: opts.id,
          destinationSession: opts.destination,
          body: resolvedBody,
          tags,
          urgency: opts.urgency,
          auditPointer: opts.audit,
        });
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("outbox-list [senderSession]")
    .description("List a seat's sent messages (its send log on this machine), newest first; with --rig, a rig's messages sent from or "
      + "to its seats. A completed message keeps its text for retention.send_log_text_days (default 90); to keep messages that "
      + "matter, save this list first on each machine, once for each seat or rig, for example: "
      + "rig queue outbox-list --rig <rig> --limit -1 --json > <rig>-messages.json")
    .option("--rig <rig>", "List the messages sent from or to this rig's seats on this machine (any address ending in @<rig>, ignoring case), instead of one seat's")
    .option("--limit <n>", "Result limit (-1 for all)", "100")
    .option("--json", "JSON output for agents")
    .action(async (senderSession: string | undefined, opts: { rig?: string; limit: string; json?: boolean }) => {
      if (!senderSession === !opts.rig) {
        console.error("Name one seat, or a rig with --rig.");
        process.exitCode = 1;
        return;
      }
      const deps = getDeps();
      const params = new URLSearchParams({ ...(senderSession ? { senderSession } : { rig: opts.rig! }), limit: opts.limit });
      await withReadClient(deps, async (client) => {
        const res = await client.get<unknown>(`/api/queue/outbox/list?${params.toString()}`);
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  return cmd;
}
