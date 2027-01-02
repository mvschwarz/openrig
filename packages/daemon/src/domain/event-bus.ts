import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import type { RigEvent, PersistedEvent } from "./types.js";

type Subscriber = (event: PersistedEvent) => void;

declare const notifyTokenBrand: unique symbol;
export type NotifyToken = PersistedEvent & { readonly [notifyTokenBrand]: true };
export type NotifyRegister = (token: PersistedEvent) => void;

export interface NotifyDrainStatus {
  state: "healthy" | "unparseable";
  watermark: number;
  lastPoison: { seq: number; error: string; payloadSha: string } | null;
}

export class NotifyEnvelopeError extends Error {
  readonly code: "notify_registration_mismatch" | "nested_notify_envelope";

  constructor(code: NotifyEnvelopeError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

interface ActiveEnvelope {
  persisted: Set<PersistedEvent>;
  registered: Set<PersistedEvent>;
  /** The events emit() stored inside this envelope, in emission order, each as it was asked to be stored. */
  announced: Announcement[];
}

interface Announcement {
  /** Its seq when stored. A savepoint that rolls back gives the seq to a later event, so the seq alone proves nothing. */
  seq: number;
  /** The payload as stored: with the seq, what the log must still hold for the announcement to have survived. Also
   *  what a recovery stores again: the caller's object may have changed since, and a commit would have kept this. */
  payload: string;
}

/** The SQL condition leaving `omit` out, bound as parameters: empty when there's nothing to leave out. */
function typesLeftOut(omit: readonly string[]): string {
  return omit.length ? ` AND type NOT IN (${omit.map(() => "?").join(", ")})` : "";
}

/** How far seqAtOrAfter walks back over events written out of time order (a clock that stepped back). */
export const SEQ_WALK_BACK = 64;

export class EventBus {
  private subscribers = new Set<Subscriber>();
  private activeEnvelope: ActiveEnvelope | null = null;
  private drainingNotifyRows = false;
  private notifyingSubscribers = false;
  private notifyEnvelopeRuns = 0;
  /** Transient events published during a fan-out, delivered at its end (see publishTransient). */
  private pendingTransient: PersistedEvent[] = [];
  private notifyDrainStatus: NotifyDrainStatus;
  readonly db: Database.Database;

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  constructor(db: Database.Database) {
    this.db = db;
    this.notifyDrainStatus = {
      state: "healthy",
      watermark: this.maxSeq(),
      lastPoison: null,
    };
  }

  /**
   * Persist an event and notify subscribers. Use this for standalone emit
   * outside of a caller-managed transaction.
   *
   * Reached inside a notify envelope (a read that announces what it observed, during a writer's transaction), the event
   * joins the envelope: it is registered with it and delivered from the log after the envelope commits, in seq order,
   * never to a subscriber before then. It is the emitter's announcement, not the writer's work, so the writer's rollback
   * doesn't lose it: when the envelope ends, every announcement the log no longer holds as stored (the envelope rolled
   * back, or any savepoint inside it did, a caught one included) is stored and delivered again on its own, in emission
   * order. Outside an envelope nothing changes.
   */
  emit(event: RigEvent): PersistedEvent {
    const envelope = this.activeEnvelope;
    const persisted = this.persistWithinTransaction(event);
    if (envelope) {
      this.registerPersistedWithinActiveEnvelope(persisted);
      envelope.announced.push({ seq: persisted.seq, payload: JSON.stringify(event) });
      return persisted;
    }
    this.notifySubscribers(persisted);
    return persisted;
  }

  /**
   * Insert an event row into the events table and return a PersistedEvent.
   * Call this inside a caller-managed db.transaction() so the event insert
   * is atomic with other writes (e.g., session + binding + event in one txn).
   * Does NOT notify subscribers. A notify envelope drains after commit;
   * legacy single-event callers retain their explicit post-commit notify.
   */
  persistWithinTransaction(event: RigEvent): NotifyToken {
    const rigId = "rigId" in event ? (event as { rigId: string }).rigId : null;
    const nodeId = "nodeId" in event ? event.nodeId : null;

    const result = this.db
      .prepare(
        "INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)"
      )
      .run(rigId, nodeId, event.type, JSON.stringify(event));

    const seq = Number(result.lastInsertRowid);

    const row = this.db
      .prepare("SELECT created_at FROM events WHERE seq = ?")
      .get(seq) as { created_at: string };

    const token = {
      ...event,
      seq,
      createdAt: row.created_at,
    } as NotifyToken;
    this.activeEnvelope?.persisted.add(token);
    return token;
  }

  /**
   * Register an exact token from a nested transactional writer with the
   * caller's active notify envelope. Returns false outside an envelope so the
   * same writer can collect the token for legacy post-commit notification.
   */
  registerPersistedWithinActiveEnvelope(token: PersistedEvent): boolean {
    if (!this.activeEnvelope) return false;
    this.activeEnvelope.registered.add(token);
    return true;
  }

  /**
   * Run a writer whose failure the caller handles, in its own savepoint (a transaction outside one). If it throws
   * anywhere, even after a nested write of its own was released, everything it wrote rolls back, the event tokens it
   * persisted leave the active envelope too, and the caller's transaction can still commit its fallback. With no
   * envelope and no transaction open (a direct answer from Slack), it runs in a notify envelope of its own, so its events
   * reach subscribers only after it commits, and a throw delivers none of them.
   */
  discardOnThrow<T>(writer: () => T): T {
    const envelope = this.activeEnvelope;
    if (!envelope && !this.db.inTransaction) return this.withNotifyEnvelope(() => writer());
    const persisted = envelope ? new Set(envelope.persisted) : null;
    const registered = envelope ? new Set(envelope.registered) : null;
    try {
      return this.db.transaction(writer)();
    } catch (err) {
      if (envelope && persisted && registered) {
        for (const token of [...envelope.persisted]) if (!persisted.has(token)) envelope.persisted.delete(token);
        for (const token of [...envelope.registered]) if (!registered.has(token)) envelope.registered.delete(token);
      }
      throw err;
    }
  }

  /**
   * Run a caller-owned synchronous transaction under the W2b notification
   * envelope. A nested caller joins the active envelope through a savepoint.
   * Every token persisted through EventBus during the callback must be
   * registered before the outer callback returns. The exact object-identity
   * sets are compared before commit; committed rows are then delivered from
   * the log. `immediate` begins the outer transaction with BEGIN IMMEDIATE, so a writer that reads before it writes holds
   * the write reservation from its first read; a nested caller already runs inside its outer transaction's mode.
   */
  withNotifyEnvelope<T>(callback: (register: NotifyRegister) => T, options?: { immediate?: boolean }): T {
    if (this.activeEnvelope) {
      const envelope = this.activeEnvelope;
      const queuedBefore = this.pendingTransient.length;
      try {
        return this.discardOnThrow(() => callback((token) => envelope.registered.add(token)));
      } catch (err) {
        // The savepoint rolled back: drop the transients it published, as the outer envelope does.
        this.pendingTransient.length = queuedBefore;
        throw err;
      }
    }

    const envelope: ActiveEnvelope = { persisted: new Set(), registered: new Set(), announced: [] };
    const register: NotifyRegister = (token) => {
      envelope.registered.add(token);
    };
    this.notifyEnvelopeRuns += 1;

    const txn = this.db.transaction(() => {
      this.activeEnvelope = envelope;
      try {
        const result = callback(register);
        if (!setsEqual(envelope.persisted, envelope.registered)) {
          throw new NotifyEnvelopeError(
            "notify_registration_mismatch",
            `notify envelope persisted ${envelope.persisted.size} token(s) but registered ${envelope.registered.size} exact token(s)`,
          );
        }
        return result;
      } finally {
        this.activeEnvelope = null;
      }
    });

    const queuedBefore = this.pendingTransient.length;
    let result: T;
    try {
      result = options?.immediate ? txn.immediate() : txn();
    } catch (err) {
      // Drop only what this rolled-back transaction published; transients queued before it (by an enclosing fan-out)
      // stay queued for that fan-out.
      this.pendingTransient.length = queuedBefore;
      this.announceAgain(envelope.announced);
      throw err;
    }
    this.drainNotifyRowsToQuiescence(this.notifyDrainStatus.watermark);
    if (this.pendingTransient.length > 0 && !this.notifyingSubscribers) this.flushTransientOutsideFanout();
    this.announceAgain(this.announcementsNotStored(envelope.announced));
    return result;
  }

  /** The announcements a committed envelope's log doesn't hold as stored: a savepoint inside it rolled them back. A seq a
   *  rolled-back one held may since hold a later one, so each stored row answers for one announcement only, the latest
   *  stored at that seq. */
  private announcementsNotStored(announced: readonly Announcement[]): Announcement[] {
    if (announced.length === 0) return [];
    const stored = this.db.prepare("SELECT 1 FROM events WHERE seq = ? AND payload = ?");
    const answered = new Set<number>();
    const lost: Announcement[] = [];
    for (const announcement of [...announced].reverse()) {
      if (!answered.has(announcement.seq) && stored.get(announcement.seq, announcement.payload)) answered.add(announcement.seq);
      else lost.unshift(announcement);
    }
    return lost;
  }

  /** Store and deliver again, each on its own and in emission order, the emit() events a rollback took back. A failure
   *  is logged, never thrown over the caller's own result or error. */
  private announceAgain(taken: readonly Announcement[]): void {
    for (const { payload } of taken) {
      try {
        this.emit(JSON.parse(payload) as RigEvent);
      } catch (err) {
        console.error("EventBus: an announcement a rollback took back could not be stored again:", err);
      }
    }
  }

  getNotifyDrainStatus(): NotifyDrainStatus {
    return {
      ...this.notifyDrainStatus,
      lastPoison: this.notifyDrainStatus.lastPoison
        ? { ...this.notifyDrainStatus.lastPoison }
        : null,
    };
  }

  assertNotifyEnvelopeExercised(): void {
    if (this.notifyEnvelopeRuns === 0) {
      throw new Error("zero notify envelope transactions examined");
    }
  }

  /**
   * Deliver an event to the in-memory subscribers WITHOUT storing it: no row, no seq of its own, no move of the notify
   * watermark, never in a replay. For high-volume signals whose only readers are live (view.changed). The event carries
   * `transient: true` and, as its `seq`, `causeSeq` (the stored event that caused it; the newest stored seq without one).
   * Pass `causeSeq` whenever there is a cause (the view event bridge always does): without it, the newest stored seq may
   * be a row not drained yet, and the transient then reaches subscribers before the stored event whose seq it carries.
   *
   * Every published transient goes to one pending queue, and the whole queue is emptied at the end of every fan-out
   * (notifySubscribers), before the rows that subscribers stored meanwhile are drained. Published during a fan-out (a
   * subscriber reacting to a stored event, the usual case), it is therefore delivered at the end of that fan-out:
   * every subscriber sees the cause, then its transients, then the next stored event. Published outside a fan-out and
   * outside a notify envelope, it is delivered before this call returns. Published inside a notify envelope's
   * transaction, it is only queued: the end of the next fan-out empties the queue (when the envelope drains rows, the
   * fan-out of its first row, so before the envelope's later rows), or, when the envelope drained none, the envelope
   * delivers it after its drain; a rollback drops only what the transaction queued. No current caller publishes
   * inside an envelope.
   */
  publishTransient(event: RigEvent, causeSeq?: number): PersistedEvent {
    const transient = {
      ...event,
      seq: causeSeq ?? this.maxSeq(),
      createdAt: new Date().toISOString().replace("T", " ").slice(0, 19),
      transient: true,
    } as PersistedEvent;
    this.pendingTransient.push(transient);
    if (!this.notifyingSubscribers && !this.activeEnvelope) this.flushTransientOutsideFanout();
    return transient;
  }

  /** Deliver the queued transients outside any fan-out, holding the fan-out meanwhile, then drain the rows a
   *  subscriber stored while receiving them (its own notify was held back by the re-entrancy guard). */
  private flushTransientOutsideFanout(): void {
    const nestedRowsStartAfter = this.maxSeq();
    this.notifyingSubscribers = true;
    try {
      this.flushPendingTransient();
    } finally {
      this.notifyingSubscribers = false;
    }
    if (!this.drainingNotifyRows) this.drainNotifyRowsToQuiescence(nestedRowsStartAfter);
  }

  /**
   * Fan out one transient event to in-memory subscribers, each subscriber's error isolated. Called by the bus while it
   * holds the fan-out (a subscriber that stores an event meanwhile has it drained afterwards, in order).
   */
  notifyTransientSubscribers(event: PersistedEvent): void {
    for (const subscriber of this.subscribers) {
      try {
        subscriber(event);
      } catch (err) {
        console.error("EventBus subscriber error:", err);
      }
    }
  }

  /** Deliver the queued transients, oldest first, including those published while delivering. Never swallows a
   *  delivery failure; the queue is emptied either way. */
  private flushPendingTransient(): void {
    try {
      while (this.pendingTransient.length > 0) {
        this.notifyTransientSubscribers(this.pendingTransient.shift()!);
      }
    } finally {
      this.pendingTransient.length = 0;
    }
  }

  /**
   * Fan out a persisted event to in-memory subscribers.
   * Does NOT insert into DB. Subscriber errors are isolated.
   */
  notifySubscribers(event: PersistedEvent): void {
    // A subscriber may persist another event. Finish this event's fanout
    // before draining those rows, so all observers see each seq once in order.
    if (this.notifyingSubscribers) return;
    const nestedRowsStartAfter = this.maxSeq();
    this.notifyingSubscribers = true;
    try {
      for (const subscriber of this.subscribers) {
        try {
          subscriber(event);
        } catch (err) {
          console.error("EventBus subscriber error:", err);
        }
      }
      // The transients this event caused, still inside the fan-out: a subscriber that stores an event while receiving
      // one is drained below, after them, and is not dropped by the re-entrancy guard above.
      this.flushPendingTransient();
    } finally {
      this.notifyingSubscribers = false;
    }
    this.notifyDrainStatus.watermark = Math.max(this.notifyDrainStatus.watermark, event.seq);
    if (!this.drainingNotifyRows) {
      this.drainNotifyRowsToQuiescence(nestedRowsStartAfter);
    }
  }

  subscribe(cb: Subscriber): () => void {
    this.subscribers.add(cb);
    return () => {
      this.subscribers.delete(cb);
    };
  }

  replaySince(seq: number, rigId: string): PersistedEvent[] {
    const rows = this.db
      .prepare(
        "SELECT seq, rig_id, node_id, type, payload, created_at FROM events WHERE rig_id = ? AND seq > ? ORDER BY seq"
      )
      .all(rigId, seq) as EventRow[];

    return rows.map((row) => this.rowToPersistedEvent(row));
  }

  replayAll(seq: number): PersistedEvent[] {
    const rows = this.rowsAfter(seq);

    return rows.map((row) => this.rowToPersistedEvent(row));
  }

  private pageStatements = new Map<string, Database.Statement>();

  /** Up to `limit` events after `seq` and up to `upTo`, oldest first, of one rig when `rigId` is given, leaving out the
   *  `omit` types: a replay read a page at a time, which events stored meanwhile never lengthen. */
  replayPage(seq: number, upTo: number, limit: number, rigId?: string, omit: readonly string[] = []): PersistedEvent[] {
    const key = `${rigId ? "rig" : "all"}:${omit.length}`;
    let statement = this.pageStatements.get(key);
    if (!statement) {
      statement = this.db.prepare(`SELECT seq, rig_id, node_id, type, payload, created_at FROM events WHERE ${rigId ? "rig_id = ? AND " : ""}`
        + `seq > ? AND seq <= ?${typesLeftOut(omit)} ORDER BY seq LIMIT ?`);
      this.pageStatements.set(key, statement);
    }
    const rows = statement.all(...(rigId ? [rigId] : []), seq, upTo, ...omit, limit) as EventRow[];
    return rows.map((row) => this.rowToPersistedEvent(row));
  }

  /** The seq after which the newest `count` events start (of one rig when `rigId` is given), not counting the `omit`
   *  types: 0 when there are no more than `count`, the newest seq for 0. A count past a safe integer is more than any log
   *  holds: never an OFFSET SQLite cannot take. */
  seqBeforeNewest(count: number, rigId?: string, omit: readonly string[] = []): number {
    if (count === 0) return this.maxSeq();
    if (!Number.isSafeInteger(count)) return 0;
    const row = this.db.prepare(`SELECT seq FROM events WHERE ${rigId ? "rig_id = ?" : "1"}${typesLeftOut(omit)} ORDER BY seq DESC LIMIT 1 OFFSET ?`)
      .get(...(rigId ? [rigId] : []), ...omit, count) as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  private drainNotifyRowsToQuiescence(startAfter: number): void {
    if (this.drainingNotifyRows || this.notifyingSubscribers) return;
    this.drainingNotifyRows = true;
    let cursor = startAfter;
    try {
      for (;;) {
        const rows = this.db.prepare(
          "SELECT seq, rig_id, node_id, type, payload, created_at FROM events WHERE seq > ? ORDER BY seq LIMIT ?",
        ).all(cursor, 500) as EventRow[];
        if (rows.length === 0) return;
        for (const row of rows) {
          let event: PersistedEvent;
          try {
            event = this.rowToPersistedEvent(row);
          } catch (caught) {
            const error = caught instanceof SyntaxError
              ? "invalid event payload JSON"
              : "invalid event payload shape";
            const payloadSha = createHash("sha256").update(row.payload).digest("hex");
            this.notifyDrainStatus = {
              state: "unparseable",
              watermark: row.seq,
              lastPoison: { seq: row.seq, error, payloadSha },
            };
            this.persistWithinTransaction({
              type: "event.delivery_poisoned",
              poisonedSeq: row.seq,
              error,
              payloadSha,
            });
            cursor = row.seq;
            continue;
          }
          this.notifySubscribers(event);
          cursor = row.seq;
        }
      }
    } finally {
      this.drainingNotifyRows = false;
    }
  }

  /** The first seq at or after a time, found by halving over seq (there's no time index): about 20 primary-key reads for a million
   *  events. created_at is "YYYY-MM-DD HH:MM:SS" (UTC). Live's catch-up and replay pages start here. Best effort: created_at isn't assumed
   *  to rise with seq (a clock that stepped back; queue-retention.ts says the same), so after the halving it walks back over the
   *  SEQ_WALK_BACK events before it, across any dip, and starts at the earliest one at or after the time: a page may then hold an event
   *  from before the time (the dip's own), never a gap. Past that bound it's best effort. */
  seqAtOrAfter(atMs: number): number {
    const at = new Date(atMs).toISOString().replace("T", " ").slice(0, 19);
    const first = this.db.prepare("SELECT created_at FROM events WHERE seq >= ? ORDER BY seq LIMIT 1");
    let lo = 0, hi = this.maxSeq() + 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2), row = first.get(mid) as { created_at: string } | undefined;
      if (row && row.created_at < at) lo = mid + 1; else hi = mid;
    }
    const before = this.db.prepare("SELECT seq, created_at FROM events WHERE seq < ? ORDER BY seq DESC LIMIT 1");
    let start = lo, cursor = lo;
    for (let i = 0; i < SEQ_WALK_BACK; i++) {
      const row = before.get(cursor) as { seq: number; created_at: string } | undefined;
      if (!row) break;
      cursor = row.seq;
      if (row.created_at >= at) start = row.seq;
    }
    return start;
  }

  /** The events retention floor: events at or below it may have been pruned (opt-in events retention; 0 when none ran). */
  retentionFloor(): number {
    try { return (this.db.prepare("SELECT low_water_seq AS n FROM events_retention_marks WHERE id = 1").get() as { n: number } | undefined)?.n ?? 0; }
    catch { return 0; }
  }

  /** The newest stored event's seq, 0 for an empty log. */
  maxSeq(): number {
    const row = this.db.prepare("SELECT MAX(seq) AS seq FROM events").get() as {
      seq: number | null;
    };
    return row.seq ?? 0;
  }

  private rowsAfter(seq: number): EventRow[] {
    return this.db
      .prepare(
        "SELECT seq, rig_id, node_id, type, payload, created_at FROM events WHERE seq > ? ORDER BY seq",
      )
      .all(seq) as EventRow[];
  }

  private rowToPersistedEvent(row: EventRow): PersistedEvent {
    const parsed = JSON.parse(row.payload) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      typeof (parsed as { type?: unknown }).type !== "string" ||
      (parsed as { type: string }).type.length === 0
    ) {
      throw new Error("invalid event payload shape");
    }
    const event = parsed as RigEvent;
    return {
      ...event,
      seq: row.seq,
      createdAt: row.created_at,
    };
  }
}

interface EventRow {
  seq: number;
  rig_id: string | null;
  node_id: string | null;
  type: string;
  payload: string;
  created_at: string;
}

function setsEqual<T>(left: ReadonlySet<T>, right: ReadonlySet<T>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}
