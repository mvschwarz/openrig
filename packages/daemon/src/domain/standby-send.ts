// Wake on a send: a message to a standby seat (one the idle reaper stopped, `standbyStopped`) wakes it.
//
// The send doesn't fail and doesn't hang. The message is kept as a held outbox message for the seat (its own tag, the
// sender's verified identity, inside the seat's held-message quota and never folded into the sender's other held
// messages), the seat's standby wake is started (SeatColdStarter.wakeStandby, the same wake a queue row and a watchdog
// reminder use), and the sender is answered at once: kept, and waking. Once the seat runs, each kept message is typed
// once, oldest first, after any queue notification already owed to the seat, through the ordinary guarded send.
//
// The seat's wake as `rig ps` reads it (wakeState, wakeReason, wakeStartedAt, lastWokeAt) comes from the cold-start
// ledger for the seat's exact standby stop. "Asleep" stays `standbyStopped`; a wake that failed is the one state a
// person is told about. Nothing here reads asleep from an unknown state or a person's stop.
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { OutboxHandler, OutboxHandlerError, PASTE_REFUSED_TAG, STANDBY_WAKE_HELD_TAG, type OutboxEntry } from "./outbox-handler.js";
import { readStandbyStop, type StandbyStop } from "./seat-standby.js";
import { physicalSessionName } from "./session-registry.js";
import type { SendResult } from "./session-transport.js";
import type { WakeAsk, WakeGate } from "./wake-gate.js";

export { STANDBY_WAKE_HELD_TAG };

export type SeatWakeState = "waking" | "waiting_for_capacity" | "wake_failed";

/** A seat's wake, as the inventory shows it beside `standbyStopped`. Fields are present only when known. */
export interface SeatWake {
  wakeState?: SeatWakeState;
  wakeReason?: string;
  wakeStartedAt?: string;
  lastWokeAt?: string;
}

interface LedgerRow { last_attempt_at: string; last_outcome: string; consecutive_failures: number; last_success_at: string | null; standby_stop_seq: number | null }

/** The newest session row's node for a session name, the seat a send is for. */
function nodeForSession(db: Database.Database, sessionName: string): string | null {
  const physical = physicalSessionName(db, sessionName);
  const row = db.prepare("SELECT node_id FROM sessions WHERE session_name = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(physical) as { node_id: string | null } | undefined;
  return row?.node_id ?? null;
}

/** The seat's wake from the cold-start ledger. A ledger row counts for the current standby stop only when it names that
 *  stop; an older stop's attempt says nothing about this one. A wake still recorded as launching past the wake window
 *  didn't finish (the daemon may have stopped during it), and that stop isn't tried again: it reads as failed. */
export function readSeatWake(db: Database.Database, nodeId: string, standbyStop?: StandbyStop | null,
  now: number = Date.now()): SeatWake {
  let row: LedgerRow | undefined;
  let standby: StandbyStop | null;
  try {
    // Inside the protected read: a schema without what the standby reading needs reads as no wake, never an error.
    standby = standbyStop === undefined ? readStandbyStop(db, nodeId) : standbyStop;
    row = db.prepare("SELECT last_attempt_at, last_outcome, consecutive_failures, last_success_at, standby_stop_seq FROM seat_cold_starts WHERE node_id = ?")
      .get(nodeId) as LedgerRow | undefined;
  } catch {
    return {};
  }
  if (!row) return {};
  // When a launch last brought the seat up. A later attempt keeps that time (the ledger keeps last_success_at), but a
  // seat merely seen running (observed_running) writes its observation time there, so that time isn't a wake.
  const lastWokeAt = row.last_success_at && row.last_outcome !== "observed_running" ? { lastWokeAt: row.last_success_at } : {};
  if (!standby || row.standby_stop_seq !== standby.stopSeq) return lastWokeAt;
  if (row.last_outcome === "launching") {
    if (now - Date.parse(row.last_attempt_at) <= STANDBY_WAKE_WINDOW_MS) return { wakeState: "waking", wakeStartedAt: row.last_attempt_at, ...lastWokeAt };
    return { wakeState: "wake_failed", wakeStartedAt: row.last_attempt_at, ...lastWokeAt,
      wakeReason: `its wake started at ${row.last_attempt_at} and didn't finish within ${STANDBY_WAKE_WINDOW_MS / 60_000} minutes (the daemon may have stopped during it)` };
  }
  // Still standby after an attempt on this very stop: the wake didn't bring it back.
  return { wakeState: "wake_failed", wakeReason: wakeFailureReason(row.last_outcome), wakeStartedAt: row.last_attempt_at, ...lastWokeAt };
}

/** How long a standby wake may run before its seat's waiting work counts as undelivered (the stuck sweep). A resume
 *  normally takes seconds to a couple of minutes; past this the wake has overrun and is reported like a failed one. */
export const STANDBY_WAKE_WINDOW_MS = 10 * 60_000;

/** The seat a destination names, read for the stuck sweep: whether it's standby now, and its wake. Null when unknown. */
export function seatWakeForSession(db: Database.Database, sessionName: string): { standby: boolean; wake: SeatWake } | null {
  try {
    const nodeId = nodeForSession(db, sessionName);
    if (!nodeId) return null;
    const standby = readStandbyStop(db, nodeId);
    return { standby: standby !== null, wake: readSeatWake(db, nodeId, standby) };
  } catch {
    return null;
  }
}

/** A seat waking normally isn't a seat that couldn't be woken. True when the row's wake is (or was) the seat's
 *  ordinary wake: the seat is waking inside the wake window, or it has woken since the row's last wake attempt. A wake that
 *  failed, one that overran the window, and an asleep seat with no wake under way still count. */
export function wakingNormally(db: Database.Database, row: { destinationSession: string; lastNudgeAttempt?: string | null; tsCreated: string }, now: Date): boolean {
  const seat = seatWakeForSession(db, row.destinationSession);
  if (!seat) return false;
  const { wake } = seat;
  if (seat.standby) {
    return wake.wakeState === "waking" && !!wake.wakeStartedAt && now.getTime() - Date.parse(wake.wakeStartedAt) <= STANDBY_WAKE_WINDOW_MS;
  }
  const attempt = row.lastNudgeAttempt ?? row.tsCreated;
  return !!wake.lastWokeAt && Date.parse(wake.lastWokeAt) >= Date.parse(attempt) && now.getTime() - Date.parse(wake.lastWokeAt) <= STANDBY_WAKE_WINDOW_MS;
}

function wakeFailureReason(outcome: string): string {
  if (outcome === "fresh_primed") return "the seat's conversation couldn't be resumed, and it wasn't replaced with a new one";
  if (outcome === "already_running") return "the launch reported the seat already running, but its standby stop is still the latest";
  const at = outcome.indexOf(":");
  return (at > 0 ? outcome.slice(at + 1) : outcome).trim().slice(0, 300) || outcome;
}

export interface StandbySendDeps {
  db: Database.Database;
  /** SeatColdStarter.wakeStandby: joins a wake already under way for the seat. */
  wakeStandby: (destination: string, owed: () => boolean) => Promise<boolean> | undefined;
  /** SeatColdStarter.standbyWakeRefusal: why the seat's wake can't start at all (a pool agent, a seat no longer in its
   *  spec), read before it's asked for, so the sender is told rather than shown progress. */
  wakeRefusal?: (destination: string) => string | null;
  /** The one held-message pass (QueueRepository.deliverStandbyKeptMessages): types the seat's kept messages once it runs. */
  deliverKept: (sessionName: string) => Promise<string>;
  /** The delivery guard's current target for the seat, when it has one. */
  deliveryTarget?: (sessionName: string) => NonNullable<OutboxEntry["guardBinding"]> | null;
  /** The wake record (wake-gate.ts): a kept message is recorded as an explicit message held for the seat. */
  wakeGate?: Pick<WakeGate, "consider" | "complete">;
  log?: (line: string) => void;
}

/** A kept message's wake identity: the sender's own explicit message, the same one when it is kept and when the held-message
 *  pass types it, so both records name one message. Its evidence is the kept entry, never a cold start's. */
export function keptMessageWake(sender: string, outboxId: string): Omit<WakeAsk, "sessionName" | "route"> {
  return { decider: "rig-send", kind: "message", explicit: true, subject: sender, evidenceKey: `kept:${outboxId}` };
}

export interface KeepInput {
  sessionName: string;
  text: string;
  /** The transport-derived sender (never a body claim); unknown when the send carried none. */
  sender: string | null;
  identityProvenance?: string;
  identityPrincipal?: string;
  deliveryId?: string;
  /** The sender marked it urgent: it's kept as urgent and typed with the mark, as an urgent send is. */
  urgent?: boolean;
}

export class StandbySends {
  private readonly outbox: OutboxHandler;

  constructor(private readonly deps: StandbySendDeps) {
    this.outbox = new OutboxHandler(deps.db);
  }

  /** The standby stop of the seat a send is for, or null when the seat isn't standby (running, stopped by a person, unknown). */
  standbyFor(sessionName: string): { nodeId: string; stop: StandbyStop } | null {
    try {
      const nodeId = nodeForSession(this.deps.db, sessionName);
      const stop = nodeId ? readStandbyStop(this.deps.db, nodeId) : null;
      return nodeId && stop ? { nodeId, stop } : null;
    } catch {
      return null;
    }
  }

  /** An awake seat with messages still kept from its sleep: a new send goes behind them, so they arrive in order. */
  keptFor(sessionName: string): { nodeId: string; count: number } | null {
    try {
      const nodeId = nodeForSession(this.deps.db, sessionName);
      const count = nodeId ? this.heldFor(nodeId).length : 0;
      return nodeId && count > 0 ? { nodeId, count } : null;
    } catch {
      return null;
    }
  }

  /** Keep a send for a standby seat and start its wake; or, for an awake seat with kept messages (`seat` null), keep it
   *  behind them and type them in order. Answers at once; never waits for the wake. */
  keep(input: KeepInput, seat: { nodeId: string; stop: StandbyStop } | { nodeId: string; stop?: undefined }): SendResult & Record<string, unknown> {
    const { sessionName } = input;
    const asleep = !!seat.stop;
    const outboxId = input.deliveryId ?? `standby-held-${randomUUID()}`;
    const binding = this.deps.deliveryTarget?.(sessionName)
      ?? { nodeId: seat.nodeId, session: seat.stop?.session ?? sessionName, occupant: null, pane: seat.stop?.pane ?? null };
    const where = asleep ? `${sessionName} is asleep, and` : `${sessionName} still has messages kept from its sleep, and`;
    // A retry of a delivery ID whose send is under way joins nothing and changes nothing: that attempt owns it until it
    // settles (retain would turn it back to held, and it would be typed twice).
    const existing = this.outbox.getById(outboxId);
    if (existing?.deliveryState === "sending") {
      return { ok: false, sessionName, sent: false, inputPhase: "not_reached", reason: "delivery_in_progress", outboxIds: [outboxId],
        error: `This delivery ID is being sent to ${sessionName} now; this retry changed nothing. Check it with: rig seat held-messages ${sessionName}` };
    }
    // A retry of a message the guard refused for good (held, its kept tag withdrawn): it was attempted, wasn't typed and
    // won't be, so the answer says so rather than "kept".
    if (existing?.deliveryState === "retained" && existing.tags?.includes(PASTE_REFUSED_TAG)) {
      const why = (this.deps.db.prepare("SELECT json_extract(guard_delivery, '$.result.reason') AS reason FROM outbox_entries WHERE outbox_id = ?")
        .get(outboxId) as { reason: string | null } | undefined)?.reason;
      return { ok: false, sessionName, sent: false, inputPhase: "not_reached", reason: "delivery_already_attempted", outboxIds: [outboxId],
        error: `This delivery ID's message was attempted and can't be typed into ${sessionName}${why ? ` (${why})` : ""}; it wasn't sent and won't be. It stays held, readable with: rig seat held-messages ${sessionName}` };
    }
    let sameKept: boolean | undefined = false;
    try {
      // A kept message is never folded into the sender's other held messages, so none of them counts as room for it:
      // the seat's quota is checked against what's actually held. A retry of an ID already held is the same message.
      if (!existing) this.outbox.assertRetentionCapacity(seat.nodeId, input.text);
      // A retry of a message still kept, with the same sender, seat and words, is that message: its answer again. Its
      // binding may have moved with the seat's wake, so it isn't retained again (that would read as a conflict).
      sameKept = existing?.deliveryState === "retained" && existing.tags?.includes(STANDBY_WAKE_HELD_TAG)
        && existing.senderSession === (input.sender ?? "unknown") && existing.destinationSession === sessionName
        && existing.body === input.text && existing.guardBinding?.nodeId === seat.nodeId;
      if (!sameKept) this.outbox.retain({ outboxId, senderSession: input.sender ?? "unknown", destinationSession: sessionName, body: input.text,
        tags: [STANDBY_WAKE_HELD_TAG], ...(input.urgent ? { urgency: "urgent" as const } : {}),
        ...(input.identityProvenance ? { identityProvenance: input.identityProvenance } : {}),
        ...(input.identityPrincipal ? { identityPrincipal: input.identityPrincipal } : {}) },
      { ...binding, nodeId: seat.nodeId }, false, { coalesce: false });
    } catch (error) {
      const code = error instanceof OutboxHandlerError ? error.code : "send_failed";
      return { ok: false, sessionName, sent: false, inputPhase: "not_reached", reason: code, ...(asleep ? { standbyStopped: true } : {}),
        error: code === "retained_quota_full"
          ? `${where} its held-message quota is full, so this message wasn't kept or sent. See its held messages with: rig seat held-messages ${sessionName}`
          : code === "delivery_already_attempted"
          // A retry of a delivery ID that already has an outcome: that earlier send stands, and this one adds nothing.
          ? `This delivery ID was already sent to ${sessionName}, and that send has its outcome; this retry kept or typed nothing more. Check it with: rig seat held-messages ${sessionName}`
          : `${where} this message couldn't be kept (${error instanceof Error ? error.message : String(error)}). It wasn't sent.` };
    }
    // The sender's explicit message, recorded as held for the seat: nothing was typed, and the held-message pass types it
    // later under the same wake identity (keptMessageWake), joined by its entry. A retry of a message still kept adds no
    // record: it is the same message.
    if (!sameKept && this.deps.wakeGate) {
      const asked = this.deps.wakeGate.consider({ sessionName, route: null, ...keptMessageWake(input.sender ?? "unknown", outboxId) });
      this.deps.wakeGate.complete(asked.attemptId, { fact: "held", reporter: "openrig-observed", outboxId });
    }
    const kept = (count: number) => (count === 1 ? "" : ` (${count} kept messages for it now)`);
    if (!asleep) {
      void this.deps.deliverKept(sessionName)
        .catch(error => this.log(`${sessionName}: kept-message delivery: ${error instanceof Error ? error.message : String(error)}`));
      return { ok: true, sessionName, outcome: "retained", sent: false, verified: false, inputPhase: "not_reached", outboxIds: [outboxId],
        reason: "kept_in_order",
        warning: `${sessionName} still has messages kept from while it slept, so this one is typed after them, in order${kept(this.heldFor(seat.nodeId).length)}.` };
    }
    const owed = () => this.heldFor(seat.nodeId).length > 0;
    const previous = readSeatWake(this.deps.db, seat.nodeId, seat.stop!);
    let refusal: string | null = null;
    try { refusal = this.deps.wakeRefusal?.(sessionName) ?? null; } catch { refusal = null; }
    let starting: Promise<boolean> | undefined;
    if (!refusal && previous.wakeState !== "wake_failed") {
      try {
        starting = this.deps.wakeStandby(sessionName, owed);
      } catch (error) {
        this.log(`${sessionName}: standby wake threw: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (starting) {
      starting.then(woke => (woke ? this.deps.deliverKept(sessionName) : undefined))
        .catch(error => this.log(`${sessionName}: kept-message delivery after wake: ${error instanceof Error ? error.message : String(error)}`));
    }
    // This stop's wake already failed (a failed wake is never retried on its own), or it can't start: the message is
    // kept for the seat's next start, and the sender is told why rather than shown progress.
    const failed = !starting;
    const wake: SeatWake = failed
      ? { wakeState: "wake_failed", wakeReason: refusal ?? previous.wakeReason ?? "the seat couldn't be woken (it isn't a seat this machine can start)",
        ...(previous.wakeStartedAt ? { wakeStartedAt: previous.wakeStartedAt } : {}), ...(previous.lastWokeAt ? { lastWokeAt: previous.lastWokeAt } : {}) }
      : { wakeState: "waking", wakeStartedAt: previous.wakeStartedAt ?? new Date().toISOString(), ...(previous.lastWokeAt ? { lastWokeAt: previous.lastWokeAt } : {}) };
    const count = this.heldFor(seat.nodeId).length;
    return { ok: true, sessionName, outcome: "retained", sent: false, verified: false, inputPhase: "not_reached", outboxIds: [outboxId],
      reason: failed ? "seat_wake_failed" : "seat_waking", standbyStopped: true, ...wake,
      warning: failed
        ? `${sessionName} is asleep and couldn't be woken: ${wake.wakeReason}. Your message is kept for later delivery, but this attempt hasn't delivered it${kept(count)}. The seat may need recovery: start it with rig launch, and see the kept message with rig seat held-messages ${sessionName}. Don't resend it.`
        : `${sessionName} is asleep; OpenRig is waking it. Your message is kept for delivery once it's awake, but this attempt hasn't delivered it${kept(count)}. Its state: rig ps --nodes` };
  }

  /** Type the seat's kept messages once it runs, through the one held-message pass. Safe on any activity reading. */
  deliverHeld(sessionName: string): Promise<string> {
    return this.deps.deliverKept(sessionName);
  }

  /** Kept messages for a seat, oldest first. */
  private heldFor(nodeId: string): Array<{ outbox_id: string }> {
    return this.deps.db.prepare(`SELECT outbox_id FROM outbox_entries WHERE delivery_state = 'retained'
      AND json_extract(guard_binding, '$.nodeId') = ?
      AND EXISTS (SELECT 1 FROM json_each(COALESCE(outbox_entries.tags,'[]')) WHERE value = ?)
      ORDER BY ts_dispatched, rowid`).all(nodeId, STANDBY_WAKE_HELD_TAG) as Array<{ outbox_id: string }>;
  }

  private log(line: string): void {
    (this.deps.log ?? ((msg: string) => console.log(msg)))(`[standby-send] ${line}`);
  }
}
