// OPR.0.5.6.24 F-14 — the parked-owner consumer.
//
// A diagnosis with zero consumers is a gate beside an open door. This policy is
// the ONE bounded consumer of the shipped parked derivation: ONE rig-level
// supervisor job per rig (anchor `parked-owner-consumer@<rigName>`), diagnosing
// the WHOLE rig through the same derivation `rig parked` serves and sending ONE
// wake to the first eligible parked or activity-unknown owner per evaluation.
// The S01 ladder owns retries/escalation; the watchdog engine owns scheduling.
//
// Row notes describe attempts and preserve positive prompt-refusal recovery. They
// do not veto an undelivered reminder. Recorded success and actual prompt holds
// still apply. A typed quota refusal waits for admission or obligation changes while existing recovery keeps custody.
// The engine owns cadence; attempts rotate eligible owners. After a reminder was typed and
// sent to the occupant running as an owner, that owner gets no other one for
// context.owner_min_interval_s (an hour by default); the next one names every obligation
// still open, with the ones new since the last.
//
// One-oracle law (mini-req 2): the parked verdict, held-health classification,
// indeterminate arm, and obligation join all come from diagnoseRigParked — this
// module re-derives nothing and never reads raw per-runtime evidence.

import { createHash, randomUUID } from "node:crypto";
import { parse as parseYaml } from "yaml";
import type { Policy, PolicyJob, PolicyEvaluation } from "./types.js";
import { BACKGROUND_SHELL_GRACE_MINUTES } from "../queue-pickup.js";
import type { SeatReminder } from "./seat-pool.js";
import { deliveryReachedSeat, historyRecordedAt, type WatchdogHistoryEntry } from "../watchdog-history-log.js";
import { runSyncSiteWhenSlow } from "../sync-site-wrap.js";
import { blockerLoopLines, type ParkWakeDiagnosis } from "../parked-query.js";
import type { DependencyWaitView } from "../queue-waiting.js";
import { parkContinuationPreview } from "../park-wake-text.js";

/** Structural view of the shipped SeatParkedDiagnosis (parked-query.ts). */
export interface ParkedSeatDiagnosisView {
  seatNodeId?: string;
  sessionName: string;
  parked: boolean | "indeterminate";
  /** `since`: when the seat's arbitrated state last changed, so for a stopped seat, when it began waiting. */
  activity: {
    value: string; needsInput: { count: number; reason: string | null }; since?: string | null;
    /** #2661 (b): a live background shell, first seen at observedAt. */
    backgroundWork?: { observedAt: string } | null;
  };
  obligations: {
    complete?: boolean;
    items: Array<{ qitemId: string; state: string; summary: string | null }>;
    /** `wake.blockerLoop` (#4712): the row's blocker waits in a loop of rows blocked on each other. */
    held: Array<{ qitemId: string; healthy: boolean; blockedOn?: string | null; wake?: ParkWakeDiagnosis | null }>;
  };
}

export interface RowTransitionView {
  ts: string;
  transitionNote: string | null;
  /** Who wrote the transition and the row state it records. A view without them can't show that a
   *  row is unchanged, so a repeat wake is never withheld on its account. */
  actorSession?: string;
  state?: string;
  /** The persisted transition order (global across rows); orders changes that share a millisecond. */
  transitionId?: number;
}

export interface ParkedOwnerConsumerDeps {
  /** The shipped rig-scoped diagnosis (diagnoseRigParked), adapter-constructed. */
  diagnoseRig: (rigName: string) => { seats: ParkedSeatDiagnosisView[] } | null;
  /** Fresh single-seat diagnosis (diagnoseSeatParked) for rechecking row states and hold health after yields. */
  diagnoseSeat?: (seat: { seatNodeId: string; sessionName: string }) => ParkedSeatDiagnosisView | null;
  /** Bounded outcomes for rotation and best-effort reporting; missing history cannot veto input. */
  history: {
    listForJob: (jobId: string, limit: number) => WatchdogHistoryEntry[];
    countForJob: (jobId: string) => number;
    /** The job's newest send to one seat that was typed and submitted (status `ok`, result `accepted`) to that
     *  occupant generation, however many other rows came after it. Without it, the owner's minimum interval finds no
     *  earlier reminder and holds nothing back. */
    latestAcceptedSendTo?: (
      jobId: string,
      targetSession: string,
      occupantGeneration: string,
      opts?: { excludeReminderKind?: string },
    ) => WatchdogHistoryEntry | null;
    /** Whether the job recorded an attempt to one seat refused at a prompt after the given history row, to that occupant
     *  or to one the attempt didn't record. Without it, a refusal is looked for only on the seat's open rows and the
     *  last reminder's. */
    refusedAttemptSince?: (jobId: string, targetSession: string, afterHistoryId: string, occupantGeneration: string | null) => boolean;
  };
  /** The durable row-side surfaces (queue repository, adapter-wired). */
  rows: {
    listTransitions: (qitemId: string) => RowTransitionView[];
    /** Best-effort state-preserving attempt note. Failure is not a transport refusal. */
    appendNote: (qitemId: string, note: string) => { ok: boolean };
    /** Several notes on one row, written together and only while the row is live; returns how many were written. A row
     *  closing thousands of episodes reads its long history once instead of once per note. Without it, appendNote per note. */
    appendNotes?: (qitemId: string, notes: string[]) => number;
    /** Lands a failed wake in the ladder's native vocabulary (last_nudge_result). */
    recordNudgeResult: (qitemId: string, result: string) => void;
    /** FRESH open-obligation ids for a seat at the send boundary (B1 recheck). */
    listOpenIds: (destinationSession: string) => string[];
    /** Existing delivery/recovery ownership; does not change the parked diagnosis. */
    recoveryOwnsWake?: (qitemId: string) => boolean;
    /** The same answer as recoveryOwnsWake for all of a seat's rows at once, the ids it owns: one read pass for the
     *  whole set instead of one per row. Preferred when present. */
    recoveryOwnedAmong?: (qitemIds: string[]) => ReadonlySet<string>;
    /** recoveryOwnedAmong with each owned row's owner, in the same pass: a recovery row, or the wake ladder's own retry and
     *  confirmation with no recovery row. The skip names the owner it read. Preferred over recoveryOwnedAmong when present;
     *  absent, the skip keeps its recovery wording. */
    recoveryOwnersAmong?: (qitemIds: string[]) => ReadonlyMap<string, "recovery" | "ladder">;
    /** #4502: the seat's rows an active seat pool whose model the seat is acts on: those inside its dispatch window and,
     *  while the pool is not draining and has a live agent within `max`, those it owns by its tag whatever its capacity;
     *  past the window, only until an agent has been free for a whole evaluation or a few more evaluations have passed.
     *  A row the last reminder to the seat's occupant named (`lastReminder`) isn't owned again in the same wait.
     *  They are left out of the reminder. Without it, or when it throws, every row counts. */
    inPoolDispatchWindow?: (sessionName: string, qitemIds: string[], lastReminder: () => SeatReminder | null) => ReadonlySet<string>;
    /** #5289: direct wait on another open agent task, projected from the existing waiting view. Absent keeps prior behavior. */
    readDependencyWait?: (qitemId: string) => DependencyWaitView | null;
  };
  /** Optional attempt provenance; the transport still binds the actual recipient. */
  occupantGeneration?: (sessionName: string) => string | null;
  /** The same enforcer's owed turn-boundary/restore/audit state, not an idle-time inference. */
  hasPendingPostCompactStage?: (sessionName: string) => boolean;
  /** The seat's agent is signed out of its provider (provider_auth_error, nothing newer since): a reminder typed now only
   *  fails at once. Only a positive result holds it; absent or unreadable reminds as before. */
  seatSignedOut?: (sessionName: string) => boolean;
  /** Existing bound-terminal authority; only a positive result excludes automated reminders. */
  isTerminalSeat?: (sessionName: string) => boolean;
  /** The seat's typing guard is at queue-only (#3076): a person types there, so nothing is typed; its open rows already
   *  are the reminder in its queue. */
  isQueueOnlySeat?: (sessionName: string) => boolean;
  /** #3315: the seat's tmux server does not answer (the queue's delivery hold). Nothing is reserved or attempted until
   *  it answers again; the reminder stays owed. */
  terminalServerUnreachable?: (sessionName: string) => boolean;
  /** Opaque current node/guard revision/retained quota inputs, not a parked-state oracle. */
  retentionState?: (sessionName: string) => string | null;
  /** The clock the waiting grace is measured on; the wall clock when absent. */
  now?: () => number;
  /** #2661 (b): how long a live background shell defers the reminder; BACKGROUND_SHELL_GRACE_MINUTES when absent. */
  backgroundShellGraceMs?: number;
  /** A delivered reminder whose rows are still pending and unclaimed past PARKED_OWNER_ESCALATE_AFTER_MS: tell someone who can
   *  act, once per episode. Returns who was told; nothing is held, refused or re-sent to the seat. */
  escalateUnclaimed?: (input: { seat: string; qitemIds: string[]; deliveredAt: string; episodeKey: string; nextReminderAt?: string }) => Promise<string[]>;
}

export const PARKED_OWNER_POLICY_NAME = "parked-owner-consumer";
/** The slow-operations site of one evaluation. */
export const PARKED_OWNER_EVALUATE_SITE = "parked_owner.evaluate";
/** A seat that just handed work off or asked a person has only started waiting (#1933): its first reminder waits
 *  until its arbitrated waiting state has been unchanged this long. A seat at a prompt gets no grace. */
export const PARKED_OWNER_IDLE_GRACE_MS = 5 * 60_000;
/** How long a delivered reminder's rows may stay pending and unclaimed, with the seat idle and nothing changed, before
 *  someone who can act is told. */
export const PARKED_OWNER_ESCALATE_AFTER_MS = 15 * 60_000;

/** Stable per-rig registration anchor: member@rig shape, policy name as slug. */
export function makeRigAnchor(rigName: string): string {
  return `${PARKED_OWNER_POLICY_NAME}@${rigName}`;
}

export function rigFromAnchor(targetSession: string): string {
  return targetSession.startsWith(`${PARKED_OWNER_POLICY_NAME}@`)
    ? targetSession.slice(PARKED_OWNER_POLICY_NAME.length + 1)
    : targetSession;
}

/** The job context key: the minimum seconds between this job's reminders to one owner. A number sets it for every
 *  owner; an object (owner session -> seconds) sets it per owner, the others keeping the default. 0 turns it off. */
export const OWNER_MIN_INTERVAL_KEY = "owner_min_interval_s";
/** The minimum interval of an owner the job's context doesn't set. */
export const DEFAULT_OWNER_MIN_INTERVAL_S = 3600;

/** An interval in the words the reminder uses: hours when it is whole hours, minutes when whole minutes. */
export function intervalWords(seconds: number): string {
  if (seconds % 3600 === 0) return `every ${seconds / 3600} h`;
  if (seconds % 60 === 0) return `every ${seconds / 60} min`;
  return `every ${seconds} s`;
}

const validInterval = (seconds: unknown): seconds is number => typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0;

/** The valid part of context.owner_min_interval_s: a number of seconds that is not negative, or an object keeping
 *  only such entries; anything else is not set (null). */
function ownerMinIntervalSetting(context: Record<string, unknown> | null | undefined): number | Record<string, number> | null {
  const raw = context?.[OWNER_MIN_INTERVAL_KEY];
  if (validInterval(raw)) return raw;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const kept = Object.entries(raw).filter((entry): entry is [string, number] => validInterval(entry[1]));
  return kept.length === 0 ? null : Object.fromEntries(kept);
}

/** One owner's minimum interval in seconds (0: none), from the job's context or the default. */
export function ownerMinInterval(context: Record<string, unknown> | null | undefined, owner: string): number {
  const setting = ownerMinIntervalSetting(context);
  if (typeof setting === "number") return setting;
  return setting !== null && Object.hasOwn(setting, owner) ? setting[owner]! : DEFAULT_OWNER_MIN_INTERVAL_S;
}

/** The spec the daemon ensures for a rig's job. The ensure rewrites the spec on every start, so an operator's
 *  owner_min_interval_s in the prior spec is carried over (only its valid part); everything else is the default. */
export function parkedOwnerSpecYaml(rigName: string, priorSpecYaml?: string | null): string {
  const spec = `policy: ${PARKED_OWNER_POLICY_NAME}\ntarget:\n  session: ${makeRigAnchor(rigName)}\ncontext:\n  rig: ${rigName}\n`;
  let prior: unknown = null;
  try { prior = priorSpecYaml ? parseYaml(priorSpecYaml) : null; } catch { /* an unreadable prior spec keeps nothing */ }
  const context = prior !== null && typeof prior === "object" ? (prior as { context?: unknown }).context : null;
  const kept = ownerMinIntervalSetting(context !== null && typeof context === "object" ? context as Record<string, unknown> : null);
  return kept === null ? spec : `${spec}  ${OWNER_MIN_INTERVAL_KEY}: ${JSON.stringify(kept)}\n`;
}

// ── The row-note contract (stable prefixes; parsed here and queried by the S01
//    ladder arm via the NUDGE_FAIL prefix on last_nudge_result) ──
/** #4712: the reminder names each held row whose blocker waits in a loop, and how to break it. */
function loopNote(held: ParkedSeatDiagnosisView["obligations"]["held"]): string {
  const lines = blockerLoopLines(held.map((h) => ({ qitemId: h.qitemId, blockedOn: h.blockedOn, wake: h.wake ?? null })));
  return lines.length === 0 ? ""
    : `${lines.join(" ")} Close one row in the loop, or re-park it (rig queue block <id> --on <the work it waits for>). `;
}

export const RESERVE_PREFIX = "parked-owner wake reserved:";
export const CLOSE_PREFIX = "parked-owner episode closed:";
export const REFUSED_PREFIX = "parked-owner wake delivery refused:";
export const FAILED_PREFIX = "parked-owner wake delivery failed:";
/** A recorded ok wake to the same known occupant waits for a change to its obligations. */
export const DELIVERED_PREFIX = "parked-owner wake delivered:";
export const NUDGE_FAIL_PREFIX = "failed: parked-owner wake delivery";
/** A queue-only seat's reminder, held on purpose (#3076): neither a delivery nor a failure. */
export const HELD_PREFIX = "parked-owner wake held:";
/** The once-per-episode notice that a delivered reminder's rows are still unclaimed. */
export const ESCALATED_PREFIX = "parked-owner escalated:";
export const DEPENDENCY_WAIT_REMINDER_KIND = "dependency-wait";
/** Dedicated row-note prefixes for #5289 dependency-wait reminders, separate from ordinary parked-owner wakes
 *  so healthy waiting rows never enter parked-owner prompt-refusal or wake-ladder recovery. */
export const DEPENDENCY_WAIT_DELIVERED_PREFIX = "dependency-wait reminder delivered:";
export const DEPENDENCY_WAIT_UNCONFIRMED_PREFIX = "dependency-wait reminder attempted (unconfirmed):";
export const DEPENDENCY_WAIT_FAILED_PREFIX = "dependency-wait reminder failed:";
export const DEPENDENCY_WAIT_HELD_PREFIX = "dependency-wait reminder held:";
const DEPENDENCY_WAIT_KEY_MARKER = "|wait:";
const DEPENDENCY_WAIT_NOTE_PREFIXES = [
  DEPENDENCY_WAIT_DELIVERED_PREFIX,
  DEPENDENCY_WAIT_UNCONFIRMED_PREFIX,
  DEPENDENCY_WAIT_FAILED_PREFIX,
  DEPENDENCY_WAIT_HELD_PREFIX,
] as const;
const PARKED_OWNER_NOTE_PREFIXES = [
  RESERVE_PREFIX,
  CLOSE_PREFIX,
  REFUSED_PREFIX,
  FAILED_PREFIX,
  DELIVERED_PREFIX,
] as const;
/** Skipped-seat reasons that represent steady quiet states; when every skipped seat in a scan is in this set,
 *  the evaluation stays quiet instead of recording per-scan history noise. */
const QUIET_SKIPPED_SEAT_REASONS: ReadonlyMap<string, string> = new Map([
  ["queue-only-seat-unchanged", "queue_only_seat_unchanged"],
  ["dependency-wait-unchanged", "dependency_wait_unchanged"],
  ["terminal-server-unreachable", "terminal-server-unreachable"],
]);
const QUEUE_ONLY_NO_INPUT = "; code queue_only_seat; input not_reached;";
const QUOTA_NO_INPUT = "; code retained_quota_full; input not_reached;";
const TERMINAL_NO_INPUT = "; code terminal_seat; input not_reached;";
export const PARKED_OWNER_COMPACTION_PENDING = "[managed-compaction-pending] Parked-owner reminder deferred until the existing post-compact stages clear.";

/** Only the transport's interactive-prompt refusal counts — a generic failed
 *  delivery is never mislabeled refused. Literal source:
 *  session-transport.ts:1045 `Refused: '<name>' is at an interactive prompt`. */
export function isRefusedInteractive(deliveryReason: unknown): boolean {
  return (
    typeof deliveryReason === "string" &&
    deliveryReason.startsWith("Refused:") &&
    deliveryReason.includes("interactive prompt")
  );
}

function idsHashOf(sortedIds: string[]): string {
  return createHash("sha256").update(sortedIds.join(",")).digest("hex").slice(0, 16);
}

function generationOfNote(t: RowTransitionView | undefined): string | null {
  return t?.transitionNote?.match(/; generation ([^;\s]+);/)?.[1] ?? null;
}

function waitFingerprintOfNote(note: string | null | undefined): string | null {
  return note?.match(/; wait ([0-9a-f]+)(?:;|$)/)?.[1] ?? null;
}

function attemptAtOfNote(note: string | null | undefined): number | null {
  const iso = note?.match(/; at ([^;\s]+)(?:;|$)/)?.[1];
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function retentionStateOfNote(note: string | null | undefined): string | null {
  return note?.match(/; retention-state ([^;\s]+);/)?.[1] ?? null;
}

function inputMayHaveLanded(phase: unknown): phase is "written" | "attempted" {
  return phase === "written" || phase === "attempted";
}

/** Identity of one unchanged open-task wait (#5289): waiting row, dependency task, and trimmed recorded
 *  continuation. Excludes park-transition boundaries, dependency activity, and open state so re-parking on the
 *  same dependency/continuation or activity changes alone never re-trigger. */
function dependencyWaitFingerprint(wait: DependencyWaitView): string {
  const continuation = wait.continuation?.trim() ?? "";
  return createHash("sha256")
    .update(JSON.stringify([wait.qitemId, wait.dependency.qitemId, continuation]))
    .digest("hex")
    .slice(0, 16);
}

/** Whether a dependency-wait reminder for this exact wait fingerprint already reached this occupant or may have
 *  typed input into its pane (`ok`, queue-only, or `inputPhase` `written`/`attempted`). Checks durable row notes
 *  first and falls back to recent history so a transient note-write failure still avoids duplicate sends. */
function isDependencyWaitSent(
  transitions: RowTransitionView[],
  recent: WatchdogHistoryEntry[],
  seat: string,
  generation: string | null,
  qitemId: string,
  fp: string,
): boolean {
  const keyPrefix = `${seat}${DEPENDENCY_WAIT_KEY_MARKER}`;
  for (const t of transitions) {
    const note = t.transitionNote;
    if (!note) continue;
    if (!note.startsWith(DEPENDENCY_WAIT_DELIVERED_PREFIX) && !note.startsWith(DEPENDENCY_WAIT_UNCONFIRMED_PREFIX)) continue;
    const key = keyOfPrefixedNote(note, DEPENDENCY_WAIT_NOTE_PREFIXES);
    if (!key || !key.startsWith(keyPrefix)) continue;
    if ((generation === null || generationOfNote(t) === generation) && waitFingerprintOfNote(note) === fp) {
      return true;
    }
  }
  for (const e of recent) {
    if (e.deliveryTargetSession !== seat || !e.deliveryStatus) continue;
    const n = e.evaluationNotes ?? {};
    if (n["reminderKind"] !== DEPENDENCY_WAIT_REMINDER_KIND) continue;
    if (!deliveryReachedSeat(e.deliveryStatus) && !inputMayHaveLanded(n["deliveryInputPhase"])) continue;
    if (generation !== null && n["occupantGeneration"] !== generation) continue;
    const fps = n["waitFingerprints"];
    if (fps && typeof fps === "object" && !Array.isArray(fps) && (fps as Record<string, unknown>)[qitemId] === fp) {
      return true;
    }
  }
  return false;
}

/** Newest timestamp of a failed-before-input or retained/held dependency-wait attempt for this seat and occupant,
 *  used to pace retries by `owner_min_interval_s` instead of retrying on every scan. */
function latestDependencyWaitRetryAttemptAt(
  seat: string,
  generation: string | null,
  waits: Array<{ transitions: RowTransitionView[] }>,
  recent: WatchdogHistoryEntry[],
): number | null {
  const keyPrefix = `${seat}${DEPENDENCY_WAIT_KEY_MARKER}`;
  let latest: number | null = null;
  const consider = (ms: number | null) => {
    if (ms !== null && Number.isFinite(ms) && (latest === null || ms > latest)) latest = ms;
  };
  for (const { transitions } of waits) {
    for (const t of transitions) {
      const note = t.transitionNote;
      if (!note) continue;
      if (!note.startsWith(DEPENDENCY_WAIT_FAILED_PREFIX) && !note.startsWith(DEPENDENCY_WAIT_HELD_PREFIX)) continue;
      if (note.includes(QUEUE_ONLY_NO_INPUT) || note.includes(QUOTA_NO_INPUT) || note.includes(TERMINAL_NO_INPUT)) continue;
      const key = keyOfPrefixedNote(note, DEPENDENCY_WAIT_NOTE_PREFIXES);
      if (!key || !key.startsWith(keyPrefix)) continue;
      const noteGen = generationOfNote(t);
      if (generation !== null && noteGen !== null && noteGen !== generation) continue;
      consider(attemptAtOfNote(note) ?? Date.parse(t.ts));
    }
  }
  for (const e of recent) {
    if (e.deliveryTargetSession !== seat || !e.deliveryStatus) continue;
    const n = e.evaluationNotes ?? {};
    if (n["reminderKind"] !== DEPENDENCY_WAIT_REMINDER_KIND) continue;
    if (deliveryReachedSeat(e.deliveryStatus) || inputMayHaveLanded(n["deliveryInputPhase"])) continue;
    if (e.deliveryStatus !== "retained" && e.deliveryStatus !== "failed") continue;
    if (n["deliveryInputPhase"] === "not_reached"
      && (n["deliveryCode"] === "retained_quota_full" || n["deliveryCode"] === "terminal_seat")) continue;
    const reason = String(n["deliveryReason"] ?? "");
    if (reason.includes(PARKED_OWNER_COMPACTION_PENDING)) continue;
    const entryGen = typeof n["occupantGeneration"] === "string" ? n["occupantGeneration"] : null;
    if (generation !== null && entryGen !== null && entryGen !== generation) continue;
    consider(historyRecordedAt(e.historyId) ?? Date.parse(e.evaluatedAt));
  }
  return latest;
}

function formatDependencyWaitActivity(dep: DependencyWaitView["dependency"]): string {
  if (dep.needsInput.count > 0) {
    return `${dep.activity} (needs input${dep.needsInput.reason ? `: ${dep.needsInput.reason}` : ""})`;
  }
  return dep.activity;
}

function formatDependencyWaitMessage(waits: DependencyWaitView[], allWorkNamed: boolean, deeperChainUnavailable: boolean): string {
  const lines = waits.map((w) => {
    const title = w.summary?.trim() ? ` (${w.summary.trim().replace(/\s+/g, " ")})` : "";
    const recorded = w.continuation?.trim();
    const continuation = recorded ? parkContinuationPreview(w.qitemId, recorded) : "Recorded continuation: none recorded";
    return `- ${w.qitemId}${title}: waiting on ${w.dependency.qitemId}`
      + ` (state: ${w.dependency.state}; assigned to ${w.dependency.owner}, activity: ${formatDependencyWaitActivity(w.dependency)});`
      + ` ${continuation}`;
  });
  const plural = waits.length > 1;
  const header = allWorkNamed
    ? `You are idle while your only work is waiting on ${plural ? `${waits.length} open tasks` : "another open task"}:`
    : `You are idle with no actionable work; ${plural ? `${waits.length} held tasks are` : "this held task is"} waiting on ${plural ? "other open tasks" : "another open task"}:`;
  const unchangedClause = plural
    ? "None of the tasks, dependencies, or required reviews were changed"
    : "Neither task, the dependency, nor any required review was changed";
  return `${header}\n`
    + `${lines.join("\n")}\n`
    + (deeperChainUnavailable ? "The deeper dependency chain could not be checked. " : "")
    + `Can anything go ahead while ${plural ? "these dependencies remain" : "this dependency remains"}? `
    + `Leave everything waiting if not — you decide. `
    + `${unchangedClause}; this reminder is sent once per occupant while the wait is unchanged. `
    + `If an unreadable occupant identity becomes known, one more reminder may be sent.`;
}

/** The key sits immediately after the prefix, delimited by ';', ' (' or EOL —
 *  anchored on the prefix so body words can never masquerade as the key. */
function keyOfPrefixedNote(note: string, prefixes: readonly string[]): string | null {
  for (const prefix of prefixes) {
    if (!note.startsWith(prefix)) continue;
    const rest = note.slice(prefix.length).trim();
    const m = rest.match(/^([^;()]+?)(?:;|\s*\(|$)/);
    return m ? m[1]!.trim() : null;
  }
  return null;
}

function keyOfNote(note: string): string | null {
  return keyOfPrefixedNote(note, PARKED_OWNER_NOTE_PREFIXES);
}

/** The current machine-authored failure only: free-text suffixes never establish no-input. */
export function currentParkedOwnerNoInputFailure(transitions: RowTransitionView[]):
  { code: "retained_quota_full" | "terminal_seat"; ts: string; transitionId?: number } | null {
  const reserve = [...transitions].reverse().find(t => t.transitionNote?.startsWith(RESERVE_PREFIX));
  const key = reserve?.transitionNote && keyOfNote(reserve.transitionNote);
  if (!key || !openKeysOnRow(transitions).includes(key)) return null;
  for (const t of [...transitions].reverse()) {
    // A later held note (the seat turned queue-only, #3076) supersedes an earlier refusal: input there stops by the level.
    if (t.transitionNote?.startsWith(HELD_PREFIX)) return null;
    if (t.transitionNote?.startsWith(`${FAILED_PREFIX} ${key}${QUOTA_NO_INPUT}`)) return { code: "retained_quota_full", ts: t.ts, transitionId: t.transitionId };
    if (t.transitionNote?.startsWith(`${FAILED_PREFIX} ${key}${TERMINAL_NO_INPUT}`)) return { code: "terminal_seat", ts: t.ts, transitionId: t.transitionId };
  }
  return null;
}

/** Whether what the seat holds changed after `since`: on any of the rows, a transition by the seat
 *  itself or a state change. Notes by other seats and system bookkeeping (this consumer's own
 *  reserve and close notes) aren't changes. A transition the view can't attribute counts as one, and
 *  so does a state with no baseline state to compare it with. */
function changedSince(listTransitions: (qitemId: string) => RowTransitionView[], ids: string[], seat: string, since: { ts: string; transitionId?: number }): boolean {
  for (const id of ids) {
    let prior: string | undefined;
    for (const t of listTransitions(id)) {
      // The reserve and everything before it set the baseline state. Transition order decides when the
      // view carries it, since two transitions can share a millisecond.
      const atOrBefore = since.transitionId !== undefined && t.transitionId !== undefined ? t.transitionId <= since.transitionId : t.ts <= since.ts;
      if (atOrBefore) { prior = t.state; continue; }
      if (t.actorSession === undefined || t.state === undefined || t.actorSession === seat) return true;
      if (prior !== t.state) return true;
    }
  }
  return false;
}

/** Every open reserve key on a row, across all obligation-set hashes — the set a
 *  not-parked observation must close. */
function openKeysOnRow(transitions: RowTransitionView[]): string[] {
  // One pass over the row, newest first. A row a seat holds for a long time collects a reserve per reminder, and
  // its history can run to thousands of open keys: a list lookup per key made this quadratic in them.
  const closed = new Set<string>();
  const open = new Set<string>();
  for (let i = transitions.length - 1; i >= 0; i--) {
    const note = transitions[i]!.transitionNote ?? "";
    const key = keyOfNote(note);
    if (!key) continue;
    if (note.startsWith(CLOSE_PREFIX)) closed.add(key);
    else if (note.startsWith(RESERVE_PREFIX) && !closed.has(key)) open.add(key);
  }
  return [...open];
}

/** Each open key's oldest refusal and oldest reserve, read in one pass over the row rather than one per key. */
function openRefusalEpisodes(transitions: RowTransitionView[]):
  Array<{ key: string; ids: string[]; refusedAt: string; note: string; reserve: RowTransitionView | undefined }> {
  const open = openKeysOnRow(transitions);
  if (open.length === 0) return [];
  const firstRefusal = new Map<string, RowTransitionView>();
  const firstReserve = new Map<string, RowTransitionView>();
  for (const t of transitions) {
    const note = t.transitionNote;
    const first = note?.startsWith(REFUSED_PREFIX) ? firstRefusal : note?.startsWith(RESERVE_PREFIX) ? firstReserve : null;
    if (!first) continue;
    const key = keyOfNote(note!);
    if (key && !first.has(key)) first.set(key, t);
  }
  return open.flatMap(key => {
    const refusal = firstRefusal.get(key);
    if (!refusal) return [];
    const reserve = firstReserve.get(key);
    const ids = reserve?.transitionNote?.split("; obligations ")[1]?.split(",") ?? [];
    return [{ key, ids, refusedAt: refusal.ts, note: refusal.transitionNote ?? "", reserve }];
  });
}

/** Open positive refusals and the exact obligation set reserved before delivery. */
export function openPromptRefusals(transitions: RowTransitionView[]): Array<{ key: string; ids: string[]; refusedAt: string; note: string }> {
  return openRefusalEpisodes(transitions).map(({ reserve: _reserve, ...episode }) => episode);
}

export function makeParkedOwnerConsumerPolicy(deps: ParkedOwnerConsumerDeps): Policy {
  return {
    name: PARKED_OWNER_POLICY_NAME,
    // Each synchronous stretch of the evaluation is named, so one that holds the loop shows up as a site, not a bare
    // gap: the rig's diagnosis with the delivery bookkeeping, then each seat (no await inside: the diagnosis read, the
    // delivery-boundary recheck and the reserve). The loop takes a turn between seats (#4065). A delivered reminder's
    // notice (#3651) is decided in its seat's stretch and awaited right after it, before the next seat is read, so
    // every later seat's recheck reads the rows as the notice left them.
    async evaluate(job: PolicyJob): Promise<PolicyEvaluation> {
      const rigName = rigFromAnchor(job.target.session);
      const start = runSyncSiteWhenSlow(PARKED_OWNER_EVALUATE_SITE, () => {
        const d = deps.diagnoseRig(rigName);
        if (!d) return null;

        // Missing telemetry or note writes cannot prevent a current input attempt.
        let recent: WatchdogHistoryEntry[] = [];
        try { recent = deps.history.listForJob(job.jobId, 25); } catch { /* telemetry is not admission */ }
        const reconcileDependencyWaitAttempt = (
          e: WatchdogHistoryEntry,
          n: Record<string, unknown>,
          key: string,
          primary: string,
        ) => {
          const gen = typeof n["occupantGeneration"] === "string" ? n["occupantGeneration"] : null;
          const genPart = gen === null ? "" : `generation ${gen}; `;
          const rawFps = n["waitFingerprints"];
          const fps: Array<[string, string]> = rawFps && typeof rawFps === "object" && !Array.isArray(rawFps)
            ? Object.entries(rawFps as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string")
            : [];
          const primaryFp = fps.find(([rowId]) => rowId === primary)?.[1] ?? null;
          const targets: Array<[string, string | null]> = fps.length > 0
            ? (fps.some(([rowId]) => rowId === primary) ? fps : [[primary, primaryFp], ...fps])
            : [[primary, primaryFp]];
          const phase = typeof n["deliveryInputPhase"] === "string" ? n["deliveryInputPhase"] : null;
          const attemptAtMs = historyRecordedAt(e.historyId) ?? Date.parse(e.evaluatedAt);
          const attemptAtIso = Number.isFinite(attemptAtMs) ? new Date(attemptAtMs).toISOString() : e.evaluatedAt;
          const appendOnce = (rowId: string, note: string) => {
            try {
              const existing = deps.rows.listTransitions(rowId);
              if (!existing.some(t => t.transitionNote && keyOfPrefixedNote(t.transitionNote, DEPENDENCY_WAIT_NOTE_PREFIXES) === key)) {
                deps.rows.appendNote(rowId, note);
              }
            } catch { /* best-effort dependency-wait bookkeeping */ }
          };

          if (deliveryReachedSeat(e.deliveryStatus)) {
            for (const [rowId, fp] of fps) {
              appendOnce(rowId, `${DEPENDENCY_WAIT_DELIVERED_PREFIX} ${key}; ${genPart}wait ${fp}`);
            }
            return;
          }
          if (inputMayHaveLanded(phase)) {
            // Text was already written or attempted into the seat: count this wait as sent so it never repeats.
            const reason = String(n["deliveryReason"] ?? e.deliveryStatus);
            for (const [rowId, fp] of fps) {
              appendOnce(rowId, `${DEPENDENCY_WAIT_UNCONFIRMED_PREFIX} ${key}; ${genPart}wait ${fp}; input ${phase}; detail: ${reason}`);
            }
            return;
          }
          if (e.deliveryStatus === "retained") {
            const heldReason = String(n["retainedReason"] ?? "retained");
            for (const [rowId, fp] of targets) {
              appendOnce(rowId, `${DEPENDENCY_WAIT_HELD_PREFIX} ${key}; ${genPart}${fp ? `wait ${fp}; ` : ""}at ${attemptAtIso}; reason: ${heldReason}`);
            }
            return;
          }
          const reason = String(n["deliveryReason"] ?? e.deliveryStatus);
          if (reason.includes(PARKED_OWNER_COMPACTION_PENDING)) return;
          if (isRefusedInteractive(reason)) {
            // Skip prompt-refusal recovery on healthy held rows; pace retries by owner_min_interval_s.
            for (const [rowId, fp] of targets) {
              appendOnce(rowId, `${DEPENDENCY_WAIT_HELD_PREFIX} ${key}; ${genPart}${fp ? `wait ${fp}; ` : ""}at ${attemptAtIso}; reason: destination at interactive prompt`);
            }
            return;
          }
          const typedNoInput = phase === "not_reached" && n["deliveryCode"] === "retained_quota_full";
          const terminal = phase === "not_reached" && n["deliveryCode"] === "terminal_seat";
          const retEnc = typeof n["encodedRetentionState"] === "string" ? `retention-state ${n["encodedRetentionState"]}; ` : "";
          const admission = typedNoInput ? QUOTA_NO_INPUT : terminal ? TERMINAL_NO_INPUT : "; detail:";
          for (const [rowId, fp] of targets) {
            appendOnce(rowId, `${DEPENDENCY_WAIT_FAILED_PREFIX} ${key}; ${genPart}${retEnc}${fp ? `wait ${fp}; ` : ""}at ${attemptAtIso}${admission} ${reason}`);
          }
        };

        const latestRows = new Set<string>();
        for (const e of recent) {
          if (e.outcome === "terminal" || !e.deliveryStatus) continue;
          const n = e.evaluationNotes ?? {};
          const dependencyWait = n["reminderKind"] === DEPENDENCY_WAIT_REMINDER_KIND;
          if (e.outcome === "skipped" && !(dependencyWait && e.deliveryStatus === "retained")) continue;
          const key = typeof n["episodeKey"] === "string" ? n["episodeKey"] : null;
          const primary = typeof n["primaryRow"] === "string" ? n["primaryRow"] : null;
          if (!key || !primary || latestRows.has(primary)) continue;
          latestRows.add(primary);
          if (dependencyWait) {
            reconcileDependencyWaitAttempt(e, n, key, primary);
            continue;
          }
          if (deliveryReachedSeat(e.deliveryStatus)) {
            try {
              if (!deps.rows.listTransitions(primary).some(t => t.transitionNote === `${DELIVERED_PREFIX} ${key}`))
                deps.rows.appendNote(primary, `${DELIVERED_PREFIX} ${key}`);
            } catch { /* absent bookkeeping cannot prove a delivered reminder */ }
            continue;
          }
          const reason = String(n["deliveryReason"] ?? e.deliveryStatus);
          // The parked policy retries after its own stage clears; the generic wake ladder must not interrupt restore.
          if (reason.includes(PARKED_OWNER_COMPACTION_PENDING)) continue;
          // An unresolved recipient before input is retried by this policy against a fresh occupant sample.
          // Keep the failed attempt in history without handing its rows to failed-wake recovery.
          if (n["deliveryInputPhase"] === "not_reached" && n["deliveryRecipientUnresolved"] === true) continue;
          try {
            const existing = deps.rows.listTransitions(primary);
            const recorded = existing.some(t =>
              (t.transitionNote?.startsWith(REFUSED_PREFIX) || t.transitionNote?.startsWith(FAILED_PREFIX)) && keyOfNote(t.transitionNote!) === key);
            if (recorded) continue;
            if (isRefusedInteractive(reason)) {
              deps.rows.appendNote(primary, `${REFUSED_PREFIX} ${key}; ${reason}`);
            } else {
              const typedNoInput = n["deliveryInputPhase"] === "not_reached" && n["deliveryCode"] === "retained_quota_full";
              const terminal = n["deliveryInputPhase"] === "not_reached" && n["deliveryCode"] === "terminal_seat";
              const admission = typedNoInput ? QUOTA_NO_INPUT : terminal ? TERMINAL_NO_INPUT : "; detail:";
              deps.rows.appendNote(primary, `${FAILED_PREFIX} ${key}${admission} ${reason}`);
              const uncertain = inputMayHaveLanded(n["deliveryInputPhase"]);
              deps.rows.recordNudgeResult(primary, `${uncertain ? "indeterminate: parked-owner wake delivery" : NUDGE_FAIL_PREFIX}${typedNoInput ? QUOTA_NO_INPUT : terminal ? TERMINAL_NO_INPUT : ""} — ${reason}`);
            }
          } catch { /* reporting failure is not permission to lose the next message */ }
        }
        return { d, recent };
      });
      if (!start) {
        return { action: "skip", reason: "indeterminate-not-parked", notes: { rig: rigName } };
      }
      const { d, recent } = start;

      // The owner's minimum interval runs from its newest reminder that was typed and sent (the transport accepted the
      // submit, whether or not the screen confirmed it) to the occupant running as that owner now, timed from when that
      // send returned (the history row recorded then). An attempt that may or may not have been sent, a failed one, a
      // refused one, one to an earlier occupant, or one with no recorded occupant starts nothing: an unknown occupant
      // earns no quiet time.
      const lastReminder = (
        owner: string,
        generation: string | null,
        opts?: { excludeReminderKind?: string },
      ): { at: number; historyId: string; obligations: string[]; episodeKey: string | null; primaryRow: string | null } | null => {
        if (generation === null) return null;
        let e: WatchdogHistoryEntry | null = null;
        try { e = deps.history.latestAcceptedSendTo?.(job.jobId, owner, generation, opts) ?? null; } catch { /* unknown history holds no reminder back */ }
        const sentAt = e ? historyRecordedAt(e.historyId) : null;
        if (!e || sentAt === null || e.deliveryTargetSession !== owner || e.deliveryStatus !== "ok"
          || e.evaluationNotes?.["deliveryFact"] !== "accepted" || e.evaluationNotes?.["occupantGeneration"] !== generation) return null;
        if (opts?.excludeReminderKind && e.evaluationNotes?.["reminderKind"] === opts.excludeReminderKind) return null;
        const named = e.evaluationNotes?.["obligations"];
        const key = typeof e.evaluationNotes?.["episodeKey"] === "string" ? e.evaluationNotes["episodeKey"] as string : null;
        const row = e.evaluationNotes?.["primaryRow"];
        return { at: sentAt, historyId: e.historyId, obligations: Array.isArray(named) ? named.filter((id): id is string => typeof id === "string") : [],
          episodeKey: key, primaryRow: typeof row === "string" ? row : null };
      };

      // A refusal for this agent newer than its last accepted reminder is a return to ability: the attempt met a prompt,
      // the ladder closed that refusal once the prompt cleared, and the owner can take the reminder now. The interval
      // doesn't hold it back; before the interval existed, that scan sent. Only this agent's own refusal counts: the
      // episode is keyed by the seat, and the reserve behind it by the occupant it was sent to.
      const refusedSince = (rows: string[], at: number, owner: string, generation: string | null,
        generationOf: (t: RowTransitionView | undefined) => string | null): boolean => {
        for (const id of rows) {
          try {
            const transitions = deps.rows.listTransitions(id);
            for (const t of transitions) {
              if (!t.transitionNote?.startsWith(REFUSED_PREFIX) || !(Number.isFinite(Date.parse(t.ts)) && Date.parse(t.ts) > at)) continue;
              const key = keyOfNote(t.transitionNote);
              if (!key || !key.startsWith(`${owner}|`)) continue;
              const prior = generationOf(transitions.find(r => r.transitionNote?.startsWith(RESERVE_PREFIX) && keyOfNote(r.transitionNote) === key));
              if (generation === null || prior === null || prior === generation) return true;
            }
          } catch { /* unreadable history holds nothing back */ }
        }
        return false;
      };

      // An attempt to this owner refused at a prompt, recorded after its last accepted reminder, to the occupant running
      // now (or to one the attempt didn't record): the history is where the refusal is recorded first, and the row note
      // made from it lands only while the row that carried it is open.
      const refusedAttemptSince = (owner: string, afterHistoryId: string, generation: string | null): boolean => {
        try { return deps.history.refusedAttemptSince?.(job.jobId, owner, afterHistoryId, generation) === true; } catch { return false; }
      };

      // A delivered reminder's rows still pending and unclaimed past the bound go to someone who can act, once per
      // episode: the escalated note is written on `noteRow` and looked for on every row in `readRows` (the rows the
      // reminder named, which may since have been claimed or closed).
      const escalateIfDue = async (seat: string, episodeKey: string, deliveredAt: string, unclaimed: string[],
        readRows: string[], noteRow: string, nextReminderAt?: string): Promise<{ episodeKey: string; failure: string } | undefined> => {
        if (!deps.escalateUnclaimed || unclaimed.length === 0
          || (deps.now?.() ?? Date.now()) - Date.parse(deliveredAt) < PARKED_OWNER_ESCALATE_AFTER_MS) return undefined;
        const escalated = (row: string) => {
          try { return deps.rows.listTransitions(row).some(t => t.transitionNote?.startsWith(`${ESCALATED_PREFIX} ${episodeKey} `)); }
          catch { return false; }
        };
        if ([...new Set([noteRow, ...readRows])].some(escalated)) return undefined;
        try {
          const told = await deps.escalateUnclaimed({ seat, qitemIds: unclaimed, deliveredAt, episodeKey, ...(nextReminderAt ? { nextReminderAt } : {}) });
          if (told.length > 0) deps.rows.appendNote(noteRow, `${ESCALATED_PREFIX} ${episodeKey} to ${told.join(", ")}`);
        } catch (error) {
          // Nothing is marked escalated, so a later pass tries again; this pass's notes say why it didn't land.
          return { episodeKey, failure: (error as { code?: string }).code ?? (error instanceof Error ? error.name : typeof error) };
        }
        return undefined;
      };

      const nowMs = () => deps.now?.() ?? Date.now();

      /** Shared pre-delivery cadence guards. Dependency-wait reminders also exclude every recorded background shell,
       *  while the ordinary parked-owner lane retains its background-shell grace ceiling. */
      const checkSeatCadenceGuards = (
        seat: ParkedSeatDiagnosisView,
        applyIdleGrace: boolean,
      ): { why: string } | { why: null; backgroundShellPastCeiling: boolean } => {
        let signedOut = false;
        try { signedOut = deps.seatSignedOut?.(seat.sessionName) === true; } catch { /* not knowing reminds as before */ }
        if (signedOut) return { why: "signed-out-awaiting-sign-in" };
        if (deps.hasPendingPostCompactStage?.(seat.sessionName)) return { why: "managed-compaction-pending" };
        const shell = seat.activity.backgroundWork?.observedAt ? Date.parse(seat.activity.backgroundWork.observedAt) : Number.NaN;
        const shellGraceMs = deps.backgroundShellGraceMs ?? BACKGROUND_SHELL_GRACE_MINUTES * 60_000;
        if (seat.activity.needsInput.count === 0 && Number.isFinite(shell) && nowMs() - shell < shellGraceMs) {
          return { why: "background-shell" };
        }
        const waitingSince = seat.activity.since ? Date.parse(seat.activity.since) : Number.NaN;
        if (applyIdleGrace && seat.activity.needsInput.count === 0 && Number.isFinite(waitingSince)
          && nowMs() - waitingSince < PARKED_OWNER_IDLE_GRACE_MS) {
          return { why: "waiting-grace" };
        }
        return { why: null, backgroundShellPastCeiling: Number.isFinite(shell) && seat.activity.needsInput.count === 0 };
      };

      const checkQueueOnlySeat = (
        seat: ParkedSeatDiagnosisView,
        keyPrefix: string,
        generation: string | null,
        transitions: RowTransitionView[],
        primaryRow: string,
        heldPrefix: string,
      ): "queue-only-seat-unchanged" | "queue-only-seat" | null => {
        if (deps.isQueueOnlySeat?.(seat.sessionName) !== true || deps.isTerminalSeat?.(seat.sessionName) === true) return null;
        const held = `${heldPrefix} ${keyPrefix}${generation === null ? "" : `; generation ${generation}`}${QUEUE_ONLY_NO_INPUT}`;
        if (transitions.some(t => t.transitionNote?.startsWith(held))) return "queue-only-seat-unchanged";
        try {
          deps.rows.appendNote(primaryRow, `${held} The seat takes OpenRig's reminders only in its queue (typing guard queue-only); its open rows are the reminder. No input was written.`);
        } catch { /* the rows stay open and listed */ }
        return "queue-only-seat";
      };

      const readRetentionState = (sessionName: string): { raw: string | null; encoded: string } => {
        let raw: string | null = null;
        try { raw = deps.retentionState?.(sessionName) ?? null; } catch { /* unknown is not evidence that admission recovered */ }
        return { raw, encoded: Buffer.from(raw ?? "unknown").toString("base64url") };
      };

      const checkOwnerMinInterval = (
        seat: ParkedSeatDiagnosisView,
        generation: string | null,
        knownRows: string[],
        terminal: boolean,
        excludeReminderKind?: string,
      ): {
        minIntervalS: number;
        last: ReturnType<typeof lastReminder>;
        blocked: boolean;
        nextReminderAt?: string;
      } => {
        const minIntervalS = ownerMinInterval(job.context, seat.sessionName);
        const last = minIntervalS === 0
          ? null
          : lastReminder(seat.sessionName, generation, excludeReminderKind ? { excludeReminderKind } : undefined);
        const blocked = !terminal && last !== null && seat.activity.needsInput.count === 0
          && nowMs() - last.at < minIntervalS * 1000
          && !refusedSince([...new Set([...knownRows, ...last.obligations])], last.at, seat.sessionName, generation, generationOfNote)
          && !refusedAttemptSince(seat.sessionName, last.historyId, generation);
        return {
          minIntervalS,
          last,
          blocked,
          ...(blocked && last ? { nextReminderAt: new Date(last.at + minIntervalS * 1000).toISOString() } : {}),
        };
      };

      const closures: string[] = [];
      type SkippedSeat = { seat: string; why: string; primaryRow?: string; obligations?: string[]; episodeKey?: string; refusalReason?: string;
        escalationFailure?: { episodeKey: string; failure: string }; nextReminderAt?: string };
      const skipped: SkippedSeat[] = [];
      // Rotate after the latest physical delivery selection, including retained input. A single
      // cursor from history cannot lose an owner's turn just because a bounded window filled.
      const lastTarget = recent.find(e => e.deliveryStatus && e.deliveryTargetSession)?.deliveryTargetSession;
      const ordered = [...d.seats].sort((a, b) => a.sessionName.localeCompare(b.sessionName));
      const next = ordered.findIndex(seat => seat.sessionName === lastTarget) + 1;
      const seats = [...ordered.slice(next), ...ordered.slice(0, next)];

      let seatIndex = 0;
      for (const seat of seats) {
        // Let the event loop take a turn between seats (the #2649 pattern): this evaluate diagnoses a whole rig, and
        // without real I/O between seats it held the loop for the whole rig. Seat order and every per-seat rule are
        // unchanged; the delivery-time recheck of open rows (below) already reads current state.
        if (seatIndex++ > 0) await new Promise<void>((resolve) => setImmediate(resolve));
        const step = runSyncSiteWhenSlow(PARKED_OWNER_EVALUATE_SITE,
          (): PolicyEvaluation | { entry: SkippedSeat; notice: () => Promise<SkippedSeat["escalationFailure"]> } | undefined => {
            // #3315: first, so it holds whatever else the seat reads as (a seat on a lost server often reads indeterminate):
            // no reservation and no transition per scan for a seat whose terminal server does not answer; the first scan
            // after it answers again sends the reminder.
            if (deps.terminalServerUnreachable?.(seat.sessionName)) {
              skipped.push({ seat: seat.sessionName, why: "terminal-server-unreachable" });
              return undefined;
            }
            const knownRows = [
              ...seat.obligations.items.map((r) => r.qitemId),
              ...seat.obligations.held.map((h) => h.qitemId),
            ].filter((v, i, a) => a.indexOf(v) === i);

            if (seat.parked === false) {
              // The episode ends when the seat reads not-parked: close every open ordinary
              // parked-owner reserve key on the seat's rows, durably, on this pass (bounded —
              // one close note per open key, never a write per clean scan).
              const closed = new Set(closures);
              const recordClosure = (key: string) => { if (!closed.has(key)) { closed.add(key); closures.push(key); } };
              for (const qitemId of knownRows) {
                try {
                  const keys = openKeysOnRow(deps.rows.listTransitions(qitemId));
                  const note = (key: string) => `${CLOSE_PREFIX} ${key} (no longer observed parked)`;
                  if (deps.rows.appendNotes && keys.length > 1) {
                    if (deps.rows.appendNotes(qitemId, keys.map(note)) === keys.length) keys.forEach(recordClosure);
                    continue;
                  }
                  for (const key of keys) if (deps.rows.appendNote(qitemId, note(key)).ok) recordClosure(key);
                } catch { /* best-effort closure of old prompt-refusal records */ }
              }

              // #5289: an idle seat whose only work is healthy held row(s) waiting on another open agent task is not
              // parked/unhealthy, yet may still have independent work while the dependency remains. Skip prompts,
              // usage limits, unknown activity, external events, people, and other recorded gates.
              const isDependencyWaitCandidate = (s: ParkedSeatDiagnosisView): boolean =>
                deps.rows.readDependencyWait !== undefined &&
                s.parked === false &&
                s.activity.value === "idle-at-prompt" &&
                s.activity.needsInput.count === 0 &&
                s.activity.backgroundWork == null &&
                !/usage.?limit/i.test(s.activity.needsInput.reason ?? "") &&
                s.obligations.complete !== false &&
                s.obligations.items.length === 0 &&
                s.obligations.held.length > 0 &&
                s.obligations.held.every(
                  (h) => h.healthy === true && !h.wake?.blockerLoop?.length,
                );
              if (!isDependencyWaitCandidate(seat)) return undefined;

              // Recheck current obligation states and hold health after any between-seat yield: a diagnosed held row
              // can unpark to pending/in-progress or lose a healthy wake while retaining its open ID.
              let currentSeat = seat;
              if (deps.diagnoseSeat !== undefined && seat.seatNodeId !== undefined) {
                let freshSeat: ParkedSeatDiagnosisView | null = null;
                try { freshSeat = deps.diagnoseSeat({ seatNodeId: seat.seatNodeId, sessionName: seat.sessionName }); } catch { freshSeat = null; }
                if (!freshSeat || !isDependencyWaitCandidate(freshSeat)) return undefined;
                currentSeat = freshSeat;
              }

              const heldIds = new Set(currentSeat.obligations.held.map((h) => h.qitemId));
              const freshOpen = deps.rows.listOpenIds(currentSeat.sessionName);
              if (freshOpen.some((id) => !heldIds.has(id))) return undefined;
              const freshSet = new Set(freshOpen);
              const eligibleWaits: Array<{ wait: DependencyWaitView; transitions: RowTransitionView[]; fp: string }> = [];
              for (const h of currentSeat.obligations.held) {
                if (!freshSet.has(h.qitemId)) continue;
                let rowTransitions: RowTransitionView[] = [];
                try { rowTransitions = deps.rows.listTransitions(h.qitemId); } catch { /* unreadable history */ }
                const latestState = rowTransitions.at(-1)?.state;
                if (latestState !== undefined && latestState !== "blocked") return undefined;
                let wait: DependencyWaitView | null = null;
                try { wait = deps.rows.readDependencyWait!(h.qitemId); } catch { /* unreadable wait is skipped */ }
                if (!wait) continue;
                eligibleWaits.push({ wait, transitions: rowTransitions, fp: dependencyWaitFingerprint(wait) });
              }
              eligibleWaits.sort((a, b) => a.wait.qitemId.localeCompare(b.wait.qitemId));
              if (eligibleWaits.length === 0) return undefined;

              let generation: string | null;
              try { generation = deps.occupantGeneration?.(currentSeat.sessionName) ?? null; }
              catch {
                skipped.push({ seat: currentSeat.sessionName, why: "occupant-generation-unreadable" });
                return undefined;
              }
              const unreminded = eligibleWaits.filter(
                ({ wait, transitions: rowTransitions, fp }) =>
                  !isDependencyWaitSent(rowTransitions, recent, currentSeat.sessionName, generation, wait.qitemId, fp),
              );
              if (unreminded.length === 0) {
                skipped.push({ seat: currentSeat.sessionName, why: "dependency-wait-unchanged" });
                return undefined;
              }

              // A healthy waiting seat is not parked: when a delivery/cadence guard defers or excludes a soft
              // reminder (sign-out, compaction, background shell, idle grace, terminal seat, unchanged retention
              // quota, or owner_min_interval_s), return without adding to `skipped` so scans stay quiet like main.
              if (deps.isTerminalSeat?.(currentSeat.sessionName) === true) return undefined;

              const cadence = checkSeatCadenceGuards(currentSeat, true);
              if (cadence.why !== null) return undefined;

              const namedIds = unreminded.map((u) => u.wait.qitemId);
              const waitSetHash = idsHashOf(unreminded.map((u) => `${u.wait.qitemId}:${u.fp}`));
              const primary = unreminded[0]!;
              const primaryRow = primary.wait.qitemId;
              const transitions = primary.transitions;
              const keyPrefix = `${currentSeat.sessionName}${DEPENDENCY_WAIT_KEY_MARKER}${waitSetHash}`;
              const queueOnlyWhy = checkQueueOnlySeat(currentSeat, keyPrefix, generation, transitions, primaryRow, DEPENDENCY_WAIT_HELD_PREFIX);
              if (queueOnlyWhy) {
                skipped.push({ seat: currentSeat.sessionName, why: queueOnlyWhy });
                return undefined;
              }

              const retention = readRetentionState(currentSeat.sessionName);
              const priorFailed = [...transitions].reverse().find((t) => {
                const note = t.transitionNote;
                if (!note || !note.startsWith(DEPENDENCY_WAIT_FAILED_PREFIX)) return false;
                const k = keyOfPrefixedNote(note, DEPENDENCY_WAIT_NOTE_PREFIXES);
                if (!k || !k.startsWith(`${keyPrefix}#`)) return false;
                const noteGen = generationOfNote(t);
                return generation === null || noteGen === null || noteGen === generation;
              });
              if (priorFailed?.transitionNote?.includes(QUOTA_NO_INPUT)
                && (retention.raw === null || retentionStateOfNote(priorFailed.transitionNote) === retention.encoded)) {
                return undefined;
              }

              const interval = checkOwnerMinInterval(currentSeat, generation, [...heldIds], false);
              if (interval.blocked) return undefined;
              if (interval.minIntervalS > 0) {
                const retryAt = latestDependencyWaitRetryAttemptAt(currentSeat.sessionName, generation, unreminded, recent);
                if (retryAt !== null && nowMs() - retryAt < interval.minIntervalS * 1000) return undefined;
              }

              const episodeKey = `${keyPrefix}#${randomUUID()}`;

              const waitFingerprints = Object.fromEntries(unreminded.map((u) => [u.wait.qitemId, u.fp]));
              const allWorkNamed = unreminded.length === freshOpen.length;
              const deeperChainUnavailable = currentSeat.obligations.held.some(
                h => namedIds.includes(h.qitemId) && h.wake?.blockerLoopUnavailable === true,
              );
              return {
                action: "send",
                target: { session: seat.sessionName, ...(generation === null ? {} : { occupantGeneration: generation }) },
                message: formatDependencyWaitMessage(unreminded.map((u) => u.wait), allWorkNamed, deeperChainUnavailable),
                notes: {
                  episodeKey,
                  episodeSeat: seat.sessionName,
                  idsHash: waitSetHash,
                  primaryRow,
                  obligations: namedIds,
                  reminderKind: DEPENDENCY_WAIT_REMINDER_KIND,
                  waitFingerprints,
                  encodedRetentionState: retention.encoded,
                  ...(generation === null ? {} : { occupantGeneration: generation }),
                  ...(interval.last ? { ownerMinIntervalS: interval.minIntervalS } : {}),
                  evidence: "arbitrated-idle-at-prompt; dependency-wait",
                  episodeClosures: closures,
                  skippedSeats: skipped,
                },
              };
            }

            // Whole diagnosis inherited: open items PLUS unhealthy HELD rows.
            const ids = [
              ...seat.obligations.items.map((r) => r.qitemId),
              ...seat.obligations.held.filter((h) => h.healthy === false).map((h) => h.qitemId),
            ]
              .filter((v, i, a) => a.indexOf(v) === i)
              .sort();
            if (ids.length === 0) {
              skipped.push({ seat: seat.sessionName, why: "no-park-driving-obligation" });
              return undefined;
            }

            // S16 composition: usage-limit parks belong to S16's timed wake.
            const niReason = seat.activity.needsInput.reason ?? "";
            if (/usage.?limit/i.test(niReason)) {
              skipped.push({ seat: seat.sessionName, why: "usage-limit-defer-s16" });
              return undefined;
            }

            // Shared pre-delivery guards: signed out, managed compaction, background shell, and idle grace
            // (unknown activity does not establish a recent idle handoff, so applyIdleGrace is seat.parked === true).
            const cadence = checkSeatCadenceGuards(seat, seat.parked === true);
            if (cadence.why !== null) {
              skipped.push({ seat: seat.sessionName, why: cadence.why });
              return undefined;
            }

            // B1 — the delivery-boundary recheck: re-read the seat's open rows NOW;
            // an obligation closed after diagnosis must not be named or woken.
            const fresh = new Set(deps.rows.listOpenIds(seat.sessionName));
            const stillOpen = ids.filter((id) => fresh.has(id));
            const owners = deps.rows.recoveryOwnersAmong?.(stillOpen);
            const owned: ReadonlySet<string> = owners ? new Set(owners.keys()) : deps.rows.recoveryOwnedAmong?.(stillOpen)
              ?? new Set(stillOpen.filter((id) => deps.rows.recoveryOwnsWake?.(id)));
            let generation: string | null;
            try { generation = deps.occupantGeneration?.(seat.sessionName) ?? null; }
            catch {
              // A failed lookup is not an initially unknown occupant: defer this seat instead of sending unbound.
              skipped.push({ seat: seat.sessionName, why: "occupant-generation-unreadable" });
              return undefined;
            }
            // #4502: a row the seat's pool is about to move stays the pool's while it is inside the pool's dispatch window, or
            // while the pool has a live agent within `max` and owns the row by its tag, whatever its capacity now; past the
            // window, only until an agent has been free a whole evaluation or a few more evaluations have passed
            // (seatPoolOwnedRows). A row the last reminder to this occupant named isn't owned again in that wait: left out,
            // it would miss that reminder's escalation. The skip reads `pool-dispatch-window` in both cases.
            let pooled: ReadonlySet<string> = new Set();
            try {
              if (deps.rows.inPoolDispatchWindow && stillOpen.length > 0) pooled = deps.rows.inPoolDispatchWindow(seat.sessionName, stillOpen,
                () => lastReminder(seat.sessionName, generation));
            } catch { /* a window that can't be read leaves every row in the reminder */ }
            const namedIds = stillOpen.filter((id) => !owned.has(id) && !pooled.has(id));
            if (namedIds.length === 0) {
              const why = stillOpen.some((id) => !owned.has(id) && pooled.has(id))
                ? "pool-dispatch-window"
                : ids.some(id => fresh.has(id))
                  // The owner read with the rows: a recovery row, or the wake ladder's own retry or confirmation (a failed or
                  // unconfirmed wake with no recovery row), which is named as that and not as a recovery or a failure.
                  ? (!owners || stillOpen.some((id) => owners.get(id) === "recovery") ? "recovery-already-owns-wake" : "wake-ladder-owns-wake")
                  : "obligation-closed-between-derive-and-wake";
              skipped.push({ seat: seat.sessionName, why });
              return undefined;
            }

            const idsHash = idsHashOf(namedIds);
            const primaryRow = namedIds[0]!;
            let transitions: RowTransitionView[] = [];
            try { transitions = deps.rows.listTransitions(primaryRow); } catch { /* missing history cannot prove success or refusal */ }
            const matches = (key: string) => key.startsWith(`${seat.sessionName}|${idsHash}#`);
            // A queue-only seat: nothing is typed, its open rows are the reminder. Held once per obligation set and occupant,
            // with no nudge result (each row keeps its own) and no failure code the no-input recovery would read. Once held,
            // the unchanged hold is quiet (below), not a history row every scan.
            const queueOnlyWhy = checkQueueOnlySeat(seat, `${seat.sessionName}|${idsHash}`, generation, transitions, primaryRow, HELD_PREFIX);
            if (queueOnlyWhy) {
              skipped.push({ seat: seat.sessionName, why: queueOnlyWhy });
              return undefined;
            }
            const reserve = [...transitions].reverse().find(t => t.transitionNote?.startsWith(RESERVE_PREFIX) && matches(keyOfNote(t.transitionNote) ?? ""));
            const refused = openRefusalEpisodes(transitions).find(({ key, reserve: first }) => {
              const prior = generationOfNote(first);
              return matches(key) && (generation === null || prior === null || prior === generation);
            });
            if (refused) {
              skipped.push({ seat: seat.sessionName, why: "destination-refused-interactive-prompt", primaryRow,
                obligations: namedIds, episodeKey: refused.key, refusalReason: refused.note });
              return undefined;
            }
            const lastKey = reserve && keyOfNote(reserve.transitionNote!);
            const delivered = reserve && generation !== null && generationOfNote(reserve) === generation
              && transitions.some(t => t.transitionNote === `${DELIVERED_PREFIX} ${lastKey}`)
              && !transitions.some(t => (t.transitionNote?.startsWith(FAILED_PREFIX) || t.transitionNote?.startsWith(REFUSED_PREFIX)) && keyOfNote(t.transitionNote!) === lastKey);
            if (delivered && !changedSince(deps.rows.listTransitions, namedIds, seat.sessionName, reserve)) {
              // Delivered, the seat idle and nothing changed: the reminder doesn't repeat. Rows still unclaimed past the bound
              // go to someone who can act, once for this episode.
              const deliveredAt = transitions.find(t => t.transitionNote === `${DELIVERED_PREFIX} ${lastKey}`)?.ts;
              const unclaimed = seat.obligations.items.filter(r => r.state === "pending" && namedIds.includes(r.qitemId)).map(r => r.qitemId);
              const entry: SkippedSeat = { seat: seat.sessionName, why: "unchanged-since-last-wake" };
              skipped.push(entry);
              return deliveredAt ? { entry, notice: () => escalateIfDue(seat.sessionName, lastKey!, deliveredAt, unclaimed, namedIds, primaryRow) } : undefined;
            }
            const retention = readRetentionState(seat.sessionName);
            const open = lastKey != null && openKeysOnRow(transitions).includes(lastKey);
            const sameGeneration = generation === null || generationOfNote(reserve) === null || generationOfNote(reserve) === generation;
            const quotaFailed = open && sameGeneration && transitions.some(t => t.transitionNote?.startsWith(FAILED_PREFIX)
              && keyOfNote(t.transitionNote) === lastKey && t.transitionNote.startsWith(`${FAILED_PREFIX} ${lastKey}${QUOTA_NO_INPUT}`));
            const priorRetentionState = retentionStateOfNote(reserve?.transitionNote);
            if (quotaFailed && reserve && (retention.raw === null || priorRetentionState === retention.encoded)
              && !changedSince(deps.rows.listTransitions, namedIds, seat.sessionName, reserve)) {
              // The existing row failure/recovery keeps custody. Do not recreate attempts or row notes every tick.
              skipped.push({ seat: seat.sessionName, why: "retention-quota-unchanged" });
              return undefined;
            }
            const terminal = deps.isTerminalSeat?.(seat.sessionName) === true;
            if (terminal && open && sameGeneration && transitions.some(t => t.transitionNote?.startsWith(FAILED_PREFIX)
              && keyOfNote(t.transitionNote) === lastKey && t.transitionNote.startsWith(`${FAILED_PREFIX} ${lastKey}${TERMINAL_NO_INPUT}`))) {
              skipped.push({ seat: seat.sessionName, why: "terminal-seat" });
              return undefined;
            }
            // The owner's minimum interval: nothing is reserved until it ends, and the next reminder names every obligation
            // still open, the ones opened since the last reminder included. Only a reminder typed and sent to this occupant counts.
            // A seat at a prompt is not held: this attempt's refusal is what alerts whoever can clear the prompt. The last
            // reminder's rows still unclaimed past the bound are escalated as when nothing changed.
            // #5289: soft dependency-wait reminders must neither start the ordinary parked-owner
            // interval nor feed unclaimed-row escalation once a waiting row becomes actionable.
            const interval = checkOwnerMinInterval(seat, generation, knownRows, terminal, DEPENDENCY_WAIT_REMINDER_KIND);
            if (interval.blocked && interval.last) {
              const unclaimed = seat.obligations.items.filter(r => r.state === "pending" && interval.last!.obligations.includes(r.qitemId)
                && namedIds.includes(r.qitemId)).map(r => r.qitemId);
              const nextReminderAt = interval.nextReminderAt!;
              const entry: SkippedSeat = { seat: seat.sessionName, why: "owner-min-interval", nextReminderAt };
              skipped.push(entry);
              const lastEpisodeKey = interval.last.episodeKey;
              return lastEpisodeKey && unclaimed.length > 0
                ? { entry, notice: () => escalateIfDue(seat.sessionName, lastEpisodeKey, new Date(interval.last!.at).toISOString(), unclaimed,
                  [...(interval.last!.primaryRow ? [interval.last!.primaryRow] : []), ...interval.last!.obligations], unclaimed[0]!, nextReminderAt) }
                : undefined;
            }
            const last = interval.last;
            const minIntervalS = interval.minIntervalS;
            const newSinceLastWake = last ? namedIds.filter(id => !last.obligations.includes(id)) : [];

            const episodeKey = `${seat.sessionName}|${idsHash}#${randomUUID()}`;
            let noted = false;
            try {
              noted = deps.rows.appendNote(primaryRow,
                `${RESERVE_PREFIX} ${episodeKey}; ${generation === null ? "" : `generation ${generation}; `}retention-state ${retention.encoded}; obligations ${namedIds.join(",")}`).ok;
            } catch { /* the current row, not the receipt write, governs the wake */ }
            if (!noted && !deps.rows.listOpenIds(seat.sessionName).includes(primaryRow)) {
              skipped.push({ seat: seat.sessionName, why: "obligation-closed-between-derive-and-wake" });
              return undefined;
            }

            if (terminal) {
              const reason = "Automated reminders cannot be consumed by a terminal seat; route it to an agent seat. No input was written.";
              try { deps.rows.appendNote(primaryRow, `${FAILED_PREFIX} ${episodeKey}${TERMINAL_NO_INPUT} ${reason}`); } catch { /* keep the obligation visible if reporting is unavailable */ }
              try { deps.rows.recordNudgeResult(primaryRow, `failed:terminal-seat: ${reason}`); } catch { /* no reporting failure permits terminal input */ }
              skipped.push({ seat: seat.sessionName, why: "terminal-seat" });
              return undefined;
            }

            const observation = seat.parked === "indeterminate"
              ? "Your activity is unknown, and you hold"
              : "You are parked (arbitrated: idle at prompt) while holding";
            const message =
              `${observation} ${namedIds.length} open ` +
              `obligation${namedIds.length === 1 ? "" : "s"}: ${namedIds.join(", ")}. ` +
              loopNote(seat.obligations.held.filter((h) => namedIds.includes(h.qitemId))) +
              `Resume the work or update each row honestly (close, park-with-wake, or hand off). ` +
              `If you're waiting on a person's answer to a question you sent them as a row, don't ask again: read that question first ` +
              `(rig queue show <question id>), and if it's answered, carry on with their words; otherwise hold the row on that question with ` +
              `rig queue block <id> --on <question id> --wake-after <duration>, so their answer resumes it and the timer is only a backstop. ` +
              `Hold on a person's own address (--on <who>) only to ask a registered person you haven't asked yet; that hold also needs ` +
              `--summary and --evidence-ref unless the row has them. ` +
              `After a recorded delivery to this occupant, this check waits for your rows to change. An interrupted or unconfirmed attempt may repeat; interactive-prompt recovery stays with the wake-or-escalate ladder. ` +
              `Held rows stay listed in rig view show held; for a claimed in-progress row, the wake-or-escalate ladder also retries a failed wake.` +
              (!last ? "" :
                ` This check reminds you at most once ${intervalWords(minIntervalS)}; this reminder covers the eligible items listed here` +
                ` since the last one at ${new Date(last.at).toISOString()}` +
                (newSinceLastWake.length > 0 ? `, new since then: ${newSinceLastWake.join(", ")}` : "") + ".");
            return {
              action: "send",
              target: { session: seat.sessionName, ...(generation === null ? {} : { occupantGeneration: generation }) },
              message,
              notes: {
                episodeKey,
                episodeSeat: seat.sessionName,
                idsHash,
                primaryRow,
                obligations: namedIds,
                // The occupant this reminder goes to: its interval is that occupant's, never a successor's.
                ...(generation === null ? {} : { occupantGeneration: generation }),
                ...(last ? { ownerMinIntervalS: minIntervalS, newSinceLastWake } : {}),
                evidence: seat.parked === "indeterminate" ? "activity-unknown; reminder-fail-open"
                  : cadence.backgroundShellPastCeiling
                    ? "arbitrated-idle-at-prompt; background-shell-past-ceiling" : "arbitrated-idle-at-prompt",
                episodeClosures: closures,
                skippedSeats: skipped,
              },
            };
          });
        if (step === undefined) continue;
        if ("action" in step) return step;
        const escalationFailure = await step.notice();
        if (escalationFailure) step.entry.escalationFailure = escalationFailure;
      }

      if (closures.length > 0) {
        return { action: "skip", reason: "episode-ended", notes: { episodeClosures: closures, skippedSeats: skipped } };
      }
      // Every skipped seat is in a steady quiet state (unchanged queue-only hold, already-sent or
      // cooldown-paced dependency-wait reminder, or unreachable terminal server): stay quiet even
      // when different seats in the rig hold different quiet reasons.
      if (skipped.length > 0 && skipped.every(({ why }) => QUIET_SKIPPED_SEAT_REASONS.has(why))) {
        const distinct = new Set(skipped.map(({ why }) => QUIET_SKIPPED_SEAT_REASONS.get(why)!));
        const reason = distinct.size === 1 ? [...distinct][0]! : "all-parked-owners-quiet";
        return { action: "skip", reason, notes: { skippedSeats: skipped } };
      }
      if (skipped.length > 0) {
        return { action: "skip", reason: "all-parked-owners-deferred", notes: { skippedSeats: skipped } };
      }
      return { action: "skip", reason: "no-parked-owner", notes: { rig: rigName } };
    },
  };
}
