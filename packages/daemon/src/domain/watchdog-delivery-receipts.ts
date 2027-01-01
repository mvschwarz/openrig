import { OutboxHandler, WATCHDOG_OCCURRENCE_PREFIX } from "./outbox-handler.js";
import { QueueWakeRepository } from "./queue-wake-repository.js";
import { resolveWakeRetryCap, resolveWakeRetryIntervalSeconds } from "./queue-wake-ladder.js";
import type Database from "better-sqlite3";
import type { DeliveryFn, DeliveryOutcome, MissedDutyPhase, WatchdogDeliverySource } from "./watchdog-policy-engine.js";
import { isQueueOnlyDeliveryCode, QUEUED_AS_ROW, type QueueOnlyDeliveryCode } from "./watchdog-history-log.js";
import type { WatchdogUsageLimitState } from "./watchdog-usage-limit.js";

const PREFIX = WATCHDOG_OCCURRENCE_PREFIX;

/** The id of the cold row a reminder occurrence becomes at a queue-only seat: a retried occurrence (or digest) finds the
 *  same row. */
export function queueOnlyRowId(occurrenceId: string): string {
  return `qitem-watchdog-${occurrenceId.replace(/[^A-Za-z0-9-]/g, "-")}`;
}
type Receipt = { attempts: number; retryAt?: string; message: string; nextAction?: string; terminalReason?: string; ended?: boolean; error?: string; heldIds?: string[];
  usageLimit?: { identity: string; asOf: string; resetsAt: string; ordinaryRetryAt: string };
  /** A changed account/occupant or positive activity invalidated this old limit for this occurrence. */
  ignoreLimitThrough?: string;
  /** At a queue-only seat (#3076), what the occurrence became; its outbox `delivered` is custody, not typed input. */
  queueOnly?: { code: QueueOnlyDeliveryCode; qitemId?: string };
  /** The attempt was to a queue-only seat: it writes a queue row or note, never terminal input. */
  queueOnlyTarget?: boolean;
  /** A scheduled duty's occurrence: when it was due, its interval, and the end of its service day (the first regular due
   *  time after its first try). Past its regular tries it stays owed until then. */
  dueAt?: string; owedUntil?: string; everySeconds?: number;
  /** A recurring reminder's occurrence window, recorded at its first try for every such reminder, a scheduled duty or not (one
   *  attached to live work has no service day above): when it was due, the regular due time after its first try, and its
   *  interval. A cover recorded for it (recordOccurrenceFulfillment) keeps the schedule counting from this window. */
  schedule?: { dueAt: string; owedUntil: string; everySeconds: number };
  /** It missed its seat (its regular tries were used up, or its day ended), so its person is told. */
  missed?: boolean;
  /** It ended after a try whose input may have reached the seat. */
  unconfirmed?: boolean;
  /** Its latest report for the person, kept until a notice records it (watchdog-missed-duty.ts), and the reports recorded. */
  notice?: MissedDutyPhase; told?: Array<MissedDutyPhase["phase"]>;
  /** An operator recorded that this occurrence's duty was done elsewhere (recordOccurrenceFulfillment): a work fact, never a delivery. */
  fulfilled?: OccurrenceFulfillment };

/** Whether an operator recorded this occurrence's duty as done elsewhere (recordOccurrenceFulfillment). */
export function occurrenceFulfilledElsewhere(db: Database.Database, occurrenceId: string): boolean {
  const row = db.prepare("SELECT json_extract(guard_delivery,'$.watchdog.fulfilled') AS f FROM outbox_entries WHERE outbox_id=?")
    .get(PREFIX + occurrenceId) as { f: string | null } | undefined;
  return !!row?.f;
}

/** That one scheduled occurrence's duty was done elsewhere: who recorded it, the cover's evidence, why, and when the duty was done. */
export type OccurrenceFulfillment = { actor: string; evidence: string; reason: string; completedAt: string; recordedAt: string };
export type OccurrenceFulfillmentResult =
  | { ok: true; recorded: OccurrenceFulfillment; already: boolean; deliveryState: string; destinationSession: string; attempts: number;
    message: string; everySeconds?: number }
  | { ok: false; code: "occurrence_not_found" | "occurrence_not_this_job"; message: string };

/**
 * Record that one occurrence of a watchdog job was fulfilled elsewhere, on its own receipt, so its retries stop and the
 * engine accounts its phase once (reconcile reads it). It changes nothing else: the outbox row keeps its state and its
 * attempts (a refused or uncertain try stays as it was, and a delivery that happened stays delivered), and the job is not
 * touched (a stopped or paused job stays so, and its schedule is the engine's to advance). A repeat returns the first record.
 * A send in flight isn't refused or recalled: the record is kept beside it, and that send's own result (delivered, refused or
 * uncertain) is recorded as it comes; the occurrence isn't tried again or counted twice.
 */
export function recordOccurrenceFulfillment(db: Database.Database, input: { jobId: string; occurrenceId: string;
  fulfillment: Omit<OccurrenceFulfillment, "recordedAt">; now?: () => Date }): OccurrenceFulfillmentResult {
  const id = PREFIX + input.occurrenceId.replace(new RegExp(`^${PREFIX}`), "");
  return db.transaction((): OccurrenceFulfillmentResult => {
    const row = db.prepare("SELECT audit_pointer, delivery_state, destination_session, guard_delivery FROM outbox_entries WHERE outbox_id = ?").get(id) as
      { audit_pointer: string | null; delivery_state: string; destination_session: string; guard_delivery: string | null } | undefined;
    const receipt = row?.guard_delivery ? (JSON.parse(row.guard_delivery) as { watchdog?: Receipt }).watchdog : undefined;
    if (!row || !receipt) return { ok: false, code: "occurrence_not_found", message: `No watchdog occurrence ${id} is recorded.` };
    if (row.audit_pointer !== input.jobId) return { ok: false, code: "occurrence_not_this_job", message: `Occurrence ${id} belongs to another job.` };
    const facts = { deliveryState: row.delivery_state, destinationSession: row.destination_session, attempts: receipt.attempts, message: receipt.message,
      ...(receipt.everySeconds ? { everySeconds: receipt.everySeconds } : {}) };
    if (receipt.fulfilled) return { ok: true, recorded: receipt.fulfilled, already: true, ...facts };
    // A send in flight (`sending`) settles on its own: the record is kept beside it, and that send's result (delivered, refused
    // or uncertain) is recorded as it comes. Nothing claims the send was recalled.
    const recorded: OccurrenceFulfillment = { ...input.fulfillment, recordedAt: (input.now ?? (() => new Date()))().toISOString() };
    // Its retries end with it; whatever its tries showed (refused, uncertain, delivered, held) stays on the receipt and the row.
    // Its report the person wasn't told yet (no one to tell, or a write that failed) is settled with it: told now, it would say
    // OpenRig keeps trying an occurrence that's done. Its tries stay as they were; a newer occurrence's report is its own.
    const next: Receipt = { ...receipt, fulfilled: recorded, notice: undefined,
      ...(["pending", "failed", "indeterminate"].includes(row.delivery_state) ? { ended: true, retryAt: undefined } : {}) };
    db.prepare("UPDATE outbox_entries SET guard_delivery=json_set(COALESCE(guard_delivery,'{}'),'$.watchdog',json(?)) WHERE outbox_id=?")
      .run(JSON.stringify(next), id);
    return { ok: true, recorded, already: false, ...facts };
  })();
}

const receiptOf = (db: Database.Database, occurrenceId: string): Receipt | undefined => {
  const row = db.prepare("SELECT guard_delivery FROM outbox_entries WHERE outbox_id=?").get(PREFIX + occurrenceId) as { guard_delivery: string | null } | undefined;
  return row?.guard_delivery ? JSON.parse(row.guard_delivery).watchdog : undefined;
};
/** Whether a notice has already recorded this report of a duty occurrence. */
export function missedDutyReportTold(db: Database.Database, occurrenceId: string, phase: MissedDutyPhase["phase"]): boolean {
  return receiptOf(db, occurrenceId)?.told?.includes(phase) === true;
}
/** Records that a notice told this report, in the caller's transaction with the notice's own write. A later report of the
 *  same occurrence that is still owed stays owed. */
export function acknowledgeMissedDutyReport(db: Database.Database, occurrenceId: string, phase: MissedDutyPhase["phase"]): void {
  const receipt = receiptOf(db, occurrenceId);
  if (!receipt) return;
  const { notice, ...rest } = receipt;
  db.prepare("UPDATE outbox_entries SET guard_delivery=json_set(guard_delivery,'$.watchdog',json(?)) WHERE outbox_id=?").run(
    JSON.stringify({ ...rest, ...(notice && notice.phase !== phase ? { notice } : {}), told: [...new Set([...(receipt.told ?? []), phase])] }),
    PREFIX + occurrenceId);
}
/** Whether this occurrence is its job's newest: a delivery of an older one doesn't settle what a newer one reported. */
export function isNewestDutyOccurrence(db: Database.Database, jobId: string, occurrenceId: string): boolean {
  const row = db.prepare(`SELECT outbox_id FROM outbox_entries WHERE audit_pointer=? AND outbox_id >= ? AND outbox_id < ?
    ORDER BY rowid DESC LIMIT 1`).get(jobId, PREFIX, PREFIX.slice(0, -1) + ".") as { outbox_id: string } | undefined;
  return !row || row.outbox_id === PREFIX + occurrenceId;
}
/** The newest later occurrence of this job that reached its seat, with its due time and when it was delivered; null when
 *  none did. A report of this occurrence that is told after it isn't the duty's current state. */
export function laterDutyDelivery(db: Database.Database, jobId: string, occurrenceId: string): { occurrenceId: string; dueAt: string | null; at: string | null } | null {
  const row = db.prepare(`SELECT o.outbox_id AS id, json_extract(o.guard_delivery,'$.watchdog.dueAt') AS dueAt, o.delivered_at AS at FROM outbox_entries o
    WHERE o.audit_pointer=? AND o.outbox_id >= ? AND o.outbox_id < ? AND o.delivery_state='delivered'
      AND o.rowid > (SELECT rowid FROM outbox_entries WHERE outbox_id=?) ORDER BY o.rowid DESC LIMIT 1`)
    .get(jobId, PREFIX, PREFIX.slice(0, -1) + ".", PREFIX + occurrenceId) as { id: string; dueAt: string | null; at: string | null } | undefined;
  return row ? { occurrenceId: row.id.slice(PREFIX.length), dueAt: row.dueAt, at: row.at } : null;
}
/** The outbox entries whose receipt still owes a duty report. Migration 245's partial index has this same condition, byte for
 *  byte, which is what lets SQLite use it. A receipt that isn't valid JSON can't say what it owes, so it isn't one of them. */
export const OWED_MISSED_DUTY_ROWS = "json_valid(guard_delivery) AND json_extract(guard_delivery,'$.watchdog.notice') IS NOT NULL";
/** The occurrence receipts with a report still owed, oldest first. Bound to the occurrence receipts' key range. */
export const OWED_MISSED_DUTY_REPORTS_SQL = `SELECT o.audit_pointer AS jobId, o.destination_session AS seat, o.guard_delivery AS gd, j.registered_by_session AS registeredBy
    FROM outbox_entries o LEFT JOIN watchdog_jobs j ON j.job_id = o.audit_pointer
    WHERE o.outbox_id >= ? AND o.outbox_id < ? AND ${OWED_MISSED_DUTY_ROWS} ORDER BY o.rowid`;
/** Duty reports no notice has recorded yet, oldest first: their job, seat, the duty's registrant and its message. */
export function owedMissedDutyReports(db: Database.Database): Array<{ jobId: string; seat: string; registeredBy?: string; message: string; duty: MissedDutyPhase }> {
  const rows = db.prepare(OWED_MISSED_DUTY_REPORTS_SQL)
    .all(PREFIX, PREFIX.slice(0, -1) + ".") as Array<{ jobId: string | null; seat: string; gd: string; registeredBy: string | null }>;
  return rows.flatMap((row) => {
    const receipt = JSON.parse(row.gd).watchdog as Receipt;
    return row.jobId && receipt.notice ? [{ jobId: row.jobId, seat: row.seat, message: receipt.message, duty: receipt.notice,
      ...(row.registeredBy ? { registeredBy: row.registeredBy } : {}) }] : [];
  });
}

/** How many times a scheduled duty's occurrence is tried over the rest of its service day once its regular tries are used
 *  up (every 30 minutes for a daily duty, never faster than the regular retry interval). Each try types nothing unless the
 *  seat can take it; this pace keeps a day of tries inside the job's kept history. */
export const MISSED_DUTY_TRIES_PER_DAY = 48;

/** Occurrence custody uses the existing outbox. The watchdog's own loop is its only retry driver.
 * This is for scheduled periodic reminders, including digests, and for the artifact policies (`artifact-pool-ready`,
 * `edge-artifact-required`); other condition policies keep their existing receipts. */
export function withWatchdogReceipts(send: DeliveryFn, deps: {
  outbox: OutboxHandler; now?: () => Date; retryIntervalSeconds?: number; retryCap?: number;
  isQueueOnlySeat?: (sessionName: string) => boolean;
  readUsageLimitState?: (sessionName: string) => WatchdogUsageLimitState | null;
}): DeliveryFn {
  const { outbox } = deps;
  const wakes = new QueueWakeRepository(outbox.db);
  const now = deps.now ?? (() => new Date());
  const interval = deps.retryIntervalSeconds ?? resolveWakeRetryIntervalSeconds();
  const cap = deps.retryCap ?? resolveWakeRetryCap();
  const readLimit = (session: string) => {
    try { return deps.readUsageLimitState?.(session) ?? null; } catch { return null; }
  };
  const members = (source: WatchdogDeliverySource) => !source.occurrenceId
    || !(source.policy === "periodic-reminder" || source.policy === "artifact-pool-ready" || source.policy === "edge-artifact-required") ? []
    : (source.policy === "periodic-reminder" ? (source.members ?? [{ jobId: source.jobId, occurrenceId: source.occurrenceId }])
      : [{ jobId: source.jobId, occurrenceId: source.occurrenceId }])
      .map(member => ({ ...member, id: PREFIX + member.occurrenceId }));
  const read = (id: string): Receipt | undefined => {
    const row = outbox.db.prepare("SELECT guard_delivery FROM outbox_entries WHERE outbox_id=?").get(id) as { guard_delivery: string | null };
    return row.guard_delivery ? JSON.parse(row.guard_delivery).watchdog : undefined;
  };
  const save = (id: string, receipt: Receipt) => outbox.db.prepare(
    "UPDATE outbox_entries SET guard_delivery=json_set(COALESCE(guard_delivery,'{}'),'$.watchdog',json(?),'$.ids',json(?)) WHERE outbox_id=?",
  ).run(JSON.stringify(receipt), JSON.stringify([id]), id);
  /** A scheduled duty's occurrence: due one interval after the job's last evaluation (which a retried occurrence doesn't
   *  move), and owed until the next regular due time after its first try: one interval later when it's tried on time, and
   *  the next point on its schedule when it's tried late (a daemon that was down), so a late first try isn't born expired.
   *  Null for anything else. */
  const occurrenceWindow = (jobId: string): { dueAt: string; owedUntil: string; everySeconds: number } | null => {
    try {
      const job = outbox.db.prepare("SELECT last_evaluation_at, registered_at, interval_seconds FROM watchdog_jobs WHERE job_id=?")
        .get(jobId) as { last_evaluation_at: string | null; registered_at: string; interval_seconds: number } | undefined;
      const base = job ? Date.parse(job.last_evaluation_at ?? job.registered_at) : NaN;
      if (!job || !Number.isFinite(base) || !(job.interval_seconds > 0)) return null;
      const every = job.interval_seconds * 1000, due = base + every;
      const windows = Math.floor(Math.max(0, now().getTime() - due) / every) + 1;
      return { dueAt: new Date(due).toISOString(), owedUntil: new Date(due + windows * every).toISOString(), everySeconds: job.interval_seconds };
    } catch { return null; }
  };
  const serviceDay = (jobId: string): { dueAt: string; owedUntil: string; everySeconds: number } | null => {
    try { return wakes.isScheduledDuty(jobId) ? occurrenceWindow(jobId) : null; } catch { return null; }
  };
  /** A missed duty occurrence's pace for the rest of its service day (MISSED_DUTY_TRIES_PER_DAY). */
  const dutyEvery = (receipt: Receipt): number =>
    receipt.everySeconds ?? ((Date.parse(receipt.owedUntil ?? "") - Date.parse(receipt.dueAt ?? "")) / 1000 || 0);
  const dutyPace = (receipt: Receipt): number => Math.max(interval, Math.floor(dutyEvery(receipt) / MISSED_DUTY_TRIES_PER_DAY) || 0);
  /** Where the schedule counts from once an occurrence finishes, so the next one keeps the schedule and no older backlog is
   *  replayed. When its input reached the seat, or may have, the latest due time now passed (its own due time when it
   *  finished within its interval), so that window isn't sent again; a first-try success keeps its actual time. When it
   *  missed, even after one try, the due time before that, so the current window's occurrence is due at once. */
  const dutyAnchor = (receipt: Receipt, reached: boolean): string | undefined => {
    const due = Date.parse(receipt.dueAt ?? ""), every = dutyEvery(receipt) * 1000;
    if (!Number.isFinite(due) || !(every > 0) || (reached && receipt.attempts <= 1)) return undefined;
    const passed = Math.floor((now().getTime() - due) / every);
    return new Date(due + Math.max(0, reached ? passed : passed - 1) * every).toISOString();
  };
  /** Where the schedule counts from for an occurrence recorded as done elsewhere: its own window, never the reconcile's or the
   *  send's. That is the regular due time that opened its window (the one before owedUntil), else its due time, so a late
   *  reconcile or a late send leaves the next window owed, not consumed by this cover. Receipts from before `schedule` was
   *  recorded use their service day. */
  const fulfilledAnchor = (receipt: Receipt): string | undefined => {
    const window = receipt.schedule ?? receipt;
    const every = (window.everySeconds ?? dutyEvery(receipt)) * 1000, until = Date.parse(window.owedUntil ?? ""), due = Date.parse(window.dueAt ?? "");
    return every > 0 && Number.isFinite(until) ? new Date(until - every).toISOString()
      : Number.isFinite(due) ? new Date(due).toISOString() : undefined;
  };
  /** A reconciled duty occurrence's accounting, as its own attempt gave it: the notice's phase once one was opened, and the
   *  due time the schedule keeps. */
  const dutyAccounting = (occurrenceId: string, receipt: Receipt | undefined, phase: "delivered" | "missed", at: string): Pick<DeliveryOutcome, "missedDuty" | "scheduleAnchor"> => {
    if (!receipt?.dueAt || !receipt.owedUntil) return {};
    const anchor = dutyAnchor(receipt, phase === "delivered" || !!receipt.unconfirmed);
    return {
      ...(receipt.missed || phase === "delivered" ? { missedDuty: { occurrenceId, phase, dueAt: receipt.dueAt, owedUntil: receipt.owedUntil,
        retryEverySeconds: dutyPace(receipt), at, ...(phase === "delivered" ? { late: !!receipt.missed } : {}),
        ...(phase === "missed" && receipt.unconfirmed ? { unconfirmed: true } : {}) } } : {}),
      ...(anchor ? { scheduleAnchor: anchor } : {}) };
  };
  /** The seat's latest session was stopped on purpose (`rig seat stop`, `rig down`): a stop stays one, so its duty isn't owed. */
  const stoppedOnPurpose = (session: string): boolean => {
    try {
      return (outbox.db.prepare("SELECT intentionally_stopped AS s FROM sessions WHERE session_name=? ORDER BY rowid DESC LIMIT 1")
        .get(session) as { s: number | null } | undefined)?.s === 1;
    } catch { return false; }
  };
  const reconcile = (source: WatchdogDeliverySource): DeliveryOutcome | null => {
    const selected = members(source);
    if (!selected.length) return null;
    const entries = selected.map(m => outbox.getById(m.id));
    // Its duty was done elsewhere, as an operator recorded (recordOccurrenceFulfillment): no missed duty to report, and its
    // schedule keeps the occurrence's own window (fulfilledAnchor), whatever its tries showed. A delivery or a hold that
    // happened stays as it was.
    const fulfilledReceipt = selected.length === 1 && entries[0] ? read(selected[0]!.id) : undefined;
    const fulfilled = fulfilledReceipt?.fulfilled ? fulfilledAnchor(fulfilledReceipt) : undefined;
    const coverAccounting = fulfilledReceipt?.fulfilled ? (fulfilled ? { scheduleAnchor: fulfilled } : {}) : null;
    if (entries.every(e => e?.deliveryState === "delivered")) {
      const first = read(selected[0]!.id);
      return { status: "ok", occurrenceTracked: true, reconciled: true, outboxIds: selected.map(m => m.id), sentMessage: first?.message,
        targetSession: entries[0]?.destinationSession,
        ...(first?.queueOnly ? { code: first.queueOnly.code, ...(first.queueOnly.qitemId ? { queuedQitemId: first.queueOnly.qitemId } : {}) } : {}),
        ...(coverAccounting ?? dutyAccounting(selected[0]!.occurrenceId, first, "delivered", entries[0]?.deliveredAt ?? now().toISOString())) };
    }
    if (entries.every(e => e?.deliveryState === "retained" || e?.deliveryState === "retired")) {
      return { status: "retained", occurrenceTracked: true, reconciled: true, targetSession: entries[0]?.destinationSession,
        outboxIds: [...new Set(selected.flatMap(m => [m.id, ...(read(m.id)?.heldIds ?? [])]))], ...(coverAccounting ?? {}) };
    }
    // Otherwise it's complete, never delivered.
    if (coverAccounting) {
      return { status: "failed", occurrenceTracked: true, occurrenceComplete: true, fulfilledElsewhere: true,
        targetSession: entries[0]?.destinationSession, outboxIds: [selected[0]!.id], ...coverAccounting };
    }
    // A duty occurrence whose service day ended (its next regular occurrence is due) is never sent late, whether or not it
    // was kept owed: it ends here as missed, with nothing typed, even when no tick ran at its last try (a stopped daemon, a
    // moved clock, or regular tries that outlast a short interval). It's told unless its seat was stopped on purpose.
    if (selected.length === 1) {
      const entry = entries[0], read0 = entry ? read(selected[0]!.id) : undefined;
      if (entry?.deliveryState === "failed" && read0?.dueAt && !read0.ended && read0.owedUntil && Date.parse(read0.owedUntil) <= now().getTime()) {
        const receipt = { ...read0, missed: read0.missed || !stoppedOnPurpose(entry.destinationSession) };
        const nextAction = `Inspect outbox ${entry.outboxId}: this scheduled duty wasn't delivered before ${receipt.owedUntil}, when its next regular occurrence is due, so this occurrence was missed. Nothing was typed into the seat.`;
        const accounting = dutyAccounting(selected[0]!.occurrenceId, receipt, "missed", now().toISOString());
        save(entry.outboxId, { ...receipt, ended: true, nextAction, ...(accounting.missedDuty ? { notice: accounting.missedDuty } : {}) });
        return { status: "failed", occurrenceTracked: true, targetSession: entry.destinationSession, outboxIds: [entry.outboxId],
          error: receipt.error ?? "service day ended", occurrenceComplete: true, nextAction, ...accounting };
      }
    }
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      let receipt = read(selected[i]!.id);
      if (entry.deliveryState === "failed" && receipt?.usageLimit) {
        const held = receipt.usageLimit, current = readLimit(entry.destinationSession);
        const recovered = current && (current.identity !== held.identity || Date.parse(current.clearedAt ?? "") > Date.parse(held.asOf));
        const stillLimited = current?.identity === held.identity && current.limit?.asOf === held.asOf
          && current.limit.resetsAt === held.resetsAt;
        if (recovered) {
          receipt = { ...receipt, usageLimit: undefined, retryAt: undefined, ignoreLimitThrough: held.asOf };
          save(entry.outboxId, receipt);
        } else if (!stillLimited && receipt.retryAt !== held.ordinaryRetryAt) {
          // Keep the old comparison key until the next attempt: a move after this unreadable tick still wakes early.
          receipt = { ...receipt, retryAt: held.ordinaryRetryAt };
          save(entry.outboxId, receipt);
        }
      }
      if (receipt?.ended || receipt?.terminalReason) return selected.length > 1 ? { status: "failed", occurrenceTracked: true, deferred: true, targetSession: entry.destinationSession }
        : { status: "failed", occurrenceTracked: true, targetSession: entry.destinationSession, outboxIds: [entry.outboxId],
          error: receipt.error ?? receipt.terminalReason, occurrenceComplete: true, terminalReason: receipt.terminalReason, nextAction: receipt.nextAction,
          ...dutyAccounting(selected[0]!.occurrenceId, receipt, "missed", receipt.notice?.phase === "missed" && receipt.notice.at ? receipt.notice.at : now().toISOString()) };
      if (entry.deliveryState === "sending" || entry.deliveryState === "indeterminate") {
        if (selected.length > 1) return { status: "failed", occurrenceTracked: true, deferred: true, targetSession: entry.destinationSession };
        // At a queue-only seat the interrupted write was a queue row or note: nothing could have been typed, so the
        // occurrence isn't ended. Its own open row is its delivery; without one it's owed again, under the same id (the
        // row is created idempotently by that id), so a park's one-shot wake isn't spent without a row or note.
        if (receipt?.queueOnlyTarget) {
          const qitemId = queueOnlyRowId(selected[0]!.occurrenceId);
          // One transaction, as a normal completion's finalize and receipt are: a stop between them can't leave the entry
          // delivered without its queue receipt (the row pointer).
          const queued = outbox.db.transaction(() => {
            const row = outbox.db.prepare("SELECT state FROM queue_items WHERE qitem_id=?").get(qitemId) as { state: string } | undefined;
            const open = !!row && ["pending", "in-progress", "blocked"].includes(row.state);
            if (entry.deliveryState === "indeterminate") outbox.claimForDelivery(entry.outboxId);
            outbox.finalizeDelivery(entry.outboxId, open ? "delivered" : "failed");
            if (open) save(entry.outboxId, { ...receipt, queueOnly: { code: QUEUED_AS_ROW, qitemId } });
            return open;
          })();
          if (!queued) return null;
          return { status: "ok", occurrenceTracked: true, reconciled: true, outboxIds: [entry.outboxId], sentMessage: receipt.message,
            targetSession: entry.destinationSession, code: QUEUED_AS_ROW, queuedQitemId: qitemId };
        }
        // A duty occurrence already owed to its person settles its notice as unconfirmed, not as nothing typed.
        const accounting = receipt?.dueAt && !receipt.ended ? dutyAccounting(selected[0]!.occurrenceId, { ...receipt, unconfirmed: true }, "missed", now().toISOString()) : {};
        if (accounting.missedDuty) save(entry.outboxId, { ...receipt!, ended: true, unconfirmed: true, notice: accounting.missedDuty });
        return { status: "failed", occurrenceTracked: true, occurrenceComplete: true, targetSession: entry.destinationSession,
          inputPhase: "attempted", error: "Prior scheduled input is unconfirmed; no replay was attempted.",
          outboxIds: selected.map(m => m.id),
          nextAction: `Inspect outbox ${entry.outboxId} and the recipient before any manual replay; input is unconfirmed. This occurrence ends; the next regular cycle is a new occurrence.`,
          ...accounting };
      }
      if (entry.deliveryState === "pending" && source.policy !== "periodic-reminder") {
        // A claim rolled back before transport restores attempts to zero; that intent is still owed, not uncertain.
        if (receipt?.attempts === 0) continue;
        // An artifact intent exists before transport by contract. Without a durable result, do not replay it; persist
        // uncertainty so later passes don't mistake this for a still-unclaimed intent.
        outbox.db.prepare("UPDATE outbox_entries SET delivery_state = 'indeterminate' WHERE outbox_id = ? AND delivery_state = 'pending'").run(entry.outboxId);
        return { status: "failed", occurrenceTracked: true, occurrenceComplete: true, targetSession: entry.destinationSession,
          inputPhase: "attempted", error: "Prior artifact send intent has no recorded result; no replay was attempted.",
          outboxIds: [entry.outboxId], nextAction: `Inspect outbox ${entry.outboxId} and the recipient before any manual replay; this occurrence ends without a result.` };
      }
      if (entry.deliveryState === "delivered" || entry.deliveryState === "retained" || entry.deliveryState === "retired"
        || (receipt?.retryAt && Date.parse(receipt.retryAt) > now().getTime())) {
        // A pass can have collected new jobs before another member's receipt landed. Re-group next pass.
        return { status: "failed", occurrenceTracked: true, deferred: true, retryAt: receipt?.retryAt, targetSession: entry.destinationSession };
      }
    }
    return null;
  };

  const deliver: DeliveryFn = async (request, source) => {
    let selected = members(source);
    let activeRequest: typeof request = { ...request };
    let deliveryClaimed = false;
    // Before the claim the owed occurrence follows the current recipient. A claimed attempt keeps its recipient: the
    // delivery compares each re-check with it and ends with no input when a move changed it (#4420), so a claimed
    // receipt is never redirected.
    const resolveTarget = () => {
      const target = source.resolveTarget?.();
      if (target === null) return null;
      if (target && !deliveryClaimed) activeRequest = { ...activeRequest, targetSession: target };
      return target ?? activeRequest.targetSession;
    };
    /** Gives the claim back with no input written: the same occurrence stays owed, without spending its attempt. */
    const releaseClaim = () => outbox.db.transaction(() => {
      for (const member of selected) {
        const receipt = read(member.id);
        const attempts = Math.max(0, (receipt?.attempts ?? 1) - 1);
        // An unattempted intent is pending; after earlier no-input attempts it is failed and still retryable.
        outbox.db.prepare("UPDATE outbox_entries SET delivery_state = ? WHERE outbox_id = ? AND delivery_state = 'sending'")
          .run(attempts === 0 ? "pending" : "failed", member.id);
        if (receipt) save(member.id, { ...receipt, attempts });
      }
    })();
    /** A queue-only artifact delivery becomes a delivered receipt, at the seat it was written for. A receipt an attempt
     *  already holds (in flight or uncertain) is left as it is. */
    const recordQueued = (members: typeof selected, code: QueueOnlyDeliveryCode, delivery: DeliveryOutcome) => outbox.db.transaction(() => {
      for (const member of members) {
        if (!outbox.getById(member.id)) {
          outbox.record({ outboxId: member.id, senderSession: "watchdog@system", destinationSession: delivery.targetSession ?? activeRequest.targetSession,
            body: activeRequest.message, auditPointer: member.jobId });
        }
        if (!["pending", "failed"].includes(outbox.getById(member.id)!.deliveryState)) continue;
        // An owed receipt from an earlier no-input attempt at another seat follows the delivery, as a claim's does.
        outbox.retargetUnstarted(member.id, delivery.targetSession ?? activeRequest.targetSession);
        const receipt = read(member.id);
        outbox.claimForDelivery(member.id);
        outbox.finalizeDelivery(member.id, "delivered");
        save(member.id, { attempts: receipt?.attempts ?? 0, message: request.message,
          queueOnly: { code, ...(delivery.queuedQitemId ? { qitemId: delivery.queuedQitemId } : {}) } });
      }
    })();
    const initialTarget = resolveTarget();
    if (!initialTarget) return { status: "failed", deferred: true, sent: false, inputPhase: "not_reached", recipientUnresolved: true };
    if (source.resolveTarget) activeRequest = { ...activeRequest, refreshTarget: resolveTarget };
    // Queue-only artifact receipts commit in the queue writer's transaction, before control returns to this wrapper.
    let queued: typeof selected = [];
    if (source.policy !== "periodic-reminder" && deps.isQueueOnlySeat?.(activeRequest.targetSession)) { queued = selected; selected = []; }
    if (!selected.length) {
      // An occurrence a receipt already accounts for (delivered as typed input before the seat turned queue-only, say)
      // isn't written again as a row or note, whoever calls.
      const prior = queued.length ? reconcile(source) : null;
      if (prior) return prior;
      const delivery = await send({ ...activeRequest, recordQueueDelivery: delivery =>
        recordQueued(queued, delivery.code, { ...delivery, status: "ok" }) }, source);
      // Nothing was written and nothing is spent: the job stays due for its current recipient, or until it resolves.
      if ((delivery.recipientChanged || delivery.recipientUnresolved) && (delivery.sent === false || delivery.inputPhase === "not_reached")) {
        return { ...delivery, deferred: true };
      }
      // The row or note is this occurrence's delivery. Its receipt lets a pass after a failed history write reconcile it,
      // at this seat or at the typed seat the work moved to, instead of sending it again (#4420).
      if (delivery.status === "ok" && isQueueOnlyDeliveryCode(delivery.code)) recordQueued(queued, delivery.code, delivery);
      return { ...delivery, targetSession: delivery.targetSession ?? activeRequest.targetSession };
    }
    const prior = reconcile(source);
    if (prior) return prior;
    const claimed = outbox.db.transaction(() => {
      for (const member of selected) {
        const existing = outbox.getById(member.id);
        if (!existing) {
          outbox.record({ outboxId: member.id, senderSession: "watchdog@system", destinationSession: activeRequest.targetSession,
            body: activeRequest.message, auditPointer: member.jobId });
          // A scheduled duty's occurrence records its service day at its first try, before anything moves the job.
          const day = selected.length === 1 ? serviceDay(member.jobId) : null;
          // Every recurring reminder's occurrence records its window too, for a cover recorded later (fulfilledAnchor).
          const window = selected.length === 1 && source.policy === "periodic-reminder" ? occurrenceWindow(member.jobId) : null;
          save(member.id, { attempts: 0, message: request.message, ...(day ?? {}), ...(window ? { schedule: window } : {}) });
        } else if (["pending", "failed"].includes(existing.deliveryState) && existing.destinationSession !== activeRequest.targetSession) {
          // No input started for this receipt. Carry the same owed occurrence to the current recipient before claiming it;
          // an in-flight or uncertain row is never redirected or replayed here.
          outbox.retargetUnstarted(member.id, activeRequest.targetSession);
        }
      }
      // Synchronous transaction: no other drainer can claim a subset between the check and these writes.
      if (selected.some(m => !["pending", "failed"].includes(outbox.getById(m.id)!.deliveryState))) return false;
      const queueOnlyTarget = deps.isQueueOnlySeat?.(activeRequest.targetSession) === true;
      for (const member of selected) {
        outbox.claimForDelivery(member.id);
        const receipt: Receipt = read(member.id) ?? { attempts: 0, message: request.message };
        save(member.id, { attempts: receipt.attempts + 1, message: request.message,
          ...(receipt.ignoreLimitThrough ? { ignoreLimitThrough: receipt.ignoreLimitThrough } : {}), ...(queueOnlyTarget ? { queueOnlyTarget } : {}),
          ...(receipt.dueAt && receipt.owedUntil ? { dueAt: receipt.dueAt, owedUntil: receipt.owedUntil, ...(receipt.everySeconds ? { everySeconds: receipt.everySeconds } : {}) } : {}),
          ...(receipt.schedule ? { schedule: receipt.schedule } : {}),
          ...(receipt.missed ? { missed: true } : {}), ...(receipt.notice ? { notice: receipt.notice } : {}), ...(receipt.told ? { told: receipt.told } : {}) });
      }
      return true;
    })();
    if (!claimed) return { status: "failed", occurrenceTracked: true, deferred: true };
    deliveryClaimed = true;
    const beforeTransportTarget = resolveTarget();
    if (!beforeTransportTarget || beforeTransportTarget !== activeRequest.targetSession) {
      releaseClaim();
      return { status: "failed", occurrenceTracked: true, deferred: true, sent: false, inputPhase: "not_reached" };
    }
    const beforeLimit = selected.some(m => wakes.hasOwedOneShotParkWake(m.jobId)) ? readLimit(activeRequest.targetSession) : null;
    let result: DeliveryOutcome;
    try { result = await send(source.resolveTarget ? { ...activeRequest, refreshTarget: resolveTarget } : activeRequest, source); }
    catch (error) { result = { status: "failed", error: (error as Error).message }; }
    const noInput = result.sent === false || result.inputPhase === "not_reached";
    if ((result.recipientChanged || result.recipientUnresolved) && noInput) {
      // Moved, or not resolvable (the job gone or changed, or its seat draining), before any input: not a failed attempt.
      // The next pass claims it again for the current recipient once it resolves.
      releaseClaim();
      return { status: "failed", occurrenceTracked: true, deferred: true, sent: false, inputPhase: "not_reached", targetSession: activeRequest.targetSession,
        ...(result.transportAttemptId ? { transportAttemptId: result.transportAttemptId } : {}) };
    }
    // A reminder whose send can't reach its seat ends, as on main. An artifact job keeps its receipt for custody only: a
    // refusal before input leaves it owed and the job active, as main leaves an artifact job (#4420).
    const permanent = source.policy === "periodic-reminder" && (result.transportReason === "transport_unavailable"
      || result.code === "terminal_seat" || result.code === "retained_quota_full");
    const afterLimit = noInput && beforeLimit && (result.transportReason === "target_needs_input"
      || (result.status === "retained" && result.transportReason === "draft_input_busy")) ? readLimit(activeRequest.targetSession) : null;
    const memberOutcomes: Record<string, DeliveryOutcome> = {};
    outbox.db.transaction(() => {
      for (const member of selected) {
        const receipt = read(member.id)!;
        let retryAt: string | undefined, nextAction: string | undefined, terminalReason: string | undefined;
        let usageLimit: Receipt["usageLimit"], error = result.error;
        // An account/occupant move during the await must also invalidate the old hook on subsequent retries.
        if (beforeLimit?.limit && afterLimit && (beforeLimit.identity !== afterLimit.identity
          || Date.parse(afterLimit.clearedAt ?? "") > Date.parse(beforeLimit.limit.asOf))) {
          if (!(Date.parse(receipt.ignoreLimitThrough ?? "") >= Date.parse(beforeLimit.limit.asOf))) {
            receipt.ignoreLimitThrough = beforeLimit.limit.asOf;
          }
        }
        // No input reached the seat: keep this park's same occurrence owed until delivery or the park ends.
        const owedParkWake = noInput && wakes.hasOwedOneShotParkWake(member.jobId);
        // A scheduled duty's occurrence that didn't reach its seat stays owed for the rest of its service day, until its next
        // regular occurrence is due, unless its seat was stopped on purpose or can't be delivered to at all.
        const owedToday = noInput && !owedParkWake && !permanent && selected.length === 1 && !!receipt.dueAt && !!receipt.owedUntil
          && Date.parse(receipt.owedUntil) > now().getTime() + dutyPace(receipt) * 1000 && !stoppedOnPurpose(request.targetSession);
        const exhausted = receipt.attempts > cap && !owedParkWake && !owedToday;
        const unavailable = permanent && !owedParkWake;
        let missedDuty: DeliveryOutcome["missedDuty"];
        const dutyPhase = (phase: "owed" | "delivered" | "missed") => ({ occurrenceId: member.occurrenceId, phase,
          dueAt: receipt.dueAt!, owedUntil: receipt.owedUntil!, retryEverySeconds: dutyPace(receipt), at: now().toISOString(),
          ...(result.error ?? result.transportReason ? { reason: result.error ?? result.transportReason } : {}) });
        const limit = afterLimit?.limit;
        const currentLimit = owedParkWake && afterLimit && limit && beforeLimit?.identity === afterLimit.identity
          && Date.parse(limit.resetsAt) > now().getTime()
          && !(Date.parse(afterLimit.clearedAt ?? "") > Date.parse(limit.asOf))
          && !(Date.parse(receipt.ignoreLimitThrough ?? "") >= Date.parse(limit.asOf));
        // A draft-aware refusal writes no input. With the current limit hook, the same owed park wake
        // uses #3508's reset retry instead of ending as a retained occurrence without a retry.
        // An occurrence recorded as done elsewhere during this send keeps the hold it got: no reset retry for it.
        const status = result.status === "retained" && currentLimit && !receipt.fulfilled ? "failed" : result.status;
        const state = status === "ok" ? "delivered" : status === "retained" ? "retained"
          : noInput ? "failed" : "indeterminate";
        if (status === "retained") {
          nextAction = `Retained by existing input protection; inspect held messages ${(result.outboxIds ?? []).join(", ")}. Nothing was delivered.`;
        }
        if (status === "failed") {
          if (noInput && unavailable) {
            terminalReason = "watchdog_delivery_unavailable";
            nextAction = `Inspect outbox ${member.id}: ${result.error ?? result.transportReason ?? "delivery failed"}. Fix the destination and register a replacement reminder.`;
          } else if (noInput && exhausted) {
            // A duty occurrence with no room left for another try before its next regular one is still a miss to tell.
            if (!receipt.missed && receipt.dueAt && !stoppedOnPurpose(request.targetSession)) receipt.missed = true;
            nextAction = receipt.missed
              ? `Inspect outbox ${member.id}: this scheduled duty wasn't delivered before its tries ran out (its next regular occurrence is due ${receipt.owedUntil}), so this occurrence was missed. Nothing was typed into the seat.`
              : `Inspect outbox ${member.id}: retry budget exhausted. This occurrence ends; the next regular cycle is a new occurrence. A one-shot timer records its failed wake and ends.`;
            if (receipt.missed) missedDuty = dutyPhase("missed");
          } else if (noInput && owedToday && receipt.attempts > cap) {
            // Past its regular tries: a slower pace for the rest of its service day, never past the day's end.
            retryAt = new Date(now().getTime() + dutyPace(receipt) * 1000).toISOString();
            nextAction = `This scheduled duty's regular tries are used up. It stays owed until ${receipt.owedUntil}, when its next regular occurrence is due, and is tried again at ${retryAt}; nothing is typed unless the seat can take it. Inspect outbox ${member.id}.`;
            receipt.missed = true; missedDuty = dutyPhase("owed");
          } else if (noInput) {
            retryAt = new Date(now().getTime() + interval * 1000).toISOString();
            if (currentLimit) {
              usageLimit = { identity: afterLimit.identity, ...limit, ordinaryRetryAt: retryAt };
              retryAt = limit.resetsAt;
              error = `${result.error ?? "Wake refused"}; usage limit until ${retryAt}`;
            }
            nextAction = `Occurrence remains owed; retry at ${retryAt}. Inspect outbox ${member.id}.`;
          } else {
            nextAction = `Inspect outbox ${member.id} and the recipient before any manual replay; input is unconfirmed. This occurrence ends; the next regular cycle is a new occurrence.`;
          }
        }
        // Recorded as done elsewhere while this send was in flight: its result stays (a refusal, an uncertain try, a hold or a
        // delivery, with its try), but it's complete. Nothing says it's still owed or promises a retry, here, in its history or
        // to the queue's wake accounting.
        if (receipt.fulfilled) {
          retryAt = undefined; usageLimit = undefined; error = result.error;
          if (status === "failed" && noInput && !terminalReason) {
            nextAction = `Recorded as done elsewhere while this send was in flight; the send was refused before any input and isn't tried again. Inspect outbox ${member.id}.`;
          }
        }
        const ended = status === "failed" && (!noInput || unavailable || exhausted || !!receipt.fulfilled);
        // It ended on a try whose input may have reached the seat.
        const unconfirmed = ended && !noInput;
        if (state === "delivered" && receipt.dueAt) missedDuty = { ...dutyPhase("delivered"), late: !!receipt.missed };
        // An owed occurrence that ended for another reason still settles its notice, with why, and says when its input may
        // have landed.
        if (ended && receipt.missed && !missedDuty) missedDuty = { ...dutyPhase("missed"), ...(unconfirmed ? { unconfirmed: true } : {}) };
        // Done elsewhere: no missed-duty report for it, whatever the send showed.
        if (receipt.fulfilled) missedDuty = undefined;
        // A duty's occurrence keeps the schedule once it finishes (dutyAnchor). A retained wake under a current usage limit
        // isn't finished: it retries at the limit's reset, as `status` says. A cover recorded during the send keeps the
        // occurrence's own window (fulfilledAnchor), as its reconcile does.
        const scheduleAnchor = receipt.fulfilled ? fulfilledAnchor(receipt)
          : ended || status !== "failed" ? dutyAnchor(receipt, status !== "failed" || unconfirmed) : undefined;
        outbox.finalizeDelivery(member.id, state);
        save(member.id, { ...receipt, ...(usageLimit ? { usageLimit, error } : {}), ...(ended ? { ended: true, error, ...(unconfirmed ? { unconfirmed: true } : {}) } : {}),
          ...(result.status === "retained" ? { heldIds: result.outboxIds ?? [] } : {}),
          // Kept owed until a notice records it; a report already told (a later owed try) isn't owed again.
          ...(missedDuty && !receipt.told?.includes(missedDuty.phase) ? { notice: missedDuty } : {}),
          ...(result.status === "ok" && isQueueOnlyDeliveryCode(result.code)
            ? { queueOnly: { code: result.code, ...(result.queuedQitemId ? { qitemId: result.queuedQitemId } : {}) } } : {}),
          ...(retryAt ? { retryAt } : {}), ...(nextAction ? { nextAction } : {}),
          ...(terminalReason ? { terminalReason } : {}) });
        memberOutcomes[member.jobId] = { ...result, status, targetSession: result.targetSession ?? activeRequest.targetSession,
          ...(usageLimit ? { error } : {}), occurrenceTracked: true, ...(ended ? { occurrenceComplete: true } : {}),
          outboxIds: [...new Set([member.id, ...(result.outboxIds ?? [])])], ...(retryAt ? { retryAt } : {}),
          ...(nextAction ? { nextAction } : {}), ...(terminalReason ? { terminalReason } : {}),
          ...(missedDuty ? { missedDuty } : {}), ...(scheduleAnchor ? { scheduleAnchor } : {}) };
      }
    })();
    return { ...memberOutcomes[selected[0]!.jobId]!, memberOutcomes };
  };
  deliver.reconcile = reconcile;
  return deliver;
}
