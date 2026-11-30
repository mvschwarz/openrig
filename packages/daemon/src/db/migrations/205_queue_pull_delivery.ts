import type { Migration } from "../migrate.js";

// #3269: queue delivery pulled over SSH. On a sender, a row for a host that receives by pull waits in
// queue_pull_staged until that host accepts it. On the receiving host, queue_pull_receipts records each accepted item by
// (registry entry, remote item id) in the same transaction as its local row, so a repeated pull creates nothing.
export const queuePullDeliverySchema: Migration = {
  name: "205_queue_pull_delivery.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS queue_pull_staged (
      qitem_id TEXT PRIMARY KEY,
      receiver TEXT NOT NULL,
      source_session TEXT NOT NULL,
      destination_session TEXT NOT NULL,
      payload TEXT NOT NULL,
      digest TEXT NOT NULL,
      staged_at TEXT NOT NULL,
      accepted_at TEXT,
      accepted_local_qitem_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_queue_pull_staged_receiver
      ON queue_pull_staged(receiver, accepted_at, staged_at);

    CREATE TABLE IF NOT EXISTS queue_pull_receipts (
      sender_entry TEXT NOT NULL,
      remote_qitem_id TEXT NOT NULL,
      local_qitem_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      sender_host_id TEXT,
      accepted_at TEXT NOT NULL,
      PRIMARY KEY (sender_entry, remote_qitem_id)
    );
  `,
};
