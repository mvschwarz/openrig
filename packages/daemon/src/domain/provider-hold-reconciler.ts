// Turns a seat's own provider reports into dated holds (seat_provider_holds), one report at a time as it is recorded.
// Every hook a seat sends (and the Codex limit banner, which records itself as a hook) is an `agent.activity` event;
// this reads only the reason the activity store already typed for it, so it scans nothing.
//
//   usage limit      until the stated reset plus 30-90 s, or, with no stated reset (Codex), a next check
//   provider error   a next check: 5 min, doubling while errors repeat, at most 60 min
//   signed out       a next check: 15 min, doubling, at most 4 h
//   billing stop     as signed out
//
// A hold is never open-ended: it ends at its date unless a newer report re-dates it. A turn that went on (providerRecovery:
// a tool call, a question, a finished turn), or Codex's "limit cleared", ends the holds its report is newer than; a
// prompt that only started a turn doesn't, so the re-check a hold's end allows meets the stop again and the backoff grows.
// A report that comes more than the schedule's cap after the last hold ended starts the backoff again. Anything this
// can't read creates nothing.
//
// Reports are read by who sent them and when, not by when they arrive, as the activity store's own reads do: a report
// carries the occupant generation that sent it, so one from a predecessor (or one whose sender can't be told, while the
// seat has a known occupant) changes nothing; and one older than the occupant's newest recovery, arriving late, opens no
// hold.

import type Database from "better-sqlite3";
import type { AgentActivity, RigEvent } from "./types.js";
import { providerRecovery } from "./agent-activity-store.js";
import type { ProviderHoldKind } from "./wake-decision.js";
import type { ProviderHoldsStore } from "./wake-records.js";

const MINUTE = 60_000;
const NEXT_CHECK: Record<Exclude<ProviderHoldKind, "usage_limit">, { baseMs: number; capMs: number }> = {
  provider_error: { baseMs: 5 * MINUTE, capMs: 60 * MINUTE },
  signed_out: { baseMs: 15 * MINUTE, capMs: 240 * MINUTE },
  billing: { baseMs: 15 * MINUTE, capMs: 240 * MINUTE },
};
/** A usage limit with no stated reset is looked at again on the provider-error schedule. */
const UNSTATED_LIMIT = NEXT_CHECK.provider_error;
const RESET_JITTER_MS = { min: 30_000, max: 90_000 };

function holdKind(activity: AgentActivity): ProviderHoldKind | null {
  switch (activity.reason) {
    case "usage_limit": return "usage_limit";
    case "provider_auth_error": return "signed_out";
    case "provider_billing_error": return "billing";
    case "provider_error": return "provider_error";
    default: return null;
  }
}

export interface ProviderHoldReconcilerDeps {
  holds: ProviderHoldsStore;
  /** The seat's live occupant generation, or null when the ledger can't say (the activity store's own resolver). */
  currentGeneration?: (nodeId: string) => string | null;
  /** Whether a recorded generation is the current occupant's, continued only by no-launch adoptions (the ledger's
   *  isOccupantContinuedByAdoption, as the activity store reads occupants): its reports are the current occupant's. */
  continuedByAdoption?: (nodeId: string, generation: string) => boolean;
  now?: () => Date;
  /** For the reset jitter; injectable for tests. */
  random?: () => number;
  /** As WakeAttemptsStore's: reports are read into holds after the event's own turn of the event loop, and never wait for
   *  the database writer (startup). Off (tests, tools), each is read at once. */
  deferWrites?: boolean;
}

type Report = { nodeId: string; sessionName: string; activity: AgentActivity };

const isBusy = (err: unknown) => {
  const code = (err as { code?: string } | null)?.code;
  return code === "SQLITE_BUSY" || code === "SQLITE_BUSY_SNAPSHOT";
};

/** The seats a startup seed reads (ProviderHoldReconciler.seed): every Claude Code or Codex seat, named by its newest
 *  session. */
export function providerHoldSeedSeats(db: Database.Database): Array<{ nodeId: string; sessionName: string; runtime: string }> {
  return db.prepare(
    `SELECT n.id AS nodeId, n.runtime AS runtime, s.session_name AS sessionName FROM nodes n
       JOIN sessions s ON s.rowid = (SELECT MAX(rowid) FROM sessions WHERE node_id = n.id)
      WHERE n.runtime IN ('claude-code', 'codex')`,
  ).all() as Array<{ nodeId: string; sessionName: string; runtime: string }>;
}

export class ProviderHoldReconciler {
  private readonly now: () => Date;
  private readonly random: () => number;
  /** Reports not yet read into holds, oldest first, each with the time it arrived. They are read strictly in order: a hold
   *  and the recovery after it must not swap, or a stale hold could come back. Nothing is dropped. The queue can't grow
   *  while the writer is held elsewhere, since a report arrives only after its own event was written. */
  private readonly waiting: Array<{ report: Report; at: Date }> = [];
  private drainScheduled = false;
  private busyRetries = 0;
  constructor(private readonly deps: ProviderHoldReconcilerDeps) {
    this.now = deps.now ?? (() => new Date());
    this.random = deps.random ?? Math.random;
  }

  /** An event-bus subscriber: reads `agent.activity` events and ignores everything else. Never throws, and never waits
   *  for the database writer: the activity event's own write has committed, and this one waits its turn (drain). */
  readonly onEvent = (event: RigEvent): void => {
    if (event.type !== "agent.activity") return;
    this.enqueue({ nodeId: event.nodeId, sessionName: event.sessionName, activity: event.activity });
  };

  /** Once at startup: a provider stop recorded before the hold store existed (an upgrade), or while the daemon was down,
   *  that is still in force for a seat's current occupant is read into a hold as if it had just been reported. `read` is
   *  the activity store's own restart read of a seat's held usage limit (latestHeldUsageLimit): a newer turn or a cleared
   *  limit ends the limit there, and a limit whose occupant it can't show throws, so that seat is skipped (unknown holds
   *  nothing). Then the usual rules apply: a predecessor's report, one older than a recovery, or a reset already past
   *  opens nothing. */
  seed<S extends { nodeId: string; sessionName: string }>(seats: Iterable<S>, read: (seat: S) => AgentActivity | null): void {
    for (const seat of seats) {
      let activity: AgentActivity | null = null;
      try { activity = read(seat); } catch { continue; }
      if (activity) this.enqueue({ nodeId: seat.nodeId, sessionName: seat.sessionName, activity });
    }
  }

  private enqueue(report: Report): void {
    this.waiting.push({ report, at: this.now() });
    if (!this.deps.deferWrites) return this.drain();
    this.schedule(null);
  }

  private schedule(delayMs: number | null): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    if (delayMs === null) setImmediate(() => this.drain());
    else setTimeout(() => this.drain(), delayMs).unref?.();
  }

  /** Reads the waiting reports into holds, oldest first. With deferred writes a busy database writer stops the pass at
   *  once (busy timeout 0), and the same report is tried again shortly, backing off to at most a second, ahead of the
   *  rest. Any other failure is logged and that report skipped, as before. */
  drain(): void {
    this.drainScheduled = false;
    while (this.waiting.length > 0) {
      if (this.deps.holds.closed) { this.waiting.length = 0; return; }
      const { report, at } = this.waiting[0]!;
      try {
        if (this.deps.deferWrites) this.deps.holds.withoutWaiting(() => this.observe(report, at));
        else this.observe(report, at);
      } catch (err) {
        if (this.deps.deferWrites && isBusy(err)) {
          if (this.busyRetries === 0) console.error("ProviderHoldReconciler: the database writer is busy; provider reports wait:", err);
          this.schedule(Math.min(1000, 25 * 2 ** Math.min(this.busyRetries++, 6)));
          return;
        }
        console.error("ProviderHoldReconciler: a provider report could not be read into a hold:", err);
      }
      this.waiting.shift();
      this.busyRetries = 0;
    }
  }

  /** Reads one report into a hold or a recovery. `now` is when it arrived, so a report read late is judged as of then. */
  observe(input: Report, now: Date = this.now()): void {
    const { activity } = input;
    const current = this.deps.currentGeneration?.(input.nodeId) ?? null;
    // A no-launch adoption gives the same process a new generation: a report under the one it continues is this occupant's,
    // and its hold is kept under the current one. Only a continuation the ledger confirms; otherwise nothing changes.
    const recorded = activity.generation ?? null;
    let continued = false;
    if (current !== null && recorded !== null && recorded !== current) {
      try { continued = this.deps.continuedByAdoption?.(input.nodeId, recorded) === true; } catch { continued = false; }
    }
    const generation = continued ? current : recorded;
    if (current !== null && generation !== current) return; // a predecessor's report, or one whose sender can't be told
    const observedMs = Date.parse(activity.eventAt ?? activity.sampledAt ?? "");
    if (!Number.isFinite(observedMs)) return;
    const observedAt = new Date(Math.min(observedMs, now.getTime()));
    const seat = { nodeId: input.nodeId, generation, sessionName: input.sessionName };
    const recovery = providerRecovery(activity);
    if (recovery) {
      const any = recovery === "any";
      this.deps.holds.clear(input.nodeId, any ? "seat-running" : "limit-cleared", now,
        { kind: any ? undefined : "usage_limit", observedAt, generation });
      return;
    }
    const kind = holdKind(activity);
    if (!kind) return;
    if (this.deps.holds.recoveredSince(input.nodeId, generation, kind, observedAt)) return; // a late report, already over

    const resetMs = kind === "usage_limit" && activity.resetsAt ? Date.parse(activity.resetsAt) : NaN;
    let holdUntil: Date;
    let resetStated = false;
    let restartChecks = false;
    if (Number.isFinite(resetMs)) {
      // A stated reset is the provider's own date: once it has passed (with the most jitter this would add), the limit
      // is over and holds nothing. Backoff is only for a limit with no usable reset.
      if (resetMs + RESET_JITTER_MS.max <= now.getTime()) return;
      const jitter = RESET_JITTER_MS.min + Math.floor(this.random() * (RESET_JITTER_MS.max - RESET_JITTER_MS.min));
      holdUntil = new Date(resetMs + jitter);
      if (holdUntil.getTime() <= now.getTime()) holdUntil = new Date(resetMs + RESET_JITTER_MS.max);
      resetStated = true;
    } else {
      const schedule = kind === "usage_limit" ? UNSTATED_LIMIT : NEXT_CHECK[kind];
      // Only this occupant's checks of this kind: a predecessor's repeated errors aren't this occupant's.
      const prior = this.deps.holds.open(seat).find((h) => h.kind === kind && h.generation === generation);
      // A stop long after the last hold ended (more than the schedule's cap) is a new episode, not a repeat.
      restartChecks = !!prior && observedAt.getTime() - Date.parse(prior.holdUntil) > schedule.capMs;
      const checks = prior && !restartChecks ? prior.checks : -1;
      const delay = Math.min(schedule.capMs, schedule.baseMs * 2 ** Math.max(0, checks + 1));
      holdUntil = new Date(observedAt.getTime() + delay);
      if (holdUntil.getTime() <= now.getTime()) return; // too old to hold anything now
    }
    this.deps.holds.hold({
      seat,
      generationConfirmed: current !== null,
      kind,
      source: `${activity.runtime ?? "unknown"}:${activity.rawEvent ?? "hook"}`,
      evidenceRef: activity.rawSubtype ?? null,
      observedAt,
      holdUntil,
      resetStated,
      restartChecks,
    }, now);
  }
}
