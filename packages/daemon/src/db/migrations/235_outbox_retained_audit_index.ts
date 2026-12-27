import type { Migration } from "../migrate.js";

/** Retaining a watchdog reminder retires the job's earlier held reminder (OutboxHandler.retain), synchronously. Planned
 *  through idx_outbox_entries_audit_pointer, that UPDATE read every outbox entry the job had ever written, held or not
 *  (thousands for a busy job), to find the few still held. This index lists only held entries, by job and sender, so the
 *  UPDATE visits those alone. Keep its WHERE matching the UPDATE's `delivery_state='retained'`. */
export const outboxRetainedAuditIndexSchema: Migration = {
  name: "235_outbox_retained_audit_index.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_outbox_entries_retained_audit ON outbox_entries(audit_pointer, sender_session)
      WHERE delivery_state = 'retained';
  `,
};
