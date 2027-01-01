import type { RigSpec } from "./types.js";

/** The launch-dependency edge kinds: only these constrain launch order. */
const LAUNCH_DEPENDENCY_KINDS = new Set(["delegates_to", "spawned_by"]);

/** One launch-dependency edge, already qualified: `from`/`to` are the ids the sort sees
 * (node ids for a flat spec, `pod.member` for a pod-aware one), as written in the spec. */
export interface LaunchDependencyEdge {
  kind: string;
  from: string;
  to: string;
}

/** Topologically sort `ids` under the given edges, alphabetically among ties — the one sort both
 * instantiator launch orders and `rig spec validate`'s cycle check run. `delegates_to` orders
 * source before target; `spawned_by` orders target (parent) before source (child). Throws the
 * error launch has always thrown when the edges form a cycle, naming the unsorted members. */
export function computeLaunchOrder(ids: string[], edges: readonly LaunchDependencyEdge[]): string[] {
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();

  for (const id of ids) {
    inDegree.set(id, 0);
    adjacency.set(id, []);
  }

  for (const edge of edges) {
    if (!LAUNCH_DEPENDENCY_KINDS.has(edge.kind)) continue;
    const from = edge.kind === "delegates_to" ? edge.from : edge.to;
    const to = edge.kind === "delegates_to" ? edge.to : edge.from;
    // Count an edge only when both ends are in the spec: a fragment added to a running rig may
    // point at live seats outside it.
    if (adjacency.has(from) && adjacency.has(to)) {
      adjacency.get(from)!.push(to);
      inDegree.set(to, inDegree.get(to)! + 1);
    }
  }

  // Topological sort with alphabetical tiebreaker
  const queue = ids.filter((id) => inDegree.get(id) === 0).sort();
  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    order.push(current);
    for (const neighbor of adjacency.get(current)!.sort()) {
      const remaining = inDegree.get(neighbor)! - 1;
      inDegree.set(neighbor, remaining);
      if (remaining === 0) {
        // Insert sorted
        let inserted = false;
        for (let i = 0; i < queue.length; i++) {
          if (queue[i]!.localeCompare(neighbor) > 0) {
            queue.splice(i, 0, neighbor);
            inserted = true;
            break;
          }
        }
        if (!inserted) queue.push(neighbor);
      }
    }
  }

  // Cycle detection: if not all ids reached, there's a cycle
  if (order.length !== ids.length) {
    const missing = ids.filter((id) => !order.includes(id));
    throw new Error(`Dependency cycle detected among nodes: ${missing.join(", ")}`);
  }

  return order;
}

/** The launch order of a pod-aware spec: qualified member ids, pod-local edges qualified with
 * their pod id, and the spec's cross-pod edges (already qualified). */
export function computePodLaunchOrder(spec: RigSpec): string[] {
  const ids: string[] = [];
  const edges: LaunchDependencyEdge[] = [];
  for (const pod of spec.pods) {
    for (const member of pod.members) {
      ids.push(`${pod.id}.${member.id}`);
    }
    for (const edge of pod.edges) {
      edges.push({ kind: edge.kind, from: `${pod.id}.${edge.from}`, to: `${pod.id}.${edge.to}` });
    }
  }
  edges.push(...spec.edges);
  return computeLaunchOrder(ids, edges);
}
