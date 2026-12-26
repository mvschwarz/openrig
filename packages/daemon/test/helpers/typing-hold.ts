import type Database from "better-sqlite3";
import { OutboxHandler, WAKE_INTENT_PREFIX } from "../../src/domain/outbox-handler.js";

/** #5196: a typing hold as the daemon records it: the row's wake retained at its seat, then the row's held result. A held
 *  result alone isn't a hold (a hold the seat's records don't confirm leaves the row eligible for recovery). A wake the row
 *  already has (its create wake, a failed one) is held in place. Not coalesced, so one test's held rows don't fold. */
export function holdWake(db: Database.Database, qitemId: string, opts: { attemptAt?: string } = {}): void {
  const row = db.prepare("SELECT destination_session, source_session FROM queue_items WHERE qitem_id = ?")
    .get(qitemId) as { destination_session: string; source_session: string };
  const id = `${WAKE_INTENT_PREFIX}${qitemId}`;
  const outbox = new OutboxHandler(db);
  if (outbox.getById(id)) db.prepare("UPDATE outbox_entries SET delivery_state = 'retained' WHERE outbox_id = ?").run(id);
  else outbox.retain({ outboxId: id, senderSession: row.source_session, destinationSession: row.destination_session,
    body: `wake for ${qitemId}`, auditPointer: qitemId },
  { nodeId: `node:${row.destination_session}`, session: row.destination_session, occupant: null, pane: "%1" }, false, { coalesce: false });
  if (opts.attemptAt) {
    db.prepare("UPDATE queue_items SET last_nudge_result = 'retained:typing_guard', last_nudge_attempt = ? WHERE qitem_id = ?").run(opts.attemptAt, qitemId);
  } else {
    db.prepare("UPDATE queue_items SET last_nudge_result = 'retained:typing_guard' WHERE qitem_id = ?").run(qitemId);
  }
}

/** The hold ends as a delivered wake ends it: the wake is no longer held, and the row's held result is cleared. */
export function releaseWake(db: Database.Database, qitemId: string, opts: { clearAttempt?: boolean } = {}): void {
  db.prepare("UPDATE outbox_entries SET delivery_state = 'delivered', delivered_at = ? WHERE outbox_id = ? AND delivery_state = 'retained'")
    .run(new Date().toISOString(), `${WAKE_INTENT_PREFIX}${qitemId}`);
  db.prepare(`UPDATE queue_items SET last_nudge_result = NULL${opts.clearAttempt ? ", last_nudge_attempt = NULL" : ""} WHERE qitem_id = ?`).run(qitemId);
}
