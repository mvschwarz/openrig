import type Database from "better-sqlite3";
import { isTypedGateBlocker, typedGateBlockerPrefix } from "@openrig/work-rules/queue-blocker";
import { isBlockerLive, type QueueState } from "@openrig/work-rules/queue-states";

const limits = { waitingItems: 200, hops: 32 };
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

interface WaitRow {
  qitemId: string;
  destinationSession: string;
  state: QueueState;
  blockedOn: string | null;
}

type Root =
  | { kind: "queue-item" | "closed-item"; ref: string; state: QueueState; destinationSession: string }
  | { kind: "cycle"; ref: string; cycle: string[] }
  | { kind: "gate" | "remote-unknown" | "missing-item" | "unresolved" | "unrecorded" | "hop-limit"; ref: string };

interface Waiter {
  qitemId: string;
  destinationSession: string;
  chain: string[];
}

export function queueDependencies(db: Database.Database) {
  const columns = "qitem_id AS qitemId, destination_session AS destinationSession, state, blocked_on AS blockedOn";
  const waiting = db.prepare(`SELECT ${columns} FROM queue_items WHERE state = 'blocked' ORDER BY qitem_id LIMIT ?`)
    .all(limits.waitingItems + 1) as WaitRow[];
  const rows = new Map<string, WaitRow | undefined>(waiting.map(row => [row.qitemId, row]));
  const lookup = db.prepare(`SELECT ${columns} FROM queue_items WHERE qitem_id = ?`);
  const groups = new Map<string, { root: Root; affected: Waiter[] }>();
  const partialReasons = new Set<string>();
  if (waiting.length > limits.waitingItems) partialReasons.add("waiting-item-limit");

  function trace(start: WaitRow, chain: string[]): Root {
    const visited = new Map([[start.qitemId, 0]]);
    let current = start;
    for (let hop = 0; ; hop++) {
      const ref = current.blockedOn;
      if (!ref?.trim()) return { kind: "unrecorded", ref: current.qitemId };
      if (hop === limits.hops) {
        partialReasons.add("hop-limit");
        return { kind: "hop-limit", ref: current.qitemId };
      }
      chain.push(ref);
      if (typedGateBlockerPrefix(ref)) return { kind: isTypedGateBlocker(ref) ? "gate" : "unresolved", ref };

      const previous = visited.get(ref);
      if (previous !== undefined) {
        const cycle = chain.slice(previous, -1);
        const first = cycle.reduce((min, id, i) => compare(id, cycle[min]!) < 0 ? i : min, 0);
        return { kind: "cycle", ref: cycle[first]!, cycle: [...cycle.slice(first), ...cycle.slice(0, first)] };
      }

      if (!rows.has(ref)) rows.set(ref, lookup.get(ref) as WaitRow | undefined);
      const next = rows.get(ref);
      if (!next) {
        const kind = /^host:[^/\s]+\/[^\s]+$/.test(ref) ? "remote-unknown"
          : ref.startsWith("qitem-") ? "missing-item" : "unresolved";
        return { kind, ref };
      }
      if (next.state !== "blocked") {
        return { kind: isBlockerLive(next.state) ? "queue-item" : "closed-item", ref,
          state: next.state, destinationSession: next.destinationSession };
      }
      visited.set(ref, chain.length - 1);
      current = next;
    }
  }

  for (const row of waiting.slice(0, limits.waitingItems)) {
    const { qitemId, destinationSession } = row;
    const chain = [qitemId];
    const root = trace(row, chain);
    const key = JSON.stringify([root.kind, root.ref]);
    const affected = { qitemId, destinationSession, chain };
    const group = groups.get(key);
    if (group) group.affected.push(affected);
    else groups.set(key, { root, affected: [affected] });
  }
  const priority = (root: Root) => root.kind === "queue-item" || root.kind === "gate" ? 0 : 1;
  return {
    scope: "this-daemon",
    inspected: Math.min(waiting.length, limits.waitingItems),
    limits,
    partial: partialReasons.size > 0,
    partialReasons: [...partialReasons],
    groups: [...groups.values()].sort((a, b) => priority(a.root) - priority(b.root)
      || b.affected.length - a.affected.length || compare(a.root.kind, b.root.kind) || compare(a.root.ref, b.root.ref)),
  };
}
