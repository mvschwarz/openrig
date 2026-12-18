import { compareSnapshots, type LiveSnapshotDiff } from "../snapshot-diff.js";
import { resolveSnapshotRestoreTopology } from "./restore-topology.js";
import type { Pod, RigWithRelations, Snapshot } from "./types.js";

export function compareLiveSnapshot(rig: RigWithRelations, pods: Pod[], snapshot: Snapshot): LiveSnapshotDiff {
  const diff = compareSnapshots({
    id: null,
    rigId: rig.rig.id,
    data: { nodes: rig.nodes, edges: rig.edges, pods },
  }, snapshot);

  const { intendedRoster } = resolveSnapshotRestoreTopology(snapshot.data);
  // Whole-rig restore looks up the live seat by logical ID, even when
  // its stored node ID differs from the one in the snapshot.
  const currentByName = new Map(rig.nodes.map(node => [node.logicalId, node.id]));
  const intended = intendedRoster.map(seat => ({
    ...seat,
    currentNodeId: currentByName.get(seat.logicalId) ?? null,
  }));
  const intendedNames = new Set(intended.map(seat => seat.logicalId));
  return {
    ...diff,
    restoreImpact: {
      intended,
      outsideRoster: rig.nodes.filter(node => !intendedNames.has(node.logicalId))
        .map(({ id, logicalId }) => ({ id, logicalId }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      uncertainties: [
        "Launch and resume outcomes, runtime availability, and effective settings are evaluated by restore.",
        ...(!diff.pods ? ["The snapshot has no saved pod list."] : []),
      ],
    },
  };
}
