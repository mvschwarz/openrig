import type { Database } from "better-sqlite3";
import { readUsageSeries, type UsageSeriesQuery, type UsageSeriesRow } from "./usage-series.js";

// Context counters belong to sessions. Partition samples by uninterrupted
// active work so gaps and concurrent claims cannot inflate a task's estimate.
export function queueSpans(db: Database, kind: "queue" | "qitem", target: string, window: UsageSeriesQuery) {
  const item = kind === "qitem" ? db.prepare("SELECT destination_session FROM queue_items WHERE qitem_id = ?")
    .get(target) as { destination_session: string } | undefined : undefined;
  if (kind === "qitem" && !item) return { error: "Queue item not found." };
  const seat = item?.destination_session ?? target;
  const samples = readUsageSeries(db, { ...window, seatSession: seat }, true);
  const transitions = db.prepare(`
    WITH history AS (
      SELECT transition_id, qitem_id, ts, state, actor_session, transition_note FROM queue_transitions
      UNION ALL
      SELECT transition_id, qitem_id, ts, state, actor_session, transition_note FROM queue_transitions_archive
    )
    SELECT t.qitem_id AS id, t.ts, t.state,
      t.actor_session = 'system:queue-fallback' AND t.transition_note LIKE 'fallback-routed:%' AS rerouted
    FROM queue_items q JOIN history t ON t.qitem_id = q.qitem_id
    WHERE q.destination_session = ? AND t.transition_id NOT IN
      (SELECT transition_id FROM queue_transfer_transition_origins)
    ORDER BY t.ts, t.transition_id
  `).all(seat) as Array<{ id: string; ts: string; state: string; rerouted: number | null }>;
  const lastMove = new Map<string, number>();
  transitions.forEach((t, index) => { if (t.rerouted) lastMove.set(t.id, index); });

  const active = new Set<string>();
  const spans: UsageSeriesRow[][] = [];
  let current: UsageSeriesRow[] | undefined;
  let cursor = 0;
  let overlap = false;
  for (const sample of samples) {
    while (cursor < transitions.length && transitions[cursor]!.ts <= sample.capturedAt) {
      const t = transitions[cursor++]!;
      const moved = lastMove.get(t.id);
      if (moved !== undefined && cursor - 1 < moved) continue;
      const wasActive = active.size > 0;
      const changed = active.has(t.id) !== (t.state === "in-progress");
      if (t.state === "in-progress") active.add(t.id);
      else active.delete(t.id);
      if (kind === "queue" ? wasActive !== (active.size > 0) : changed) current = undefined;
    }
    if (!active.size || (kind === "qitem" && !active.has(target))) continue;
    if (kind === "qitem" && active.size > 1) {
      overlap = true;
      continue;
    }
    if (!current) {
      current = [];
      spans.push(current);
    }
    current.push(sample);
  }
  return { seat, spans, overlap };
}
