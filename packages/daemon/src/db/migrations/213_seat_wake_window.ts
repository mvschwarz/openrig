import type { Migration } from "../migrate.js";

/** #4490: a seat's opt-in wake window (how long the first routine queue wake waits for others to share it), who set it,
 *  when, and an optional reason. No row, or 0, is off: the seat is woken as each row arrives. */
export const seatWakeWindowSchema: Migration = {
  name: "213_seat_wake_window.sql",
  sql: `
    CREATE TABLE seat_wake_window (
      node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
      window_ms INTEGER NOT NULL CHECK (window_ms BETWEEN 0 AND 20000),
      actor TEXT NOT NULL,
      reason TEXT,
      changed_at TEXT NOT NULL
    );
  `,
};
