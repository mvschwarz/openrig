import type Database from "better-sqlite3";
import { reusedStatement } from "../db/reused-statement.js";

export interface CurrentSessionAddress {
  nodeId: string; sessionId: string; sessionName: string; senderAddress: string;
  logicalId: string; rigName: string;
}

const CURRENT_SESSION = `SELECT r.name, r.archived_at, n.id AS nodeId, n.logical_id AS logicalId,
      s.id AS sessionId, s.session_name AS sessionName, s.status,
      replace(n.logical_id, '.', '-') || '@' || r.name AS senderAddress
    FROM nodes n JOIN rigs r ON r.id=n.rig_id
    JOIN bindings b ON b.node_id=n.id AND b.tmux_session IS NOT NULL
    CROSS JOIN sessions s ON s.node_id=n.id AND s.session_name=b.tmux_session
      AND s.id=(SELECT id FROM sessions WHERE node_id=n.id ORDER BY id DESC LIMIT 1)`;
const EXACT_CURRENT_SESSION = `${CURRENT_SESSION} WHERE b.tmux_session=? AND r.archived_at IS NULL
        AND COALESCE(s.status, '') NOT IN ('superseded', 'detached', 'exited')`;
// A derived address ends in '@' and the rig's name, so the rig is one named by the text after one of the address's '@'s
// (the second parameter lists them). Only those rigs' seats are compared, instead of every binding ever recorded: an
// address whose rig is gone, such as an old queue row's destination, finds no rig and reads nothing more.
// CROSS JOIN keeps that order: those rigs first, then their seats by (rig_id, logical_id), then each seat's binding and
// latest session.
const DERIVED_CURRENT_SESSION = `SELECT r.name, r.archived_at, n.id AS nodeId, n.logical_id AS logicalId,
      s.id AS sessionId, s.session_name AS sessionName, s.status,
      replace(n.logical_id, '.', '-') || '@' || r.name AS senderAddress
    FROM rigs r CROSS JOIN nodes n ON n.rig_id=r.id
    CROSS JOIN bindings b ON b.node_id=n.id AND b.tmux_session IS NOT NULL
    CROSS JOIN sessions s ON s.node_id=n.id AND s.session_name=b.tmux_session
      AND s.id=(SELECT id FROM sessions WHERE node_id=n.id ORDER BY id DESC LIMIT 1)
    WHERE r.name IN (SELECT value FROM json_each(?)) AND replace(n.logical_id, '.', '-') || '@' || r.name=?`;
type CurrentSessionRow = CurrentSessionAddress & { name: string; archived_at?: string | null; status: string };

// Inventory passes physical names for every seat. The OR with a derived alias made each lookup walk all nodes (or all
// historical sessions). Seek the exact name first; only an absent active exact match needs the alias walk. It stays one
// statement, so both alternatives observe the same database snapshot without a transaction: the lookup runs inside
// callers that are iterating a cursor, where better-sqlite3 refuses a BEGIN, and on read models that offer only
// prepare. `exact` isn't materialized, because building that table on every call was most of the old statement's cost,
// and the statement is reused instead of compiled each time.
const CURRENT_SESSION_ROWS = `WITH exact AS NOT MATERIALIZED (${EXACT_CURRENT_SESSION})
    SELECT * FROM exact
    UNION ALL
    ${DERIVED_CURRENT_SESSION} AND NOT EXISTS (SELECT 1 FROM exact)`;

/** Every text that follows an '@' in the address: the names its rig could have. */
function rigNamesIn(address: string): string[] {
  const names: string[] = [];
  for (let at = address.indexOf("@"); at >= 0; at = address.indexOf("@", at + 1)) names.push(address.slice(at + 1));
  return names;
}

/** Explicit node/binding join: never reverse-parse a flattened team address.
 * Physical names win over derived names. Archived/historical bindings cannot
 * advertise a new alias, and two current matches never pick an arbitrary seat. */
export function resolveCurrentSessionAddress(db: Database.Database, address: string): CurrentSessionAddress | null {
  const rows = reusedStatement(db, CURRENT_SESSION_ROWS)
    .all(address, JSON.stringify(rigNamesIn(address)), address) as CurrentSessionRow[];
  const active = rows.filter(row => row.archived_at == null && !['superseded', 'detached', 'exited'].includes(row.status));
  const exact = active.filter(row => row.sessionName === address);
  // A derived address cannot take another seat's saved spelling. The same seat
  // can continue after the old rig generation stopped or was archived by replacement.
  const pool = exact.length ? exact : active.filter(row => !hasOtherSeatHistory(db, address, row.nodeId));
  if (pool.length !== 1) return null;
  const row = pool[0]!;
  return { nodeId: row.nodeId, sessionId: row.sessionId, sessionName: row.sessionName,
    senderAddress: row.senderAddress, logicalId: row.logicalId, rigName: row.name };
}

/** Only this predecessor may be omitted when selecting a same-seat successor.
 * Unknown state and another logical seat remain competing owners. */
export function isStoppedSeatPredecessor(
  previous: { rigName: string; logicalId: string; archivedAt?: string | null; latestStatus?: string | null },
  current: { rigName: string; logicalId: string },
): boolean {
  return previous.rigName === current.rigName && previous.logicalId === current.logicalId
    && (previous.archivedAt != null || ["exited", "detached", "superseded"].includes(previous.latestStatus ?? ""));
}

/** Stopped/archived generations of the same rig/logical seat are its own history;
 * every other saved owner still reserves the spelling, including archived ones. */
export function hasOtherSeatHistory(db: Database.Database, address: string, nodeId: string): boolean {
  const owners = reusedStatement(db, `SELECT r.*, n.id AS ownerNodeId, n.logical_id AS logicalId,
      target.logical_id AS targetLogicalId, target_rig.name AS targetRigName,
      (SELECT status FROM sessions WHERE node_id=n.id ORDER BY id DESC LIMIT 1) AS latestStatus
    FROM sessions s JOIN nodes n ON n.id=s.node_id JOIN rigs r ON r.id=n.rig_id
    JOIN nodes target ON target.id=? JOIN rigs target_rig ON target_rig.id=target.rig_id
    WHERE s.session_name=? AND s.node_id<>?`)
    .all(nodeId, address, nodeId) as Array<{ ownerNodeId: string; name: string; archived_at?: string | null; logicalId: string; targetLogicalId: string; targetRigName: string; latestStatus: string }>;
  return owners.some(owner => !seatReleasedAddress(db, owner.ownerNodeId, address) && !isStoppedSeatPredecessor(
    { rigName: owner.name, logicalId: owner.logicalId, archivedAt: owner.archived_at, latestStatus: owner.latestStatus },
    { rigName: owner.targetRigName, logicalId: owner.targetLogicalId }));
}

/** An explicit rename releases only this node's old spelling. It is not a route or an alias. */
export function seatReleasedAddress(db: Database.Database, nodeId: string, address: string): boolean {
  return reusedStatement(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='seat_address_releases'").get() !== undefined
    && reusedStatement(db, "SELECT 1 FROM seat_address_releases WHERE node_id=? AND address=?").get(nodeId, address) !== undefined;
}

