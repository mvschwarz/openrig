const seatFields = ["logicalId", "role", "runtime", "model", "effort", "agentRef", "profile", "restorePolicy", "podId"] as const;
type Seat = { id: string; logicalId: string } & Partial<Record<typeof seatFields[number], string | null>>;
type Edge = { sourceId: string; targetId: string; targetRef?: string; kind: string };
type Pod = { id: string; namespace: string };

export interface SavedSnapshot {
  id: string;
  rigId: string;
  data: {
    nodes: Seat[];
    edges: Edge[];
    pods?: Pod[];
    topologyRoster?: { intendedNodeIds: string[]; source: string };
  };
}

function indexById<T extends { id: string }>(rows: T[]): Map<string, T> {
  if (!Array.isArray(rows) || rows.some(row => typeof row?.id !== "string" || !row.id)) {
    throw new Error("Snapshot contains invalid topology IDs");
  }
  const index = new Map(rows.map(row => [row.id, row]));
  if (index.size !== rows.length) throw new Error("Snapshot contains duplicate topology IDs");
  return index;
}

function project(snapshot: SavedSnapshot) {
  const { nodes, edges, pods, topologyRoster } = snapshot.data;
  const allSeats = indexById(nodes);
  const roster = topologyRoster?.intendedNodeIds;
  const intended = new Set(roster ?? allSeats.keys());
  if (nodes.some(seat => typeof seat.logicalId !== "string")
    || (topologyRoster !== undefined && (!Array.isArray(roster)
      || typeof topologyRoster.source !== "string"
      || intended.size !== roster.length
      || [...intended].some(id => !allSeats.has(id))))) {
    throw new Error("Snapshot contains an invalid seat roster");
  }
  const seats = new Map([...allSeats].filter(([id]) => intended.has(id)));
  const links = new Map<string, { source: string; target: string | null; kind: string; count: number }>();
  if (!Array.isArray(edges)) throw new Error("Snapshot is missing saved links");
  for (const edge of edges) {
    if (typeof edge?.sourceId !== "string" || typeof edge.targetId !== "string" || typeof edge.kind !== "string"
      || (edge.targetRef !== undefined && typeof edge.targetRef !== "string")) {
      throw new Error("Snapshot contains an invalid link");
    }
    if (!seats.has(edge.sourceId)) continue;
    const addressed = edge.targetRef !== undefined;
    if (!addressed && !seats.has(edge.targetId)) continue;
    // Use the recorded address to match links, but keep it out of the report.
    const key = JSON.stringify([edge.sourceId, addressed, edge.targetRef ?? edge.targetId, edge.kind]);
    const existing = links.get(key);
    if (existing) existing.count++;
    else links.set(key, { source: edge.sourceId, target: addressed ? null : edge.targetId, kind: edge.kind, count: 1 });
  }
  const podIndex = pods === undefined ? null : indexById(pods);
  if ([...(podIndex?.values() ?? [])].some(pod => typeof pod.namespace !== "string")) {
    throw new Error("Snapshot contains an invalid pod");
  }
  return { seats, links, pods: podIndex };
}

const seatRef = ({ id, logicalId }: Seat) => ({ id, logicalId });

export function compareSnapshots(before: SavedSnapshot, after: SavedSnapshot) {
  const a = project(before);
  const b = project(after);
  const added = [...b.seats.keys()].sort().filter(id => !a.seats.has(id)).map(id => seatRef(b.seats.get(id)!));
  const removed = [...a.seats.keys()].sort().filter(id => !b.seats.has(id)).map(id => seatRef(a.seats.get(id)!));
  const changed = [...b.seats.keys()].sort().flatMap(id => {
    const old = a.seats.get(id);
    if (!old) return [];
    const current = b.seats.get(id)!;
    const fields = seatFields.filter(field => (old[field] ?? null) !== (current[field] ?? null));
    return fields.length ? [{ ...seatRef(current), fields }] : [];
  });

  const linkChanges = (from: typeof a.links, to: typeof b.links) => {
    const reported = new Map<string, { source: string; target: string | null; kind: string; count: number }>();
    for (const [key, link] of to) {
      const count = link.count - (from.get(key)?.count ?? 0);
      if (count <= 0) continue;
      const reportKey = JSON.stringify([link.source, link.target, link.kind]);
      const previous = reported.get(reportKey);
      if (previous) previous.count += count;
      else reported.set(reportKey, { ...link, count });
    }
    return [...reported.keys()].sort().map(key => reported.get(key)!);
  };
  const podChanges = (from: NonNullable<typeof a.pods>, to: NonNullable<typeof b.pods>) =>
    [...to.keys()].sort().filter(id => !from.has(id)).map(id => ({ id, namespace: to.get(id)!.namespace }));
  const beforePods = a.pods;
  const afterPods = b.pods;

  return {
    before: { id: before.id, rigId: before.rigId, rosterSource: before.data.topologyRoster?.source ?? null },
    after: { id: after.id, rigId: after.rigId, rosterSource: after.data.topologyRoster?.source ?? null },
    seats: { added, removed, changed },
    links: { added: linkChanges(a.links, b.links), removed: linkChanges(b.links, a.links) },
    pods: beforePods && afterPods ? {
      added: podChanges(beforePods, afterPods),
      removed: podChanges(afterPods, beforePods),
      renamed: [...afterPods.keys()].sort().flatMap(id => {
        const old = beforePods.get(id);
        const current = afterPods.get(id)!;
        return old && old.namespace !== current.namespace ? [{ id, before: old.namespace, after: current.namespace }] : [];
      }),
    } : null,
  };
}

export function formatSnapshotDiff(diff: ReturnType<typeof compareSnapshots>): string {
  const lines = [
    `Before: ${diff.before.id} (rig ${diff.before.rigId}, roster: ${diff.before.rosterSource ?? "legacy node list"})`,
    `After:  ${diff.after.id} (rig ${diff.after.rigId}, roster: ${diff.after.rosterSource ?? "legacy node list"})`,
  ];
  const changes: string[] = [];
  for (const seat of diff.seats.added) changes.push(`+ Seat ${seat.logicalId} (${seat.id})`);
  for (const seat of diff.seats.removed) changes.push(`- Seat ${seat.logicalId} (${seat.id})`);
  for (const seat of diff.seats.changed) changes.push(`~ Seat ${seat.logicalId} (${seat.id}): ${seat.fields.join(", ")}`);
  for (const operation of ["added", "removed"] as const) {
    const sign = operation === "added" ? "+" : "-";
    for (const link of diff.links[operation]) {
      changes.push(`${sign} Link ${link.source} -> ${link.target ?? "(seat address hidden)"} (${link.kind}, ×${link.count})`);
    }
    for (const pod of diff.pods?.[operation] ?? []) changes.push(`${sign} Pod ${pod.namespace} (${pod.id})`);
  }
  for (const pod of diff.pods?.renamed ?? []) changes.push(`~ Pod ${pod.id}: ${pod.before} -> ${pod.after}`);
  lines.push(...(changes.length ? changes : ["No changes in compared fields."]));
  if (!diff.pods) lines.push("Pod comparison unavailable: at least one snapshot has no saved pod list.");
  return lines.join("\n");
}
