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
import { OutboxHandler, OutboxHandlerError, STANDBY_WAKE_HELD_TAG, WAKE_INTENT_PREFIX, type OutboxEntry } from "./outbox-handler.js";
import { readStandbyStop, type StandbyStop } from "./seat-standby.js";
import { physicalSessionName } from "./session-registry.js";
import type { SendResult } from "./session-transport.js";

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
 *  stop; an older stop's attempt says nothing about this one. */
export function readSeatWake(db: Database.Database, nodeId: string, standby: StandbyStop | null = readStandbyStop(db, nodeId)): SeatWake {
  let row: LedgerRow | undefined;
  try {
    row = db.prepare("SELECT last_attempt_at, last_outcome, consecutive_failures, last_success_at, standby_stop_seq FROM seat_cold_starts WHERE node_id = ?")
      .get(nodeId) as LedgerRow | undefined;
  } catch {
    return {};
  }
  if (!row) return {};
  const lastWokeAt = row.last_success_at ? { lastWokeAt: row.last_success_at } : {};
  if (!standby || row.standby_stop_seq !== standby.stopSeq) return lastWokeAt;
  if (row.last_outcome === "launching") return { wakeState: "waking", wakeStartedAt: row.last_attempt_at, ...lastWokeAt };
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

/** Edge 7: a seat waking normally isn't a seat that couldn't be woken. True when the row's wake is (or was) the seat's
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
  /** The ordinary send, for typing a kept message once the seat runs. */
  send: (sessionName: string, text: string, opts: { committedOutboxIds: string[]; actorSession: string }) => Promise<SendResult>;
  /** The delivery guard's current target for the seat, when it has one. */
  deliveryTarget?: (sessionName: string) => NonNullable<OutboxEntry["guardBinding"]> | null;
  log?: (line: string) => void;
}

export interface KeepInput {
  sessionName: string;
  text: string;
  /** The transport-derived sender (never a body claim); unknown when the send carried none. */
  sender: string | null;
  identityProvenance?: string;
  identityPrincipal?: string;
  deliveryId?: string;
}

export class StandbySends {
  private readonly passes = new Set<string>();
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

  /** Keep a send for a standby seat and start its wake. Answers at once; never waits for the wake. */
  keep(input: KeepInput, seat: { nodeId: string; stop: StandbyStop }): SendResult & Record<string, unknown> {
    const { sessionName } = input;
    const outboxId = input.deliveryId ?? `standby-held-${randomUUID()}`;
    const binding = this.deps.deliveryTarget?.(sessionName) ?? { nodeId: seat.nodeId, session: seat.stop.session, occupant: null, pane: seat.stop.pane };
    try {
      this.outbox.retain({ outboxId, senderSession: input.sender ?? "unknown", destinationSession: sessionName, body: input.text,
        tags: [STANDBY_WAKE_HELD_TAG],
        ...(input.identityProvenance ? { identityProvenance: input.identityProvenance } : {}),
        ...(input.identityPrincipal ? { identityPrincipal: input.identityPrincipal } : {}) },
      { ...binding, nodeId: seat.nodeId }, false, { coalesce: false });
    } catch (error) {
      const code = error instanceof OutboxHandlerError ? error.code : "send_failed";
      return { ok: false, sessionName, sent: false, inputPhase: "not_reached", reason: code, standbyStopped: true,
        error: code === "retained_quota_full"
          ? `${sessionName} is asleep, and its held-message quota is full, so this message wasn't kept or sent. See its held messages with: rig seat held-messages ${sessionName}`
          : `${sessionName} is asleep, and this message couldn't be kept (${error instanceof Error ? error.message : String(error)}). Nothing was sent.` };
    }
    const owed = () => this.heldFor(seat.nodeId).length > 0;
    const previous = readSeatWake(this.deps.db, seat.nodeId, seat.stop);
    let starting: Promise<boolean> | undefined;
    try {
      starting = this.deps.wakeStandby(sessionName, owed);
    } catch (error) {
      this.log(`${sessionName}: standby wake threw: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (starting) {
      starting.then(woke => (woke ? this.deliverHeld(sessionName) : undefined))
        .catch(error => this.log(`${sessionName}: kept-message delivery after wake: ${error instanceof Error ? error.message : String(error)}`));
    }
    // This stop's wake already failed (a failed wake is never retried on its own): the message is kept for the seat's next start.
    const failed = previous.wakeState === "wake_failed" || !starting;
    const wake: SeatWake = failed
      ? { wakeState: "wake_failed", wakeReason: previous.wakeReason ?? "the seat couldn't be woken (it isn't a seat this machine can start)",
        ...(previous.wakeStartedAt ? { wakeStartedAt: previous.wakeStartedAt } : {}), ...(previous.lastWokeAt ? { lastWokeAt: previous.lastWokeAt } : {}) }
      : { wakeState: "waking", wakeStartedAt: previous.wakeStartedAt ?? new Date().toISOString(), ...(previous.lastWokeAt ? { lastWokeAt: previous.lastWokeAt } : {}) };
    return { ok: true, sessionName, outcome: "retained", sent: false, verified: false, inputPhase: "not_reached", outboxIds: [outboxId],
      reason: failed ? "seat_wake_failed" : "seat_waking", standbyStopped: true, ...wake,
      warning: failed
        ? `${sessionName} is asleep and couldn't be woken: ${wake.wakeReason}. Your message is kept and is typed once when the seat next runs (start it with rig launch).`
        : `${sessionName} is asleep; OpenRig is waking it. Your message is kept and is typed once when it's awake. Its state: rig ps --nodes` };
  }

  /** Kept messages for a seat, oldest first. */
  private heldFor(nodeId: string): Array<{ outbox_id: string }> {
    return this.deps.db.prepare(`SELECT outbox_id FROM outbox_entries WHERE delivery_state = 'retained'
      AND json_extract(guard_binding, '$.nodeId') = ?
      AND EXISTS (SELECT 1 FROM json_each(COALESCE(outbox_entries.tags,'[]')) WHERE value = ?)
      ORDER BY ts_dispatched, rowid`).all(nodeId, STANDBY_WAKE_HELD_TAG) as Array<{ outbox_id: string }>;
  }

  /** A queue notification still owed to the seat from before `before`: it goes first. */
  private queueOwedBefore(nodeId: string, before: string): boolean {
    return this.deps.db.prepare(`SELECT 1 FROM outbox_entries o WHERE o.outbox_id LIKE ? AND o.delivery_state IN ('pending','sending')
      AND o.ts_dispatched <= ? AND o.destination_session IN (SELECT session_name FROM sessions WHERE node_id = ?
        UNION SELECT tmux_session FROM bindings WHERE node_id = ?) LIMIT 1`)
      .get(`${WAKE_INTENT_PREFIX}%`, before, nodeId, nodeId) !== undefined;
  }

  /** Type the seat's kept messages once it runs: oldest first, each once (held → claimed → sent), behind queue
   *  notifications owed from before it. Safe to call on any activity: a standby seat, or a pass already running, is left. */
  async deliverHeld(sessionName: string): Promise<"done" | "asleep" | "behind_queue" | "held" | "skipped"> {
    const nodeId = nodeForSession(this.deps.db, sessionName);
    if (!nodeId || this.passes.has(nodeId)) return "skipped";
    if (readStandbyStop(this.deps.db, nodeId)) return "asleep";
    this.passes.add(nodeId);
    try {
      for (const { outbox_id } of this.heldFor(nodeId)) {
        const entry = this.outbox.getById(outbox_id);
        if (!entry) continue;
        if (this.queueOwedBefore(nodeId, entry.tsDispatched)) return "behind_queue";
        // The woken seat is the same seat with a new pane: the message follows it, never another seat.
        const target = this.deps.deliveryTarget?.(entry.destinationSession) ?? null;
        if (target && target.nodeId === nodeId && JSON.stringify(target) !== JSON.stringify(entry.guardBinding)) {
          this.deps.db.prepare("UPDATE outbox_entries SET guard_binding = ? WHERE outbox_id = ? AND delivery_state = 'retained'")
            .run(JSON.stringify(target), outbox_id);
        }
        if (!this.outbox.reopenHeld(outbox_id) || !this.outbox.claimForDelivery(outbox_id)) continue;
        let result: SendResult;
        try {
          result = await this.deps.send(entry.destinationSession, entry.body, { committedOutboxIds: [outbox_id], actorSession: entry.senderSession });
        } catch (error) {
          this.outbox.finalizeDelivery(outbox_id, "indeterminate");
          throw error;
        }
        const after = this.outbox.getById(outbox_id)?.deliveryState;
        if (after === "sending") {
          const state = result.ok && result.verified ? "delivered" : result.ok ? "indeterminate"
            : result.sent === false && (result.inputPhase === "not_reached" || result.inputPhase === undefined) ? "retained" : "indeterminate";
          if (state === "retained") this.outbox.retainUnwritten(outbox_id);
          else this.outbox.finalizeDelivery(outbox_id, state);
        }
        // Not typed (held by the guard, or refused before input): it stays kept, and so do the ones after it, in order.
        if (this.outbox.getById(outbox_id)?.deliveryState === "retained") return "held";
      }
      return "done";
    } finally {
      this.passes.delete(nodeId);
    }
  }

  private log(line: string): void {
    (this.deps.log ?? ((msg: string) => console.log(msg)))(`[standby-send] ${line}`);
  }
}
