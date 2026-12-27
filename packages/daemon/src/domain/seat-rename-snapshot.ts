import type Database from "better-sqlite3";
import { RigRepository } from "./rig-repository.js";
import { PodRepository } from "./pod-repository.js";
import { renameAddress } from "./seat-rename-definition.js";
import type { SnapshotData } from "./types.js";
import { isRestoreUsableSnapshotData } from "./snapshot-repository.js";

/** A rename changes the current name, not the saved conversation or the snapshot format. Only committed same-node
 * rename history may explain a name mismatch; an unrecorded edit keeps restore's existing refusal. */
export function snapshotWithCurrentSeatNames(db: Database.Database, data: SnapshotData): SnapshotData {
  // Leave damaged history to the restore selector's existing snapshot_unusable refusal.
  if (!isRestoreUsableSnapshotData(data)) return data;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='seat_renames'").get()) return data;
  const live = new RigRepository(db).getRig(data.rig.id);
  if (!live) return data;
  const renamedSeat = db.prepare("SELECT 1 FROM seat_renames WHERE node_id=? LIMIT 1");
  const omitted = new Set<string>();
  const renamed = new Map<string, { logicalId: string; podId: string | null; session: string; storageKey?: string }>();
  for (const saved of data.nodes) {
    const current = live.nodes.find(n => n.id === saved.id);
    if (!current) {
      const holder = live.nodes.find(n => n.logicalId === saved.logicalId);
      if (renamedSeat.get(saved.id) || (holder && renamedSeat.get(holder.id))) omitted.add(saved.id);
      continue;
    }
    if (current.logicalId === saved.logicalId) continue;
    const history = db.prepare("SELECT from_logical_id,to_logical_id FROM seat_renames WHERE node_id=? ORDER BY seq").all(saved.id) as
      Array<{ from_logical_id: string; to_logical_id: string }>;
    const explained = history.some((entry, start) => {
      if (entry.from_logical_id !== saved.logicalId) return false;
      let name = saved.logicalId;
      for (const next of history.slice(start)) {
        if (next.from_logical_id !== name) return false;
        name = next.to_logical_id;
      }
      return name === current.logicalId;
    });
    if (explained) renamed.set(saved.id, { logicalId: current.logicalId, podId: current.podId,
      session: renameAddress(current.logicalId, live.rig.name).session, storageKey: current.seatStorageKey });
  }
  if (!renamed.size && !omitted.size) return data;
  const view = structuredClone(data);
  if (omitted.size) view.topologyRoster = { version: 1, source: data.topologyRoster?.source ?? "legacy_current_nodes",
    intendedNodeIds: (data.topologyRoster?.intendedNodeIds ?? data.nodes.map(node => node.id)).filter(id => !omitted.has(id)) };
  for (const node of view.nodes) {
    const current = renamed.get(node.id);
    if (!current) continue;
    node.logicalId = current.logicalId;
    node.podId = current.podId;
    node.seatStorageKey = current.storageKey;
    if (node.binding) node.binding.tmuxSession = current.session;
  }
  for (const session of [...view.sessions, ...Object.values(view.periodicResumeSourcesByNode ?? {})]) {
    const current = renamed.get(session.nodeId);
    if (current) session.sessionName = current.session;
  }
  // The selected node's current pod can have been created by the rename after this snapshot was captured.
  for (const current of renamed.values()) {
    if (!current.podId || view.pods?.some(p => p.id === current.podId)) continue;
    const pod = new PodRepository(db).getPod(current.podId);
    if (pod) (view.pods ??= []).push(pod);
  }
  return view;
}
