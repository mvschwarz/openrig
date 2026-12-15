import type { Migration } from "../migrate.js";

// #4345 item 10: under this host's own id two creates can arrive, a seat's on this host and a relay that names this host.
// They are different work, and each keeps its own receipt when it moves to a new local id. create_kind records which
// create a push receipt is for: 'seat' (a proven local create) or 'relay' (any other push). A pull receipt has none.
// The unique index keeps one receipt per (sender, id) for everything but a seat's create, which gets its own.
//
// Receipts written before this have no kind. Which create made one isn't recorded anywhere, so it isn't guessed: such a
// receipt keeps today's rule for both creates, and the answer says the match couldn't be checked.
export const queuePullReceiptKindSchema: Migration = {
  name: "214_queue_pull_receipt_kind.sql",
  sql: `
    ALTER TABLE queue_pull_receipts ADD COLUMN create_kind TEXT CHECK (create_kind IN ('seat', 'relay'));
    DROP INDEX IF EXISTS idx_queue_pull_receipts_sender;
    CREATE UNIQUE INDEX idx_queue_pull_receipts_sender
      ON queue_pull_receipts(sender_host_id, remote_qitem_id, create_kind IS 'seat') WHERE sender_host_id IS NOT NULL;
  `,
};
