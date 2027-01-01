import type Database from "better-sqlite3";

type Reader = { prepare(sql: string): { get(...params: unknown[]): unknown } };

/** The node's immutable placement key. Its old-looking directory is storage, never an address-routing alias. */
export function seatStorageKey(db: Reader, nodeId: string): string | undefined {
  const row = db.prepare("SELECT * FROM nodes WHERE id=?").get(nodeId) as { seat_storage_key?: string | null } | undefined;
  return row?.seat_storage_key ?? undefined;
}

/** Keep a released spelling's later holder out of a renamed seat's files, even after that seat is removed.
 * Ordinary remove-and-add keeps its existing layout. Older fixture schemas keep their existing layout too. */
export function reserveSeatStorage(db: Database.Database, nodeId: string, newNode = false): void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='seat_storage_owners'").get()) return;
  db.transaction(() => {
    const node = db.prepare("SELECT rig_id,logical_id,seat_storage_key FROM nodes WHERE id=?").get(nodeId) as
      { rig_id: string; logical_id: string; seat_storage_key: string | null } | undefined;
    if (!node) throw new Error("seat storage node not found");
    const wanted = node.seat_storage_key ?? node.logical_id;
    let owner = db.prepare("SELECT node_id FROM seat_storage_owners WHERE rig_id=? AND storage_key=?")
      .get(node.rig_id, wanted) as { node_id: string } | undefined;
    if (owner && owner.node_id !== nodeId
      && !db.prepare("SELECT 1 FROM nodes WHERE id=?").get(owner.node_id)
      && !db.prepare("SELECT 1 FROM seat_renames WHERE node_id=? LIMIT 1").get(owner.node_id)) {
      db.prepare("DELETE FROM seat_storage_owners WHERE rig_id=? AND storage_key=? AND node_id=?")
        .run(node.rig_id, wanted, owner.node_id);
      owner = undefined;
    }
    if (owner && owner.node_id !== nodeId && !newNode) throw new Error("existing seat storage has conflicting ownership");
    const key = owner && owner.node_id !== nodeId ? `node-${nodeId}` : wanted;
    if (node.seat_storage_key && key !== wanted) throw new Error("seat storage belongs to another node");
    db.prepare("INSERT INTO seat_storage_owners(rig_id,storage_key,node_id) VALUES (?,?,?) ON CONFLICT DO NOTHING")
      .run(node.rig_id, key, nodeId);
    const pinned = db.prepare("SELECT node_id FROM seat_storage_owners WHERE rig_id=? AND storage_key=?")
      .get(node.rig_id, key) as { node_id: string };
    if (pinned.node_id !== nodeId) throw new Error("seat storage key conflict");
    db.prepare("UPDATE nodes SET seat_storage_key=? WHERE id=?").run(key, nodeId);
  })();
}
