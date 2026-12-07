// #4490: a seat's optional wake window. Off (no row, or 0) is today's delivery: each queue row's wake goes as it arrives.
// On, the first routine queue wake that finds the seat idle waits this long, and the routine queue rows that arrive in
// the meantime share its one wake. QueueRepository applies it; this module only reads and records the setting.
import type Database from "better-sqlite3";

/** Under the 30 s that `rig queue create/handoff --verify` waits for a wake's receipt, so a verified create to an idle
 *  seat with a window still sees its wake land. */
export const WAKE_WINDOW_MAX_SECONDS = 20;
/** The most rows one window holds; the next routine row opens a new window, so a large burst is several wakes of a
 *  readable size rather than one oversized paste. */
export const WAKE_WINDOW_MAX_MEMBERS = 20;

export class WakeWindowError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export interface WakeWindowSetting {
  /** 0 is off. */
  windowSeconds: number;
  actor: string | null;
  reason: string | null;
  changedAt: string | null;
}

function hasTable(db: Database.Database): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'seat_wake_window'").get() !== undefined;
}

/** Whether any seat has a window set: one cheap read, so a daemon where none is set does nothing more per wake. */
export function anyWakeWindowSet(db: Database.Database): boolean {
  return hasTable(db) && db.prepare("SELECT 1 FROM seat_wake_window WHERE window_ms > 0 LIMIT 1").get() !== undefined;
}

/** The seat's window in milliseconds, 0 when off (or on a database without the table). */
export function readWakeWindowMs(db: Database.Database, nodeId: string): number {
  if (!hasTable(db)) return 0;
  const row = db.prepare("SELECT window_ms FROM seat_wake_window WHERE node_id = ?").get(nodeId) as { window_ms: number } | undefined;
  return row?.window_ms ?? 0;
}

export function readWakeWindow(db: Database.Database, nodeId: string): WakeWindowSetting {
  const row = hasTable(db)
    ? db.prepare("SELECT window_ms, actor, reason, changed_at FROM seat_wake_window WHERE node_id = ?").get(nodeId) as
      { window_ms: number; actor: string; reason: string | null; changed_at: string } | undefined
    : undefined;
  return row
    ? { windowSeconds: row.window_ms / 1000, actor: row.actor, reason: row.reason, changedAt: row.changed_at }
    : { windowSeconds: 0, actor: null, reason: null, changedAt: null };
}

/** Sets the seat's window in whole seconds, 1 to WAKE_WINDOW_MAX_SECONDS, or 0 to turn it off. The reason is optional
 *  (none, or only blanks, is recorded as null); the actor and time are always recorded. A window already open for the
 *  seat keeps the length it opened with; once the window is turned off, no new row joins it. */
export function setWakeWindow(db: Database.Database, nodeId: string, seconds: number, actor: string, reason: string | null = null, now = new Date()): WakeWindowSetting {
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > WAKE_WINDOW_MAX_SECONDS) {
    throw new WakeWindowError("invalid_wake_window", `seconds must be a whole number from 0 (off) to ${WAKE_WINDOW_MAX_SECONDS}.`);
  }
  const recordedReason = reason?.trim() ? reason : null;
  db.prepare(`INSERT INTO seat_wake_window (node_id, window_ms, actor, reason, changed_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(node_id) DO UPDATE SET window_ms = excluded.window_ms, actor = excluded.actor, reason = excluded.reason,
      changed_at = excluded.changed_at`).run(nodeId, seconds * 1000, actor, recordedReason, now.toISOString());
  return readWakeWindow(db, nodeId);
}
