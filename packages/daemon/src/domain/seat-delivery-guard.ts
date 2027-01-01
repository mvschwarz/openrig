import { inputReadDiagnostic, type InputReadDiagnostic } from "./input-read-diagnostic.js";
import { hasOtherSeatHistory, isStoppedSeatPredecessor, resolveCurrentSessionAddress, type SessionRegistry } from "./session-registry.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { reusedStatement } from "../db/reused-statement.js";
import { COMPOSER_COLLAPSED_PASTE_PATTERN, composerPasteUncertainty, composerContainsOwnedText, ownCollapsedPaste, type ComposerInput, type ComposerOwnership } from "./composer-prompts.js";

/** A binding is captured before waiting. Never rebind an old operation to a new occupant. */
export interface GuardTarget {
  nodeId: string;
  session: string;
  occupant: string | null;
  pane: string | null;
}

interface Lease {
  target: GuardTarget;
  active: boolean;
  serialOwner?: Lease;
  origin: "automatic" | "human" | "custody";
  lifecycle?: boolean;
  freshLifecyclePane?: string;
  config?: TypingGuardConfig;
  humanEpoch: number;
  inputFrame?: string;
  /** `pastedAt`: when notePasted saw the paste go in (epoch ms). */
  staged?: { text: string; collapsedPaste: string | null; pastedAt?: number; noAutomaticResubmit?: boolean };
  /** #2429: the delivery's own check found the paste this guard left unsubmitted, then the adapter submitted it: its
   *  Enter went in and the input then read empty. `pressed`: its Enter went in and the input didn't then read empty, so
   *  whether the seat took it is unknown. It stays recorded: for a later try while the input still shows exactly the
   *  paste (#14's rule), and otherwise named, with no Enter authority. */
  ownLeftover?: "recognized" | "submitted" | "pressed";
  /** The deliveries the leftover this lease submitted belonged to, so this delivery's result can say whether that wake
   *  was superseded. */
  ownLeftoverIds?: string[];
  /** A lifecycle lease at queue-only: each write is checked as draft-aware, without draft-aware's lifecycle refusal. */
  queueOnlyLifecycle?: boolean;
  deliverNowOrNotAtAll?: boolean;
  /** The input this delivery was admitted as: a paste of its own left unsubmitted is pressed later only under the same. */
  admission?: AdmissionInput;
  /** This lease's own paste, when its Enter was withheld: the facts its receipt keeps. */
  withheld?: WithheldPaste;
  /** The pane whose agent OpenRig's exit step saw gone, or found only its shell in, under this lifecycle lease (noteAgentExit). */
  agentExitPane?: string;
}

/** What a delivery's receipt keeps about a paste of its own whose Enter the draft-aware guard withheld: its facts, never
 *  its text. Enough to name it, to tell it from another paste, and to say which part of the ownership check failed. */
export interface WithheldPaste {
  /** This attempt's id; the delivery evidence record of the same send carries it too. */
  attemptId: string;
  /** When the guard withheld the Enter. */
  recordedAt: string;
  /** When the paste was seen going in; null when it wasn't (a re-pressed Enter's own text). */
  pastedAt: string | null;
  /** The pasted text's sha256 (hex) and UTF-8 length, as the delivery evidence records the wire. */
  sha256: string;
  bytes: number;
  newlines: number;
  /** The collapsed label recorded right after the paste: the label itself, `collapsed` for one shown beside text, or null. */
  recordedLabel: string | null;
  /** The reading that withheld the Enter, or null when the input couldn't be read: its state, any collapsed label it showed,
   *  whether the cursor was at the end, whether its composer frame was the one read before the paste, and its row count. */
  reading: { state: "empty" | "text"; label: string | null; cursorAtEnd: boolean; frameMatched: boolean; rows: number } | null;
  /** The refusal: draft_input_changed (the input didn't hold only this paste), draft_input_unknown, draft_wake_superseded
   *  (a queue wake whose row moved on between its paste and its Enter), or target_needs_input (a prompt opened there
   *  between its paste and its Enter). */
  reason: string;
  /** When OpenRig later pressed Enter on it and no read then showed whether the seat took it. Kept so the report stays
   *  true once a daemon restart forgets the guard's record; it settles nothing and never allows an Enter. */
  pressedAt?: string;
  /** When OpenRig's later Enter key on it reported a failure, so it may or may not have gone in. Kept, as `pressedAt` is,
   *  for the report; it settles nothing and never allows an Enter. */
  enterFailedAt?: string;
}

/** Which unknown outcome of an Enter of OpenRig's on a recorded paste its receipts keep the time of: it went in and no
 *  read then showed whether the seat took it (`pressedAt`), or its key reported a failure (`enterFailedAt`). */
export type UnknownEnter = "pressedAt" | "enterFailedAt";

/** How the input last read against a paste the guard left unsubmitted: exactly that paste and provably OpenRig's (`own`),
 *  that paste beside other input (`mixed`), input OpenRig can't show is its paste alone (`other`), or unreadable. */
export type LeftoverReading = "own" | "mixed" | "other" | "unreadable";

/** One bounded follow-up try at a paste the guard left unsubmitted (submitLeftover): Enter went in and the input then read
 *  empty (`submitted`), or didn't (`pressed`: it still showed the paste, showed something else or couldn't be read); or no
 *  Enter, because the input read empty (`clear`), showed other input, couldn't be read, or nothing is recorded (`none`). */
export type LeftoverTry = "submitted" | "pressed" | "clear" | "none" | "not_pressed" | Exclude<LeftoverReading, "own">;

/** A paste this guard left unsubmitted at a seat, as the follow-up, the stuck sweep and the display surfaces read it. The
 *  text is for the follow-up's own confirmation read only; nothing records it. */
export interface WithheldRecord {
  nodeId: string;
  session: string;
  text: string;
  pastedAt: number | undefined;
  admission: AdmissionInput | undefined;
  withheld: WithheldPaste | undefined;
  outboxIds: string[];
  lastRead: { at: string; reading: LeftoverReading } | undefined;
  /** No Enter is pressed on it: a read showed the input not holding exactly it, OpenRig's Enter on it went in and no read
   *  then showed whether the seat took it, or OpenRig's Enter key on it reported a failure. It stays recorded, and named,
   *  until it stops standing (LeftoverSettlement). */
  disowned: boolean;
  /** When OpenRig's Enter on it went in with no read then showing whether the seat took it. */
  pressedAt?: string;
  /** When OpenRig's Enter key on it reported a failure: it may or may not have gone in. */
  enterFailedAt?: string;
  /** How many bounded follow-up tries it has had. */
  tries: number;
}

interface Leftover {
  target: GuardTarget;
  humanEpoch: number;
  text: string;
  collapsedPaste: string | null;
  pastedAt?: number;
  admission?: AdmissionInput;
  withheld?: WithheldPaste;
  outboxIds?: string[];
  lastRead?: { at: string; reading: LeftoverReading };
  disowned?: boolean;
  pressedAt?: string;
  enterFailedAt?: string;
  tries?: number;
}

/** How a recorded paste stopped standing: OpenRig's Enter went in and the seat was seen to take it (`submitted`: the
 *  input then read empty, or the follow-up's confirmation showed it taken); the input read empty with no Enter of
 *  OpenRig's seen to take it (`clear`: cleared or submitted, which is unknown); or the seat's occupant or pane changed
 *  (`replaced`). An Enter whose result OpenRig couldn't see ends nothing: the paste stays recorded and named. */
export type LeftoverSettlement = "submitted" | "clear" | "replaced";

/** A collapsed label as a fact: the label itself, `collapsed` for one drawn beside text (which could be message text), or null. */
function labelFact(label: string | null | undefined): string | null {
  return label == null ? null : COMPOSER_COLLAPSED_PASTE_PATTERN.test(label) ? label : "collapsed";
}

/** A close refused because the seat's input box reads as holding text. */
const CLOSE_DRAFT_MESSAGE = "The seat's input box holds text that hasn't been sent, so OpenRig didn't close its terminal. Send or clear that text, then run the command again.";

export class DeliveryGuardError extends Error {
  constructor(readonly code: string, message: string, readonly inputReadFailure?: InputReadDiagnostic) { super(message); }

  // Hono's error protocol also preserves this typed refusal on lifecycle routes.
  getResponse(): Response {
    return Response.json({ ok: false, code: this.code, error: this.message }, { status: 409 });
  }
}

export interface GuardPreference {
  nodeId: string;
  desired: boolean;
  effective: boolean;
  pending: boolean;
  desiredMode: TypingGuardMode;
  effectiveMode: TypingGuardMode;
  /** The interruption level, where one is set (or a terminal member's default); absent means the mode alone decides. */
  desiredLevel?: InterruptionLevel;
  effectiveLevel?: InterruptionLevel;
}

export const TYPING_GUARD_MODES = ["off", "draft-aware", "hold"] as const;
export type TypingGuardMode = (typeof TYPING_GUARD_MODES)[number];
/** The middle interruption levels, and a terminal member's default. `off` is always interrupt and `hold` is full quiet;
 *  these sit between, deciding by the input's source and urgency. `queue-only` is for a seat a person types in: deliberate
 *  sends type draft-aware, and OpenRig's own notices never type (#3076). */
export const INTERRUPTION_LEVELS = ["openrig-urgent", "urgent-only", "sends-only", "queue-only"] as const;
export type InterruptionLevel = (typeof INTERRUPTION_LEVELS)[number];
export interface TypingGuardSettings { mode: TypingGuardMode; level?: InterruptionLevel }
export interface TypingGuardConfig extends TypingGuardSettings { revision: string }
const DEFAULT_GUARD: TypingGuardConfig = { mode: "off", revision: "legacy-off" };
/** How long the guard waits before reading again an input it couldn't read right after its own paste or Enter (#2429). */
const OWN_INPUT_REREAD_MS = 300;
/** How long the guard keeps re-reading its own paste before refusing the Enter: the life of the `paste again to expand`
 *  hint that replaces Claude's mode bar after a large paste (Claude Code's own timer clears it 8 s later). A notice the
 *  reader doesn't know beside the hint leaves the input unreadable until then (#2429). */
const OWN_PASTE_REREAD_LIMIT_MS = 8000;
/** Right before an automatic paste, the empty input is read once more after this wait: a draft typed (or redrawn by the
 *  agent's TUI) since the first read is seen before the paste, not after it, where nothing is removed (#2447, #3076). */
const PASTE_SETTLE_MS = 300;
/** Recent activity at a writable tmux client of the seat (keys, but also other client input; session-wide, not proof of
 *  typing in this pane) holds the paste: a later attempt can deliver once it reads quiet and the input empty. tmux
 *  reports client activity in whole seconds, so this is three of them (#3076). */
const INPUT_QUIET_MS = 3000;
/** tmux's client_activity is in whole seconds; the activity may have come up to this much after the second it reports. */
const CLIENT_ACTIVITY_PRECISION_MS = 999;
/** A terminal member with nothing set holds OpenRig's own notices and takes deliberate sends. */
const TERMINAL_DEFAULT: TypingGuardConfig = { mode: "off", level: "sends-only", revision: "terminal-default" };
/** The actor a guard change records when its request carries no seat identity, as from an ordinary terminal (#2350).
 *  An explicit value, never a seat name: nothing derives an identity in its place. */
export const UNATTRIBUTED_GUARD_ACTOR = "unattributed (no seat identity)";

/** A person's input at a seat since a moment (SeatDeliveryGuard.personInputSince): seen, at a writable terminal client
 *  attached to the seat (`at` is the second tmux reports) or through OpenRig's own terminal; or not, and why. */
export type PersonInput = { seen: true; via: "terminal_client" | "openrig_terminal"; at: string }
  | { seen: false; why: "no_input_since" | "no_writable_client" | "activity_unreadable" | "not_observed" };

/** What automatic input is, for the level: OpenRig's own (a watchdog, a scheduler wake, a notice) or anyone else's. */
export interface AdmissionInput { source: "openrig" | "agent"; urgent: boolean; override?: boolean }

/** Whether a level lets this input type. Every other input at the seat is held, never refused or lost. */
export function levelAdmits(level: InterruptionLevel, input: AdmissionInput): boolean {
  // queue-only decides before urgency: OpenRig's own notice never types there, urgent ones included (no hidden urgent
  // bypass). It is held with its urgency, or reaches the seat as a queue row (#3076).
  if (level === "queue-only") return input.source === "agent";
  if (input.urgent) return true;
  if (level === "openrig-urgent") return input.source === "openrig";
  if (level === "sends-only") return input.source === "agent";
  return false;
}

export function parseTypingGuardSettings(value: unknown): TypingGuardSettings {
  const input = typeof value === "boolean" ? { mode: value ? "hold" : "off" } : value;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new DeliveryGuardError("invalid_typing_guard", "Supply an enabled boolean or a typing-guard mode.");
  const config = input as Record<string, unknown>;
  // A level is set as a mode name and stored with the coarse mode older daemons understand: `hold` for the middle
  // levels (an older daemon holds everything there, never typing what the level would hold), `off` for sends-only.
  if ((INTERRUPTION_LEVELS as readonly unknown[]).includes(config.mode)) {
    const level = config.mode as InterruptionLevel;
    return { mode: level === "sends-only" ? "off" : "hold", level };
  }
  if (!(TYPING_GUARD_MODES as readonly unknown[]).includes(config.mode)) {
    throw new DeliveryGuardError("invalid_typing_guard", "mode must be off, draft-aware, openrig-urgent, urgent-only, sends-only, queue-only or hold.");
  }
  if (config.holdSeconds !== undefined || config.maxAttempts !== undefined) throw new DeliveryGuardError("invalid_typing_guard", "Draft-aware sends return their result immediately; retry settings are not supported.");
  return { mode: config.mode as TypingGuardMode };
}

function storedGuard(raw: string | null | undefined, enabled: number): TypingGuardConfig {
  if (!raw) return { ...DEFAULT_GUARD, mode: enabled ? "hold" : "off", revision: enabled ? "legacy-hold" : "legacy-off" };
  const value = JSON.parse(raw) as Record<string, unknown>;
  const settings = parseTypingGuardSettings({ mode: value.mode });
  if (typeof value.revision !== "string" || !value.revision) throw new DeliveryGuardError("invalid_typing_guard", "Stored guard configuration has no revision.");
  const level = (INTERRUPTION_LEVELS as readonly unknown[]).includes(value.level) ? value.level as InterruptionLevel : undefined;
  return { ...settings, ...(level ? { level } : {}), revision: value.revision };
}

/** Whether this configuration holds the input. With a level, a classified input is decided by the level; an input with
 *  no classification (lifecycle work, a direct adapter write) is held only where the coarse mode holds. Lifecycle work
 *  isn't held at queue-only: that level is about how OpenRig's notices reach a seat a person types in, so managed
 *  compaction, its restore and recovery go ahead there, with the draft-aware check on each write but without
 *  draft-aware's refusal of an active seat (#3076). Its stored coarse mode stays hold, so a daemon without the level
 *  still refuses them. */
function holds(config: TypingGuardConfig, input?: AdmissionInput, lifecycle = false): boolean {
  if (config.level && input) return !levelAdmits(config.level, input);
  if (lifecycle && config.level === "queue-only") return false;
  return config.mode === "hold";
}

/** The middle levels that deliver what they admit as draft-aware: it never types over a person's draft. */
const draftAwareLevel = (level?: InterruptionLevel): boolean => level === "openrig-urgent" || level === "urgent-only" || level === "queue-only";

/** Whether a seat's guard preference refuses a writing lifecycle operation: the same rule lifecycle() applies, for a
 *  preflight that reads the preference without taking a lease. */
export function preferenceHoldsLifecycle(preference: Pick<GuardPreference, "desired" | "effective" | "desiredLevel" | "effectiveLevel"> | undefined): boolean {
  if (!preference) return false;
  return (preference.desired && preference.desiredLevel !== "queue-only") || (preference.effective && preference.effectiveLevel !== "queue-only");
}

/** One serialization domain for preference activation, delivery and writing lifecycle.
 * No timer drains held messages. Async context carries a lease through nested adapters;
 * active=false prevents a detached task from retaining permission after its operation ends.
 */
export class SeatDeliveryGuard {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly scope = new AsyncLocalStorage<Map<string, Lease>>();
  private readonly humanLeases = new Set<Lease>();
  private readonly humanEpochs = new Map<string, number>();
  /** When a person's input last went to a seat through OpenRig's own terminal (humanInput), epoch ms, per node. */
  private readonly humanInputAt = new Map<string, number>();
  /** A paste this guard kept from being submitted, per node: it couldn't read the input (#2429), or the input didn't
   *  hold only that paste when its Enter was due; and one whose later Enter from OpenRig wasn't seen to be taken. */
  private readonly leftovers = new Map<string, Leftover>();
  /** Told when a recorded paste stops standing, with the deliveries it belonged to, so their receipts can say so. */
  private leftoverSettled?: (outboxIds: readonly string[], how: LeftoverSettlement, at: string) => void;
  /** Told when OpenRig's Enter on a recorded paste has an outcome no read showed (it went in unseen, or its key reported a
   *  failure): the paste still stands, and its deliveries' receipts keep when, in that outcome's field (UnknownEnter). */
  private leftoverPressed?: (outboxIds: readonly string[], attemptId: string, at: string, field: UnknownEnter) => void;

  forgetLeftover(nodeId: string): void { this.leftovers.delete(nodeId); }

  attachLeftoverSettlement(settled: (outboxIds: readonly string[], how: LeftoverSettlement, at: string) => void,
    pressed?: (outboxIds: readonly string[], attemptId: string, at: string, field: UnknownEnter) => void): void {
    this.leftoverSettled = settled;
    this.leftoverPressed = pressed;
  }

  /** The recorded paste stops standing: forgotten, and its deliveries' receipts told how. Reporting can't change the outcome. */
  private settleLeftover(nodeId: string, left: Leftover, how: LeftoverSettlement): void {
    if (this.leftovers.get(nodeId) === left) this.leftovers.delete(nodeId);
    try { if (left.outboxIds?.length) this.leftoverSettled?.(left.outboxIds, how, new Date().toISOString()); } catch { /* reporting only */ }
  }

  /** OpenRig's Enter on the recorded paste has an outcome no read showed: its receipts keep when too, for the report
   *  after a restart. Reporting only; it can't change the outcome. */
  private reportUnknownEnter(left: Leftover, field: UnknownEnter, at: string): void {
    try { if (left.outboxIds?.length && left.withheld) this.leftoverPressed?.(left.outboxIds, left.withheld.attemptId, at, field); } catch { /* reporting only */ }
  }

  /** A follow-up's confirmation that the recorded paste was taken (or the input is clear), from outside the guard's own read. */
  settleLeftoverAt(nodeId: string, how: LeftoverSettlement): void {
    const left = this.leftovers.get(nodeId);
    if (left) this.settleLeftover(nodeId, left, how);
  }

  /** The paste this guard holds as left unsubmitted at a seat, if any. */
  withheldRecord(nodeId: string): WithheldRecord | null {
    const left = this.leftovers.get(nodeId);
    return left ? { nodeId, session: left.target.session, text: left.text, pastedAt: left.pastedAt, admission: left.admission,
      withheld: left.withheld, outboxIds: [...left.outboxIds ?? []], lastRead: left.lastRead, disowned: left.disowned === true,
      ...(left.pressedAt ? { pressedAt: left.pressedAt } : {}), ...(left.enterFailedAt ? { enterFailedAt: left.enterFailedAt } : {}),
      tries: left.tries ?? 0 } : null;
  }

  /** One bounded follow-up try was made at this paste (the one named by `attemptId`, if it's still the one recorded). */
  countLeftoverTry(nodeId: string, attemptId: string | undefined): void {
    const left = this.leftovers.get(nodeId);
    if (left && left.withheld?.attemptId === attemptId) left.tries = (left.tries ?? 0) + 1;
  }

  /** Every seat where this guard holds a paste it left unsubmitted, for the bounded follow-up. */
  withheldRecords(): WithheldRecord[] {
    return [...this.leftovers.keys()].map(nodeId => this.withheldRecord(nodeId)!);
  }

  /** Whether this input, at this seat now, would be delivered with the draft-aware checks: its level or mode lets it
   *  through, and either the mode is draft-aware or a middle level runs what it admits as draft-aware (leased()'s rule). */
  deliversDraftAware(nodeId: string, input: AdmissionInput): boolean {
    const config = this.configuration(nodeId);
    if (holds(config.desired, input) || holds(config.effective, input)) return false;
    return draftAwareLevel(config.desired.level) || draftAwareLevel(config.effective.level)
      || config.desired.mode === "draft-aware" || config.effective.mode === "draft-aware";
  }

  private inspectInput?: (target: GuardTarget, owned?: ComposerOwnership) => Promise<ComposerInput | null>;
  /** When a writable tmux client of the seat last had activity (epoch ms, whole seconds); null when no writable client
   *  is attached; a rejection when that can't be known. */
  private inputActivity?: (target: GuardTarget) => Promise<number | null>;
  private inputAbsent?: (target: GuardTarget) => Promise<boolean>;
  /** Leaves the tmux mode a seat's pane is in (copy mode, say), through the seat's address: the exit deliver() uses. */
  private leaveMode?: (target: GuardTarget) => Promise<unknown>;
  private readonly hasModeConfig: boolean;

  constructor(
    readonly db: Database.Database,
    private readonly resolve: (target: string) => GuardTarget | null,
    private readonly sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
  ) {
    this.hasModeConfig = (db.prepare("PRAGMA table_info(seat_delivery_guards)").all() as Array<{ name: string }>).some(c => c.name === "desired_config");
  }

  attachInputInspection(inspect: (target: GuardTarget, owned?: ComposerOwnership) => Promise<ComposerInput | null>, absent: (target: GuardTarget) => Promise<boolean>,
    activity?: (target: GuardTarget) => Promise<number | null>, leaveMode?: (target: GuardTarget) => Promise<unknown>): void {
    this.inspectInput = inspect;
    this.inputAbsent = absent;
    this.inputActivity = activity;
    this.leaveMode = leaveMode;
  }

  /** Startup-only, before exposing routes or starting writers. A stopped operation cannot
   * retain an in-memory lease. Persisted desired protection applies at the new boundary. */
  recoverActivation(): void {
    this.db.transaction(() => {
      if (this.hasModeConfig) {
        // Old daemons append an audit row even for a same-value 1 -> 1 write.
        // That newer boolean decision supersedes a previously saved mode.
        this.db.prepare(`UPDATE seat_delivery_guards AS g SET desired_config=NULL,effective_config=NULL
          WHERE desired_config IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM seat_delivery_guard_changes c WHERE c.id=(SELECT max(id) FROM seat_delivery_guard_changes WHERE node_id=g.node_id)
              AND c.desired_config=g.desired_config AND c.requested_at=g.changed_at)`).run();
        this.db.prepare(`UPDATE seat_delivery_guards SET desired=CASE WHEN json_extract(desired_config,'$.mode')='off' THEN 0 ELSE 1 END
          WHERE desired_config IS NOT NULL`).run();
      }
      this.db.prepare("UPDATE seat_delivery_guards SET effective = desired WHERE effective != desired").run();
      this.db.prepare("UPDATE seat_delivery_guard_changes SET effective_at = ? WHERE effective_at IS NULL")
        .run(new Date().toISOString());
      if (this.hasModeConfig) {
        this.db.prepare("UPDATE seat_delivery_guards SET effective_config=desired_config WHERE desired_config IS NOT NULL").run();
      }
    })();
  }

  preference(nodeId: string): GuardPreference {
    const { desired, effective } = this.configuration(nodeId);
    return { nodeId, desired: desired.mode === "hold", effective: effective.mode === "hold", pending: desired.revision !== effective.revision,
      desiredMode: desired.mode, effectiveMode: effective.mode,
      ...(desired.level ? { desiredLevel: desired.level } : {}), ...(effective.level ? { effectiveLevel: effective.level } : {}) };
  }

  /** Whether the seat is at the queue-only level, desired or effective: OpenRig's own reminders reach it as queue rows or
   *  notes on its rows, never typed (#3076). */
  queueOnly(nodeId: string): boolean {
    const { desired, effective } = this.configuration(nodeId);
    return desired.level === "queue-only" || effective.level === "queue-only";
  }

  /** Whether the seat's configuration would hold this input now (desired or effective, as the operation decides). */
  holdsInput(nodeId: string, input: AdmissionInput): boolean {
    const config = this.configuration(nodeId);
    return holds(config.desired, input) || holds(config.effective, input);
  }

  private terminalMember(nodeId: string): boolean {
    try {
      return (this.db.prepare("SELECT runtime FROM nodes WHERE id=?").get(nodeId) as { runtime?: string | null } | undefined)?.runtime === "terminal";
    } catch { return false; }
  }

  configuration(nodeId: string): { desired: TypingGuardConfig; effective: TypingGuardConfig } {
    const row = this.db.prepare("SELECT * FROM seat_delivery_guards WHERE node_id=?").get(nodeId) as
      { desired: number; effective: number; changed_at: string; desired_config?: string | null; effective_config?: string | null } | undefined;
    if (row?.desired_config && this.hasModeConfig) {
      const latest = this.db.prepare("SELECT desired_config,requested_at FROM seat_delivery_guard_changes WHERE node_id=? ORDER BY id DESC LIMIT 1").get(nodeId) as
        { desired_config: string | null; requested_at: string } | undefined;
      if (latest?.desired_config !== row.desired_config || latest.requested_at !== row.changed_at) {
        return { desired: storedGuard(null, row.desired), effective: storedGuard(null, row.effective) };
      }
    }
    if (!row && this.hasModeConfig && this.terminalMember(nodeId)) return { desired: TERMINAL_DEFAULT, effective: TERMINAL_DEFAULT };
    return { desired: storedGuard(row?.desired_config, row?.desired ?? 0), effective: storedGuard(row?.effective_config, row?.effective ?? 0) };
  }

  maybeTarget(name: string): GuardTarget | null { return this.resolve(name); }

  /** Whether the seat's input box reads positively empty, whatever its typing-protection mode: the guard's own composer
   *  reading (state "empty", as its leftover and draft checks test it). Unknown (no pane, no reader, a read that fails or
   *  can't tell) is false, so a caller that needs empty waits. */
  async inputPositivelyEmpty(name: string): Promise<boolean> {
    const target = this.resolve(name);
    if (!target?.pane || !this.inspectInput) return false;
    try { return (await this.inspectInput(target))?.state === "empty"; } catch { return false; }
  }

  /** When the seat's recent-client-activity hold ends (epoch ms): the same quiet window the paste checks
   *  (quietBeforePaste), for a caller timing its next try past it. Null when no writable client is attached, the seat
   *  isn't known, or no activity reader is attached; undefined when tmux can't report it, which a caller treats as no
   *  wait (the guard still decides at the paste). */
  /** Whether a person's input reached the seat at or after `since` (epoch ms), from what OpenRig observes of input, never
   *  from what the screen shows: keys (a paste or a click too) at a writable tmux client attached to the seat's session,
   *  or input through OpenRig's own terminal (humanInput). tmux reports a client's last activity in whole seconds,
   *  session-wide, and counts an attach, so activity in the second of `since` counts. A read-only client doesn't. A tmux
   *  failure or an unreadable client row is no observation (`activity_unreadable`), never "no input". */
  async personInputSince(name: string, since: number, opts: { terminalClients?: boolean } = {}): Promise<PersonInput> {
    const target = this.resolve(name);
    if (!target) return { seen: false, why: "not_observed" };
    const viaOpenRig = this.humanInputAt.get(target.nodeId);
    if (viaOpenRig !== undefined && viaOpenRig >= since) return { seen: true, via: "openrig_terminal", at: new Date(viaOpenRig).toISOString() };
    // `terminalClients: false`: the caller has just found no writable client attached, so tmux isn't asked again.
    if (opts.terminalClients === false) return { seen: false, why: "no_writable_client" };
    if (!this.inputActivity) return { seen: false, why: "not_observed" };
    const last = await this.inputActivity(target).then(at => ({ at }), () => null);
    if (!last) return { seen: false, why: "activity_unreadable" };
    if (last.at === null) return { seen: false, why: "no_writable_client" };
    return last.at + CLIENT_ACTIVITY_PRECISION_MS >= since ? { seen: true, via: "terminal_client", at: new Date(last.at).toISOString() }
      : { seen: false, why: "no_input_since" };
  }

  /** Input through OpenRig's own terminal at or after `since` (Date.now() ms), read synchronously: when it came, or null.
   *  For the last step before a key, where nothing may be awaited. */
  openRigInputSince(name: string, since: number): string | null {
    const target = this.resolve(name);
    const at = target ? this.humanInputAt.get(target.nodeId) : undefined;
    return at !== undefined && at >= since ? new Date(at).toISOString() : null;
  }

  async inputQuietUntil(name: string): Promise<number | null | undefined> {
    const target = this.resolve(name);
    if (!target || !this.inputActivity) return null;
    const at = await this.inputActivity(target).catch(() => undefined);
    if (at === undefined) return undefined;
    return at === null ? null : at + CLIENT_ACTIVITY_PRECISION_MS + INPUT_QUIET_MS;
  }

  target(name: string): GuardTarget {
    const target = this.resolve(name);
    if (!target) throw new DeliveryGuardError("guard_target_unknown", `Cannot establish managed input target ${name}; no input written.`);
    return target;
  }

  private same(a: GuardTarget, b: GuardTarget): boolean {
    return a.nodeId === b.nodeId && a.session === b.session && a.occupant === b.occupant && a.pane === b.pane;
  }

  /** Runs `fn` under the seat's delivery lease, after every send already waiting for it: the same owner typed sends take,
   *  with no admission of its own. The hook bridge's poll claims messages under it (#3270). */
  exclusive<T>(nodeId: string, fn: () => T | Promise<T>): Promise<T> {
    return this.serial(nodeId, async () => fn());
  }

  private async serial<T>(nodeId: string, fn: () => Promise<T>): Promise<T> {
    const before = this.tails.get(nodeId) ?? Promise.resolve();
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    const tail = before.then(() => done);
    this.tails.set(nodeId, tail);
    await before;
    try { return await fn(); }
    finally { release(); if (this.tails.get(nodeId) === tail) this.tails.delete(nodeId); }
  }

  /** `actor` is the requesting seat, or null for a request without a seat identity: that change applies the same way and
   *  the preference and its audit row record UNATTRIBUTED_GUARD_ACTOR. */
  async set(nodeId: string, value: unknown, actor: string | null, reason: string, timeoutMs = 2000,
    onHoldReleased?: () => void): Promise<GuardPreference> {
    const recordedActor = actor ?? UNATTRIBUTED_GUARD_ACTOR;
    if (!recordedActor.trim() || !reason.trim()) throw new DeliveryGuardError("guard_reason_required", "Actor and reason are required.");
    const at = new Date().toISOString();
    const { change, desired } = this.db.transaction(() => {
      const old = this.configuration(nodeId);
      const settings = parseTypingGuardSettings(value);
      if (!this.hasModeConfig && (settings.mode === "draft-aware" || settings.level)) throw new DeliveryGuardError("typing_guard_unavailable", "Draft-aware and level configuration require the mode schema.");
      const unchanged = settings.mode === old.desired.mode && settings.level === old.desired.level;
      const desired = { ...settings, revision: unchanged ? old.desired.revision : randomUUID() };
      // The legacy bits deliberately fail safe to hold when a daemon without modes opens this DB.
      const args = [nodeId, Number(desired.mode !== "off"), Number(old.effective.mode !== "off"), recordedActor, reason, at];
      if (this.hasModeConfig) {
        this.db.prepare(`INSERT INTO seat_delivery_guards(node_id,desired,effective,actor,reason,changed_at,desired_config,effective_config)
          VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(node_id) DO UPDATE SET desired=excluded.desired,actor=excluded.actor,
          reason=excluded.reason,changed_at=excluded.changed_at,desired_config=excluded.desired_config`)
          .run(...args, JSON.stringify(desired), JSON.stringify(old.effective));
      } else {
        this.db.prepare(`INSERT INTO seat_delivery_guards(node_id,desired,effective,actor,reason,changed_at)
          VALUES (?,?,?,?,?,?) ON CONFLICT(node_id) DO UPDATE SET desired=excluded.desired,actor=excluded.actor,
          reason=excluded.reason,changed_at=excluded.changed_at`).run(...args);
      }
      const audit = [nodeId, Number(desired.mode !== "off"), Number(old.desired.mode !== "off"), Number(old.effective.mode !== "off"), recordedActor, reason, at];
      const change = this.hasModeConfig
        ? this.db.prepare(`INSERT INTO seat_delivery_guard_changes(node_id,desired,previous_desired,previous_effective,actor,reason,requested_at,desired_config)
            VALUES (?,?,?,?,?,?,?,?)`).run(...audit, JSON.stringify(desired)).lastInsertRowid
        : this.db.prepare(`INSERT INTO seat_delivery_guard_changes(node_id,desired,previous_desired,previous_effective,actor,reason,requested_at)
            VALUES (?,?,?,?,?,?,?)`).run(...audit).lastInsertRowid;
      return { change, desired };
    })();
    const activation = this.serial(nodeId, async () => {
      return this.db.transaction(() => {
        // Read the effective transition under the lease, not the caller's earlier snapshot.
        const releasedHold = this.configuration(nodeId).effective.mode === "hold" && desired.mode !== "hold";
        // Later requests are serialized too. Apply each accepted transition, in order.
        this.db.prepare("UPDATE seat_delivery_guards SET effective = ? WHERE node_id = ?").run(Number(desired.mode !== "off"), nodeId);
        if (this.hasModeConfig) this.db.prepare("UPDATE seat_delivery_guards SET effective_config=? WHERE node_id=?").run(JSON.stringify(desired), nodeId);
        this.db.prepare("UPDATE seat_delivery_guard_changes SET effective_at = ? WHERE id = ?")
          .run(new Date().toISOString(), change);
        return releasedHold;
      })();
    });
    // The notification follows the effective transition, even if this request returned pending. It runs outside the
    // lease, and its failure cannot change the saved preference. Concurrent requests for one release notify once.
    if (onHoldReleased) void activation.then(released => { if (released) onHoldReleased(); }).catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([activation, new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
      return this.preference(nodeId);
    } finally { if (timer) clearTimeout(timer); }
  }

  /** fn must include lifecycle preflight, effects and last write. Retention callbacks
   * execute under this same lease, before any pane capture/paste/submit branch. */
  operation<T>(name: string, fn: () => Promise<T>, held?: (target: GuardTarget) => Promise<T>, input?: AdmissionInput,
    opts?: { deliverNowOrNotAtAll?: boolean }): Promise<T> {
    return this.leased(name, fn, held, input, false, opts?.deliverNowOrNotAtAll);
  }

  /** `lifecycle`: the lease is lifecycle()'s own, for a writing lifecycle operation. */
  private async leased<T>(name: string, fn: () => Promise<T>, held: ((target: GuardTarget) => Promise<T>) | undefined,
    input: AdmissionInput | undefined, lifecycle: boolean, deliverNowOrNotAtAll = false): Promise<T> {
    const bound = this.target(name);
    const inherited = this.scope.getStore()?.get(bound.nodeId);
    if (inherited?.active && inherited.target.nodeId === bound.nodeId) {
      this.checkInput(name);
      return fn();
    }
    if (deliverNowOrNotAtAll && this.tails.has(bound.nodeId))
      throw new DeliveryGuardError("delivery_in_progress", "Another operation holds this seat's input lease. This send would have to wait; no input was written or retained.");
    return this.serial(bound.nodeId, async () => {
      const current = this.target(name);
      if (!this.same(bound, current)) throw new DeliveryGuardError("guard_target_changed", "Input target changed while waiting; no input written.");
      const config = this.configuration(bound.nodeId);
      if (!input?.override && (holds(config.desired, input, lifecycle) || holds(config.effective, input, lifecycle))) {
        if (held) return held(bound);
        throw new DeliveryGuardError("typing_guard_enabled", "Automatic input is paused for this seat. Select off or draft-aware mode explicitly before this writing operation.");
      }
      // Input a middle level lets through still never types over a person's draft: it's delivered as draft-aware.
      const admittedByLevel = !!input && (draftAwareLevel(config.desired.level) || draftAwareLevel(config.effective.level));
      // Lifecycle work queue-only lets through writes as draft-aware too: compaction, its restore and recovery never
      // type over a person's draft there; only draft-aware's refusal of an active seat is left out (lifecycle()). A
      // draft-aware side (desired or effective, while a change is pending) keeps that refusal.
      const queueOnlyLifecycle = lifecycle && !input && (config.desired.level === "queue-only" || config.effective.level === "queue-only")
        && config.desired.mode !== "draft-aware" && config.effective.mode !== "draft-aware";
      const lease: Lease = { target: bound, active: true, origin: "automatic", humanEpoch: this.humanEpochs.get(bound.nodeId) ?? 0,
        deliverNowOrNotAtAll, ...(input ? { admission: { source: input.source, urgent: input.urgent } } : {}),
        // Explicit interaction keeps serialization/binding checks; its own last-paste reader replaces automatic draft retention.
        config: input?.override ? DEFAULT_GUARD : admittedByLevel || queueOnlyLifecycle ? { mode: "draft-aware", revision: config.desired.revision }
          : config.desired.mode === "draft-aware" ? config.desired : config.effective,
        ...(queueOnlyLifecycle ? { queueOnlyLifecycle: true } : {}) };
      lease.serialOwner = lease;
      try { return await this.scope.run(new Map([...(this.scope.getStore() ?? []), [lease.target.nodeId, lease]]), fn); }
      finally { lease.active = false; }
    });
  }

  ownsLifecycle(nodeId: string): boolean {
    const lease = this.scope.getStore()?.get(nodeId);
    if (!lease?.active || !lease.lifecycle) return false;
    this.assertCurrent(nodeId, lease);
    return true;
  }

  /** Custody cleanup can join a writing lifecycle lease without granting input permission. */
  ownsCustody(nodeId: string): boolean {
    const lease = this.scope.getStore()?.get(nodeId);
    if (!lease?.active || (lease.origin !== "custody" && !lease.lifecycle)) return false;
    this.assertCurrent(nodeId, lease);
    return true;
  }

  /** Serialize metadata/custody cleanup even when typing is paused. Capture every
   * target before waiting, then validate all of them before the first effect. */
  async custody<T>(nodeIds: string[], fn: () => Promise<T>, onTargetChanged?: (nodeId: string, error: DeliveryGuardError) => void): Promise<T> {
    const targets = [...new Set(nodeIds)].sort().map(id => this.target(id));
    const excluded = new Set<string>();
    const validate = (target: GuardTarget, inherited?: Lease): boolean => {
      if (excluded.has(target.nodeId)) return false;
      try {
        if (inherited) this.assertCurrent(target.nodeId, inherited);
        if (!this.same(target, this.target(target.nodeId))) {
          throw new DeliveryGuardError("guard_target_changed", "Custody target changed while waiting; no cleanup performed for this seat.");
        }
        return true;
      } catch (error) {
        if (!onTargetChanged || !(error instanceof DeliveryGuardError)) throw error;
        excluded.add(target.nodeId);
        onTargetChanged(target.nodeId, error);
        return false;
      }
    };
    const acquire = async (index: number): Promise<T> => {
      const target = targets[index];
      if (!target) { for (const captured of targets) validate(captured); return fn(); }
      const inherited = this.scope.getStore()?.get(target.nodeId);
      const run = async () => {
        const lease: Lease = { target, active: true, origin: "custody", humanEpoch: this.humanEpochs.get(target.nodeId) ?? 0 };
        lease.serialOwner = inherited?.active && inherited.serialOwner?.active ? inherited.serialOwner : lease;
        try {
          return await this.scope.run(new Map([...(this.scope.getStore() ?? []), [target.nodeId, lease]]), () => acquire(index + 1));
        } finally { lease.active = false; }
      };
      if (inherited?.active && inherited.serialOwner?.active) {
        if (!validate(target, inherited)) return acquire(index + 1);
        return inherited.origin === "custody" || inherited.lifecycle ? acquire(index + 1) : run();
      }
      return this.serial(target.nodeId, async () => {
        if (!validate(target)) return acquire(index + 1);
        return run();
      });
    };
    return acquire(0);
  }

  /** Multi-seat restore takes leases in stable order before any rig mutation.
   * Nested per-seat launch joins these leases; it must not reacquire them.
   * `custodyIds` are seats the operation only records (metadata, never input): they get a custody lease in the same sorted
   * pass, so a paused or draft-aware seat isn't refused and its mode, draft and binding stay as they are.
   * `draftChecked`: managed compaction's writes (preparation, /compact, restore) go to a live seat through draft-aware's
   * own write checks, so a draft-aware seat isn't refused for being active; a draft or an unreadable input still holds each
   * write. Launch, snapshot restore and runtime switch don't pass it and keep the refusal. */
  async lifecycle<T>(nodeIds: string[], fn: () => Promise<T>, custodyIds: readonly string[] = [],
    { draftChecked = false }: { draftChecked?: boolean } = {}): Promise<T> {
    const writing = new Set(nodeIds);
    const ids = [...new Set([...nodeIds, ...custodyIds])].sort();
    const acquire = async (index: number): Promise<T> => {
      const id = ids[index]; if (!id) return fn();
      if (!writing.has(id)) return this.custodyInPass(id, () => acquire(index + 1));
      if (this.ownsLifecycle(id)) return acquire(index + 1);
      return this.leased(id, async () => {
        const lease = this.scope.getStore()!.get(id)!;
        if (lease.config?.mode === "draft-aware" && !lease.queueOnlyLifecycle && !draftChecked) {
          // Only a positively absent input may receive fresh startup/resume writes.
          // An active protected seat requires an explicit guard mode change first.
          const absent = !lease.target.pane || await this.inputAbsent?.(lease.target) === true;
          this.assertCurrent(id, lease);
          if (!absent) throw new DeliveryGuardError("draft_aware_lifecycle", "This active seat uses draft-aware delivery. Select off mode before a writing lifecycle operation; held messages are not replayed.");
        }
        lease.lifecycle = true;
        return acquire(index + 1);
      }, undefined, undefined, true);
    };
    return acquire(0);
  }

  /** One custody lease taken inside lifecycle's sorted pass. Its target is read when the pass reaches this seat, as
   *  lifecycle's own leases are, not up front the way custody() reads every target before waiting. A target that changed
   *  while waiting on this seat refuses the whole operation before any effect, as a lifecycle lease's would. */
  private async custodyInPass<T>(id: string, next: () => Promise<T>): Promise<T> {
    if (this.ownsCustody(id)) return next();
    const target = this.target(id);
    const inherited = this.scope.getStore()?.get(id);
    const run = async () => {
      const lease: Lease = { target, active: true, origin: "custody", humanEpoch: this.humanEpochs.get(id) ?? 0 };
      lease.serialOwner = inherited?.active && inherited.serialOwner?.active ? inherited.serialOwner : lease;
      try { return await this.scope.run(new Map([...(this.scope.getStore() ?? []), [id, lease]]), next); }
      finally { lease.active = false; }
    };
    const current = () => {
      if (!this.same(target, this.target(id))) {
        throw new DeliveryGuardError("guard_target_changed", "Custody target changed while waiting; no cleanup performed for this seat.");
      }
    };
    if (inherited?.active && inherited.serialOwner?.active) { this.assertCurrent(id, inherited); current(); return run(); }
    return this.serial(id, async () => { current(); return run(); });
  }

  /** Called only after an intentional lifecycle binding change, under its lease.
   * Ordinary sends cannot adopt a replacement occupant or recycled pane. */
  rebindLifecycle(nodeId: string): void {
    const lease = this.scope.getStore()?.get(nodeId);
    if (!lease?.active || !lease.lifecycle) throw new DeliveryGuardError("guard_lease_required", "Binding changes require the complete lifecycle lease.");
    lease.target = this.target(nodeId);
    delete lease.staged;
    delete lease.inputFrame;
  }

  /** Only a successful adapter creation/respawn may exempt its new shell from composer checks. */
  noteFreshLifecyclePane(nodeId: string, pane: string): void {
    const lease = this.scope.getStore()?.get(nodeId);
    if (!lease?.active || !lease.lifecycle) throw new DeliveryGuardError("guard_lease_required", "A fresh pane requires its creation lifecycle lease.");
    this.assertCurrent(nodeId, lease);
    lease.freshLifecyclePane = pane;
  }

  /** psmux addresses a pane by its session's name, so a runtime switch's rename gives a pane a new address. A fresh
   * standing its launch noted moves with it; none is granted. */
  moveFreshLifecyclePane(nodeId: string, from: string, to: string): void {
    const lease = this.scope.getStore()?.get(nodeId);
    if (!lease?.active || !lease.lifecycle) throw new DeliveryGuardError("guard_lease_required", "A fresh pane requires its creation lifecycle lease.");
    this.assertCurrent(nodeId, lease);
    if (lease.freshLifecyclePane === from) lease.freshLifecyclePane = to;
  }

  /** #3901: `rig down`'s exit step saw the agent in `pane` gone (its process ended), or found only its shell there, under
   *  the seat's writing lifecycle lease. The pane then shows that shell, which the input reader can't read, so the pane's
   *  close under this lease stops only on text read in its input (beforeInput). An agent that may still be up isn't
   *  noted, and outside that lease nothing is recorded: the close is then checked as before. */
  noteAgentExit(nodeId: string, pane: string): void {
    const lease = this.scope.getStore()?.get(nodeId);
    if (lease?.active && lease.lifecycle) lease.agentExitPane = pane;
  }

  private ownsFreshInput(lease: Lease): boolean {
    return !!lease.lifecycle && !!lease.freshLifecyclePane
      && (lease.target.pane === null || lease.target.pane === lease.freshLifecyclePane);
  }

  private assertCurrent(name: string, lease: Lease): void {
    if (!lease.active || !this.same(lease.target, this.target(name))) {
      throw new DeliveryGuardError("guard_target_changed", "Input target/occupant changed; no input written.");
    }
  }

  /** Synchronous final-effect check: no await between this and issuing the write. */
  checkInput(name: string): void {
    const target = this.target(name);
    const lease = this.scope.getStore()?.get(target.nodeId);
    if (!lease) throw new DeliveryGuardError("guard_lease_required", "Input requires an active operation lease.");
    this.assertCurrent(name, lease);
    if (lease.origin === "custody") {
      throw new DeliveryGuardError("guard_lease_required", "Custody cleanup does not authorize input or writing lifecycle operations.");
    }
    if (lease.origin === "automatic" && !this.ownsFreshInput(lease) && lease.config?.mode === "draft-aware"
      && lease.humanEpoch !== (this.humanEpochs.get(target.nodeId) ?? 0)) {
      throw new DeliveryGuardError("draft_input_changed", "Human input arrived during this delivery. No further automatic input was written.");
    }
  }

  needsInputCheck(name: string): boolean {
    const target = this.maybeTarget(name);
    if (!target) return false; // Proven private probes have no managed-seat policy.
    const lease = this.scope.getStore()?.get(target.nodeId);
    return !!lease?.active && lease.origin === "automatic" && !this.ownsFreshInput(lease) && lease.config?.mode === "draft-aware";
  }

  /** Called at the paste/key boundary after file and buffer preparation. A paste this guard left unsubmitted (#2429) can
   * be submitted ahead of a delivery: its own check passes `"recognize"` to find it, and then the adapter, before the
   * paste, passes the delivery's other checks and the Enter, which run in that order. `close`: the check is for closing
   * the seat's terminal (killSession). */
  async beforeInput(name: string, submit = false, pasteText?: string,
    leftover?: "recognize" | { checks: () => Promise<void>; enter: () => Promise<boolean> }, close = false): Promise<void> {
    if (!this.needsInputCheck(name)) return;
    const target = this.target(name);
    const lease = this.scope.getStore()!.get(target.nodeId)!;
    const read = async () => {
      const owned = submit && lease.staged && lease.inputFrame ? { text: lease.staged.text, frame: lease.inputFrame } : undefined;
      const observed = await this.inspectInput?.(target, owned).catch(() => null) ?? null;
      this.checkInput(name);
      return observed;
    };
    const unknown = (reading: ComposerInput | null) => new DeliveryGuardError("draft_input_unknown", "The current input cannot be read. Automatic delivery is held.", inputReadDiagnostic("draft-aware", reading));
    let input = await read();
    // The close after OpenRig's own exit step saw this pane's agent gone (noteAgentExit): the pane shows the shell that agent
    // left, which doesn't read as an input, so only text read there stops it.
    if (close && lease.agentExitPane === lease.target.pane) {
      // A pane left in copy mode shows no input, and a person may have started another agent in that shell since, with a
      // draft: the mode is left and the input read again, as below. The terminal is closing, so it's left even while a person
      // is in it. A mode that can't be left reads as before.
      if (input?.state === "unknown" && input.unknownReason === "pane_in_mode" && this.leaveMode) {
        await this.leaveMode(target).catch(() => undefined);
        input = await read();
      }
      if (input?.state === "text") throw new DeliveryGuardError("draft_input_busy", CLOSE_DRAFT_MESSAGE);
      return;
    }
    // A pane left in a tmux mode (copy mode, after a person scrolled back) shows no input to read, and that's no sign of a
    // draft. deliver() leaves every mode before it types (#331); leave it here first, the same way, so the input is read
    // as it is (#4272). Before a paste, not while a writable client is active: the person may still be scrolling, and the
    // paste boundary would hold on that same activity, so leaving would only lose their place. At the Enter step for this
    // lease's own paste, leaving completes the delivery, and the Enter still needs the input to hold exactly that text, so
    // the mode is left there regardless; otherwise the paste would be stranded. A mode that can't be left still reads
    // unknown and holds, as before.
    if (input?.state === "unknown" && input.unknownReason === "pane_in_mode" && this.leaveMode) {
      if (!(submit && lease.staged)) await this.assertClientsQuiet(target);
      await this.leaveMode(target).catch(() => undefined);
      input = await read();
    }
    // Claude may still be redrawing this lease's own paste, or showing its paste hint: bounded re-reads before refusing
    // its Enter. Each read checks this lease again, so input from a person through OpenRig still ends the wait.
    let rereads = 0;
    for (let waited = 0; !lease.deliverNowOrNotAtAll && submit && lease.staged && (!input || input.state === "unknown") && waited < OWN_PASTE_REREAD_LIMIT_MS; waited += OWN_INPUT_REREAD_MS) {
      await this.sleep(OWN_INPUT_REREAD_MS); input = await read(); rereads++;
    }
    if (!input || input.state === "unknown") {
      // No Enter was sent, so the paste stays there unsubmitted, and the next delivery may recognize it as OpenRig's.
      if (submit) this.keepLeftover(lease, input, "draft_input_unknown");
      else if (leftover !== undefined) this.readLeftover(target, input, false);
      throw unknown(input);
    }
    // A paste whose own admission the seat's level now holds (an OpenRig notice at queue-only, say) isn't submitted by
    // another delivery either: the input holds it, so this delivery is held as for any draft.
    if (leftover === "recognize" && !submit && this.readLeftover(target, input, false) === "own" && this.leftoverAdmitted(target.nodeId)) {
      lease.ownLeftover = "recognized";
      return;
    }
    if (typeof leftover === "object" && lease.ownLeftover === "recognized") input = await this.pressLeftover(target, lease, input, read, unknown, leftover);
    if (submit) {
      // The TUI may render the collapsed label only after notePasted's read.
      // If no label was recorded, recognize it in this same lease and original composer. A label without a line count
      // (`[Pasted text #K]`, a single-line paste) says only its paste ID, and a person may have replaced our paste with
      // their own single line by then: that one counts as ours only when notePasted recorded it (#2429).
      const late = lease.staged && !lease.staged.collapsedPaste && !!lease.inputFrame
        && lease.inputFrame === input.frame && ownCollapsedPaste(input, lease.staged.text);
      const label = late ? COMPOSER_COLLAPSED_PASTE_PATTERN.exec(late) : null;
      const collapsed = !!late && !(label && label[1] === undefined);
      // Past the first re-read, a late counted label could be a person's own paste of the same line count, typed at the
      // terminal where no OpenRig input shows it. It's ours only if no writable client was active since our paste;
      // otherwise the paste stays, recorded as a leftover, with no Enter.
      if (collapsed && rereads > 1 && await this.clientActiveSince(target, lease.staged!.pastedAt)) {
        this.keepLeftover(lease, input, "draft_input_unknown");
        throw new DeliveryGuardError("draft_input_unknown", "OpenRig couldn't confirm the collapsed paste is still its own: a terminal client was active since it was pasted. Automatic delivery is held.",
          inputReadDiagnostic("draft-aware", input, "client_activity_since_paste"));
      }
      const owned = lease.staged && (composerContainsOwnedText(input, lease.staged.text)
        || !!collapsed || !!lease.staged.collapsedPaste && input.cursorAtEnd && input.collapsedPaste === lease.staged.collapsedPaste);
      if (!owned) {
        // The paste stays in the input with its Enter withheld, as when the input can't be read: recorded, so a later
        // delivery or the follow-up can submit it if the input then shows exactly it, and named in the receipt.
        this.keepLeftover(lease, input, "draft_input_changed");
        throw new DeliveryGuardError("draft_input_changed", "The input no longer contains only this delivery's staged text. Enter was not sent.");
      }
    } else if (input.state !== "empty") {
      throw new DeliveryGuardError("draft_input_busy", close ? CLOSE_DRAFT_MESSAGE : "The seat has an unsubmitted input. Automatic delivery is held.");
    } else {
      // Right before the paste (the adapter's check passes the text): the read above is a snapshot, and a draft typed
      // after it would get the paste appended and then lose the Enter, with the paste left in the person's input (#3076).
      if (pasteText !== undefined) {
        input = await this.quietBeforePaste(target, read, unknown);
        // The input reads empty right before this paste: a paste recorded as left there earlier isn't anymore.
        const earlier = this.leftovers.get(target.nodeId);
        if (earlier) this.settleLeftover(target.nodeId, earlier, "clear");
      }
      const uncertainty = pasteText === undefined ? null : composerPasteUncertainty(input, pasteText);
      if (uncertainty) {
        const message = uncertainty === "controls"
          ? "OpenRig couldn't confirm the layout of tabs or control characters. Send the message without them; nothing was pasted."
          : uncertainty === "long"
            ? "OpenRig couldn't confirm ownership of Codex's collapsed long paste. Send a shorter message; nothing was pasted. Turning this seat's typing guard off explicitly disables draft protection."
            : "OpenRig couldn't confirm the complete message would stay visible in this Codex viewport. Open a larger terminal or shorten the message, then retry this request; nothing was pasted.";
        throw new DeliveryGuardError("draft_input_unknown", message, inputReadDiagnostic("draft-aware", input, `paste_${uncertainty}`));
      }
      lease.inputFrame = input.frame;
    }
  }

  /** No recent writable-client activity before a short wait, the input still empty when read again after it, and still
   *  no recent activity after that read. A time tmux can't report holds the paste, as an unreadable input does. The
   *  read it returns is the one the paste goes on. Typing after this final check and before the paste can still leave
   *  the notice beside the person's draft. In the tested append-mode schedule the Enter is then refused and nothing is
   *  submitted or deleted; that isn't a guarantee for every interleaving (#3076). */
  private async quietBeforePaste(target: GuardTarget, read: () => Promise<ComposerInput | null>,
    unknown: (reading: ComposerInput | null) => DeliveryGuardError): Promise<ComposerInput> {
    const quiet = () => this.assertClientsQuiet(target);
    await quiet();
    await this.sleep(PASTE_SETTLE_MS);
    const again = await read();
    if (!again || again.state === "unknown") throw unknown(again);
    if (again.state !== "empty") throw new DeliveryGuardError("draft_input_busy", "The input changed just before the paste. Automatic delivery is held; nothing was pasted.");
    await quiet();
    return again;
  }

  /** No writable client of the seat had activity within the quiet window. A time tmux can't report holds as unreadable;
   *  recent activity holds as busy. With no activity reader, there's nothing to check. */
  private async assertClientsQuiet(target: GuardTarget): Promise<void> {
    if (!this.inputActivity) return;
    const last = await this.inputActivity(target).then(at => ({ at }), () => null);
    // Its own diagnostic: a caller keeps the last one it was given, which would otherwise be an earlier refusal's.
    if (!last) throw new DeliveryGuardError("draft_input_unknown", "OpenRig couldn't read the recent activity of the seat's terminal clients. Automatic delivery is held; nothing was pasted.",
      inputReadDiagnostic("draft-aware", null, "client_activity_unavailable"));
    // tmux reports whole seconds: activity at N.999 s reads as N, so the quiet window counts from the end of that second.
    if (last.at !== null && Date.now() - (last.at + CLIENT_ACTIVITY_PRECISION_MS) < INPUT_QUIET_MS) {
      throw new DeliveryGuardError("draft_input_busy", "A writable client of this seat had recent activity. Automatic delivery is held; nothing was pasted.");
    }
  }

  /** Whether a writable client of the seat was active since `since` (epoch ms). tmux reports whole seconds, so activity
   *  in that second counts, and so does a time tmux can't report or a paste time that wasn't seen. With no activity
   *  reader, as before a paste, there's nothing to check. */
  private async clientActiveSince(target: GuardTarget, since: number | undefined): Promise<boolean> {
    if (!this.inputActivity) return false;
    if (since === undefined) return true;
    const last = await this.inputActivity(target).then(at => ({ at }), () => null);
    return !last || (last.at !== null && last.at + CLIENT_ACTIVITY_PRECISION_MS >= since);
  }

  /** A leftover paste is OpenRig's only while it's exactly there: the same occupant (the caller checks), no person's input
   * through OpenRig since, and its text or the label recorded for it with the cursor at the end. A label first seen later
   * proves nothing (#1871), even one counting the paste's own line breaks: it could be a person's own paste of the same
   * line count, made at the seat's terminal, and tmux lists only the clients attached now, so a client that has since
   * detached leaves no sign it was there. Input that shows the paste's text or recorded label beside anything else is
   * `mixed`; the rest, such a label included, is `other`. */
  private attribute(left: Leftover, target: GuardTarget, input: ComposerInput): LeftoverReading {
    if (input.state === "unknown") return "unreadable";
    const shown = composerContainsOwnedText(input, left.text)
      || !!left.collapsedPaste && input.cursorAtEnd && input.collapsedPaste === left.collapsedPaste;
    if (shown) return !left.disowned && left.humanEpoch === (this.humanEpochs.get(target.nodeId) ?? 0) ? "own" : "other";
    const flat = (text: string) => text.replace(/\s+/g, "");
    const box = flat(input.rows.join("\n"));
    const part = (!!flat(left.text) && box.includes(flat(left.text))) || (!!left.collapsedPaste && box.includes(flat(left.collapsedPaste)));
    return part ? "mixed" : "other";
  }

  /** Whether the seat's level still lets the recorded paste's own input type: the input its delivery was admitted as.
   *  A paste no delivery admitted (OpenRig's lifecycle text) has no admission to check. Nothing recorded: false. */
  private leftoverAdmitted(nodeId: string): boolean {
    const left = this.leftovers.get(nodeId);
    if (!left) return false;
    if (!left.admission) return true;
    const config = this.configuration(nodeId);
    return !holds(config.desired, left.admission) && !holds(config.effective, left.admission);
  }

  /** Reads a recorded paste against the input. An input read empty ends it (cleared or submitted at the seat; which is
   *  unknown), as does a changed occupant or pane; otherwise what the input showed is kept for the stuck sweep's finding.
   *  With `disown`, a reading that isn't `own` takes away its Enter authority for good, as the #2429 check after
   *  recognizing it did by forgetting it; it stays recorded while the input isn't clear. Null with nothing recorded. */
  private readLeftover(target: GuardTarget, input: ComposerInput | null, disown: boolean): LeftoverReading | "clear" | null {
    const left = this.leftovers.get(target.nodeId);
    if (!left) return null;
    if (!this.same(left.target, target)) { this.settleLeftover(target.nodeId, left, "replaced"); return null; }
    if (input?.state === "empty") { this.settleLeftover(target.nodeId, left, "clear"); return "clear"; }
    const reading = input ? this.attribute(left, target, input) : "unreadable";
    left.lastRead = { at: new Date().toISOString(), reading };
    if (disown && reading !== "own") left.disowned = true;
    return reading;
  }

  /** The lease's own paste stays in the input with its Enter withheld: its facts for the receipt (never its text), and,
   *  unless it must not be submitted automatically, the record a later delivery or the bounded follow-up knows it by. A
   *  paste goes in only on an input read empty, so a record left from before it is over. */
  private keepLeftover(lease: Lease, reading: ComposerInput | null, reason: string): void {
    const staged = lease.staged;
    if (!staged) return;
    const bytes = Buffer.from(staged.text, "utf8");
    lease.withheld = {
      attemptId: randomUUID(), recordedAt: new Date().toISOString(),
      pastedAt: staged.pastedAt === undefined ? null : new Date(staged.pastedAt).toISOString(),
      sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, newlines: staged.text.split("\n").length - 1,
      recordedLabel: labelFact(staged.collapsedPaste),
      reading: reading && reading.state !== "unknown" ? { state: reading.state, label: labelFact(reading.collapsedPaste),
        cursorAtEnd: reading.cursorAtEnd, frameMatched: !!lease.inputFrame && lease.inputFrame === reading.frame, rows: reading.rows.length } : null,
      reason,
    };
    const nodeId = lease.target.nodeId;
    const earlier = this.leftovers.get(nodeId);
    if (earlier) this.settleLeftover(nodeId, earlier, "clear");
    if (staged.noAutomaticResubmit) return;
    this.leftovers.set(nodeId, { target: lease.target, humanEpoch: lease.humanEpoch, text: staged.text, collapsedPaste: staged.collapsedPaste,
      ...(staged.pastedAt !== undefined ? { pastedAt: staged.pastedAt } : {}), ...(lease.admission ? { admission: lease.admission } : {}),
      withheld: lease.withheld });
  }

  /** #2429: the paste this guard left unsubmitted, recognized for this delivery, is submitted ahead of it. The delivery's
   *  own checks come first; one that refuses leaves the record for the next delivery. Then the input is read again, since
   *  the checks can wait, and the Enter goes only on the same paste, while the seat's level still admits the paste's own
   *  input; `enter` repeats the synchronous checks before its key, and one that refuses throws and keeps the record. The
   *  Enter counts as taken only when the input then reads empty. A paste still shown as OpenRig's after its Enter wasn't
   *  taken: it stays recorded, for one more bounded try later (#14's rule). Input read as anything else, or not read at
   *  all (a read that fails, or one refused because a person's input came through OpenRig since), leaves it pressed:
   *  whether the seat took it is unknown, so it stays recorded and named, with no Enter authority, as after a key that
   *  reported a failure. Returns the input as it then reads. */
  private async pressLeftover(target: GuardTarget, lease: Lease, input: ComposerInput, read: () => Promise<ComposerInput | null>,
    unknown: (reading: ComposerInput | null) => DeliveryGuardError, leftover: { checks: () => Promise<void>; enter: () => Promise<boolean> }): Promise<ComposerInput> {
    const left = this.leftovers.get(target.nodeId);
    if (!left || this.readLeftover(target, input, true) !== "own") return input;
    await leftover.checks();
    const still = await read();
    const owned = this.readLeftover(target, still?.state === "unknown" ? null : still, true) === "own" && this.leftoverAdmitted(target.nodeId);
    const triedAt = new Date().toISOString();
    const entered = owned && await leftover.enter();
    if (!entered) {
      // A key that reported a failure may still have gone in: the paste isn't OpenRig's to press again. Nor is it known
      // to be gone, so it stays recorded and named, with no Enter authority, until the input reads empty; the record and
      // its receipts keep when the key was tried, so the report doesn't say OpenRig submitted nothing. A check that
      // refuses throws before the key, and with no `owned` no key is sent: nothing is recorded then.
      if (owned) { left.disowned = true; left.enterFailedAt = triedAt; this.reportUnknownEnter(left, "enterFailedAt", triedAt); }
      return input;
    }
    const pressedAt = new Date().toISOString();
    lease.ownLeftover = "pressed";
    lease.ownLeftoverIds = [...left.outboxIds ?? []];
    let after: ComposerInput | null = null;
    try {
      await this.sleep(OWN_INPUT_REREAD_MS);
      after = await read();
    } finally {
      if (after?.state === "empty") {
        lease.ownLeftover = "submitted";
        this.settleLeftover(target.nodeId, left, "submitted");
      } else {
        const reading = after ? this.attribute(left, target, after) : "unreadable";
        left.lastRead = { at: new Date().toISOString(), reading };
        if (reading !== "own") { left.disowned = true; left.pressedAt = pressedAt; this.reportUnknownEnter(left, "pressedAt", pressedAt); }
      }
    }
    if (!after || after.state === "unknown") throw unknown(after);
    return after;
  }

  /** The bounded follow-up's try, under its own delivery lease and with no message of its own: Enter on the paste this
   *  guard left unsubmitted, only while the input reads exactly it as OpenRig's, through `leftover`'s checks and key in
   *  the order a delivery's submit-first step runs them. Nothing is typed or cleared. Says what it found and did. */
  async submitLeftover(name: string, leftover: { checks: () => Promise<void>; enter: () => Promise<boolean> }): Promise<LeftoverTry> {
    if (!this.needsInputCheck(name)) return "none";
    const target = this.target(name);
    const lease = this.scope.getStore()!.get(target.nodeId)!;
    if (!this.leftovers.get(target.nodeId) || this.leftovers.get(target.nodeId)!.disowned) return "none";
    const read = async () => {
      const observed = await this.inspectInput?.(target).catch(() => null) ?? null;
      this.checkInput(name);
      return observed;
    };
    const unknown = (reading: ComposerInput | null) => new DeliveryGuardError("draft_input_unknown", "The current input cannot be read. Automatic delivery is held.", inputReadDiagnostic("draft-aware", reading));
    const input = await read();
    const seen = this.readLeftover(target, input?.state === "unknown" ? null : input, false);
    if (seen !== "own") return seen ?? "none";
    lease.ownLeftover = "recognized";
    // pressLeftover moves it on to submitted or pressed once its Enter goes in.
    const outcome = () => lease.ownLeftover as Lease["ownLeftover"];
    try { await this.pressLeftover(target, lease, input!, read, unknown, leftover); }
    catch (error) { if (outcome() === "recognized") throw error; /* the Enter went in; the read after it couldn't be read: pressed */ }
    return outcome() === "submitted" ? "submitted" : outcome() === "pressed" ? "pressed" : "not_pressed";
  }

  /** This lease's own paste stays in the input with no Enter for a reason the guard's own read didn't find (`reason`:
   *  draft_wake_superseded, a queue wake whose row moved on between its paste and its Enter; target_needs_input, a prompt
   *  that opened there after this delivery submitted the guard's own earlier paste). It's kept as a paste whose
   *  Enter the guard withheld, with what the input shows now: named while it stands, and submitted by a later delivery or
   *  the bounded follow-up only while the input shows exactly it. An input read empty holds nothing to keep. */
  async keepOwnPaste(name: string, reason: string): Promise<void> {
    if (!this.needsInputCheck(name)) return;
    const target = this.target(name);
    const lease = this.scope.getStore()?.get(target.nodeId);
    const staged = lease?.staged;
    if (!lease || !staged || lease.withheld) return;
    const owned = lease.inputFrame ? { text: staged.text, frame: lease.inputFrame } : undefined;
    const input = await this.inspectInput?.(target, owned).catch(() => null) ?? null;
    if (input?.state === "empty") return;
    this.keepLeftover(lease, input, reason);
  }

  /** This lease's own paste, when the guard withheld its Enter: the facts its receipt keeps. */
  withheldPaste(name: string): WithheldPaste | undefined {
    const target = this.maybeTarget(name);
    return target ? this.scope.getStore()?.get(target.nodeId)?.withheld : undefined;
  }

  /** Under the lease that withheld its paste's Enter: the deliveries that paste belongs to, which its record then names. */
  attributeWithheld(name: string, outboxIds: readonly string[]): void {
    const target = this.maybeTarget(name);
    const withheld = target ? this.scope.getStore()?.get(target.nodeId)?.withheld : undefined;
    const left = target ? this.leftovers.get(target.nodeId) : undefined;
    if (withheld && left?.withheld?.attemptId === withheld.attemptId) left.outboxIds = [...outboxIds];
  }

  /** The deliveries whose paste this delivery submitted first (#2429), so its result can say whether that wake was still current. */
  submittedLeftoverIds(name: string): string[] {
    const target = this.maybeTarget(name);
    const lease = target ? this.scope.getStore()?.get(target.nodeId) : undefined;
    return lease?.ownLeftover === "submitted" ? [...lease.ownLeftoverIds ?? []] : [];
  }

  /** Whether this delivery pressed Enter on the paste the guard left unsubmitted and the input didn't then read empty. */
  pressedOwnLeftover(name: string): boolean {
    const target = this.maybeTarget(name);
    return !!target && this.scope.getStore()?.get(target.nodeId)?.ownLeftover === "pressed";
  }

  /** The preflight recognized our withheld-Enter paste. Transport must let it reach the adapter's existing recovery
   * check instead of treating it as a person's draft. This is not permission to press Enter: the adapter rechecks
   * ownership and this delivery's checks immediately before that key. */
  recognizedOwnLeftover(name: string): boolean {
    if (!this.needsInputCheck(name)) return false;
    const target = this.target(name);
    return this.scope.getStore()?.get(target.nodeId)?.ownLeftover === "recognized";
  }

  /** Whether this delivery submitted a paste the guard had left unsubmitted, so its result can say so. */
  submittedOwnLeftover(name: string): boolean {
    const target = this.maybeTarget(name);
    return !!target && this.scope.getStore()?.get(target.nodeId)?.ownLeftover === "submitted";
  }

  expectStagedInput(name: string, text: string, noAutomaticResubmit?: boolean): void {
    if (!this.needsInputCheck(name)) return;
    const target = this.target(name);
    this.scope.getStore()!.get(target.nodeId)!.staged = { text, collapsedPaste: null, noAutomaticResubmit };
  }

  async notePasted(name: string, text: string, noAutomaticResubmit?: boolean): Promise<void> {
    try {
      if (!this.needsInputCheck(name)) return;
      const target = this.target(name);
      const lease = this.scope.getStore()!.get(target.nodeId)!;
      lease.staged = { text, collapsedPaste: null, pastedAt: Date.now(), noAutomaticResubmit };
      delete lease.withheld;
      const input = await this.inspectInput?.(target, lease.inputFrame ? { text, frame: lease.inputFrame } : undefined).catch(() => null) ?? null;
      if (input) lease.staged.collapsedPaste = ownCollapsedPaste(input, text);
    } catch { /* Observation cannot turn a completed paste into a claimed no-write failure. */ }
  }

  noteSubmitted(name: string): void {
    try {
      const target = this.maybeTarget(name);
      const lease = target && this.scope.getStore()?.get(target.nodeId);
      if (lease) lease.staged = undefined;
    } catch { /* Enter already succeeded. */ }
  }

  /** Reconciliation is a synchronous DB transaction, not a nested input operation.
   * Refuse rather than waiting on a sender that could itself be awaiting this call.
   * Pending activation and explicit human input protect the same occupant boundary. */
  reconcileBinding<T>(expected: GuardTarget, commit: () => T): T {
    if (!this.same(expected, this.target(expected.nodeId))) {
      throw new DeliveryGuardError("guard_target_changed", "Reconciliation target changed during observation; retry with current identity.");
    }
    if (this.tails.has(expected.nodeId) || [...this.humanLeases].some(l => l.active && l.target.nodeId === expected.nodeId)) {
      throw new DeliveryGuardError("guard_operation_in_progress", "Seat operation in progress; reconciliation did not change custody. Retry after it finishes.");
    }
    const config = this.configuration(expected.nodeId);
    if (config.desired.mode !== "off" || config.effective.mode !== "off") {
      throw new DeliveryGuardError("typing_guard_enabled", "Reconciliation cannot replace the occupant while typing protection is enabled.");
    }
    return commit();
  }

  async input<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const target = this.target(name);
    const lease = this.scope.getStore()?.get(target.nodeId);
    if (lease?.active) { this.checkInput(name); return fn(); }
    return this.operation(name, fn);
  }

  /** Internal broker path only; never an option accepted by the send HTTP route. */
  async humanInput<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const target = this.target(name);
    const humanEpoch = (this.humanEpochs.get(target.nodeId) ?? 0) + 1;
    this.humanEpochs.set(target.nodeId, humanEpoch);
    this.humanInputAt.set(target.nodeId, Date.now());
    const inherited = this.scope.getStore()?.get(target.nodeId);
    const lease: Lease = { target, active: true, serialOwner: inherited?.active ? inherited.serialOwner : undefined, origin: "human", humanEpoch };
    this.humanLeases.add(lease);
    try { return await this.scope.run(new Map([...(this.scope.getStore() ?? []), [lease.target.nodeId, lease]]), fn); }
    finally { lease.active = false; this.humanLeases.delete(lease); }
  }
}

/** Current binding, never a latest historical session-name guess. Unbound seats
 * resolve by node/canonical address for preferences and lifecycle preflight.
 * #174: an archived rig can keep a binding to the same session name as a live
 * seat, so unarchived matches win; archived ones count only when nothing else
 * matches. Exactly one match is still required. */
export function resolveGuardTarget(db: Database.Database, name: string): GuardTarget | null {
  // Reuse the plan, not its rows: each input check must still see a changed binding or occupant.
  const rows = reusedStatement(db, `SELECT n.id AS nodeId,
      coalesce(b.tmux_session, replace(n.logical_id,'.','-') || '@' || r.name) AS session,
      b.tmux_pane AS pane,
      (SELECT generation_uuid FROM occupant_tenures t WHERE t.node_id=n.id ORDER BY generation_ordinal DESC LIMIT 1) AS occupant,
      b.tmux_session AS physicalName, n.logical_id AS logicalId, r.name AS rigName,
      (SELECT status FROM sessions WHERE node_id=n.id ORDER BY id DESC LIMIT 1) AS latestStatus,
      r.archived_at AS archivedAt
    FROM nodes n JOIN rigs r ON r.id=n.rig_id LEFT JOIN bindings b ON b.node_id=n.id
    WHERE n.id=? OR b.tmux_session=? OR b.tmux_pane=? OR n.logical_id=?
      OR (replace(n.logical_id,'.','-') || '@' || r.name=?
        AND (b.tmux_session IS NULL OR b.tmux_session=(SELECT session_name FROM sessions WHERE node_id=n.id ORDER BY id DESC LIMIT 1))
      )`)
    .all(name, name, name, name, name) as Array<GuardTarget & { archivedAt: string | null; physicalName: string | null; logicalId: string; rigName: string; latestStatus: string | null }>;
  const eligible = rows.filter(row => row.nodeId === name || row.physicalName === name || row.pane === name || row.logicalId === name
    || !hasOtherSeatHistory(db, name, row.nodeId));
  // A stopped same-seat predecessor may retain the exact physical spelling.
  // Omit only a proven same-seat predecessor. Unrelated/mismatched bindings
  // still compete, including owners without a current matching session row.
  // Explicit node/pane lookup and saved-history access remain separate.
  const current = name.includes("@") ? resolveCurrentSessionAddress(db, name) : null;
  const named = current ? eligible.filter(row => row.nodeId === current.nodeId || !isStoppedSeatPredecessor(row, current)) : eligible;
  const unarchived = named.filter((row) => row.archivedAt === null);
  const active = unarchived.length > 0 ? unarchived : named;
  const exact = active.filter(row => row.physicalName === name);
  const pool = exact.length ? exact : active;
  // An exact physical spelling cannot displace the routed logical recipient.
  if (pool.length !== 1 || (current && pool[0]!.nodeId !== current.nodeId)) return null;
  const { archivedAt: _archivedAt, physicalName: _physicalName, logicalId: _logicalId, rigName: _rigName, latestStatus: _latestStatus, ...target } = pool[0]!;
  return target;
}

/** An external-CLI seat by its external session name, which resolveGuardTarget's address rules don't match: the one
 *  unarchived external_cli binding with that name (its node and newest occupant generation), else null (none or several). */
export function resolveExternalCliNode(db: Database.Database, name: string): { nodeId: string; occupant: string | null } | null {
  const rows = db.prepare(`SELECT b.node_id AS nodeId, (SELECT generation_uuid FROM occupant_tenures t WHERE t.node_id=b.node_id ORDER BY generation_ordinal DESC LIMIT 1) AS occupant
    FROM bindings b JOIN nodes n ON n.id=b.node_id JOIN rigs r ON r.id=n.rig_id
    WHERE b.attachment_type='external_cli' AND b.external_session_name=? AND r.archived_at IS NULL`).all(name) as Array<{ nodeId: string; occupant: string | null }>;
  return rows.length === 1 ? rows[0]! : null;
}

/** An external-CLI seat's newest occupant generation by its external session name (see resolveExternalCliNode). */
export function resolveExternalCliOccupant(db: Database.Database, name: string): string | null {
  return resolveExternalCliNode(db, name)?.occupant ?? null;
}

export function watchdogTargetNameCarried(db: Database.Database, sessions: Pick<SessionRegistry, "carriesSessionName">, name: string): boolean {
  return sessions.carriesSessionName(name) || resolveAddressedNode(db, name) !== null;
}

/** Generation of the addressed seat, shared by watchdog selection and dispatch. Lookup errors remain errors. */
export function resolveAddressedOccupantGeneration(db: Database.Database, sessions: Pick<SessionRegistry, "currentOccupantTenure">, name: string): string | null {
  const target = resolveAddressedNode(db, name);
  // Preserve address selection, but read the tenure and newest session's unknown mark in one snapshot.
  return target ? sessions.currentOccupantTenure(target.nodeId)?.generationUuid ?? null : null;
}

/** The ledger's last generation can disprove an older job's target, but cannot identify an unknown occupant. */
export function resolveAddressedLastRecordedGeneration(db: Database.Database, name: string): string | null {
  return resolveAddressedNode(db, name)?.occupant ?? null;
}

function resolveAddressedNode(db: Database.Database, name: string) {
  return resolveGuardTarget(db, name) ?? resolveExternalCliNode(db, name);
}
