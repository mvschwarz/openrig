import type { Migration } from "../migrate.js";

/** The wake ladder lists the held-row sender notices still owed on every tick (every 300 s by default), synchronously
 *  (`listOwedHeldSenderNotices`). Planned through idx_outbox_entries_delivery_state, that read walked every pending and
 *  failed outbox entry of every kind, kept the few held-sender notices and sorted them; pending entries accumulate, so on a
 *  large outbox that is most of a second with the event loop held, once per tick. This index lists only owed held-sender
 *  notices, in dispatch order, so the read covers those rows alone and needs no sort.
 *  Keep the WHERE byte-identical to OWED_HELD_SENDER_NOTICE_ROWS in queue-repository.ts. */
export const outboxOwedHeldSenderNoticeIndexSchema: Migration = {
  name: "226_outbox_owed_held_sender_notice_index.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_outbox_entries_owed_held_sender_notice ON outbox_entries(ts_dispatched)
      WHERE substr(outbox_id, 1, 19) = 'held-sender-notice-' AND delivery_state IN ('pending','failed');
  `,
};
