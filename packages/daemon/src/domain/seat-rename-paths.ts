import { lstatSync, renameSync, openSync, fsyncSync, closeSync, accessSync, constants, type Stats } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type Database from "better-sqlite3";
import { SettingsStore } from "./user-settings/settings-store.js";
import { parseSessionName } from "./session-name.js";

export interface SeatRenamePath {
  from: string;
  to: string;
  kind: "directory" | "file";
  source: { device: string; inode: string } | null;
}
type PathPair = Pick<SeatRenamePath, "from" | "to" | "kind">;
function stat(path: string): Stats | null {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
const same = (value: Stats, expected: NonNullable<SeatRenamePath["source"]>) =>
  String(value.dev) === expected.device && String(value.ino) === expected.inode;
const ordinary = (value: Stats, kind: SeatRenamePath["kind"]) => !value.isSymbolicLink() && (kind === "directory" ? value.isDirectory() : value.isFile());

/** Each selected artifact changes only its basename. No copying, cross-filesystem fallback, merging or overwrite. */
export function previewSeatRenamePaths(pairs: PathPair[]): SeatRenamePath[] {
  const used = new Set<string>();
  return pairs.map(pair => {
    if (!isAbsolute(pair.from) || !isAbsolute(pair.to) || pair.from === pair.to || dirname(pair.from) !== dirname(pair.to)
      || used.has(pair.from) || used.has(pair.to)) throw new Error("Seat rename paths must be distinct siblings on one filesystem");
    used.add(pair.from); used.add(pair.to);
    const parent = stat(dirname(pair.to));
    if (parent && !ordinary(parent, "directory")) throw new Error(`Seat rename parent is not an ordinary directory: ${dirname(pair.to)}`);
    if (stat(pair.to)) throw new Error(`Seat rename target already exists; nothing merged or overwritten: ${pair.from} -> ${pair.to}`);
    const source = stat(pair.from);
    if (source && !ordinary(source, pair.kind)) throw new Error(`Seat rename source is not an ordinary ${pair.kind}: ${pair.from}`);
    if (source && (!parent || source.dev !== parent.dev)) throw new Error(`Seat rename must stay on the same filesystem: ${pair.from} -> ${pair.to}`);
    if (source) accessSync(dirname(pair.to), constants.W_OK | constants.X_OK);
    return { ...pair, source: source ? { device: String(source.dev), inode: String(source.ino) } : null };
  });
}

/** Keep the public name-based topology layout. The stopped seat has no writer; recap-write and lore paths stay as-is. */
export function previewSeatTopologyMove(from: string, to: string,
  root = String(new SettingsStore().resolveOne("topology.root").value)): SeatRenamePath[] {
  const before = parseSessionName(from), after = parseSessionName(to);
  const segment = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
  if (!isAbsolute(root) || before.kind !== "canonical" || after.kind !== "canonical" || before.rig !== after.rig
    || ![before.rig, before.member, after.member].every(name => segment.test(name))) throw new Error("Seat folder requires bounded same-rig addresses and an absolute topology root");
  let cursor = root;
  for (const part of ["rigs", before.rig, "seats"]) {
    cursor = join(cursor, part);
    const value = stat(cursor);
    if (!value) break;
    if (!ordinary(value, "directory")) throw new Error(`Seat folder parent is not an ordinary directory: ${cursor}`);
  }
  const parent = join(root, "rigs", before.rig, "seats");
  return previewSeatRenamePaths([{ from: join(parent, before.member), to: join(parent, after.member), kind: "directory" }]);
}

function readMoves(request: string): SeatRenamePath[] {
  const raw: unknown = JSON.parse(request);
  const plan = raw && typeof raw === "object" && "plan" in raw ? raw.plan : null;
  const moves = plan && typeof plan === "object" && "moves" in plan ? plan.moves : null;
  if (!Array.isArray(moves)) throw new Error("Pending seat path move has an unreadable recorded list; nothing launched");
  return moves.map((value: unknown) => {
    if (!value || typeof value !== "object" || !("from" in value) || typeof value.from !== "string" || !isAbsolute(value.from)
      || !("to" in value) || typeof value.to !== "string" || !isAbsolute(value.to) || dirname(value.from) !== dirname(value.to) || value.from === value.to
      || !("kind" in value) || (value.kind !== "directory" && value.kind !== "file") || !("source" in value)) throw new Error("Pending seat path move has an unreadable recorded pair; nothing launched");
    const source = value.source;
    if (source === null) return { from: value.from, to: value.to, kind: value.kind, source: null };
    if (!source || typeof source !== "object" || !("device" in source) || typeof source.device !== "string" || !/^\d+$/.test(source.device)
      || !("inode" in source) || typeof source.inode !== "string" || !/^\d+$/.test(source.inode)) throw new Error("Pending seat path move has an unreadable recorded source; nothing launched");
    return { from: value.from, to: value.to, kind: value.kind, source: { device: source.device, inode: source.inode } };
  });
}

/** The receipt commits first. Retry/start finishes the short list before a launch. If a move's acknowledgement was
 * lost, its destination's exact recorded identity proves completion; no artifact is moved twice or silently replaced. */
export function finishPendingSeatRenamePaths(db: Database.Database, nodeId: string,
  move: (from: string, to: string) => void = renameSync, completed?: (from: string, to: string) => void): void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='seat_renames'").get()) return;
  const pending = db.prepare("SELECT rename_id,request_json,from_session,to_session FROM seat_renames WHERE node_id=? AND path_moves_pending=1 ORDER BY seq")
    .all(nodeId) as Array<{ rename_id: string; request_json: string; from_session: string; to_session: string }>;
  for (const row of pending) {
    for (const pair of readMoves(row.request_json)) {
      if (!pair.source) continue; // Nothing existed to carry at acceptance.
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
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='seat_renames'").get()) return;
  if (db.prepare(`SELECT 1 FROM seat_renames r JOIN nodes n ON n.id=r.node_id
    JOIN rigs g ON g.id=n.rig_id WHERE n.rig_id=? AND r.from_session=(replace(?,'.','-') || '@' || g.name) AND r.path_moves_pending=1`).get(rigId, logicalId)) {
    throw new Error("The old seat path still belongs to an unfinished rename. Retry that rename or start its node before reusing the name.");
  }
}
