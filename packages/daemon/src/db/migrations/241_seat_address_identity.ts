import type { Migration } from "../migrate.js";

// Additive, deliberately without a historical backfill: an ambiguous old spelling is not proof of ownership.
// The rename preview resolves legacy references before the cutover; new writers pin them when recorded.
export const seatAddressIdentitySchema: Migration = {
  name: "241_seat_address_identity.sql",
  sql: `
    ALTER TABLE stream_subscriptions ADD COLUMN carried_items TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE stream_subscriptions ADD COLUMN carried_through TEXT;
    CREATE TABLE queue_seat_owners (
      qitem_id TEXT PRIMARY KEY REFERENCES queue_items(qitem_id) ON DELETE CASCADE ON UPDATE CASCADE,
      destination_node_id TEXT,
      return_node_id TEXT
    );
    CREATE INDEX idx_queue_seat_destination ON queue_seat_owners(destination_node_id);
    CREATE INDEX idx_queue_seat_return ON queue_seat_owners(return_node_id);
    CREATE TABLE watchdog_seat_owners (
      job_id TEXT PRIMARY KEY REFERENCES watchdog_jobs(job_id) ON DELETE CASCADE,
      target_node_id TEXT
    );
    CREATE INDEX idx_watchdog_seat_target ON watchdog_seat_owners(target_node_id);
    CREATE TABLE outbox_seat_owners (
      outbox_id TEXT PRIMARY KEY REFERENCES outbox_entries(outbox_id) ON DELETE CASCADE,
      destination_node_id TEXT
    );
    CREATE INDEX idx_outbox_seat_destination ON outbox_seat_owners(destination_node_id);
    CREATE TABLE seat_address_releases (
      node_id TEXT NOT NULL,
      address TEXT NOT NULL,
      rename_id TEXT NOT NULL,
      PRIMARY KEY (node_id, address)
    );
    CREATE TABLE seat_identity_carries (
      rename_id TEXT PRIMARY KEY,
      request_digest TEXT NOT NULL
    );
  `,
};
