import { lstatSync, renameSync, openSync, fsyncSync, closeSync, accessSync, constants, type Stats } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type Database from "better-sqlite3";
import { shellQuote } from "../adapters/shell-quote.js";
import { SessionAddressConflict } from "./session-address-conflict.js";
import { SettingsStore } from "./user-settings/settings-store.js";
import { parseSessionName } from "./session-name.js";
import { applySeatRenameConfigMove, readSeatRenameConfigMove, type SeatRenameConfigMove } from "./seat-rename-config.js";

export interface SeatRenamePath {
  from: string;
  to: string;
  kind: "directory" | "file";
  /** Configured placement root; only descendants are name-derived. Absent on older receipts. */
  root?: string;
  source: { device: string; inode: string } | null;
}
type PathPair = Pick<SeatRenamePath, "from" | "to" | "kind" | "root">;
export type SeatRenameMove = SeatRenamePath | SeatRenameConfigMove;
export const isSeatRenamePath = (move: SeatRenameMove): move is SeatRenamePath => move.kind === "directory" || move.kind === "file";
/** Only a placement root's trailing slash is spelling, not a different path. Refuse every other unresolved form. */
function resolvedPair(pair: PathPair): PathPair {
  for (const path of [pair.from, pair.to]) {
    if (!isAbsolute(path) || path !== resolve(path)) throw new Error("Seat rename paths must already be resolved absolute paths");
  }
  if (pair.root === undefined) return pair;
  const root = resolve(pair.root);
  if (!isAbsolute(pair.root) || (pair.root.replace(/\/+$/, "") || "/") !== root)
    throw new Error("Seat rename placement root must already be resolved and absolute");
  return { ...pair, root };
}
function stat(path: string): Stats | null {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
const same = (value: Stats, expected: NonNullable<SeatRenamePath["source"]>) =>
  String(value.dev) === expected.device && String(value.ino) === expected.inode;
const ordinary = (value: Stats, kind: SeatRenamePath["kind"]) => !value.isSymbolicLink() && (kind === "directory" ? value.isDirectory() : value.isFile());

/** A trusted configured root may have its own placement; no name-derived descendant may redirect the move.
 * Older receipts have no anchor, so check their full ancestor chain rather than guessing a trusted directory. */
function assertOrdinaryAncestors(parent: string, root?: string): void {
  const ancestors: string[] = [];
  let current = parent;
  while (current !== root) {
    ancestors.push(current);
    const next = dirname(current);
    if (next === current) {
      if (root !== undefined) throw new Error(`Seat rename parent is outside its recorded root: ${parent}`);
      break;
    }
    current = next;
  }
  for (const path of ancestors.reverse()) {
    const value = stat(path);
    if (!value) break;
    if (!ordinary(value, "directory")) throw new Error(`Seat rename ancestor is not an ordinary directory: ${path}`);
  }
}

/** Each selected artifact changes only its basename. No copying, cross-filesystem fallback, merging or overwrite. */
export function previewSeatRenamePaths(pairs: PathPair[]): SeatRenamePath[] {
  const used = new Set<string>();
  return pairs.map(input => {
    const pair = resolvedPair(input);
    if (!isAbsolute(pair.from) || !isAbsolute(pair.to) || pair.from === pair.to || dirname(pair.from) !== dirname(pair.to)
      || used.has(pair.from) || used.has(pair.to)) throw new Error("Seat rename paths must be distinct siblings on one filesystem");
    const root = pair.root;
    used.add(pair.from); used.add(pair.to);
    assertOrdinaryAncestors(dirname(pair.to), root);
    const parent = stat(dirname(pair.to));
    if (parent && !ordinary(parent, "directory")) throw new Error(`Seat rename parent is not an ordinary directory: ${dirname(pair.to)}`);
    if (stat(pair.to)) throw new Error(`Seat rename target already exists; nothing merged or overwritten: ${pair.from} -> ${pair.to}`);
    const source = stat(pair.from);
    if (source && !ordinary(source, pair.kind)) throw new Error(`Seat rename source is not an ordinary ${pair.kind}: ${pair.from}`);
    if (source && (!parent || source.dev !== parent.dev)) throw new Error(`Seat rename must stay on the same filesystem: ${pair.from} -> ${pair.to}`);
    if (source) accessSync(dirname(pair.to), constants.W_OK | constants.X_OK);
    return { ...pair, ...(root === undefined ? {} : { root }), source: source ? { device: String(source.dev), inode: String(source.ino) } : null };
  });
}

/** Keep the public name-based topology layout. The stopped seat has no writer; recap-write and lore paths stay as-is. */
export function previewSeatTopologyMove(from: string, to: string,
  root = String(new SettingsStore().resolveOne("topology.root").value)): SeatRenamePath[] {
  const before = parseSessionName(from), after = parseSessionName(to);
  const segment = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
  if (!isAbsolute(root) || before.kind !== "canonical" || after.kind !== "canonical" || before.rig !== after.rig
    || ![before.rig, before.member, after.member].every(name => segment.test(name))) throw new Error("Seat folder requires bounded same-rig addresses and an absolute topology root");
  const parent = join(root, "rigs", before.rig, "seats");
  return previewSeatRenamePaths([{ from: join(parent, before.member), to: join(parent, after.member), kind: "directory", root }]);
}

function readMoves(request: string): SeatRenameMove[] {
  const raw: unknown = JSON.parse(request);
  const plan = raw && typeof raw === "object" && "plan" in raw ? raw.plan : null;
  const moves = plan && typeof plan === "object" && "moves" in plan ? plan.moves : null;
  if (!Array.isArray(moves)) throw new Error("Pending seat path move has an unreadable recorded list; nothing launched");
  return moves.map((value: unknown) => {
    if (value && typeof value === "object" && "kind" in value && ["setting", "slack", "gateway"].includes(String(value.kind)))
      return readSeatRenameConfigMove(value as Record<string, unknown>);
    if (!value || typeof value !== "object" || !("from" in value) || typeof value.from !== "string" || !isAbsolute(value.from)
      || !("to" in value) || typeof value.to !== "string" || !isAbsolute(value.to) || dirname(value.from) !== dirname(value.to) || value.from === value.to
      || !("kind" in value) || (value.kind !== "directory" && value.kind !== "file") || !("source" in value)) throw new Error("Pending seat path move has an unreadable recorded pair; nothing launched");
    let placementRoot: string | undefined;
    if ("root" in value) {
      if (typeof value.root !== "string" || !isAbsolute(value.root)) throw new Error("Pending seat path move has an unreadable placement root; nothing launched");
      placementRoot = value.root;
    }
    const pair = resolvedPair({ from: value.from, to: value.to, kind: value.kind, ...(placementRoot === undefined ? {} : { root: placementRoot }) });
    const root = pair.root === undefined ? {} : { root: pair.root };
    const source = value.source;
    if (source === null) return { from: value.from, to: value.to, kind: value.kind, ...root, source: null };
    if (!source || typeof source !== "object" || !("device" in source) || typeof source.device !== "string" || !/^\d+$/.test(source.device)
      || !("inode" in source) || typeof source.inode !== "string" || !/^\d+$/.test(source.inode)) throw new Error("Pending seat path move has an unreadable recorded source; nothing launched");
    return { from: value.from, to: value.to, kind: value.kind, ...root, source: { device: source.device, inode: source.inode } };
  });
}

export function hasPendingSeatRenamePaths(db: Database.Database, nodeId: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='seat_renames'").get()
    && !!db.prepare("SELECT 1 FROM seat_renames WHERE node_id=? AND path_moves_pending=1").get(nodeId);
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
  try { request = JSON.parse(row.request_json) ?? {}; } catch { /* The pending receipt still refuses admission. */ }
  const audit = typeof request.reason === "string" && typeof request.actor === "string" ? { reason: request.reason, actor: request.actor } : {};
  return new SeatRenamePendingError(row.rename_id, seatRenameRetryCommand({ source: row.from_session,
    to: row.to_logical_id, renameId: row.rename_id, ...audit }), address ?? row.from_session);
}

/** The receipt commits first. Retry/start finishes the short list before a launch. If a move's acknowledgement was
 * lost, its destination's exact recorded identity proves completion; no artifact is moved twice or silently replaced. */
export function finishPendingSeatRenamePaths(db: Database.Database, nodeId: string,
  move: (from: string, to: string) => void = renameSync, completed?: (from: string, to: string) => void,
  beforeMove?: (from: string) => void, configuration: (move: SeatRenameConfigMove, from: string, to: string) => void = applySeatRenameConfigMove): void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='seat_renames'").get()) return;
  const pending = db.prepare("SELECT rename_id,request_json,from_session,to_session FROM seat_renames WHERE node_id=? AND path_moves_pending=1 ORDER BY seq")
    .all(nodeId) as Array<{ rename_id: string; request_json: string; from_session: string; to_session: string }>;
  for (const row of pending) {
    const moves = readMoves(row.request_json);
    for (const pair of moves.filter(isSeatRenamePath)) assertOrdinaryAncestors(dirname(pair.to), pair.root);
    beforeMove?.(row.from_session);
    for (const pair of moves) {
      if (!isSeatRenamePath(pair)) { configuration(pair, row.from_session, row.to_session); continue; }
      if (!pair.source) continue; // Nothing existed to carry at acceptance.
      assertOrdinaryAncestors(dirname(pair.to), pair.root);
      const parent = stat(dirname(pair.to));
      if (!parent || !ordinary(parent, "directory")) throw new Error(`Seat path move is unfinished; parent unavailable: ${dirname(pair.to)}; nothing launched`);
      const source = stat(pair.from), destination = stat(pair.to);
      if (source) {
        if (destination) throw new Error(`Seat path move is unfinished; target exists and will not be overwritten: ${pair.to}`);
        if (!ordinary(source, pair.kind) || !same(source, pair.source)) throw new Error(`Seat path move is unfinished; original source changed: ${pair.from}`);
        if (source.dev !== parent.dev) throw new Error(`Seat path move must stay on the same filesystem: ${pair.from} -> ${pair.to}; nothing launched`);
        move(pair.from, pair.to);
      }
      const moved = stat(pair.to);
      if (stat(pair.from) || !moved || !ordinary(moved, pair.kind) || !same(moved, pair.source)) throw new Error(`Seat path move is unfinished; its recorded artifact is not at ${pair.to}; nothing launched`);
      const descriptor = openSync(dirname(pair.to), "r");
      try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
    }
    completed?.(row.from_session, row.to_session);
    db.prepare("UPDATE seat_renames SET path_moves_pending=0 WHERE rename_id=? AND node_id=?").run(row.rename_id, nodeId);
  }
}

/** The former spelling cannot prime a tree while its predecessor's interrupted rename still owns that tree. */
export function assertNoPendingSeatPathReuse(db: Database.Database, rigId: string, logicalId: string): void {
  const rig = db.prepare("SELECT name FROM rigs WHERE id=?").get(rigId) as { name: string } | undefined;
  if (rig) assertNoPendingSeatAddressReuse(db, `${logicalId.replaceAll(".", "-")}@${rig.name}`);
}

/** Includes claimed/external physical sessions, whose name need not match their node's logical id. */
export function assertNoPendingSeatAddressReuse(db: Database.Database, address: string): void {
  const pending = pendingSeatRenameError(db, "", address);
  if (pending) throw pending;
}
