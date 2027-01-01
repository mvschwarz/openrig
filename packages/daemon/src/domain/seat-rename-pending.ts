import type Database from "better-sqlite3";
import { shellQuote } from "../adapters/shell-quote.js";
import { SessionAddressConflict } from "./session-address-conflict.js";

/** All reads outside move recovery omit private snapshots. A completed file drops only its own retry data. */
export function readSeatRenameRecord<T = unknown>(text: string, completedFile?: string): T {
  return JSON.parse(text, function (key, value) {
    return key === "previous" && this.kind === "slack" && (completedFile === undefined || this.file === completedFile)
      ? undefined : value;
  }) as T;
}

export class SeatRenamePendingError extends SessionAddressConflict {
  override readonly code = "rename_committed_moves_pending";
  constructor(readonly renameId: string, readonly retryCommand: string, address: string) {
    super(address, `The seat has an unfinished rename (${renameId}); its recorded moves must finish before attaching or starting it. Retry: ${retryCommand}`);
  }
}

export function seatRenameRetryCommand(input: { source: string; to: string; renameId: string; reason?: string; actor?: string }): string {
  const retry = `rig seat rename ${shellQuote(input.source)} --to ${shellQuote(input.to)} --rename-id ${shellQuote(input.renameId)}`;
  return input.reason !== undefined && input.actor !== undefined
    ? `${retry} --reason ${shellQuote(input.reason)} --operator ${shellQuote(input.actor)}` : retry;
}

/** Admission only; the native rename/start lifecycle owns finishing the recorded moves. */
export function pendingSeatRenameError(db: Database.Database, nodeId: string, address?: string): SeatRenamePendingError | null {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='seat_renames'").get()) return null;
  const row = db.prepare(`SELECT rename_id,from_session,to_logical_id,request_json FROM seat_renames
    WHERE path_moves_pending=1 AND (node_id=? OR from_session=? OR to_session=?) ORDER BY seq LIMIT 1`)
    .get(nodeId, address ?? null, address ?? null) as { rename_id: string; from_session: string; to_logical_id: string; request_json: string } | undefined;
  if (!row) return null;
  let request: { reason?: unknown; actor?: unknown } = {};
  try { request = readSeatRenameRecord<typeof request>(row.request_json) ?? {}; } catch { /* The pending receipt still refuses admission. */ }
  const audit = typeof request.reason === "string" && typeof request.actor === "string" ? { reason: request.reason, actor: request.actor } : {};
  return new SeatRenamePendingError(row.rename_id, seatRenameRetryCommand({ source: row.from_session,
    to: row.to_logical_id, renameId: row.rename_id, ...audit }), address ?? row.from_session);
}

/** Includes claimed/external physical sessions, whose name need not match their node's logical id. */
export function assertNoPendingSeatAddressReuse(db: Database.Database, address: string): void {
  const pending = pendingSeatRenameError(db, "", address);
  if (pending) throw pending;
}

export function hasPendingSeatRenamePaths(db: Database.Database, nodeId: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='seat_renames'").get()
    && !!db.prepare("SELECT 1 FROM seat_renames WHERE node_id=? AND path_moves_pending=1").get(nodeId);
}

/** The former spelling cannot prime a tree while its predecessor's interrupted rename still owns that tree. */
export function assertNoPendingSeatPathReuse(db: Database.Database, rigId: string, logicalId: string): void {
  const rig = db.prepare("SELECT name FROM rigs WHERE id=?").get(rigId) as { name: string } | undefined;
  if (rig) assertNoPendingSeatAddressReuse(db, `${logicalId.replaceAll(".", "-")}@${rig.name}`);
}
