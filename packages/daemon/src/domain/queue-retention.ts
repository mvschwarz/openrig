import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { pruneExecRunEvents } from "./exec-run-events.js";
import { parseSqliteUtcMs } from "./sqlite-time.js";
import { ProviderHoldsStore, WakeAttemptsStore } from "./wake-records.js";
import { TERMINAL_QUEUE_STATES } from "./queue-repository.js";
import { eraseQueue } from "./queue-erasure.js";
import { HELD_RETRY_NOT_ADMITTED } from "./outbox-handler.js";
import { MODEL_DIVERGENCE_DELIVERY_PREFIX } from "./model-divergence/model-divergence-monitor.js";

/**
 * OPR.0.4.6 FS-1 (daemon read-path hardening) — W2 retention/prune runner.
 *
 * Two tables, two CONTRACTS (arch D3 — never collapsed into one policy):
 *
 *  1. `queue_transitions` = an AUDIT surface with product meaning (chain of
 *     record; `rig queue resolve` decision text). Contract: ARCHIVE, never
 *     plain-delete. A terminal qitem whose LAST transition is older than the
 *     retention window is MOVED (INSERT..SELECT + DELETE in ONE txn) into the
 *     `queue_transitions_archive` sibling (migration 054) — the trail is
 *     preserved, queryable in place, never lost.
 *     THE ACTIVE-FRONTIER INVARIANT (binding, testable): transitions of any
 *     NON-terminal qitem are NEVER touched, at any age. Enforced structurally —
 *     only qitems whose `queue_items.state` is terminal are ever selected.
 *
 *  2b. `usage_samples` (51-08 A2) = telemetry, same contract as watchdog_history:
 *     plain bounded DELETE past the PM-ruled 14d default (`retention.usage_samples_days`).
 *  2. `watchdog_history` = telemetry, no audit contract. Contract: plain DELETE
 *     older than the window, PLUS keep the most recent K per job regardless of
 *     age (respects `idx_watchdog_history_job_recent`, the recent-per-job reader).
 *
 * Runner mechanics: a boot-time sweep + a daily in-daemon maintenance tick (NOT
 * a watchdog policy). Every DB pass is a BOUNDED batch (LIMIT-ed) and the async
 * orchestrator yields to the event loop between batches, so the prune itself can
 * NEVER wedge the loop — the fix must not carry the disease it cures. `nowIso` is
 * injectable for deterministic VM seeding.
 *
 * HONESTY LINE (arch F3): this bounds DB growth, backup size, and any
 * transitions-reading surface. It does NOT move `/api/ps` latency (that is W1's
 * sessions index + N+1 collapse). Kept separate so the ship-gate credits the
 * right fix.
 *
 * ── REBASE-RECONCILE (this module is greenfield-authored on worktree 384e60f1;
 *    the following land against the merged tip, per PLAN §J/§K, NOT this stale
 *    checkout) ──
 *  • P1 — ONE SHARED TERMINAL PREDICATE. Today `queue-repository.ts` has the
 *    terminal set only as INLINE literals (`state === "done" || state ===
 *    "handed-off"` at :522/:663 here; arch cites :550/:691/:1058 at the merged
 *    tip a6c27e74). At rebase, export a single named `TERMINAL_QUEUE_STATES`
 *    from queue-repository, refactor those inline sites to consume it, and
 *    replace this module's local `DEFAULT_TERMINAL_STATES` with that import — a
 *    pure-naming, byte-identical change swept by FUNCTION not line#. Until then
 *    the local default IS the code's terminal set (`['done','handed-off']`), so
 *    behavior is identical; only the SSOT wiring is deferred.
 *  • P2 — FRONTIER-LIVENESS EXCLUSION. Add one WHERE clause (+ one named test)
 *    excluding any qitem referenced in a NON-terminal workflow instance's
 *    current frontier, regardless of state/age. This is active protection for
 *    packet-addressed parallel frontiers; serial close mechanics remain covered
 *    by the same predicate.
 *  • WIRING — register the retention settings keys in `SETTINGS_VALID_KEYS`
 *    (settings-store) and call `runQueueRetentionSweep` from the daemon's
 *    maintenance scheduler (where the watchdog runner is started, index.ts/
 *    server.ts) at boot + on a daily tick. Both integration points live at the
 *    merged tip; wired there.
 */

/**
 * The queue's terminal state set — P1 LANDED: sourced from the SINGLE shared
 * `TERMINAL_QUEUE_STATES` SSOT exported by queue-repository (the same predicate
 * the queue's own closure guards consume via `isTerminalState`), so a future
 * terminal-state addition can never silently diverge the archiver from the queue
 * (arch D3-REFINEMENT P1; widen-never-sibling). `['done','handed-off']` is the
 * full terminal set — done-only would exempt the highest-volume class (workflow
 * step closures exit `handoff -> state=handed-off`).
 */
export const DEFAULT_TERMINAL_STATES = TERMINAL_QUEUE_STATES;

/** Retention defaults (arch D3). BAKED closed-set knobs — registered as settings
 *  keys at rebase; no free-form config. */
export const RETENTION_DEFAULTS = {
  /** archive terminal transitions whose last transition is older than this */
  transitionsRetentionDays: 30,
  /** delete watchdog_history older than this ... */
  watchdogRetentionDays: 14,
  /** ... EXCEPT always keep this many most-recent rows per job */
  watchdogKeepPerJob: 50,
  /** delete usage_samples telemetry older than this (51-08 A2, PM decision 2) */
  usageSamplesRetentionDays: 14,
  /** slice 22 outcome 9: delete unreferenced stream items older than this ... */
  streamRetentionDays: 30,
  /** ... or beyond this many newest unreferenced items, whichever comes first */
  streamMaxItems: 20_000,
  /** rows/qitems touched per bounded batch (the anti-wedge bound) */
  batchSize: 500,
  /** safety cap on batches per table per sweep (defense-in-depth vs a runaway loop) */
  maxBatchesPerTable: 10_000,
  /** delete events of the prunable types (below) older than this many days; 0 keeps them (pruning is opt-in) */
  eventsRetentionDays: 0,
  /** primary-key rows (seq) one events statement may cover: the per-statement work bound */
  eventsWindow: 1_000,
  /** pause between two events windows, after the event-loop yield */
  eventsPauseMs: 5,
  /** remove the content of closed work (done, canceled, denied, handed-off) this many days after it closed; 0 keeps it */
  closedContentDays: 0,
  /** delete closed rows, keeping only their ids, this many days after they closed; 0 keeps them */
  closedMetadataDays: 0,
  /** #4903: remove an exec run's stored events this many days after its outcome; 0 keeps them */
  execRunEventsRetentionDays: 30,
  /** remove a completed send-log message's text this many days after it was sent, keeping who, to whom, when and the outcome;
   *  0 keeps the text */
  sendLogTextDays: 90,
} as const;

/**
 * The event types the events pass may delete. An allowlist, never age alone: the events table also holds
 * STATE that readers fold from (node startup and proof, restore outcomes, held, handover, agent activity),
 * and a blind age cut would break restore and startup proof. Every type here is history only: no SQL
 * reader filters on it, and none is written with a node id, so the "last N for this node" readers never
 * see them. The legacy view type is listed so rows written before it became transient age out too.
 */
export const PRUNABLE_EVENT_TYPES = [
  "view.changed",
  "snapshot.created",
  "watchdog.evaluation_fired",
  "queue.created",
  "queue.updated",
  "queue.claimed",
  "queue.unclaimed",
  "queue.handed_off",
  "queue.answer_recorded",
  "queue.answer_conversation_stopped",
  // #3728: refusals and unknown remote outcomes, kept as long as the other high-volume history.
  "queue.create_refused",
  "queue.create_remote_unknown",
  "transport.send_refused",
  // One delivery-evidence record per send, and one prompt observation per prompt hook; kept only as long as the other
  // high-volume event types.
  "transport.delivery_evidence",
  "transport.prompt_observation",
] as const;

export interface RetentionOptions {
  eventBus?: import("./event-bus.js").EventBus;
  /** injected clock (ISO-8601); deterministic for VM seeding */
  nowIso: string;
  terminalStates?: readonly string[];
  transitionsRetentionDays?: number;
  watchdogRetentionDays?: number;
  watchdogKeepPerJob?: number;
  usageSamplesRetentionDays?: number;
  streamRetentionDays?: number;
  streamMaxItems?: number;
  batchSize?: number;
  maxBatchesPerTable?: number;
  eventsRetentionDays?: number;
  execRunEventsRetentionDays?: number;
  eventsWindow?: number;
  eventsPauseMs?: number;
  closedContentDays?: number;
  closedMetadataDays?: number;
  sendLogTextDays?: number;
  /** where closed-work erasure appends the ids and actions it erases (retention.erasure_ledger); unset keeps none */
  erasureLedgerPath?: string;
  /** the events pass's yield between windows; injectable so a test can count it */
  eventsYield?: () => Promise<void>;
  /** called once per events statement with its seq bounds (lo, hi]; for tests and measurement */
  onEventsWindow?: (window: { lo: number; hi: number; deleted: number }) => void;
  /** the transitions archive's per-step time target (ARCHIVE_STEP_TARGET_MS); injectable so a test can force small steps */
  archiveStepTargetMs?: number;
}

/** A transitions archive step that runs longer than this halves the next one's window of queue rows (down to one
 *  row); a quicker one doubles it back toward batchSize, as the execution view's cooperative reader sizes its windows.
 *  A step also stops after the qitem it is moving when this time has passed, and the walk resumes after that row, so a
 *  doubled window can't run several times over it. A fixed 500-qitem batch held the loop 0.2-0.7 s per batch on a
 *  long history, and several times that under a CPU quota, so a request waited behind a whole batch. */
const ARCHIVE_STEP_TARGET_MS = 16;

/** The earliest time a JavaScript Date can hold; `toISOString()` throws below it. */
const EARLIEST_DATE_MS = -8_640_000_000_000_000;

/** ISO cutoff = now minus `days`. Pure; derived from the injected `nowIso` so
 *  the same seed always yields the same boundary (no ambient Date). */
function cutoffIso(nowIso: string, days: number): string {
  const now = new Date(nowIso);
  if (Number.isNaN(now.getTime())) {
    throw new Error(`queue-retention: invalid nowIso ${JSON.stringify(nowIso)}`);
  }
  // #5282: a window reaching past the earliest date JavaScript has stops there, so nothing is old enough. Every cutoff is
  // compared as text, and that date's leading "-" sorts below any stored timestamp.
  return new Date(Math.max(EARLIEST_DATE_MS, now.getTime() - days * 24 * 60 * 60 * 1000)).toISOString();
}

/** The events cutoff in SQLite's own text format (`YYYY-MM-DD HH:MM:SS`, what `datetime('now')` writes into
 *  events.created_at). Comparing that column to an ISO `…T…Z` string would be wrong for up to a day, because
 *  ' ' sorts before 'T'. */
export function eventsCutoffSql(nowIso: string, days: number): string {
  return cutoffIso(nowIso, days).slice(0, 19).replace("T", " ");
}

/** Cooperative yield between bounded batches so a large prune cannot starve the
 *  event loop (better-sqlite3 is synchronous — each batch runs to completion,
 *  the yield is what keeps the loop responsive across batches). */
function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export interface ArchiveBatchResult {
  /** distinct terminal qitems whose transitions were archived this batch */
  archivedQitems: number;
  /** transition rows moved this batch */
  archivedRows: number;
  /** Set when the window's deadline passed with eligible qitems still unmoved: the queue row the step stopped after,
   *  where the walk resumes. */
  stoppedAfterRowid?: number;
}

/**
 * ONE bounded batch: move (archive-then-delete, single txn per qitem) the
 * transitions of up to `batchSize` TERMINAL qitems whose LAST transition is
 * older than the cutoff. Returns the counts so the orchestrator can loop until
 * a batch is empty. Non-terminal qitems are never selected (active-frontier
 * invariant, structural). With `window`, only queue rows whose rowid is in (afterRowid, throughRowid] are considered,
 * in rowid order: the sweep's step, which walks the table once instead of rescanning the rows it already archived.
 * With the window's `deadline` (a `performance.now()` time), the step stops after the qitem whose move ends past it.
 */
export function archiveAgedTerminalTransitions(
  db: Database.Database,
  opts: RetentionOptions,
  window?: { afterRowid: number; throughRowid: number; deadline?: number },
): ArchiveBatchResult {
  const terminalStates = opts.terminalStates ?? DEFAULT_TERMINAL_STATES;
  const batchSize = opts.batchSize ?? RETENTION_DEFAULTS.batchSize;
  const cutoff = cutoffIso(
    opts.nowIso,
    opts.transitionsRetentionDays ?? RETENTION_DEFAULTS.transitionsRetentionDays,
  );

  // Eligible = terminal qitems whose newest transition predates the cutoff.
  // Driven off queue_items (terminal filter) with a correlated MAX(ts) that
  // rides idx_queue_transitions_qitem (qitem_id, ts). LIMIT bounds the batch.
  //
  // P2 (arch, frontier-liveness exclusion): the AND NOT EXISTS below NEVER
  // archives a terminal qitem still referenced by a LIVE (active/waiting)
  // workflow instance's current frontier. It MIRRORS the queue-CLOSE-path
  // sibling `createWorkflowFrontierPredicate` (workflow-frontier-guard.ts,
  // WF3 FR-6) — same invariant (`status IN ('active','waiting')` +
  // `current_frontier_json LIKE '%"<qitemId>"%'`), enforced here at the
  // ARCHIVAL-SELECTION seam instead of the close seam (orch ruling: keep this
  // maintenance module standalone/DB-scoped rather than threading the injected
  // predicate). It now protects packet-addressed parallel frontiers as well as
  // the legacy serial case. `workflow_instances` is a core
  // migrated table (always present when the tick runs post-migration).
  // Only live frontiers with a double quote take part: one without can't match `%"<qitemId>"%`, so the result is the
  // same, and an empty frontier (`[]`) no longer costs a comparison per candidate row. On a 209-instance history whose
  // live frontiers were all empty, that comparison was nearly all of this SELECT's time.
  // Membership uses rowid: a TEXT PRIMARY KEY can be NULL.
  const placeholders = terminalStates.map(() => "?").join(", ");
  const eligible = db
    .prepare(
      `SELECT q.rowid AS queueRowid, q.qitem_id AS qitemId
         FROM queue_items q
        WHERE ${window ? "q.rowid > ? AND q.rowid <= ? AND " : ""}q.state IN (${placeholders})
          AND (
            SELECT MAX(t.ts) FROM queue_transitions t WHERE t.qitem_id = q.qitem_id
          ) < ?
          AND NOT EXISTS (
            SELECT 1 FROM workflow_instances wi
             WHERE wi.rowid IN (
                     SELECT rowid FROM workflow_instances
                      WHERE status IN ('active','waiting') AND instr(current_frontier_json, '"') > 0)
               AND wi.current_frontier_json LIKE '%"' || q.qitem_id || '"%'
          )
        ${window ? "ORDER BY q.rowid " : ""}LIMIT ?`,
    )
    .all(...(window ? [window.afterRowid, window.throughRowid] : []), ...terminalStates, cutoff, batchSize) as Array<{ queueRowid: number; qitemId: string }>;

  if (eligible.length === 0) {
    return { archivedQitems: 0, archivedRows: 0 };
  }

  const activeColumns = new Set(
    (db.prepare("PRAGMA table_info(queue_transitions)").all() as Array<{ name: string }>).map((row) => row.name),
  );
  const archiveColumns = new Set(
    (db.prepare("PRAGMA table_info(queue_transitions_archive)").all() as Array<{ name: string }>).map((row) => row.name),
  );
  if (activeColumns.has("identity_provenance") && !archiveColumns.has("identity_provenance")) {
    throw new Error("queue-retention: archive lacks identity_provenance; apply migrations before archiving");
  }
  if (activeColumns.has("writer_runtime") && !archiveColumns.has("writer_runtime")) {
    throw new Error("queue-retention: archive lacks writer_runtime; apply migrations before archiving");
  }
  const identityColumn = activeColumns.has("identity_provenance") ? ", identity_provenance" : "";
  const writerRuntimeColumn = activeColumns.has("writer_runtime") ? ", writer_runtime" : "";
  const carriesOwnerNotification = ["owner_notification_kind", "owner_notification_level"]
    .every((column) => activeColumns.has(column) && archiveColumns.has(column));
  // A row's principal moves with it (migration 140 gave both tables the column).
  const carriesPrincipal = activeColumns.has("identity_principal") && archiveColumns.has("identity_principal");
  const ownerInsert = (carriesOwnerNotification ? ", owner_notification_kind, owner_notification_level" : "") + (carriesPrincipal ? ", identity_principal" : "");
  const ownerSelect = ownerInsert;
  const selectRows = db.prepare(
    `INSERT INTO queue_transitions_archive (
       transition_id, qitem_id, ts, state, transition_note,
       actor_session, closure_reason, closure_target${identityColumn}${writerRuntimeColumn}${ownerInsert}, archived_at
     )
     SELECT transition_id, qitem_id, ts, state, transition_note,
            actor_session, closure_reason, closure_target${identityColumn}${writerRuntimeColumn}${ownerSelect}, ?
       FROM queue_transitions
      WHERE qitem_id = ?`,
  );
  const deleteRows = db.prepare(`DELETE FROM queue_transitions WHERE qitem_id = ?`);

  // One transaction PER qitem: the move for a given qitem is all-or-nothing, and
  // a batch that fails partway leaves already-moved qitems durably archived.
  const moveOne = db.transaction((qitemId: string): number => {
    const inserted = selectRows.run(opts.nowIso, qitemId).changes;
    deleteRows.run(qitemId);
    return inserted;
  });

  let archivedQitems = 0;
  let archivedRows = 0;
  for (const { queueRowid, qitemId } of eligible) {
    archivedRows += moveOne(qitemId);
    archivedQitems++;
    // Each qitem's move stays whole; the rest of the window is rechecked as the next step.
    if (window?.deadline !== undefined && archivedQitems < eligible.length && performance.now() >= window.deadline) {
      return { archivedQitems, archivedRows, stoppedAfterRowid: queueRowid };
    }
  }
  return { archivedQitems, archivedRows };
}

export interface PruneBatchResult {
  /** watchdog_history rows deleted this batch */
  deletedRows: number;
}

/**
 * ONE bounded batch: DELETE up to `batchSize` watchdog_history rows that are
 * older than the cutoff AND outside the most-recent-K per job. The per-job
 * recency rank rides idx_watchdog_history_job_recent (job_id, evaluated_at DESC).
 * Count strictly newer rows so exact-timestamp ties at the keep boundary
 * over-KEEP (never over-delete) — the safe direction.
 */
export function pruneWatchdogHistory(
  db: Database.Database,
  opts: RetentionOptions,
): PruneBatchResult {
  const batchSize = opts.batchSize ?? RETENTION_DEFAULTS.batchSize;
  const keepPerJob = opts.watchdogKeepPerJob ?? RETENTION_DEFAULTS.watchdogKeepPerJob;
  const cutoff = cutoffIso(
    opts.nowIso,
    opts.watchdogRetentionDays ?? RETENTION_DEFAULTS.watchdogRetentionDays,
  );

  const result = db
    .prepare(
      `DELETE FROM watchdog_history
        WHERE history_id IN (
          SELECT wh.history_id
            FROM watchdog_history wh
           WHERE wh.evaluated_at < ?
             AND (
               SELECT COUNT(*) FROM watchdog_history w2
                WHERE w2.job_id = wh.job_id
                  AND w2.evaluated_at > wh.evaluated_at
             ) >= ?
           LIMIT ?
        )`,
    )
    .run(cutoff, keepPerJob, batchSize);

  return { deletedRows: result.changes };
}

/**
 * 51-08 A2 — ONE bounded batch: DELETE up to `batchSize` usage_samples rows
 * whose captured_at predates the retention cutoff (PM-ruled default 14d,
 * tunable). usage_samples is TELEMETRY under the watchdog_history contract —
 * plain delete, no audit archive. A seat idle past the window loses its rows;
 * the query surfaces render honest-unknown, never a preserved stale value.
 * `<` semantics: an exact-cutoff row survives (over-keep, the safe direction).
 */
export function pruneUsageSamples(
  db: Database.Database,
  opts: RetentionOptions,
): PruneBatchResult {
  const batchSize = opts.batchSize ?? RETENTION_DEFAULTS.batchSize;
  const cutoff = cutoffIso(
    opts.nowIso,
    opts.usageSamplesRetentionDays ?? RETENTION_DEFAULTS.usageSamplesRetentionDays,
  );
  const result = db
    .prepare(
      `DELETE FROM usage_samples
        WHERE id IN (
          SELECT id FROM usage_samples WHERE captured_at < ? LIMIT ?
        )`,
    )
    .run(cutoff, batchSize);
  return { deletedRows: result.changes };
}

/** A one-time archive window when this retention first arrives: no text is removed until this many days after the migration
 *  that added it was applied, whatever the setting, so the agents of an upgraded install can save what they want first. A
 *  new install starts the same way. The date is stored, so a restart doesn't move it. */
export const SEND_LOG_FIRST_ARCHIVE_DAYS = 14;
const SEND_LOG_MIGRATION = "239_outbox_text_scrubbed.sql";

/** A held message's retry that the guard refused before writing anything goes back on hold (QueueRepository's held-retry
 *  pass: retainUnwritten after a guard_target_changed or held_retry_not_admitted result with no write), so its text is
 *  still owed: the same test that pass applies to the stored result. */
function heldRetryReturnsToHold(receipt: Record<string, unknown>): boolean {
  const result = receipt.result as { sent?: unknown; inputPhase?: unknown; reason?: unknown } | undefined;
  if (!result || typeof result !== "object") return false;
  return (result.reason === "guard_target_changed" || result.reason === HELD_RETRY_NOT_ADMITTED) && result.sent !== true
    && (result.sent === false || result.inputPhase === "not_reached") && result.inputPhase !== "attempted" && result.inputPhase !== "written";
}

/** Where the send-log walk stopped: the last row it read, in (ts_dispatched, rowid) order. */
export interface SendLogCursor { ts: string; rowid: number }

/** Completed send-log rows whose text is still there: byte-identical to idx_outbox_entries_text_kept's WHERE (migration
 *  239), so the walk reads through that partial index (a test pins both). */
export const SEND_LOG_TEXT_KEPT_ROWS = "text_scrubbed_at IS NULL AND delivery_state IN ('delivered', 'failed', 'indeterminate')";
const SEND_LOG_TEXT_KEPT_INDEX = "idx_outbox_entries_text_kept";
/** One step of the walk reads the next rows after the cursor and before the cutoff, oldest first, in two seeks on the
 *  partial index, each bounded by its own LIMIT: `same`, the rest of the cursor's own timestamp (ts_dispatched = and rowid >,
 *  the index's implicit last column), then `later`, the timestamps after it. So a step visits at most about two windows of
 *  index entries, however many rows the runner keeps before the cursor or how many share one timestamp. Left to choose,
 *  SQLite may plan through the delivery-state index and sort, so INDEXED BY holds both on the partial index. */
const sendLogWalkSql = (from: string, guard: boolean, part: "same" | "later") => `
  SELECT rowid AS rid, outbox_id, body, audit_pointer, ts_dispatched, ${guard ? "guard_delivery" : "NULL AS guard_delivery"}
    FROM ${from}
   WHERE ${SEND_LOG_TEXT_KEPT_ROWS}
     AND ${part === "same" ? "ts_dispatched = @fromTs AND rowid > @fromRowid" : "ts_dispatched > @fromTs"} AND ts_dispatched < @cutoff
   ORDER BY ts_dispatched, rowid LIMIT @window`;
export const SEND_LOG_WALK_SQL = {
  same: sendLogWalkSql(`outbox_entries INDEXED BY ${SEND_LOG_TEXT_KEPT_INDEX}`, true, "same"),
  later: sendLogWalkSql(`outbox_entries INDEXED BY ${SEND_LOG_TEXT_KEPT_INDEX}`, true, "later"),
};

/** The send-log walk's kept place (migration 239's send_log_retention_marks), as the events pass keeps its resume point:
 *  null when there's no table (an older database) or no place kept. */
function sendLogMarks(db: Database.Database): { resume: SendLogCursor | null; save(at: SendLogCursor | null, nowIso: string): void } | null {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'send_log_retention_marks'").get() === undefined) return null;
  const row = db.prepare("SELECT resume_ts AS ts, resume_rowid AS rowid FROM send_log_retention_marks WHERE id = 1").get() as
    { ts: string | null; rowid: number | null } | undefined;
  const save = db.prepare(`INSERT INTO send_log_retention_marks (id, resume_ts, resume_rowid, updated_at) VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET resume_ts = excluded.resume_ts, resume_rowid = excluded.resume_rowid, updated_at = excluded.updated_at`);
  return {
    resume: row?.ts != null && row.rowid != null ? { ts: row.ts, rowid: row.rowid } : null,
    save: (at, nowIso) => { save.run(at?.ts ?? null, at?.rowid ?? null, nowIso); },
  };
}

/** When text removal may first run (ISO): SEND_LOG_FIRST_ARCHIVE_DAYS after migration 239 was applied; null when unrecorded. */
export function sendLogTextRemovalStartsAt(db: Database.Database): string | null {
  try {
    const row = db.prepare("SELECT applied_at FROM schema_migrations WHERE name = ?").get(SEND_LOG_MIGRATION) as { applied_at: string } | undefined;
    if (!row) return null;
    const applied = parseSqliteUtcMs(row.applied_at);
    return Number.isNaN(applied) ? null : new Date(applied + SEND_LOG_FIRST_ARCHIVE_DAYS * 86_400_000).toISOString();
  } catch {
    return null;
  }
}

/**
 * ONE bounded step of the send log's text retention (`retention.send_log_text_days`, default 90): a completed message
 * sent more than that many days ago keeps its sender, recipient, times, tags, delivery outcome and receipt, and loses its
 * text (`body` becomes empty and `text_scrubbed_at` says when). Completed means delivered, failed or indeterminate.
 * - Never before SEND_LOG_FIRST_ARCHIVE_DAYS after this retention arrived (`keptUntil` says when), and 0 keeps every text.
 * - Never touched: a held message (retained or retired), one not completed (pending, including records from before OpenRig
 *   tracked an outcome, or sending), a queue notification (a wake intent, or a row whose audit pointer names a queue item:
 *   those follow task retention) and a native-route request, whose text also lives in its receipt.
 * - A checked send's receipt keeps its input's digest before the text goes, so an identical retry under its delivery ID
 *   still matches (and changed text still conflicts).
 * - Bounded reads: it returns at most `batchSize` completed rows after `after`, in (ts_dispatched, rowid) order, from two
 *   bounded seeks (SEND_LOG_WALK_SQL), scrubs the eligible ones among them, and returns where it stopped; the caller yields
 *   and goes on from there, and keeps that place across sweeps (send_log_retention_marks).
 */
export function scrubAgedSendLogText(db: Database.Database, opts: RetentionOptions, after: SendLogCursor | null = null):
  { scrubbedRows: number; scannedRows: number; next: SendLogCursor | null; keptUntil?: string } {
  const none = { scrubbedRows: 0, scannedRows: 0, next: null };
  const days = opts.sendLogTextDays ?? RETENTION_DEFAULTS.sendLogTextDays;
  if (days <= 0) return none;
  const columns = new Set((db.prepare("PRAGMA table_info(outbox_entries)").all() as Array<{ name: string }>).map((r) => r.name));
  if (!columns.has("text_scrubbed_at")) return none;
  const startsAt = sendLogTextRemovalStartsAt(db);
  if (!startsAt || Date.parse(opts.nowIso) < Date.parse(startsAt)) return { ...none, keptUntil: startsAt ?? "unknown" };
  const guard = columns.has("guard_delivery");
  const window = Math.max(1, opts.batchSize ?? RETENTION_DEFAULTS.batchSize);
  const indexed = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(SEND_LOG_TEXT_KEPT_INDEX) !== undefined;
  const from = indexed ? `outbox_entries INDEXED BY ${SEND_LOG_TEXT_KEPT_INDEX}` : "outbox_entries";
  const walkSame = db.prepare(sendLogWalkSql(from, guard, "same"));
  const walkLater = db.prepare(sendLogWalkSql(from, guard, "later"));
  const hasQueue = (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_items'").get()) !== undefined;
  const queueItem = hasQueue ? db.prepare("SELECT 1 FROM queue_items WHERE qitem_id = ?") : null;
  const scrub = db.prepare(`UPDATE outbox_entries SET body = '', text_scrubbed_at = ?${guard ? ", guard_delivery = ?" : ""}
     WHERE outbox_id = ? AND ${SEND_LOG_TEXT_KEPT_ROWS}`);
  type WalkRow = { rid: number; outbox_id: string; body: string; audit_pointer: string | null; ts_dispatched: string; guard_delivery: string | null };
  let scrubbed = 0;
  let rows: WalkRow[] = [];
  db.transaction(() => {
    const params = { cutoff: cutoffIso(opts.nowIso, days), fromTs: after?.ts ?? "", fromRowid: after?.rowid ?? 0 };
    // A kept place at or past the cutoff (a longer setting chosen since) has nothing eligible after it: the walk ends there,
    // so neither seek reads rows that every term then rejects.
    if (after && after.ts >= params.cutoff) return;
    rows = after ? walkSame.all({ ...params, window }) as WalkRow[] : [];
    if (rows.length < window) rows.push(...walkLater.all({ ...params, window: window - rows.length }) as WalkRow[]);
    for (const row of rows) {
      if (row.outbox_id.startsWith("wake-intent-")) continue;
      // A model-divergence alert's delivery is re-sent from its stored text after a restart (startup.ts sendToSession).
      if (row.outbox_id.startsWith(MODEL_DIVERGENCE_DELIVERY_PREFIX)) continue;
      if (row.audit_pointer && queueItem?.get(row.audit_pointer)) continue;
      let receipt: Record<string, unknown> | null = null;
      if (row.guard_delivery) {
        try { receipt = JSON.parse(row.guard_delivery) as Record<string, unknown>; } catch { continue; }
        if (receipt.runner || receipt.nativeRequestId || receipt.inputRoute === "native") continue;
        if (heldRetryReturnsToHold(receipt)) continue;
        if (receipt.expectedIdentity && typeof receipt.inputDigest !== "string") {
          receipt = { ...receipt, inputDigest: createHash("sha256").update(row.body).digest("hex") };
        }
      }
      scrubbed += (guard
        ? scrub.run(opts.nowIso, receipt ? JSON.stringify(receipt) : row.guard_delivery, row.outbox_id)
        : scrub.run(opts.nowIso, row.outbox_id)).changes;
    }
  })();
  const last = rows.at(-1);
  return { scrubbedRows: scrubbed, scannedRows: rows.length, next: last && rows.length === window ? { ts: last.ts_dispatched, rowid: last.rid } : null };
}

/**
 * Slice 22 outcome 9 — ONE bounded batch of stream retention: delete up to `batchSize` stream items that nothing
 * references (no classification, duplicate link, classification attempt, disposition or reader action names them) and that are
 * older than the window or beyond the newest `streamMaxItems` unreferenced items. Referenced items are kept at any
 * age, so custody and outcome links survive. The newest pruned position is recorded in `stream_retention_marks`,
 * where a reader whose cursor is behind it is told about the gap. Items at or below the pre-upgrade floor
 * (`stream_retention_floor`, migration 131) are never pruned and don't count toward the cap: history that existed
 * before retention arrived is kept. Skips when the stream tables aren't present.
 */
export function pruneStreamItems(
  db: Database.Database,
  opts: RetentionOptions,
): PruneBatchResult {
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name));
  if (!tables.has("stream_items") || !tables.has("stream_retention_marks")) return { deletedRows: 0 };
  const columns = (table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => r.name));
  // One uncorrelated list of referenced ids, built once per statement (NULLs excluded so NOT IN can't turn NULL).
  const lists: string[] = [];
  if (tables.has("project_classifications")) {
    lists.push("SELECT stream_item_id FROM project_classifications WHERE stream_item_id IS NOT NULL");
    if (columns("project_classifications").has("duplicate_of_stream_item_id")) {
      lists.push("SELECT duplicate_of_stream_item_id FROM project_classifications WHERE duplicate_of_stream_item_id IS NOT NULL");
    }
  }
  if (tables.has("classification_attempts")) lists.push("SELECT stream_item_id FROM classification_attempts WHERE stream_item_id IS NOT NULL");
  if (tables.has("stream_dispositions")) lists.push("SELECT stream_item_id FROM stream_dispositions WHERE stream_item_id IS NOT NULL");
  if (tables.has("stream_reader_actions")) {
    lists.push("SELECT stream_item_id FROM stream_reader_actions WHERE stream_item_id IS NOT NULL");
    // A duplicate action names the item it repeats; keep that item too, for corrected (historical) actions as well.
    lists.push("SELECT duplicate_of FROM stream_reader_actions WHERE duplicate_of IS NOT NULL");
  }
  const refs = (alias: string): string => lists.length ? `${alias}.stream_item_id NOT IN (${lists.join(" UNION ")})` : "1";
  const floor = tables.has("stream_retention_floor")
    ? db.prepare("SELECT floor_ts AS ts, floor_key AS key FROM stream_retention_floor WHERE id = 1").get() as { ts: string; key: string } | undefined
    : undefined;
  const above = (alias: string) => floor ? ` AND (${alias}.ts_emitted, ${alias}.stream_sort_key) > (?, ?)` : "";
  const floorParams = floor ? [floor.ts, floor.key] : [];
  const batchSize = opts.batchSize ?? RETENTION_DEFAULTS.batchSize;
  const maxItems = opts.streamMaxItems ?? RETENTION_DEFAULTS.streamMaxItems;
  const cutoff = cutoffIso(opts.nowIso, opts.streamRetentionDays ?? RETENTION_DEFAULTS.streamRetentionDays);
  // The oldest kept item under the count cap is the maxItems-th newest unreferenced one; anything older goes.
  const doomed = db.prepare(
    `SELECT s.stream_item_id AS id, s.ts_emitted AS ts, s.stream_sort_key AS key FROM stream_items s
      WHERE ${refs("s")}${above("s")}
        AND (s.ts_emitted < ? OR (s.ts_emitted, s.stream_sort_key) < (
          SELECT k.ts_emitted, k.stream_sort_key FROM stream_items k WHERE ${refs("k")}${above("k")}
           ORDER BY k.ts_emitted DESC, k.stream_sort_key DESC LIMIT 1 OFFSET ?))
      ORDER BY s.ts_emitted, s.stream_sort_key LIMIT ?`,
  ).all(...floorParams, cutoff, ...floorParams, Math.max(0, maxItems - 1), batchSize) as Array<{ id: string; ts: string; key: string }>;
  if (doomed.length === 0) return { deletedRows: 0 };
  const last = doomed[doomed.length - 1]!;
  const remove = db.prepare("DELETE FROM stream_items WHERE stream_item_id = ?");
  const prior = db.prepare("SELECT pruned_through_ts AS ts, pruned_through_key AS key FROM stream_retention_marks WHERE id = 1");
  const mark = db.prepare(
    `INSERT INTO stream_retention_marks (id, pruned_through_ts, pruned_through_key, pruned_items, pruned_at) VALUES (1, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET pruned_through_ts = excluded.pruned_through_ts, pruned_through_key = excluded.pruned_through_key,
       pruned_items = pruned_items + excluded.pruned_items, pruned_at = excluded.pruned_at`,
  );
  let deleted = 0;
  db.transaction(() => {
    for (const d of doomed) deleted += remove.run(d.id).changes;
    const p = prior.get() as { ts: string; key: string } | undefined;
    const ahead = !p || p.ts < last.ts || (p.ts === last.ts && p.key < last.key);
    mark.run(ahead ? last.ts : p!.ts, ahead ? last.key : p!.key, deleted, opts.nowIso);
  })();
  return { deletedRows: deleted };
}

export interface EventsPruneResult {
  /** events rows deleted by this pass */
  deletedRows: number;
  /** statements run (one per seq window) */
  batches: number;
  /** the low-water seq persisted after the pass (every row at or below it has been checked), or null when none is stored */
  lowWater: number | null;
}

/** The lowest and highest seq, each read from one end of the primary key (a combined MIN/MAX would scan the log). */
export function eventsSeqBounds(db: Database.Database): { lo: number; hi: number } | null {
  const lo = db.prepare("SELECT seq FROM events ORDER BY seq ASC LIMIT 1").get() as { seq: number } | undefined;
  const hi = db.prepare("SELECT seq FROM events ORDER BY seq DESC LIMIT 1").get() as { seq: number } | undefined;
  return lo && hi ? { lo: lo.seq, hi: hi.seq } : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The events pass, opt-in: with `eventsRetentionDays` > 0 (0, the default, keeps every event), delete the
 * PRUNABLE_EVENT_TYPES rows older than that many days, one bounded seq
 * window per statement. Each statement reads at most `eventsWindow` primary-key rows, whether or not it finds
 * anything to delete, so a range of state rows that are kept forever never makes one statement long. Between
 * windows it yields to the event loop and pauses briefly. Every row's age is checked on its own: created_at is not
 * assumed to rise with seq, so a row dated in the future (or one written after the clock stepped back) never hides
 * older rows from the pass.
 *
 * The window cursor starts at a low-water mark (events_retention_marks, migration 153): every seq at or below it
 * has been checked. The mark never passes a prunable row that was kept for being too new, so such a row is checked
 * again and goes once it ages; in practice the mark sits where the retained history begins. A sweep that hits its
 * batch cap stores where it stopped (resume_seq), and the next sweep continues from there instead of from the mark,
 * so a kept row (one dated in the future, say) never holds the pass to the first maxBatchesPerTable windows above
 * it; once a pass reaches the newest row the resume point is cleared, and the next pass starts again at the mark.
 * The mark records the allowlist it was made with; a different allowlist starts again from the oldest row. The newest row is never deleted, so the log's highest seq never moves backwards. No
 * checkpoint is forced: SQLite's automatic checkpoint runs as usual. The file does not shrink: freed pages are
 * reused; giving them back to the disk is an offline VACUUM with the daemon stopped.
 */
export async function pruneEvents(db: Database.Database, opts: RetentionOptions): Promise<EventsPruneResult> {
  const days = opts.eventsRetentionDays ?? RETENTION_DEFAULTS.eventsRetentionDays;
  // Opt-in: 0 (the default) keeps every event and leaves the mark alone.
  if (!(days > 0)) return { deletedRows: 0, batches: 0, lowWater: null };
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('events', 'events_retention_marks')").all() as Array<{ name: string }>).map((r) => r.name));
  if (!tables.has("events")) return { deletedRows: 0, batches: 0, lowWater: null };
  const persistMark = tables.has("events_retention_marks");
  const window = opts.eventsWindow ?? RETENTION_DEFAULTS.eventsWindow;
  const pauseMs = opts.eventsPauseMs ?? RETENTION_DEFAULTS.eventsPauseMs;
  const maxBatches = opts.maxBatchesPerTable ?? RETENTION_DEFAULTS.maxBatchesPerTable;
  const pause = opts.eventsYield ?? (async () => {
    await yieldToLoop();
    if (pauseMs > 0) await sleep(pauseMs);
  });
  const typesKey = PRUNABLE_EVENT_TYPES.join(",");
  const mark = persistMark
    ? db.prepare("SELECT low_water_seq AS seq, resume_seq AS resume, prunable_types AS types FROM events_retention_marks WHERE id = 1").get() as { seq: number; resume: number | null; types: string } | undefined
    : undefined;
  const validMark = mark && mark.types === typesKey ? mark.seq : null;
  const bounds = eventsSeqBounds(db);
  if (!bounds) return { deletedRows: 0, batches: 0, lowWater: validMark };

  const cutoffSql = eventsCutoffSql(opts.nowIso, days);
  // Up to the row before the newest: the newest stays, whatever its age.
  const last = bounds.hi - 1;
  // The previous sweep hit its batch cap above a kept row: continue where it stopped, keeping the mark below that row.
  const resume = validMark !== null && mark!.resume !== null && mark!.resume > validMark && mark!.resume < last ? mark!.resume : null;
  let lo = Math.max(resume ?? validMark ?? 0, bounds.lo - 1);
  const placeholders = PRUNABLE_EVENT_TYPES.map(() => "?").join(", ");
  const deleteWindow = db.prepare(
    `DELETE FROM events
      WHERE seq IN (
        SELECT seq FROM events
         WHERE seq > ? AND seq <= ?
           AND type IN (${placeholders})
           AND created_at < ?
      )`,
  );
  // After the delete, a prunable row left in the window was kept for being too new: the mark stops below it.
  const keptYoung = db.prepare(`SELECT MIN(seq) AS seq FROM events WHERE seq > ? AND seq <= ? AND type IN (${placeholders})`);
  const saveMark = persistMark
    ? db.prepare(
      `INSERT INTO events_retention_marks (id, low_water_seq, resume_seq, prunable_types, updated_at) VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET low_water_seq = excluded.low_water_seq, resume_seq = excluded.resume_seq,
         prunable_types = excluded.prunable_types, updated_at = excluded.updated_at`,
    )
    : null;

  let deletedRows = 0;
  let batches = 0;
  let cap: number | null = resume !== null ? validMark : null;
  let lowWater = validMark;
  while (lo < last && batches < maxBatches) {
    const hi = Math.min(lo + window, last);
    const deleted = deleteWindow.run(lo, hi, ...PRUNABLE_EVENT_TYPES, cutoffSql).changes;
    if (cap === null) {
      const young = (keptYoung.get(lo, hi, ...PRUNABLE_EVENT_TYPES) as { seq: number | null }).seq;
      if (young !== null) cap = young - 1;
    }
    lowWater = cap ?? hi;
    // The resume point is cleared once the pass reaches the newest row: the next pass starts again at the mark.
    saveMark?.run(lowWater, hi >= last ? null : hi, typesKey, opts.nowIso);
    opts.onEventsWindow?.({ lo, hi, deleted });
    deletedRows += deleted;
    batches++;
    lo = hi;
    await pause();
  }
  return { deletedRows, batches, lowWater: persistMark ? lowWater : null };
}

export interface RetentionSweepSummary {
  archivedQitems: number;
  archivedRows: number;
  watchdogDeleted: number;
  /** Wake attempts and cleared provider holds, past the watchdog's retention (wake-records.ts). */
  wakeRecordsDeleted: number;
  usageSamplesDeleted: number;
  streamDeleted: number;
  /** #4903: exec runs whose stored events were removed by age */
  execRunsDeleted: number;
  transitionBatches: number;
  watchdogBatches: number;
  usageSamplesBatches: number;
  streamBatches: number;
  /** events rows deleted (PRUNABLE_EVENT_TYPES older than eventsRetentionDays) */
  eventsDeleted: number;
  /** events statements run, one per seq window */
  eventsBatches: number;
  /** the events low-water seq persisted after the pass (null when none is stored) */
  eventsLowWater: number | null;
  /** closed rows whose content was removed, rows deleted, and rows kept (queue-erasure, routine): a workflow still references
   *  them, a handoff chain's work is still open, or they changed during the run */
  closedScrubbed: number;
  closedDeleted: number;
  closedKept: number;
  /** why closed-work erasure stopped, when it did; the other passes still ran */
  closedError: string | null;
  /** completed send-log messages whose text was removed, the bounded steps that read rows, and the rows they read */
  sendLogScrubbed: number;
  sendLogBatches: number;
  sendLogScanned: number;
  /** while the first archive window is open, when text removal may start (ISO); null otherwise */
  sendLogKeptUntil: string | null;
}

/**
 * The boot-sweep / daily-tick entry point: drain both retention passes in
 * bounded batches, yielding to the event loop between batches so a large
 * backlog can never wedge the daemon. Idempotent and safe to run on every boot.
 * Each pass stops when a batch is empty or the safety batch-cap is hit.
 */
export async function runQueueRetentionSweep(
  db: Database.Database,
  opts: RetentionOptions,
): Promise<RetentionSweepSummary> {
  const maxBatches = opts.maxBatchesPerTable ?? RETENTION_DEFAULTS.maxBatchesPerTable;
  const summary: RetentionSweepSummary = {
    archivedQitems: 0,
    archivedRows: 0,
    watchdogDeleted: 0,
    wakeRecordsDeleted: 0,
    usageSamplesDeleted: 0,
    streamDeleted: 0,
    execRunsDeleted: 0,
    transitionBatches: 0,
    watchdogBatches: 0,
    usageSamplesBatches: 0,
    streamBatches: 0,
    eventsDeleted: 0,
    eventsBatches: 0,
    eventsLowWater: null,
    closedScrubbed: 0,
    closedDeleted: 0,
    closedKept: 0,
    closedError: null,
    sendLogScrubbed: 0,
    sendLogBatches: 0,
    sendLogScanned: 0,
    sendLogKeptUntil: null,
  };

  // Closed-work retention, opt-in: content first, then the row itself, each from when the row closed.
  const closedContentDays = opts.closedContentDays ?? RETENTION_DEFAULTS.closedContentDays;
  const closedMetadataDays = opts.closedMetadataDays ?? RETENTION_DEFAULTS.closedMetadataDays;
  if (closedContentDays > 0 || closedMetadataDays > 0) {
    // Reported, never fatal: an erasure that stops leaves the other passes to run (it returns what it committed).
    try {
      const closed = await eraseQueue(db, {
        scope: { kind: "routine", contentDays: closedContentDays, metadataDays: closedMetadataDays },
        apply: true, nowIso: opts.nowIso, batchSize: opts.batchSize ?? RETENTION_DEFAULTS.batchSize, maxBatches, eventBus: opts.eventBus,
        ...(opts.erasureLedgerPath ? { ledgerPath: opts.erasureLedgerPath } : {}),
      });
      summary.closedScrubbed = closed.qitems.filter((row) => row.action === "scrub").length;
      summary.closedDeleted = closed.qitems.filter((row) => row.action === "delete").length;
      summary.closedKept = closed.gaps.length;
      summary.closedError = closed.error ? `${closed.error.stage}: ${closed.error.message}` : null;
    } catch (err) {
      summary.closedError = err instanceof Error ? err.message : String(err);
    }
    if (summary.closedError) console.error(`[queue-retention] closed-work erasure stopped: ${summary.closedError}`);
  }

  // The archive walks queue_items once, oldest rows first, in rowid windows sized to ARCHIVE_STEP_TARGET_MS, and yields
  // and rests after every window, so a request rarely waits behind a step. A step that reaches its time with eligible qitems
  // left stops after the one it moved, and the next window starts there. Seek existing rows so erased rowid gaps cost no
  // extra windows. A window is at most batchSize rows (the setting's
  // bound per step), and only steps that archive count toward the batch cap. A row is archived exactly when the
  // unwindowed batch would have archived it; a row that only became eligible behind the walk waits for the next sweep.
  const { lo, hi } = db.prepare("SELECT (SELECT MIN(rowid) FROM queue_items) AS lo, (SELECT MAX(rowid) FROM queue_items) AS hi")
    .get() as { lo: number | null; hi: number | null };
  const maxWindow = Math.max(1, opts.batchSize ?? RETENTION_DEFAULTS.batchSize);
  const targetMs = opts.archiveStepTargetMs ?? ARCHIVE_STEP_TARGET_MS;
  if (lo !== null && hi !== null) {
    const nextWindow = db.prepare(`
      SELECT MAX(queueRowid) AS through FROM (
        SELECT rowid AS queueRowid FROM queue_items
        WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?
      )
    `);
    for (let after = lo - 1, size = 1; after < hi && summary.transitionBatches < maxBatches;) {
      const started = performance.now();
      const { through } = nextWindow.get(after, hi, size) as { through: number | null };
      if (through === null) break;
      const batch = archiveAgedTerminalTransitions(db, opts, { afterRowid: after, throughRowid: through, deadline: started + targetMs });
      const elapsed = performance.now() - started;
      size = elapsed > targetMs ? Math.max(1, Math.floor(size / 2)) : Math.min(maxWindow, size * 2);
      after = batch.stoppedAfterRowid ?? through;
      if (batch.archivedQitems > 0) {
        summary.archivedQitems += batch.archivedQitems;
        summary.archivedRows += batch.archivedRows;
        summary.transitionBatches++;
      }
      // Then rest as long as the step ran (at most the target), as the events pass pauses between its windows: the loop
      // is free about half the time, so most requests are served at once instead of after a step or two, and the drain
      // takes about twice as long. A step that found nothing to move rests only as long as its short read.
      await yieldToLoop();
      const rest = Math.min(elapsed, targetMs);
      if (rest > 0) await sleep(rest);
    }
  }

  for (let i = 0; i < maxBatches; i++) {
    const batch = pruneWatchdogHistory(db, opts);
    if (batch.deletedRows === 0) break;
    summary.watchdogDeleted += batch.deletedRows;
    summary.watchdogBatches++;
    await yieldToLoop();
  }

  // Wake records keep the watchdog's retention. A wake's latest attempt with an uncertain receipt stays past it only until a
  // newer attempt at the same wake was positively taken; that one then ages out like any other. So the records remember a
  // wake only as long as retention keeps them: once both are gone, the wake has no evidence and reads as never attempted.
  const wakeCutoff = cutoffIso(opts.nowIso, opts.watchdogRetentionDays ?? RETENTION_DEFAULTS.watchdogRetentionDays);
  const wakeBatch = opts.batchSize ?? RETENTION_DEFAULTS.batchSize;
  for (const prune of [new WakeAttemptsStore(db), new ProviderHoldsStore(db)]) {
    for (let i = 0; i < maxBatches; i++) {
      const deleted = prune.prune(wakeCutoff, wakeBatch);
      if (deleted === 0) break;
      summary.wakeRecordsDeleted += deleted;
      await yieldToLoop();
    }
  }

  for (let i = 0; i < maxBatches; i++) {
    const batch = pruneUsageSamples(db, opts);
    if (batch.deletedRows === 0) break;
    summary.usageSamplesDeleted += batch.deletedRows;
    summary.usageSamplesBatches++;
    await yieldToLoop();
  }

  for (let i = 0; i < maxBatches; i++) {
    const batch = pruneStreamItems(db, opts);
    if (batch.deletedRows === 0) break;
    summary.streamDeleted += batch.deletedRows;
    summary.streamBatches++;
    await yieldToLoop();
  }

  for (let i = 0; i < maxBatches; i++) {
    const removed = pruneExecRunEvents(db, opts.nowIso, opts.execRunEventsRetentionDays ?? RETENTION_DEFAULTS.execRunEventsRetentionDays,
      opts.batchSize ?? RETENTION_DEFAULTS.batchSize);
    if (removed === 0) break;
    summary.execRunsDeleted += removed;
    await yieldToLoop();
  }

  // The send log's walk: bounded steps in (ts_dispatched, rowid) order, each going on from where the last stopped. Its place
  // is kept after every step (send_log_retention_marks), so a sweep that reaches its batch cap, or a daemon restart, goes on
  // from there instead of rereading the rows the runner always keeps. Once a walk reaches the end, the place is cleared and
  // the next walk starts again from the oldest row, where rows that have become eligible behind it are found.
  const marks = sendLogMarks(db);
  let sendLogFrom: SendLogCursor | null = marks?.resume ?? null;
  for (let i = 0; i < maxBatches; i++) {
    const batch = scrubAgedSendLogText(db, opts, sendLogFrom);
    if (batch.keptUntil) summary.sendLogKeptUntil = batch.keptUntil;
    // Nothing read: the walk is at its end, or text removal is off or not yet open (the place is then left as it was).
    if (batch.scannedRows === 0) {
      if (sendLogFrom && !batch.keptUntil && (opts.sendLogTextDays ?? RETENTION_DEFAULTS.sendLogTextDays) > 0) marks?.save(null, opts.nowIso);
      break;
    }
    summary.sendLogScrubbed += batch.scrubbedRows;
    summary.sendLogScanned += batch.scannedRows;
    summary.sendLogBatches++;
    marks?.save(batch.next, opts.nowIso);
    if (!batch.next) break;
    sendLogFrom = batch.next;
    await yieldToLoop();
  }

  const events = await pruneEvents(db, opts);
  summary.eventsDeleted = events.deletedRows;
  summary.eventsBatches = events.batches;
  summary.eventsLowWater = events.lowWater;

  return summary;
}
