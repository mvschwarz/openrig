import type { Migration } from "../migrate.js";

/** A seat that can't act because of its provider: a usage limit, a provider error, a sign-out or a billing stop. Each
 *  hold carries the positive evidence it came from, when that was observed, and a date: the stated reset, or the next
 *  time to look again. A wake decision (wake-decision.ts) holds OpenRig's own wakes until then, instead of re-sending
 *  them into a seat that can't answer.
 *
 *  A hold is never indefinite and never comes from an unreadable observation. It ends at `cleared_at` (positive
 *  evidence the seat is working again, or the provider says the limit cleared), or is re-dated only by new evidence.
 *  At most one open hold per seat and kind (idx_seat_provider_holds_open). */
export const seatProviderHoldsSchema: Migration = {
  name: "234_seat_provider_holds.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS seat_provider_holds (
      hold_id TEXT PRIMARY KEY,
      node_id TEXT NOT NULL,
      generation TEXT,
      session_name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('usage_limit', 'provider_error', 'signed_out', 'billing')),
      source TEXT NOT NULL,
      evidence_ref TEXT,
      observed_at TEXT NOT NULL,
      hold_until TEXT NOT NULL,
      reset_stated INTEGER NOT NULL DEFAULT 0 CHECK (reset_stated IN (0, 1)),
      checks INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      cleared_at TEXT,
      cleared_by TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_seat_provider_holds_open
      ON seat_provider_holds(node_id, kind) WHERE cleared_at IS NULL;
    -- The newest report that a seat's occupant could act again (kind '*' for a running turn, or the kind a "cleared"
    -- notice names), by the time the seat reported it: a provider report older than this, arriving late, opens nothing.
    CREATE TABLE IF NOT EXISTS seat_provider_recoveries (
      node_id TEXT NOT NULL,
      generation TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      PRIMARY KEY (node_id, generation, kind)
    );
  `,
};
