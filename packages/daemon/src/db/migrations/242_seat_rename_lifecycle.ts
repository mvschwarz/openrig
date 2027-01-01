import type { Migration } from "../migrate.js";

export const seatRenameLifecycleSchema: Migration = {
  name: "242_seat_rename_lifecycle.sql",
  sql: `
    ALTER TABLE nodes ADD COLUMN seat_storage_key TEXT;
    CREATE TABLE seat_storage_owners (
      rig_id TEXT NOT NULL,
      storage_key TEXT NOT NULL,
      node_id TEXT NOT NULL,
      PRIMARY KEY (rig_id, storage_key)
    );
    CREATE TABLE seat_renames (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      rename_id TEXT NOT NULL UNIQUE,
      node_id TEXT NOT NULL,
      from_logical_id TEXT NOT NULL,
      to_logical_id TEXT NOT NULL,
      from_session TEXT NOT NULL,
      to_session TEXT NOT NULL,
      request_json TEXT NOT NULL,
      result_json TEXT NOT NULL,
      path_moves_pending INTEGER NOT NULL DEFAULT 0 CHECK (path_moves_pending IN (0,1))
    );
    CREATE INDEX idx_seat_rename_node ON seat_renames(node_id, seq);
  `,
};
