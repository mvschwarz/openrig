import { EventEmitter } from "node:events";
import type Database from "better-sqlite3";
import type { QueueRepository } from "./queue-repository.js";
import type { EventBus } from "./event-bus.js";

/**
 * #4903: a live, resumable event stream for one exec run. The connector runs in the CLI (`rig exec connector`,
 * `rig acp run`) and reports what it already does to its own daemon, numbered per run from 1; this keeps those events,
 * bounded, and serves them. One executor and one permission-answer path stay where they are: nothing here acts.
 *
 * A run is bound to its queue row's claim at its first batch (the claimant, `claimed_at`, the claim's generation), so a
 * batch is accepted only while the row is claimed by that run: once the row is released or claimed again, the run's
 * later batches are refused. The connector is the single writer under that claim, so a missing number is a real gap.
 */

/** The event types a connector reports; anything else is refused. */
export const EXEC_RUN_EVENT_TYPES = ["run.state", "session.bound", "prompt.started", "session.update", "permission.requested", "permission.answered", "run.outcome"] as const;
export type ExecRunEventType = (typeof EXEC_RUN_EVENT_TYPES)[number];

/** One stored event's data at most: a larger one is kept as `{}` with `truncated` (the connector cuts it first, knowing
 *  its shape; this only keeps the bound). */
export const EXEC_RUN_EVENT_MAX_BYTES = 64 * 1024;

/** Per run, counting every type. Over either bound, events are trimmed oldest first: `session.update`s, then states and
 *  session events, then permission history; `run.outcome` is never trimmed. */
export const EXEC_RUN_DEFAULT_BOUNDS = { maxEvents: 5_000, maxBytes: 8 * 1024 * 1024 } as const;

export interface ExecRunEvent {
  runId: string;
  qitemId: string;
  seq: number;
  type: ExecRunEventType;
  at: string;
  data: Record<string, unknown>;
  truncated?: true;
}

export type ExecRunGapReason = "trimmed" | "erased" | "not-received";
export interface ExecRunGap { runId: string; fromSeq: number; toSeq: number; reason: ExecRunGapReason }

/** What a stream sends, in sequence order: an event, or a gap where events aren't. */
export type ExecRunItem = { kind: "event"; event: ExecRunEvent } | { kind: "gap"; gap: ExecRunGap };

export interface ExecRun {
  runId: string;
  qitemId: string;
  session: string;
  firstKeptSeq: number;
  lastSeq: number;
  erasedAt: string | null;
}

export interface ExecRunBatch {
  qitemId: string;
  events: Array<{ seq: number; type: ExecRunEventType; at?: string; data: Record<string, unknown>; truncated?: boolean }>;
  /** Events the connector couldn't deliver and dropped from its buffer. */
  lost?: Array<{ fromSeq: number; toSeq: number }>;
}

/** A refusal, with the HTTP status and code the route answers with. */
export class ExecRunRefusal extends Error {
  constructor(readonly status: 400 | 404 | 409, readonly code: string, message: string) { super(message); }
}

/** Live delivery, per run, to the streams open on it: `item:<runId>` for each stored item, `erased:<runId>` once. Module
 *  level, so the queue's erasure, which holds only the database, can end the streams on an erased run. */
const live = new EventEmitter();
live.setMaxListeners(0);

interface RunRow {
  run_id: string; qitem_id: string; session: string; claimed_at: string | null;
  first_kept_seq: number; last_seq: number; erased_at: string | null;
}

const runFace = (row: RunRow): ExecRun => ({
  runId: row.run_id, qitemId: row.qitem_id, session: row.session, firstKeptSeq: row.first_kept_seq, lastSeq: row.last_seq, erasedAt: row.erased_at,
});

function readBatch(input: unknown): ExecRunBatch {
  const bad = (message: string) => new ExecRunRefusal(400, "invalid_batch", message);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad("The body must be a JSON object.");
  const { qitemId, events, lost } = input as Record<string, unknown>;
  if (typeof qitemId !== "string" || !qitemId) throw bad("qitemId is required: the run's queue row.");
  if (!Array.isArray(events)) throw bad("events must be an array.");
  for (const event of events as Array<Record<string, unknown>>) {
    if (!event || typeof event !== "object") throw bad("Each event must be an object.");
    if (!Number.isInteger(event.seq) || (event.seq as number) < 1) throw bad("Each event needs a seq, a whole number from 1.");
    if (!EXEC_RUN_EVENT_TYPES.includes(event.type as ExecRunEventType)) throw bad(`An event's type must be one of ${EXEC_RUN_EVENT_TYPES.join(", ")}.`);
    if (!event.data || typeof event.data !== "object" || Array.isArray(event.data)) throw bad("Each event's data must be an object.");
  }
  if (lost !== undefined) {
    if (!Array.isArray(lost)) throw bad("lost must be an array of {fromSeq, toSeq}.");
    for (const range of lost as Array<Record<string, unknown>>) {
      if (!Number.isInteger(range?.fromSeq) || !Number.isInteger(range?.toSeq) || (range.fromSeq as number) < 1 || (range.toSeq as number) < (range.fromSeq as number)) {
        throw bad("Each lost range needs whole numbers fromSeq <= toSeq, from 1.");
      }
    }
  }
  return input as ExecRunBatch;
}

export class ExecRunEvents {
  private readonly maxEvents: number;
  private readonly maxBytes: number;

  constructor(private readonly db: Database.Database, private readonly repo: QueueRepository,
    bounds: { maxEvents?: number; maxBytes?: number } = {}, bus?: EventBus) {
    this.maxEvents = bounds.maxEvents ?? EXEC_RUN_DEFAULT_BOUNDS.maxEvents;
    this.maxBytes = bounds.maxBytes ?? EXEC_RUN_DEFAULT_BOUNDS.maxBytes;
    // A run whose connector is gone (killed, crashed) reports nothing more. Its row going out of the run's claim
    // (released, closed, handed off, claimed again) is what ends it; at start, rows that did so while the daemon was down.
    bus?.subscribe((event) => {
      if (event.transient || !["queue.unclaimed", "queue.claimed", "queue.updated", "queue.handed_off"].includes(event.type)) return;
      const qitemId = (event as { qitemId?: unknown }).qitemId;
      if (typeof qitemId === "string") this.endAbandoned(qitemId);
    });
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'exec_runs'").get()) {
      for (const { qitem_id } of this.db.prepare("SELECT DISTINCT qitem_id FROM exec_runs WHERE erased_at IS NULL").all() as Array<{ qitem_id: string }>) {
        this.endAbandoned(qitem_id);
      }
    }
  }

  /** Ends each run on the row that reported no outcome and whose row is no longer claimed by it: a `not-received` gap
   *  from the next number (what the connector may have sent and didn't deliver), then `run.outcome` `unknown`, which
   *  ends its streams. A run whose row stays claimed stays open: the connector may still be running. */
  endAbandoned(qitemId: string): void {
    const runs = this.db.prepare("SELECT * FROM exec_runs WHERE qitem_id = ? AND erased_at IS NULL").all(qitemId) as RunRow[];
    if (runs.length === 0) return;
    const row = this.repo.getById(qitemId);
    const claimedAt = (this.db.prepare("SELECT claimed_at FROM queue_items WHERE qitem_id = ?").get(qitemId) as { claimed_at: string | null } | undefined)?.claimed_at ?? null;
    for (const run of runs) {
      if (this.outcomeSeq(run.run_id) !== null) continue;
      if (row && row.state === "in-progress" && row.destinationSession === run.session && claimedAt === run.claimed_at) continue;
      const added: ExecRunItem[] = [];
      this.db.transaction(() => {
        const now = (this.db.prepare("SELECT last_seq FROM exec_runs WHERE run_id = ?").get(run.run_id) as { last_seq: number }).last_seq;
        const gap: ExecRunGap = { runId: run.run_id, fromSeq: now + 1, toSeq: now + 1, reason: "not-received" };
        this.db.prepare("INSERT OR IGNORE INTO exec_run_gaps (run_id, from_seq, to_seq, reason) VALUES (?, ?, ?, 'not-received')").run(run.run_id, gap.fromSeq, gap.toSeq);
        const at = new Date().toISOString();
        // The issue's run.outcome, plus `endedBy` so a reader can tell the daemon ended it, not the run's connector.
        const data = { outcome: "unknown", endedBy: "daemon" };
        this.db.prepare(`INSERT INTO exec_run_events (run_id, seq, qitem_id, type, data_json, truncated, permission_qitem_id, at)
          VALUES (?, ?, ?, 'run.outcome', ?, 0, NULL, ?)`).run(run.run_id, now + 2, run.qitem_id, JSON.stringify(data), at);
        this.db.prepare("UPDATE exec_runs SET last_seq = ?, ended_at = COALESCE(ended_at, ?) WHERE run_id = ?").run(now + 2, at, run.run_id);
        added.push({ kind: "gap", gap }, { kind: "event", event: { runId: run.run_id, qitemId: run.qitem_id, seq: now + 2, type: "run.outcome", at, data } });
        // The outcome counts toward the run's bounds as any event does; what it trims is reported, in order.
        added.push(...this.trim(run.run_id).map((trimmed) => ({ kind: "gap" as const, gap: trimmed })));
      })();
      for (const item of added.sort((a, b) => itemSeq(a) - itemSeq(b))) live.emit(`item:${run.run_id}`, item);
    }
  }

  /** The rig of the run's row (its destination's), while the row exists: what a `run-read` grant is scoped to. */
  rowRig(runId: string): string | null {
    const run = this.run(runId);
    const row = run ? this.repo.getById(run.qitemId) : null;
    // `member@rig`, or `member@rig@host` for another host's: the rig is the second part either way.
    return row?.destinationSession.split("@")[1] || null;
  }

  run(runId: string): ExecRun | null {
    const row = this.db.prepare("SELECT * FROM exec_runs WHERE run_id = ?").get(runId) as RunRow | undefined;
    return row ? runFace(row) : null;
  }

  /** Stores a batch from the connector holding the run's row: each numbered event once (a retried batch changes nothing),
   *  the ranges it lost as `not-received` gaps, then the bound. Streams open on the run get what's new. */
  ingest(runId: string, session: string, input: unknown): { runId: string; lastSeq: number; accepted: number } {
    const received = readBatch(input);
    // A run has one outcome, its last event: a batch's first run.outcome ends it, and anything numbered after it (a
    // second outcome, events, lost ranges) is dropped. So one outcome (at most 64 KiB) is all the bounds never trim.
    const end = Math.min(...received.events.filter((e) => e.type === "run.outcome").map((e) => e.seq));
    const batch: ExecRunBatch = !Number.isFinite(end) ? received : {
      ...received,
      events: received.events.filter((e) => e.seq <= end && (e.type !== "run.outcome" || e.seq === end)),
      ...(received.lost ? { lost: received.lost.filter((r) => r.fromSeq <= end).map((r) => ({ fromSeq: r.fromSeq, toSeq: Math.min(r.toSeq, end) })) } : {}),
    };
    const item = this.repo.getById(batch.qitemId);
    if (!item) throw new ExecRunRefusal(404, "row_not_found", `There's no queue row ${batch.qitemId}.`);
    const before = this.db.prepare("SELECT * FROM exec_runs WHERE run_id = ?").get(runId) as RunRow | undefined;
    // An erased row's run keeps nothing, including a first batch that arrives after the row was scrubbed while claimed.
    const rowErased = (this.db.prepare("SELECT content_erased_at FROM queue_items WHERE qitem_id = ?").get(batch.qitemId) as { content_erased_at: string | null } | undefined)?.content_erased_at;
    if (before?.erased_at || rowErased) throw new ExecRunRefusal(409, "run_erased", `Run ${runId}'s row was erased; its events aren't kept.`);
    if (before && before.qitem_id !== batch.qitemId) throw new ExecRunRefusal(409, "run_row_mismatch", `Run ${runId} is ${before.qitem_id}'s run, not ${batch.qitemId}'s.`);
    // The run has its outcome (its own, or the daemon's once its row left the run's claim): nothing after it is taken
    // or recorded.
    const outcome = before ? this.outcomeSeq(runId) : null;
    if (outcome !== null && [...batch.events.map((e) => e.seq), ...(batch.lost ?? []).map((r) => r.toSeq)].some((seq) => seq > outcome)) {
      throw new ExecRunRefusal(409, "run_ended", `Run ${runId} has ended (its outcome is event ${outcome}); nothing after it is accepted.`);
    }
    // Once the run is bound, what its own seat sends and the daemon refuses is recorded as a not-received gap: whatever
    // the connector can't deliver ends as a reported gap, never silence. Another seat's refused batch records nothing.
    const refuse = (code: string, message: string): never => {
      if (before && before.session === session) this.recordRefused(runId, batch);
      throw new ExecRunRefusal(409, code, message);
    };
    if (item.state !== "in-progress") refuse("not_claimed", `Row ${batch.qitemId} isn't claimed (it's ${item.state}).`);
    if (item.destinationSession !== session) refuse("not_claimant", `Row ${batch.qitemId} is claimed by its destination, not by ${session}.`);
    // A claim is its time: `claimed_at` changes only when the row is claimed and is cleared when it's released. A seat's
    // runtime switch moves its claims to the successor generation without a new claim, so the generation isn't compared.
    const claimedAt = (this.db.prepare("SELECT claimed_at FROM queue_items WHERE qitem_id = ?").get(batch.qitemId) as { claimed_at: string | null } | undefined)?.claimed_at ?? null;
    if (before && before.claimed_at !== claimedAt) {
      refuse("claim_changed", `Row ${batch.qitemId} was claimed again since run ${runId} began; its later events aren't accepted.`);
    }
    const now = new Date().toISOString();
    const added: ExecRunItem[] = [];
    const store = this.db.transaction(() => {
      if (!before) {
        this.db.prepare(`INSERT INTO exec_runs (run_id, qitem_id, session, claimed_at, created_at) VALUES (?, ?, ?, ?, ?)`)
          .run(runId, batch.qitemId, session, claimedAt, now);
      }
      const inGap = this.db.prepare("SELECT 1 FROM exec_run_gaps WHERE run_id = ? AND ? BETWEEN from_seq AND to_seq");
      const permissionErased = this.db.prepare(`SELECT 1 FROM queue_items WHERE qitem_id = ? AND content_erased_at IS NOT NULL
        UNION ALL SELECT 1 FROM queue_erased_ids WHERE qitem_id = ?`);
      const insert = this.db.prepare(`INSERT OR IGNORE INTO exec_run_events (run_id, seq, qitem_id, type, data_json, truncated, permission_qitem_id, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const event of [...batch.events].sort((a, b) => a.seq - b.seq)) {
        if (inGap.get(runId, event.seq)) continue;
        // runId, qitemId and at are the daemon's, set when served: an event's own are dropped.
        const { runId: _runId, qitemId: _qitemId, at: _at, ...own } = event.data;
        // A permission row erased before its event arrives: the event is kept as erasure leaves the ones already stored.
        if (event.type.startsWith("permission.") && typeof own.permissionQitemId === "string" && permissionErased.get(own.permissionQitemId, own.permissionQitemId)) {
          delete own.toolCall; delete own.options;
        }
        let dataJson = JSON.stringify(own);
        let truncated = event.truncated === true;
        if (Buffer.byteLength(dataJson) > EXEC_RUN_EVENT_MAX_BYTES) { dataJson = "{}"; truncated = true; }
        const permission = event.type.startsWith("permission.") && typeof event.data.permissionQitemId === "string" ? event.data.permissionQitemId : null;
        const at = typeof event.at === "string" && event.at ? event.at : now;
        if (insert.run(runId, event.seq, batch.qitemId, event.type, dataJson, truncated ? 1 : 0, permission, at).changes > 0) {
          added.push({ kind: "event", event: { runId, qitemId: batch.qitemId, seq: event.seq, type: event.type, at, data: JSON.parse(dataJson), ...(truncated ? { truncated: true as const } : {}) } });
        }
      }
      // A lost range is only what isn't already kept: a stored event (one the reporter dropped while it was in flight)
      // or a recorded gap is never reported again, and a retry's longer range adds what lies past them.
      const storedIn = this.db.prepare("SELECT seq AS from_seq, seq AS to_seq FROM exec_run_events WHERE run_id = ? AND seq BETWEEN ? AND ?");
      const gapsIn = this.db.prepare("SELECT from_seq, to_seq FROM exec_run_gaps WHERE run_id = ? AND to_seq >= ? AND from_seq <= ?");
      for (const range of batch.lost ?? []) {
        const kept = [...storedIn.all(runId, range.fromSeq, range.toSeq), ...gapsIn.all(runId, range.fromSeq, range.toSeq)] as Array<{ from_seq: number; to_seq: number }>;
        let next = range.fromSeq;
        const missing: Array<{ fromSeq: number; toSeq: number }> = [];
        for (const k of kept.sort((a, b) => a.from_seq - b.from_seq)) {
          if (k.from_seq > next) missing.push({ fromSeq: next, toSeq: Math.min(k.from_seq - 1, range.toSeq) });
          next = Math.max(next, k.to_seq + 1);
        }
        if (next <= range.toSeq) missing.push({ fromSeq: next, toSeq: range.toSeq });
        for (const m of missing) {
          this.db.prepare("INSERT INTO exec_run_gaps (run_id, from_seq, to_seq, reason) VALUES (?, ?, ?, 'not-received')").run(runId, m.fromSeq, m.toSeq);
          added.push({ kind: "gap", gap: { runId, fromSeq: m.fromSeq, toSeq: m.toSeq, reason: "not-received" } });
        }
      }
      const highest = Math.max(0, ...batch.events.map((e) => e.seq), ...(batch.lost ?? []).map((r) => r.toSeq));
      this.db.prepare("UPDATE exec_runs SET last_seq = MAX(last_seq, ?) WHERE run_id = ?").run(highest, runId);
      if (batch.events.some((e) => e.type === "run.outcome")) this.db.prepare("UPDATE exec_runs SET ended_at = COALESCE(ended_at, ?) WHERE run_id = ?").run(now, runId);
      const trimmed = this.trim(runId);
      return trimmed;
    });
    const trimmed = store();
    // What was trimmed in the same batch is sent as its gap, never as events.
    // Checked against the gaps' intervals: a trimmed gap can span the run's whole history.
    const wasTrimmed = (seq: number) => trimmed.some((gap) => seq >= gap.fromSeq && seq <= gap.toSeq);
    const sent = [...added.filter((i) => i.kind !== "event" || !wasTrimmed(i.event.seq)), ...trimmed.map((gap) => ({ kind: "gap" as const, gap }))]
      .sort((a, b) => itemSeq(a) - itemSeq(b));
    for (const item of sent) live.emit(`item:${runId}`, item);
    const run = this.run(runId)!;
    return { runId, lastSeq: run.lastSeq, accepted: added.filter((i) => i.kind === "event").length };
  }

  /** The numbers a refused batch from the run's own seat carried (its events and lost ranges), past what the run already
   *  has, as one `not-received` gap (joined to one that ends just before); streams open on the run hear it. */
  private recordRefused(runId: string, batch: ExecRunBatch): void {
    const seqs = [...batch.events.map((e) => e.seq), ...(batch.lost ?? []).flatMap((r) => [r.fromSeq, r.toSeq])];
    if (seqs.length === 0) return;
    let gap: ExecRunGap | null = null;
    this.db.transaction(() => {
      const run = this.db.prepare("SELECT last_seq FROM exec_runs WHERE run_id = ?").get(runId) as { last_seq: number } | undefined;
      if (!run) return;
      const fromSeq = Math.max(Math.min(...seqs), run.last_seq + 1), toSeq = Math.max(...seqs);
      if (toSeq < fromSeq) return;
      const joined = this.db.prepare("SELECT from_seq FROM exec_run_gaps WHERE run_id = ? AND reason = 'not-received' AND to_seq = ?").get(runId, fromSeq - 1) as { from_seq: number } | undefined;
      if (joined) this.db.prepare("UPDATE exec_run_gaps SET to_seq = ? WHERE run_id = ? AND from_seq = ?").run(toSeq, runId, joined.from_seq);
      else this.db.prepare("INSERT OR IGNORE INTO exec_run_gaps (run_id, from_seq, to_seq, reason) VALUES (?, ?, ?, 'not-received')").run(runId, fromSeq, toSeq);
      this.db.prepare("UPDATE exec_runs SET last_seq = MAX(last_seq, ?) WHERE run_id = ?").run(toSeq, runId);
      gap = { runId, fromSeq: joined?.from_seq ?? fromSeq, toSeq, reason: "not-received" };
    })();
    if (gap) live.emit(`item:${runId}`, { kind: "gap", gap } satisfies ExecRunItem);
  }

  /** Over the run's bound (a total over every stored type), deletes events until it's within it, and records them as
   *  `trimmed` gaps (joined to a trimmed gap that ends just before). What goes first keeps the run's most useful history:
   *  `session.update`s, then its states and session events, then its permission history, each oldest first, and never its
   *  `run.outcome`. Returns the gaps it wrote or grew. */
  private trim(runId: string): ExecRunGap[] {
    // One scan: the run's size in bytes of stored JSON, then its events in trimming order until it's within bound.
    const size = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(CAST(data_json AS BLOB))), 0) AS bytes FROM exec_run_events WHERE run_id = ?")
      .get(runId) as { n: number; bytes: number };
    const removed: number[] = [];
    if (size.n > this.maxEvents || size.bytes > this.maxBytes) {
      let { n, bytes } = size;
      for (const row of this.db.prepare(`SELECT seq, LENGTH(CAST(data_json AS BLOB)) AS bytes FROM exec_run_events
        WHERE run_id = ? AND type != 'run.outcome'
        ORDER BY CASE type WHEN 'session.update' THEN 0 WHEN 'permission.requested' THEN 2 WHEN 'permission.answered' THEN 2 ELSE 1 END, seq`)
        .iterate(runId) as IterableIterator<{ seq: number; bytes: number }>) {
        if (n <= this.maxEvents && bytes <= this.maxBytes) break;
        removed.push(row.seq); n -= 1; bytes -= row.bytes;
      }
      if (removed.length > 0) {
        this.db.prepare("DELETE FROM exec_run_events WHERE run_id = ? AND seq IN (SELECT value FROM json_each(?))").run(runId, JSON.stringify(removed));
      }
    }
    if (removed.length === 0) return [];
    removed.sort((a, b) => a - b); // so each joins the gap the one before it made
    const touched = new Map<number, ExecRunGap>();
    for (const seq of removed) {
      const before = this.db.prepare("SELECT from_seq, to_seq FROM exec_run_gaps WHERE run_id = ? AND reason = 'trimmed' AND to_seq = ?").get(runId, seq - 1) as { from_seq: number; to_seq: number } | undefined;
      if (before) {
        this.db.prepare("UPDATE exec_run_gaps SET to_seq = ? WHERE run_id = ? AND from_seq = ?").run(seq, runId, before.from_seq);
        touched.set(before.from_seq, { runId, fromSeq: before.from_seq, toSeq: seq, reason: "trimmed" });
      } else {
        this.db.prepare("INSERT INTO exec_run_gaps (run_id, from_seq, to_seq, reason) VALUES (?, ?, ?, 'trimmed')").run(runId, seq, seq);
        touched.set(seq, { runId, fromSeq: seq, toSeq: seq, reason: "trimmed" });
      }
    }
    this.db.prepare("UPDATE exec_runs SET first_kept_seq = MAX(first_kept_seq, ?) WHERE run_id = ?").run(Math.max(...removed) + 1, runId);
    return [...touched.values()];
  }

  /** The number of the run's `run.outcome`, its terminal event, once it has one. */
  outcomeSeq(runId: string): number | null {
    return (this.db.prepare("SELECT seq FROM exec_run_events WHERE run_id = ? AND type = 'run.outcome' ORDER BY seq LIMIT 1").get(runId) as { seq: number } | undefined)?.seq ?? null;
  }

  /** What's kept after `afterSeq`, in sequence order: each event, and each gap where events aren't (cut to begin after
   *  `afterSeq`). */
  replay(runId: string, afterSeq: number): ExecRunItem[] {
    const events = (this.db.prepare("SELECT * FROM exec_run_events WHERE run_id = ? AND seq > ? ORDER BY seq").all(runId, afterSeq) as Array<{
      run_id: string; seq: number; qitem_id: string; type: ExecRunEventType; data_json: string; truncated: number; at: string;
    }>).map((row): ExecRunItem => ({ kind: "event", event: { runId, qitemId: row.qitem_id, seq: row.seq, type: row.type, at: row.at,
      data: JSON.parse(row.data_json), ...(row.truncated ? { truncated: true as const } : {}) } }));
    const gaps = (this.db.prepare("SELECT from_seq, to_seq, reason FROM exec_run_gaps WHERE run_id = ? AND to_seq > ?").all(runId, afterSeq) as Array<{
      from_seq: number; to_seq: number; reason: ExecRunGapReason;
    }>).map((row): ExecRunItem => ({ kind: "gap", gap: { runId, fromSeq: Math.max(row.from_seq, afterSeq + 1), toSeq: row.to_seq, reason: row.reason } }));
    return [...events, ...gaps].sort((a, b) => itemSeq(a) - itemSeq(b));
  }

  /** Each item stored for the run from now on, and once, the run's erasure. */
  subscribe(runId: string, onItem: (item: ExecRunItem) => void, onErased: (gap: ExecRunGap) => void): () => void {
    live.on(`item:${runId}`, onItem);
    live.on(`erased:${runId}`, onErased);
    return () => { live.off(`item:${runId}`, onItem); live.off(`erased:${runId}`, onErased); };
  }
}

/** Where an item sits in the run's sequence: an event's number, a gap's first. */
export function itemSeq(item: ExecRunItem): number {
  return item.kind === "event" ? item.event.seq : item.gap.fromSeq;
}

/**
 * The queue erasure's in-batch participant (next to `redactCoreAppSubmissions`), for scrub and delete alike, routine
 * retention included: a run whose row is erased loses every stored event and gap and is marked erased; a permission
 * row's erasure removes the tool call and options from the run events that name it. The transcript files aren't touched.
 * Streams open on an erased run end once the erasure has committed.
 */
export function eraseExecRunEvents(db: Database.Database, qitemIds: string[], erasedAt: string): void {
  if (qitemIds.length === 0) return;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'exec_runs'").get()) return;
  const ids = JSON.stringify(qitemIds);
  const runs = db.prepare("SELECT run_id, last_seq FROM exec_runs WHERE erased_at IS NULL AND qitem_id IN (SELECT value FROM json_each(?))")
    .all(ids) as Array<{ run_id: string; last_seq: number }>;
  for (const run of runs) {
    db.prepare("DELETE FROM exec_run_events WHERE run_id = ?").run(run.run_id);
    db.prepare("DELETE FROM exec_run_gaps WHERE run_id = ?").run(run.run_id);
    // What's left is the marker that refuses the run's late batches: its id and its row's id, as erasure keeps ids.
    // The seat and the claim's time go with the row.
    db.prepare("UPDATE exec_runs SET erased_at = ?, session = '', claimed_at = NULL WHERE run_id = ?").run(erasedAt, run.run_id);
  }
  db.prepare(`UPDATE exec_run_events SET data_json = json_remove(data_json, '$.toolCall', '$.options')
    WHERE permission_qitem_id IN (SELECT value FROM json_each(?))`).run(ids);
  if (runs.length === 0) return;
  // After the batch's transaction: a stream ends only on an erasure that committed.
  queueMicrotask(() => {
    for (const run of runs) {
      const marked = db.prepare("SELECT erased_at FROM exec_runs WHERE run_id = ?").get(run.run_id) as { erased_at: string | null } | undefined;
      if (marked?.erased_at) live.emit(`erased:${run.run_id}`, { runId: run.run_id, fromSeq: 1, toSeq: Math.max(1, run.last_seq), reason: "erased" } satisfies ExecRunGap);
    }
  });
}

/** The daily sweep's pass (`retention.exec_run_events_days`): removes each run, its events and gaps, `days` after it
 *  ended (its `run.outcome`, the connector's or the daemon's) or after its row was erased. A run that hasn't ended is
 *  otherwise kept: its row still holds the claim it began under, and the daemon ends it once that changes. 0 keeps them. Returns runs removed, `limit` at most
 *  per call. */
export function pruneExecRunEvents(db: Database.Database, nowIso: string, days: number, limit = 500): number {
  if (!(days > 0)) return 0;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'exec_runs'").get()) return 0;
  // #5282: as in queue-retention, a window past the earliest date JavaScript has keeps everything.
  const cutoff = new Date(Math.max(-8_640_000_000_000_000, Date.parse(nowIso) - days * 86_400_000)).toISOString();
  // An erased run, ended or not, goes the same window after its erasure: its row's erasure refuses its late batches.
  const runs = db.prepare(`SELECT r.run_id FROM exec_runs r
    WHERE (r.ended_at IS NOT NULL AND r.ended_at < @cutoff) OR (r.erased_at IS NOT NULL AND r.erased_at < @cutoff) LIMIT @limit`)
    .all({ cutoff, limit }) as Array<{ run_id: string }>;
  if (runs.length === 0) return 0;
  const ids = JSON.stringify(runs.map((r) => r.run_id));
  db.transaction(() => {
    db.prepare("DELETE FROM exec_run_events WHERE run_id IN (SELECT value FROM json_each(?))").run(ids);
    db.prepare("DELETE FROM exec_run_gaps WHERE run_id IN (SELECT value FROM json_each(?))").run(ids);
    db.prepare("DELETE FROM exec_runs WHERE run_id IN (SELECT value FROM json_each(?))").run(ids);
  })();
  return runs.length;
}
