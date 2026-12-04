import { createHash } from "node:crypto";
import { OPENRIG_SENDER } from "../lib/pane-envelope.js";
import { resolveEscalationOwnerOfNode, type EscalationOwner } from "./escalation-owner.js";
import { hasPiUsageEntriesTable } from "./pi-usage-entries-store.js";
import type { QueueRepository } from "./queue-repository.js";

type PendingEpisode = { readonly generation: string; readonly sequence: number; readonly at: string };

/** Why a pending notice has not been written, in the words `rig ps` / `rig health` show. */
export type NoticeReason = "queue unavailable" | "no escalation owner" | "ambiguous escalation owner"
  | "escalation owner unavailable" | "delivery pending";

export function noticeReasonForOutcome(route: EscalationOwner, sessionName: string): NoticeReason {
  if (!route.owner || route.owner === sessionName || route.outcome === "self" || route.outcome === "none") {
    return "no escalation owner";
  }
  if (route.outcome === "ambiguous") return "ambiguous escalation owner";
  return "escalation owner unavailable";
}

/**
 * Store a pending obligation for a terminal failure that only Pi's usage entries witnessed
 * (a missed live report). One notice per episode: the earliest failure after the newest
 * successful/aborted/length boundary. The earliest entry's id keys the row, so a replay of
 * the same facts keeps one obligation, and a real live report for the same episode wins.
 */
export function recordUsageFailureObligations(db: QueueRepository["db"], nodeId: string): void {
  if (!hasPiUsageEntriesTable(db) || !db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'seat_turn_failure_notices_pending'").get()) return;
  db.prepare(`WITH seat AS (
      SELECT session_name FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1
    ), tenure AS (
      SELECT generation_uuid, boot_at FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal DESC LIMIT 1
    ), boundary AS (
      SELECT MAX(e.entry_timestamp) AS at FROM pi_usage_entries e
      WHERE e.node_id = ? AND e.origin = 'own' AND e.kind = 'assistant'
        AND e.seat_session = (SELECT session_name FROM seat)
        AND e.occupant_generation = (SELECT generation_uuid FROM tenure)
        AND e.entry_timestamp > strftime('%Y-%m-%dT%H:%M:%fZ', (SELECT boot_at FROM tenure))
        AND e.stop_reason IN ('stop', 'length', 'aborted')
    ), failure AS (
      SELECT MIN(e.id) AS id, MIN(e.entry_timestamp) AS at, e.occupant_generation AS generation
      FROM pi_usage_entries e
      WHERE e.node_id = ? AND e.origin = 'own' AND e.kind = 'assistant'
        AND e.seat_session = (SELECT session_name FROM seat)
        AND e.occupant_generation = (SELECT generation_uuid FROM tenure)
        AND e.entry_timestamp > strftime('%Y-%m-%dT%H:%M:%fZ', (SELECT boot_at FROM tenure))
        AND e.entry_timestamp > COALESCE((SELECT at FROM boundary), '')
        AND e.stop_reason IN ('error', 'process-error')
        AND NOT EXISTS (SELECT 1 FROM seat_turn_results r WHERE r.node_id = e.node_id
          AND r.generation = e.occupant_generation AND r.marker IN ('error', 'process-error')
          AND r.observed_at >= COALESCE((SELECT at FROM boundary), ''))
    )
    INSERT OR IGNORE INTO seat_turn_failure_notices_pending (node_id, generation, sequence, observed_at)
    SELECT ?, generation, -id, at FROM failure WHERE id IS NOT NULL`)
    .run(nodeId, nodeId, nodeId, nodeId, nodeId);
}

/** Delivery is driven by the existing health and report paths: retry every owed notice once,
 *  and record why each still-owed one could not be written. A failure does not block later
 *  episodes, so nothing waits behind the first one silently. */
export async function deliverPendingTurnFailureNotices(queue: QueueRepository, seat: { nodeId: string; sessionName: string }): Promise<void> {
  const pending = queue.db.prepare(`SELECT generation, sequence, observed_at AS at
    FROM seat_turn_failure_notices_pending WHERE node_id = ? ORDER BY observed_at, generation, sequence`);
  const delivered = queue.db.prepare(`DELETE FROM seat_turn_failure_notices_pending WHERE node_id = ? AND generation = ? AND sequence = ?`);
  const failed = queue.db.prepare(`UPDATE seat_turn_failure_notices_pending SET delivery_error = ?
    WHERE node_id = ? AND generation = ? AND sequence = ?`);
  for (const episode of pending.all(seat.nodeId) as PendingEpisode[]) {
    const outcome = await noticeTurnFailure(queue, seat, episode);
    if (outcome === "sent") {
      delivered.run(seat.nodeId, episode.generation, episode.sequence);
      continue;
    }
    failed.run(outcome, seat.nodeId, episode.generation, episode.sequence);
  }
}

export async function reconcilePendingTurnFailureNotices(queue: QueueRepository,
  seat: { nodeId: string; sessionName: string }): Promise<void> {
  recordUsageFailureObligations(queue.db, seat.nodeId);
  await deliverPendingTurnFailureNotices(queue, seat);
}

async function noticeTurnFailure(queue: QueueRepository, seat: { nodeId: string; sessionName: string },
  episode: PendingEpisode): Promise<NoticeReason | "sent"> {
  const { nodeId, sessionName } = seat;
  const key = createHash("sha256").update(JSON.stringify([nodeId, episode.generation, episode.sequence])).digest("hex").slice(0, 24);
  const qitemId = `qitem-seat-turn-failure-${key}`;
  if (queue.getById(qitemId)) return "sent";
  const route = resolveEscalationOwnerOfNode(queue.db, nodeId, sessionName, destination => queue.acceptsDestination(destination));
  if (!route.owner || route.owner === sessionName || !queue.acceptsDestination(route.owner)) {
    return noticeReasonForOutcome(route, sessionName);
  }
  try {
    await queue.create({ qitemId, sourceSession: OPENRIG_SENDER, destinationSession: route.owner, wakeTrigger: "openrig",
      summary: `Turn failure at ${sessionName}`, tags: ["seat-turn-failure"],
      body: `${sessionName} reported a terminal failure (observed ${episode.at}). Inspect its recent turn results with rig ps --nodes or rig health --seat ${nodeId}. This notice did not stop the seat, pause redelivery, or change pending work.`,
    });
    return "sent";
  } catch {
    return "queue unavailable";
  }
}
