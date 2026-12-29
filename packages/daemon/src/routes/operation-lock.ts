import type { Context } from "hono";
import type Database from "better-sqlite3";
import type { RigRepository } from "../domain/rig-repository.js";

// One in-memory lock per daemon database, shared by the routes that start the same thing: the TUI's kernel setup
// (POST /api/startup/kernel) and the kernel boot retry (POST /api/kernel/boot) both use the key "kernel".
const active = new WeakMap<Database.Database, Set<string>>();

/** Runs `action` unless an operation with the same key is already running on this daemon; that call gets 409. */
export async function exclusive(c: Context, key: string, action: () => Promise<Response>): Promise<Response> {
  const db = (c.get("rigRepo" as never) as RigRepository).db;
  let locks = active.get(db);
  if (!locks) { locks = new Set(); active.set(db, locks); }
  if (locks.has(key)) return c.json({ ok: false, code: "operation_in_progress", message: "This operation is already running. Refresh to reconcile its result." }, 409);
  locks.add(key);
  try { return await action(); } finally { locks.delete(key); }
}
