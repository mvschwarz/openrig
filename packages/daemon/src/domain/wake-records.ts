// The two records behind the wake decision (wake-decision.ts): each wake attempt (wake_attempts, migration 233) and
// each dated provider hold (seat_provider_holds, migration 234). Every read here is a point lookup on an index, since the
// decision runs on the watchdog's 1 s tick and inside queue writes.

import type Database from "better-sqlite3";
import { ulid } from "ulid";
import type { DeliveryFact, Reporter } from "./connection-contract.js";
import type {
  ActiveProviderHold,
  PriorAttempt,
  ProviderHoldKind,
  WakeDecision,
  WakeDecisionReader,
  WakeRequest,
  WakeSeat,
} from "./wake-decision.js";

/** Changes when the decision's rules change, so an attempt says which rules decided it. */
export const WAKE_POLICY_VERSION = "wake-decision.v1";

function hasTable(db: Database.Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/** The route that carried an attempt: a typed terminal input, a hosted trigger, the gateway, or the seat's hook bridge
 *  (deposited for the bridge to hand over at the seat's next stop). The queue's recorded result reads into the same
 *  words (readWakeOutcome's route, with `terminal` for typed input). */
export type AttemptRoute = "terminal" | "hook-bridge" | "hosted-trigger" | "gateway";

export interface WakeReceipt {
  fact: DeliveryFact;
  reporter: Reporter;
  renderVerified?: boolean;
  outboxId?: string | null;
  /** The route that carried it, when the attempt's result names one. */
  route?: AttemptRoute | null;
  /** The transport's own attempt id on its delivery evidence, so the two records of one send can be joined. */
  transportAttemptId?: string | null;
}

/** Facts after which the wake may have reached the seat (wake-decision.ts reads the same set). */
const REACHED_SQL = "('accepted', 'queued-not-started', 'turn-started', 'failed-effect-unknown', 'unknown')";
/** An attempt acted when its path went ahead: it was recorded only, its verdict delivered, or a receipt came back. */
const ACTED_SQL = "(enforced = 0 OR verdict = 'deliver' OR fact IS NOT NULL)";

interface AttemptRow {
  attempt_id: string; attempt_key: string; node_id: string; generation: string | null; session_name: string;
  hub_connection_id: string | null; decider: string; subject: string; kind: string; policy_version: string;
  route: string | null; verdict: string; reason: string; hold_id: string | null; enforced: 0 | 1; decided_at: string;
  fact: DeliveryFact | null; reporter: string | null; render_verified: 0 | 1 | null; outbox_id: string | null;
  transport_attempt_id: string | null; completed_at: string | null;
}

const MAX_UNWRITTEN = 10_000;
/** An entry is ended once per deposit; a held message reopened and deposited again ends again. Its last few ends are kept. */
const MAX_ENDS_PER_ENTRY = 8;
/** A hook bridge's end of an outbox entry, with its place among this process's decisions and ends. */
type BridgeEnd = { receipt: WakeReceipt; at: string; seq: number };
/** An outbox entry's remembered ends, and the places of its deposits still waiting for one (by attempt id). */
type BridgeEntry = { ends: BridgeEnd[]; deposits: Map<string, number> };
/** Deposits of one entry waiting for an end at once: a repeat that observed the same entry, or a reopened one. */
const MAX_DEPOSITS_PER_ENTRY = 8;

/** Wake attempts. Recording never waits on the database writer in the path of a wake: `record` and `complete` keep the
 *  row in memory and write it after the wake's own turn of the event loop (one transaction for everything waiting), and
 *  reads see unwritten rows too. With `deferWrites: false` (tests, tools) each call writes at once. */
export class WakeAttemptsStore {
  private readonly available: boolean;
  private readonly deferWrites: boolean;
  private readonly unwritten = new Map<string, AttemptRow>();
  private readonly unwrittenReceipts = new Map<string, { receipt: WakeReceipt; at: string }>();
  /** Bridge ends for deposits already written, by outbox entry: written by the next flush like any receipt. */
  /** Entries with a bridge end not yet written; the flush settles them from `bridgeEntries`. */
  private readonly unwrittenSettlements = new Set<string>();
  /** Recent outbox entries the hook bridge holds or ended: their ends in order, kept after they are written, and the
   *  places of their deposits still waiting for one. An entry can end more than once: a held message's typed fallback
   *  ends it, and reopening the held entry lets the bridge deposit it again. A deposit is settled by the entry's first end
   *  after its decision (`endFor`), whether its receipt arrives before that end or after it was written. An entry's ends
   *  and its deposits' places are kept and forgotten together: past MAX_UNWRITTEN entries the least recently touched is
   *  forgotten whole, so no remembered end can outlive the place of a deposit decided after it. */
  private readonly bridgeEntries = new Map<string, BridgeEntry>();
  /** The order decisions and bridge ends happened in, in this process: a clock can't order two in the same millisecond.
   *  A recorded attempt's place is kept here until its receipt lands (bounded as the buffers are): a deposit's place then
   *  moves to its entry, and any other receipt lets it go. */
  private sequence = 0;
  private readonly decisionSeq = new Map<string, number>();
  private flushScheduled = false;
  private busyRetries = 0;
  constructor(private readonly db: Database.Database, opts: { deferWrites?: boolean } = {}) {
    this.available = hasTable(db, "wake_attempts");
    this.deferWrites = opts.deferWrites ?? false;
  }

  /** Records a decision and returns its attempt id; null when the table isn't there (an older database). */
  record(input: { request: WakeRequest; decision: WakeDecision; enforced: boolean; route?: AttemptRoute | null }): string | null {
    if (!this.available) return null;
    const { request, decision } = input;
    const attemptId = ulid();
    const verdict = decision.verdict;
    this.decisionSeq.set(attemptId, ++this.sequence);
    if (this.decisionSeq.size > MAX_UNWRITTEN) this.decisionSeq.delete(this.decisionSeq.keys().next().value!);
    this.unwritten.set(attemptId, {
      attempt_id: attemptId, attempt_key: decision.attemptKey, node_id: request.seat.nodeId, generation: request.seat.generation,
      session_name: request.seat.sessionName, hub_connection_id: request.seat.hubConnectionId ?? null, decider: request.decider,
      subject: request.subject, kind: request.kind, policy_version: WAKE_POLICY_VERSION, route: input.route ?? null,
      verdict: verdict.verdict, reason: verdict.reason, hold_id: "holdId" in verdict ? verdict.holdId ?? null : null,
      enforced: input.enforced ? 1 : 0, decided_at: request.now.toISOString(), fact: null, reporter: null,
      render_verified: null, outbox_id: null, transport_attempt_id: null, completed_at: null,
    });
    this.written();
    return attemptId;
  }

  /** What the route said happened. Written once; a later receipt for the same attempt doesn't overwrite it. */
  complete(attemptId: string | null, receipt: WakeReceipt, at: Date): void {
    if (!this.available || !attemptId) return;
    const row = this.unwritten.get(attemptId);
    let depositOf = receipt.fact === "queued-not-started" && receipt.route === "hook-bridge" ? receipt.outboxId ?? null : null;
    // A deposit whose decision's place in the order was already forgotten can never be ordered against its entry's ends:
    // it is settled as unknown now, as its own receipt, so no later end, reset or flush can turn it into a result.
    if (depositOf && !this.placeKnown(depositOf, attemptId)) {
      receipt = { ...receipt, fact: "unknown" };
      depositOf = null;
    }
    // Only a deposit is ever ordered against bridge ends; any other receipt lets its decision's place go now, whether the
    // decision is still buffered or already written.
    if (!depositOf) this.decisionSeq.delete(attemptId);
    if (row) {
      if (row.completed_at !== null) return this.written();
      if (depositOf) this.placeDeposit(depositOf, attemptId);
      applyReceipt(row, this.settledReceipt(receipt, row), at.toISOString());
      if (row.fact !== "queued-not-started" && depositOf) this.bridgeEntries.get(depositOf)?.deposits.delete(attemptId);
    } else if (!this.unwrittenReceipts.has(attemptId)) {
      this.unwrittenReceipts.set(attemptId, { receipt, at: at.toISOString() });
      if (depositOf) {
        this.placeDeposit(depositOf, attemptId);
        if (this.bridgeEntries.get(depositOf)!.ends.length > 0) this.unwrittenSettlements.add(depositOf);
      }
    }
    this.written();
  }

  /** A hook-bridge deposit's receipt (`queued-not-started` on the bridge's route) says only that the bridge took the
   *  message to hand over at the seat's next stop. When the bridge says how that ended, every attempt still recorded as
   *  that deposit (found by the outbox entry its receipt names: a repeated send can observe the same pending entry) is
   *  settled with that end instead: once, and only a deposit. Attempts still in memory are settled there; ones already
   *  written are settled by the next flush, so a settlement never waits for the database writer either, and reads see it
   *  at once. */
  settleBridgeDeposit(outboxId: string, receipt: WakeReceipt, at: Date): void {
    if (!this.available) return;
    const iso = at.toISOString();
    const entry = this.touchEntry(outboxId);
    const end: BridgeEnd = { receipt, at: iso, seq: ++this.sequence };
    entry.ends.push(end);
    // Dropping an old end only leaves a deposit unsettled; it can't give one a wrong end.
    if (entry.ends.length > MAX_ENDS_PER_ENTRY) entry.ends.shift();
    const deposit = (fact: DeliveryFact | null, route: string | null) => fact === "queued-not-started" && route === "hook-bridge";
    for (const row of this.unwritten.values()) {
      const own = row.outbox_id === outboxId && deposit(row.fact, row.route) ? this.endFor(outboxId, row) : undefined;
      if (own) {
        applyReceipt(row, { ...own.receipt, outboxId, route: own.receipt.route ?? "hook-bridge",
          transportAttemptId: own.receipt.transportAttemptId ?? row.transport_attempt_id }, own.at);
        entry.deposits.delete(row.attempt_id);
      }
    }
    // A deposit already written is settled by the flush, with the same rule.
    this.unwrittenSettlements.add(outboxId);
    this.written();
  }

  /** A deposit's receipt with its entry's bridge end applied, when the bridge already ended it; any other receipt as is. */
  private settledReceipt(receipt: WakeReceipt, attempt: { attempt_id: string; decided_at: string }): WakeReceipt {
    if (receipt.fact !== "queued-not-started" || receipt.route !== "hook-bridge" || !receipt.outboxId) return receipt;
    const end = this.endFor(receipt.outboxId, attempt);
    if (!end) return receipt;
    return { ...receipt, ...end.receipt, outboxId: receipt.outboxId, route: end.receipt.route ?? "hook-bridge",
      transportAttemptId: end.receipt.transportAttemptId ?? receipt.transportAttemptId ?? null };
  }

  /** A written attempt's fact with the receipts and bridge settlements not yet written applied: what it will read as. A late
   *  receipt that is itself a deposit is settled too, as the flush settles it right after writing that receipt. */
  private pendingFact(row: { attempt_id: string; fact: DeliveryFact | null; route: string | null; outbox_id: string | null; decided_at: string }): DeliveryFact | null {
    const late = this.unwrittenReceipts.get(row.attempt_id);
    if (late && row.fact === null) {
      return this.settledFact({ attempt_id: row.attempt_id, fact: late.receipt.fact, route: late.receipt.route ?? row.route,
        outbox_id: late.receipt.outboxId ?? null, decided_at: row.decided_at });
    }
    return this.settledFact(row);
  }

  /** A deposit's fact with its entry's bridge end applied: the flush's settle UPDATE, read early, so a settlement is
   *  visible at once whichever arrived first. */
  private settledFact(row: { attempt_id: string; fact: DeliveryFact | null; route: string | null; outbox_id: string | null; decided_at: string }): DeliveryFact | null {
    const settled = row.fact === "queued-not-started" && row.route === "hook-bridge" && row.outbox_id !== null
      ? this.endFor(row.outbox_id, row) : undefined;
    return settled ? settled.receipt.fact : row.fact;
  }

  /** The end that settles a deposit of this entry: the entry's first remembered end after its decision. An ended entry
   *  can be reopened and deposited again (a held message's retry), and that deposit is ended by its own later end, never
   *  by the earlier one, even in the same millisecond.
   *  - A deposit with a kept place takes the first end after it.
   *  - A deposit with no place at all was decided before every end its entry remembers (before this process started, or
   *    before its entry was forgotten whole, ends and places together, and begun again), so it takes the first one.
   *  A deposit whose decision's place was forgotten before its receipt landed is never one of these: `complete` settles
   *  it as `unknown` when that receipt lands. */
  private endFor(outboxId: string, attempt: { attempt_id: string }): BridgeEnd | undefined {
    const entry = this.bridgeEntries.get(outboxId);
    if (!entry) return undefined;
    const place = entry.deposits.get(attempt.attempt_id) ?? this.decisionSeq.get(attempt.attempt_id);
    return entry.ends.find((end) => place === undefined || end.seq > place);
  }

  /** The entry, made the most recently touched; past MAX_UNWRITTEN entries the least recently touched is forgotten whole. */
  private touchEntry(outboxId: string): BridgeEntry {
    const entry = this.bridgeEntries.get(outboxId) ?? { ends: [], deposits: new Map<string, number>() };
    this.bridgeEntries.delete(outboxId);
    this.bridgeEntries.set(outboxId, entry);
    if (this.bridgeEntries.size > MAX_UNWRITTEN) this.bridgeEntries.delete(this.bridgeEntries.keys().next().value!);
    return entry;
  }

  /** Whether this attempt's place in the order is still kept: with its decision, or with its entry. */
  private placeKnown(outboxId: string, attemptId: string): boolean {
    return this.decisionSeq.has(attemptId) || this.bridgeEntries.get(outboxId)?.deposits.has(attemptId) === true;
  }

  /** Keeps a deposit's place with its entry, so the two are forgotten together. An entry with more deposits waiting than
   *  it keeps is begun again with this one: the ones forgotten were decided before every end it will then remember. */
  private placeDeposit(outboxId: string, attemptId: string): void {
    const place = this.decisionSeq.get(attemptId) ?? this.bridgeEntries.get(outboxId)!.deposits.get(attemptId)!;
    let entry = this.touchEntry(outboxId);
    if (!entry.deposits.has(attemptId) && entry.deposits.size >= MAX_DEPOSITS_PER_ENTRY) {
      this.bridgeEntries.delete(outboxId);
      entry = this.touchEntry(outboxId);
    }
    entry.deposits.set(attemptId, place);
    this.decisionSeq.delete(attemptId);
  }

  /** Writes everything waiting, in one transaction. A failure is logged and the rows wait for the next try; past
   *  MAX_UNWRITTEN the oldest are dropped, so recording can never grow without bound. With deferred writes a flush never
   *  waits for the database writer: while another connection holds it, the write gives up at once (busy timeout 0 for this
   *  transaction only) and is tried again shortly, so recording can't stall the event loop a wake's delivery runs on. */
  flush(): void {
    this.flushScheduled = false;
    if (this.unwritten.size === 0 && this.unwrittenReceipts.size === 0 && this.unwrittenSettlements.size === 0) return;
    // A deferred flush can run after its connection closed (a shutdown, or a test's teardown between the record and
    // its turn). A closed handle can't write and never reopens, so what waits for it is dropped, not thrown.
    if (!this.db.open) {
      this.unwritten.clear();
      this.unwrittenReceipts.clear();
      this.unwrittenSettlements.clear();
      this.bridgeEntries.clear();
      this.decisionSeq.clear();
      return;
    }
    const busyTimeout = this.deferWrites ? Number(this.db.pragma("busy_timeout", { simple: true })) : null;
    if (busyTimeout !== null) this.db.pragma("busy_timeout = 0");
    try {
      const insert = this.db.prepare(
        `INSERT INTO wake_attempts (attempt_id, attempt_key, node_id, generation, session_name, hub_connection_id, decider,
           subject, kind, policy_version, route, verdict, reason, hold_id, enforced, decided_at, fact, reporter,
           render_verified, outbox_id, transport_attempt_id, completed_at)
         VALUES (@attempt_id, @attempt_key, @node_id, @generation, @session_name, @hub_connection_id, @decider, @subject,
           @kind, @policy_version, @route, @verdict, @reason, @hold_id, @enforced, @decided_at, @fact, @reporter,
           @render_verified, @outbox_id, @transport_attempt_id, @completed_at)`,
      );
      const update = this.db.prepare(
        `UPDATE wake_attempts SET fact = ?, reporter = ?, render_verified = ?, outbox_id = ?, route = COALESCE(?, route),
           transport_attempt_id = ?, completed_at = ? WHERE attempt_id = ? AND completed_at IS NULL`,
      );
      // A bridge end settles the written deposits of its entry, each with the entry's first end after its decision
      // (`endFor`): a reopened entry's later deposit keeps waiting for its own end. They are found through the outbox index.
      const deposits = this.unwrittenSettlements.size === 0 ? null : this.db.prepare(
        `SELECT attempt_id, decided_at FROM wake_attempts WHERE outbox_id = ? AND fact = 'queued-not-started' AND route = 'hook-bridge'`,
      );
      const settle = deposits && this.db.prepare(
        `UPDATE wake_attempts SET fact = ?, reporter = ?, render_verified = ?, route = COALESCE(?, route), completed_at = ?
          WHERE attempt_id = ? AND fact = 'queued-not-started' AND route = 'hook-bridge'`,
      );
      const settled: Array<[string, string]> = [];
      this.db.transaction(() => {
        for (const row of this.unwritten.values()) insert.run(row);
        for (const [attemptId, { receipt, at }] of this.unwrittenReceipts) {
          update.run(receipt.fact, receipt.reporter, receipt.renderVerified === undefined ? null : receipt.renderVerified ? 1 : 0,
            receipt.outboxId ?? null, receipt.route ?? null, receipt.transportAttemptId ?? null, at, attemptId);
        }
        for (const outboxId of this.unwrittenSettlements) {
          for (const row of deposits!.all(outboxId) as Array<{ attempt_id: string; decided_at: string }>) {
            const end = this.endFor(outboxId, row);
            if (!end) continue;
            const { receipt, at } = end;
            settle!.run(receipt.fact, receipt.reporter, receipt.renderVerified === undefined ? null : receipt.renderVerified ? 1 : 0,
              receipt.route ?? null, at, row.attempt_id);
            settled.push([outboxId, row.attempt_id]);
          }
        }
      })();
      // A deposit's place is let go once its settlement is written: reads until then still need it.
      for (const [outboxId, attemptId] of settled) this.bridgeEntries.get(outboxId)?.deposits.delete(attemptId);
      this.unwritten.clear();
      this.unwrittenReceipts.clear();
      this.unwrittenSettlements.clear();
      this.busyRetries = 0;
    } catch (err) {
      const busy = (err as { code?: string }).code === "SQLITE_BUSY" || (err as { code?: string }).code === "SQLITE_BUSY_SNAPSHOT";
      if (!busy || this.busyRetries === 0) {
        console.error("WakeAttemptsStore: wake attempts could not be written yet; they'll be tried again:", err);
      }
      for (const id of [...this.unwritten.keys()].slice(0, Math.max(0, this.unwritten.size - MAX_UNWRITTEN))) this.unwritten.delete(id);
      for (const id of [...this.unwrittenReceipts.keys()].slice(0, Math.max(0, this.unwrittenReceipts.size - MAX_UNWRITTEN))) {
        this.unwrittenReceipts.delete(id);
      }
      for (const id of [...this.unwrittenSettlements].slice(0, Math.max(0, this.unwrittenSettlements.size - MAX_UNWRITTEN))) {
        this.unwrittenSettlements.delete(id);
      }
      if (this.deferWrites && !this.flushScheduled) {
        this.flushScheduled = true;
        // A busy writer is usually released within milliseconds: try again soon, backing off to at most a second.
        const delay = busy ? Math.min(1000, 25 * 2 ** Math.min(this.busyRetries++, 6)) : 1000;
        setTimeout(() => this.flush(), delay).unref?.();
      }
    } finally {
      if (busyTimeout !== null) this.db.pragma(`busy_timeout = ${busyTimeout}`);
    }
  }

  private written(): void {
    if (!this.deferWrites) return this.flush();
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    setImmediate(() => this.flush());
  }

  latest(attemptKey: string): PriorAttempt | null {
    if (!this.available) return null;
    // Every unwritten attempt was recorded after every written one, so it ranks above any rowid; among themselves they
    // rank in the order they were recorded, as their rowids will once written.
    const pending = [...this.unwritten.values()].filter((row) => row.attempt_key === attemptKey).map((row, i) => {
      const late = this.unwrittenReceipts.get(row.attempt_id);
      const read = late && row.completed_at === null ? { ...row, fact: late.receipt.fact } : row;
      // A bridge end recorded before this attempt's own deposit receipt settles it at the flush: read it settled now.
      return { ...read, fact: this.settledFact(read), rid: Number.MAX_SAFE_INTEGER - this.unwritten.size + i };
    });
    type Stored = Pick<AttemptRow, "attempt_id" | "verdict" | "fact" | "enforced" | "decided_at" | "route" | "outbox_id" | "completed_at"> & { rid: number };
    // The stored attempts that may have reached the seat, newest first, read a page at a time until one still may have
    // after the receipts not yet written are applied (normally the first): so no number of newer buffered no-input
    // receipts can hide an older uncertain attempt, and the read stays a short index walk.
    const page = this.db.prepare(
      `SELECT rowid AS rid, attempt_id, verdict, fact, enforced, decided_at, route, outbox_id, completed_at FROM wake_attempts
        WHERE attempt_key = ? AND ${ACTED_SQL} AND (fact IS NULL OR fact IN ${REACHED_SQL})
          AND (? IS NULL OR decided_at < ? OR (decided_at = ? AND rowid < ?))
        ORDER BY decided_at DESC, rowid DESC LIMIT 64`,
    );
    const mayHaveReached: Stored[] = [];
    for (let after: { decided_at: string; rid: number } | null = null; ;) {
      const rows = page.all(attemptKey, after?.decided_at ?? null, after?.decided_at ?? null, after?.decided_at ?? null,
        after?.rid ?? null) as Stored[];
      mayHaveReached.push(...rows);
      const stillReached = rows.find((row) => {
        const fact = this.pendingFact(row);
        return fact === null || REACHED.has(fact);
      });
      if (stillReached || rows.length < 64) break;
      after = rows[rows.length - 1]!;
    }
    const newestActed = this.db.prepare(
      `SELECT rowid AS rid, attempt_id, verdict, fact, enforced, decided_at, route, outbox_id, completed_at FROM wake_attempts WHERE attempt_key = ? AND ${ACTED_SQL}
        ORDER BY decided_at DESC, rowid DESC LIMIT 1`,
    ).get(attemptKey) as Stored | undefined;
    const withReceipt = (row: Stored) => ({ ...row, fact: this.pendingFact(row) });
    const acted = (row: { enforced: 0 | 1; verdict: string; fact: DeliveryFact | null }) =>
      row.enforced === 0 || row.verdict === "deliver" || row.fact !== null;
    const reached = (row: { fact: DeliveryFact | null }) => row.fact === null || REACHED.has(row.fact);
    // Newest by decision time, then by when it was recorded (the stored read's own `decided_at DESC, rowid DESC`).
    const newest = <T extends { decided_at: string; rid: number }>(rows: Array<T | undefined>): T | undefined =>
      rows.filter((row): row is T => !!row).sort((a, b) => (a.decided_at === b.decided_at ? b.rid - a.rid : a.decided_at < b.decided_at ? 1 : -1))[0];
    const candidates = [...pending.filter(acted), ...[...mayHaveReached, ...(newestActed ? [newestActed] : [])].map(withReceipt)];
    const row = newest(candidates.filter(reached)) ?? newest(candidates);
    return row ? { attemptId: row.attempt_id, verdict: row.verdict as PriorAttempt["verdict"], fact: row.fact, enforced: row.enforced === 1 } : null;
  }

  /** Deletes up to `batchSize` attempts decided before `cutoffIso`, except one that holds a still-owed uncertain
   *  delivery: an attempt that acted with no receipt, `unknown` or `failed-effect-unknown`, whatever its verdict, is kept
   *  until a newer attempt at the same wake was positively taken (accepted, queued, or a started turn). Newer is as
   *  latest() reads it: by decision time, then by when it was recorded, so attempts in the same millisecond are ordered
   *  too. That newer attempt then ages out with the window like any other, so the records remember a wake only as long
   *  as retention keeps it:
   *  once both are gone, the wake has no evidence and reads as never attempted. */
  prune(cutoffIso: string, batchSize: number): number {
    if (!this.available) return 0;
    this.flush();
    return this.db.prepare(
      `DELETE FROM wake_attempts WHERE attempt_id IN (
         SELECT a.attempt_id FROM wake_attempts a
          WHERE a.decided_at < ?
            AND NOT ((a.enforced = 0 OR a.verdict = 'deliver' OR a.fact IS NOT NULL)
                     AND (a.fact IS NULL OR a.fact IN ('unknown', 'failed-effect-unknown'))
                     AND NOT EXISTS (SELECT 1 FROM wake_attempts n WHERE n.attempt_key = a.attempt_key
                                       AND (n.decided_at > a.decided_at OR (n.decided_at = a.decided_at AND n.rowid > a.rowid))
                                       AND n.fact IN ('accepted', 'queued-not-started', 'turn-started')))
          LIMIT ?)`,
    ).run(cutoffIso, batchSize).changes;
  }
}

const REACHED: ReadonlySet<DeliveryFact> = new Set(["accepted", "queued-not-started", "turn-started", "failed-effect-unknown", "unknown"]);

function applyReceipt(row: AttemptRow, receipt: WakeReceipt, at: string): void {
  row.fact = receipt.fact;
  row.reporter = receipt.reporter;
  row.render_verified = receipt.renderVerified === undefined ? null : receipt.renderVerified ? 1 : 0;
  row.outbox_id = receipt.outboxId ?? null;
  if (receipt.route) row.route = receipt.route;
  row.transport_attempt_id = receipt.transportAttemptId ?? null;
  row.completed_at = at;
}

export interface ProviderHoldEvidence {
  seat: WakeSeat;
  kind: ProviderHoldKind;
  /** False when the seat's ledger couldn't confirm the report's generation as its current occupant (the reconciler
   *  states it either way): such a report can't replace another occupant's hold. */
  generationConfirmed?: boolean;
  /** Where the evidence came from: `claude-hook`, `provider-signal`, `codex-banner`, ... */
  source: string;
  evidenceRef?: string | null;
  observedAt: Date;
  holdUntil: Date;
  /** The provider stated this time (a reset), rather than OpenRig choosing when to look again. */
  resetStated: boolean;
  /** A new episode of the same stop (the reconciler's call: a report long after the last hold ended): re-dating the open
   *  hold starts its checks again at 0, as a new hold does. */
  restartChecks?: boolean;
}

export interface ProviderHoldRow {
  holdId: string;
  nodeId: string;
  generation: string | null;
  sessionName: string;
  kind: ProviderHoldKind;
  source: string;
  observedAt: string;
  holdUntil: string;
  resetStated: boolean;
  checks: number;
}

/** A seat's hold in force, as the network is told it (network-installations.ts refreshRuntimes). */
export interface ProviderHoldShown {
  kind: ProviderHoldKind;
  /** The hold's date: the stated reset, or the next time to look again. Never open-ended. */
  until: string;
  /** When the hold was opened. */
  since: string;
  /** Whether the provider stated `until` (a reset time), rather than OpenRig choosing when to look again. */
  resetStated: boolean;
}

/** The reader the network's holds report uses (network-installations.ts providerHold, wired in startup.ts): a seat's hold for
 *  its current occupant as the session registry names it (null when it can't), as `shown` reads it. */
export function providerHoldReader(holds: ProviderHoldsStore, generationOf: (nodeId: string) => string | null) {
  return (nodeId: string, now: Date) => holds.shown({ nodeId, sessionName: "", generation: generationOf(nodeId) }, now);
}

export class ProviderHoldsStore {
  private readonly available: boolean;
  private readonly hasRecoveries: boolean;
  constructor(private readonly db: Database.Database) {
    this.available = hasTable(db, "seat_provider_holds");
    this.hasRecoveries = hasTable(db, "seat_provider_recoveries");
  }

  /** The connection has closed (a shutdown): it never reopens, so nothing waiting for it can be written. */
  get closed(): boolean {
    return !this.db.open;
  }

  /** Runs `fn` with this connection's busy timeout at 0, as WakeAttemptsStore's deferred flush does: a hold or clear the
   *  database writer is held for fails at once with SQLITE_BUSY instead of waiting, so its caller can try it again. */
  withoutWaiting<T>(fn: () => T): T {
    const busyTimeout = Number(this.db.pragma("busy_timeout", { simple: true }));
    this.db.pragma("busy_timeout = 0");
    try {
      return fn();
    } finally {
      this.db.pragma(`busy_timeout = ${busyTimeout}`);
    }
  }

  /** The hold in force for this seat now: open, not yet past its date, and for this occupant. When several kinds are
   *  open, the one that lasts longest. A hold applies only to the occupant it names, so it needs a known occupant on both
   *  sides: a seat whose occupant the ledger can't name isn't held by any hold, and an unattributed hold (its sender
   *  couldn't be told) holds no seat; two unknowns don't name the same occupant. It stays as evidence, and unknown never
   *  suppresses a wake (wake-decision.ts rule 4). */
  active(seat: WakeSeat, now: Date): ActiveProviderHold | null {
    if (!this.available) return null;
    const rows = this.db.prepare(
      "SELECT hold_id, generation, kind, hold_until FROM seat_provider_holds WHERE node_id = ? AND cleared_at IS NULL",
    ).all(seat.nodeId) as Array<{ hold_id: string; generation: string | null; kind: ProviderHoldKind; hold_until: string }>;
    let best: ActiveProviderHold | null = null;
    for (const row of rows) {
      if (seat.generation === null || row.generation !== seat.generation) continue;
      if (Date.parse(row.hold_until) <= now.getTime()) continue;
      if (!best || row.hold_until > best.holdUntil) best = { holdId: row.hold_id, kind: row.kind, holdUntil: row.hold_until };
    }
    return best;
  }

  /** The hold in force for this seat now (the one `active` picks), as the network is told it: its kind, its date, since
   *  when it has held, and whether the provider stated that date. null is a clear, said only when Core can say so: the seat's
   *  occupant is known and no hold in date applies to it (a predecessor's hold isn't its). "unknown" when Core can't: the
   *  ledger can't name the occupant, or a hold still in date names no occupant (its sender couldn't be told). The wake
   *  decision's own rule is unchanged: unknown never holds a wake (active). */
  shown(seat: WakeSeat, now: Date): ProviderHoldShown | null | "unknown" {
    const hold = this.active(seat, now);
    if (hold) {
      const row = this.db.prepare("SELECT created_at, reset_stated FROM seat_provider_holds WHERE hold_id = ?")
        .get(hold.holdId) as { created_at: string; reset_stated: number } | undefined;
      if (row) return { kind: hold.kind, until: hold.holdUntil, since: row.created_at, resetStated: row.reset_stated === 1 };
    }
    if (seat.generation === null) return "unknown";
    if (!this.available) return null;
    const unattributed = this.db.prepare(
      "SELECT hold_until FROM seat_provider_holds WHERE node_id = ? AND cleared_at IS NULL AND generation IS NULL",
    ).all(seat.nodeId) as Array<{ hold_until: string }>;
    return unattributed.some((row) => Date.parse(row.hold_until) > now.getTime()) ? "unknown" : null;
  }

  open(seat: WakeSeat): ProviderHoldRow[] {
    if (!this.available) return [];
    return (this.db.prepare(
      `SELECT hold_id, node_id, generation, session_name, kind, source, observed_at, hold_until, reset_stated, checks
         FROM seat_provider_holds WHERE node_id = ? AND cleared_at IS NULL`,
    ).all(seat.nodeId) as Array<Record<string, unknown>>).map(toHoldRow);
  }

  /** Opens a hold, or re-dates the open one of the same kind. Only newer evidence re-dates it: an older observation
   *  never extends a hold. Returns the hold id, or null when nothing changed. */
  hold(evidence: ProviderHoldEvidence, now: Date): string | null {
    if (!this.available) return null;
    return this.db.transaction(() => {
      const open = this.db.prepare(
        "SELECT hold_id, observed_at, generation FROM seat_provider_holds WHERE node_id = ? AND kind = ? AND cleared_at IS NULL",
      ).get(evidence.seat.nodeId, evidence.kind) as { hold_id: string; observed_at: string; generation: string | null } | undefined;
      const observedAt = evidence.observedAt.toISOString();
      const holdUntil = evidence.holdUntil.toISOString();
      if (open) {
        const incoming = evidence.seat.generation;
        // Only newer evidence changes an open hold. Unattributed evidence never re-dates or replaces an attributed hold:
        // it can't say it is about that occupant.
        if (observedAt <= open.observed_at || (open.generation !== null && incoming === null)) return null;
        // The same occupant, or the first attribution of a hold whose sender couldn't be told: re-dated, with its
        // generation.
        if (open.generation === incoming || open.generation === null) {
          // The checks count this occupant's reports: the first attribution starts at 0, as a new hold does, since the
          // unattributed checks before it weren't this occupant's (the reconciler's backoff reads only its own).
          // A new episode (restartChecks) starts at 0 too.
          const checksFromZero = (open.generation === null && incoming !== null) || evidence.restartChecks === true;
          this.db.prepare(
            `UPDATE seat_provider_holds SET generation = ?, source = ?, evidence_ref = ?, observed_at = ?, hold_until = ?,
               reset_stated = ?, checks = CASE WHEN ? THEN 0 ELSE checks + 1 END WHERE hold_id = ?`,
          ).run(incoming, evidence.source, evidence.evidenceRef ?? null, observedAt, holdUntil, evidence.resetStated ? 1 : 0,
            checksFromZero ? 1 : 0, open.hold_id);
          return open.hold_id;
        }
        // Another known occupant replaces the hold only when the ledger confirms it is the seat's current one: while the
        // ledger can't say, either may be the predecessor.
        if (evidence.generationConfirmed === false) return null;
        // A new occupant: the old hold was about someone else.
        this.db.prepare("UPDATE seat_provider_holds SET cleared_at = ?, cleared_by = 'occupant-changed' WHERE hold_id = ?")
          .run(now.toISOString(), open.hold_id);
      }
      const holdId = ulid();
      this.db.prepare(
        `INSERT INTO seat_provider_holds (hold_id, node_id, generation, session_name, kind, source, evidence_ref, observed_at,
           hold_until, reset_stated, checks, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      ).run(
        holdId, evidence.seat.nodeId, evidence.seat.generation, evidence.seat.sessionName, evidence.kind, evidence.source,
        evidence.evidenceRef ?? null, observedAt, holdUntil, evidence.resetStated ? 1 : 0, now.toISOString(),
      );
      return holdId;
    })();
  }

  /** Ends the seat's open holds (all kinds, or one), on positive evidence it can act again: only holds whose own report
   *  is older than that evidence, and, when the evidence states its occupant, only that occupant's (or unattributed)
   *  holds; evidence stated unattributed (`generation: null`) ends only unattributed holds.
   *  The evidence is kept as the seat's newest recovery, so a provider report older than it, arriving late, opens no hold. */
  clear(nodeId: string, by: string, at: Date, opts: { kind?: ProviderHoldKind; observedAt?: Date; generation?: string | null } = {}): number {
    if (!this.available) return 0;
    const observedAt = opts.observedAt?.toISOString() ?? null;
    // The recovery and the holds it ends are one change: a recovery kept without its clear would refuse a later report
    // while the hold it should have ended still stands.
    return this.db.transaction(() => {
      if (observedAt && this.hasRecoveries) {
        this.db.prepare(
          `INSERT INTO seat_provider_recoveries (node_id, generation, kind, observed_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (node_id, generation, kind) DO UPDATE SET observed_at = MAX(observed_at, excluded.observed_at)`,
        ).run(nodeId, opts.generation ?? "", opts.kind ?? "*", observedAt);
      }
      // Attributed evidence ends its occupant's holds and unattributed ones; evidence stated unattributed (null) ends
      // only unattributed holds, since it can't say it is about any occupant's. With no generation given at all, the
      // caller ends the seat's holds whoever they name.
      const scoped = opts.generation !== undefined;
      return this.db.prepare(
        `UPDATE seat_provider_holds SET cleared_at = ?, cleared_by = ?
          WHERE node_id = ? AND cleared_at IS NULL
            AND (? IS NULL OR kind = ?)
            AND (? IS NULL OR observed_at <= ?)
            AND (? = 0 OR generation IS NULL OR generation = ?)`,
      ).run(at.toISOString(), by, nodeId, opts.kind ?? null, opts.kind ?? null, observedAt, observedAt,
        scoped ? 1 : 0, opts.generation ?? null).changes;
    })();
  }

  /** Whether this occupant reported it could act again (a running turn, or this kind cleared) at or after `observedAt`. */
  recoveredSince(nodeId: string, generation: string | null, kind: ProviderHoldKind, observedAt: Date): boolean {
    if (!this.available || !this.hasRecoveries) return false;
    return !!this.db.prepare(
      `SELECT 1 FROM seat_provider_recoveries WHERE node_id = ? AND generation = ? AND kind IN ('*', ?) AND observed_at >= ? LIMIT 1`,
    ).get(nodeId, generation ?? "", kind, observedAt.toISOString());
  }

  /** Deletes up to `batchSize` holds cleared before `cutoffIso`. Open holds are never pruned. */
  prune(cutoffIso: string, batchSize: number): number {
    if (!this.available) return 0;
    return this.db.prepare(
      `DELETE FROM seat_provider_holds WHERE hold_id IN (
         SELECT hold_id FROM seat_provider_holds WHERE cleared_at IS NOT NULL AND cleared_at < ? LIMIT ?)`,
    ).run(cutoffIso, batchSize).changes;
  }
}

function toHoldRow(row: Record<string, unknown>): ProviderHoldRow {
  return {
    holdId: String(row.hold_id),
    nodeId: String(row.node_id),
    generation: (row.generation as string | null) ?? null,
    sessionName: String(row.session_name),
    kind: row.kind as ProviderHoldKind,
    source: String(row.source),
    observedAt: String(row.observed_at),
    holdUntil: String(row.hold_until),
    resetStated: row.reset_stated === 1,
    checks: Number(row.checks),
  };
}

/** The decision's reader over the drain and the two records. */
export function wakeDecisionReader(deps: {
  drainHolds: (sessionName: string, jobId?: string) => boolean;
  holds: ProviderHoldsStore;
  attempts: WakeAttemptsStore;
}): WakeDecisionReader {
  return {
    drainHolds: deps.drainHolds,
    activeProviderHold: (seat, now) => deps.holds.active(seat, now),
    latestAttempt: (key) => deps.attempts.latest(key),
  };
}
