import type { Migration } from "../migrate.js";

// #3269: an item's identity is the daemon that sent it with the id it gave it. A pull receipt is keyed by the host id its
// sender reported and the remote id (unique when the sender reported one), not by the registry entry, so two entries that
// reach one sender make one row and an entry pointed at another host gets that host's item as its own row.
// queue_item_origins records the daemon that sent a row created with its sender's id: the daemon that relayed a push
// (with the digest a pull of the same staged item carries), or this host for a local create.
//
// Receipts written under 205 are kept. Two receipts from one sender for one remote id (two entries reached it) keep the
// earlier as that sender's; the later is kept with no sender id, so it reads as a possible duplicate, never as a match.
// The statements also start from the schema an unpublished build of this change wrote under 205 (receipts already keyed
// this way with the same index name, and an origins table without a digest), so such a database is upgraded too.
export const queuePullSenderIdentitySchema: Migration = {
  name: "206_queue_pull_sender_identity.sql",
  sql: `
    DROP INDEX IF EXISTS idx_queue_pull_receipts_sender;
    CREATE TABLE queue_pull_receipts_by_sender (
      local_qitem_id TEXT PRIMARY KEY,
      sender_entry TEXT NOT NULL,
      remote_qitem_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      sender_host_id TEXT,
      accepted_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX idx_queue_pull_receipts_sender
      ON queue_pull_receipts_by_sender(sender_host_id, remote_qitem_id) WHERE sender_host_id IS NOT NULL;
    INSERT OR IGNORE INTO queue_pull_receipts_by_sender (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at)
      SELECT local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at
        FROM queue_pull_receipts ORDER BY accepted_at, rowid;
    INSERT OR IGNORE INTO queue_pull_receipts_by_sender (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at)
      SELECT local_qitem_id, sender_entry, remote_qitem_id, digest, NULL, accepted_at
        FROM queue_pull_receipts ORDER BY accepted_at, rowid;
    DROP TABLE queue_pull_receipts;
    ALTER TABLE queue_pull_receipts_by_sender RENAME TO queue_pull_receipts;
    -- A push checks a remote id against every receipt for it, whatever its sender.
    CREATE INDEX IF NOT EXISTS idx_queue_pull_receipts_remote ON queue_pull_receipts(remote_qitem_id);

    -- digest: for a push, the digest a pull of the same staged item would carry (the create body as received and its
    -- carried provenance), so only an identical item from the same sender matches it. NULL for a local create, and for
    -- an origin an unpublished build recorded without one.
    CREATE TABLE IF NOT EXISTS queue_item_origins (qitem_id TEXT PRIMARY KEY, sender_host_id TEXT NOT NULL, recorded_at TEXT NOT NULL);
    CREATE TABLE queue_item_origins_with_digest (
      qitem_id TEXT PRIMARY KEY,
      sender_host_id TEXT NOT NULL,
      digest TEXT,
      recorded_at TEXT NOT NULL
    );
    INSERT INTO queue_item_origins_with_digest (qitem_id, sender_host_id, digest, recorded_at)
      SELECT qitem_id, sender_host_id, NULL, recorded_at FROM queue_item_origins;
    DROP TABLE queue_item_origins;
    ALTER TABLE queue_item_origins_with_digest RENAME TO queue_item_origins;
  `,
};
