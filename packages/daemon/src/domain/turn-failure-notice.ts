import { createHash } from "node:crypto";
import { OPENRIG_SENDER } from "../lib/pane-envelope.js";
import { resolveEscalationOwnerOfNode, type EscalationOwner } from "./escalation-owner.js";
import { currentTurnResultsWindow, projectTurnResults } from "./recent-turn-results.js";
import type { QueueRepository } from "./queue-repository.js";

type PendingEpisode = { readonly generation: string; readonly sequence: number; readonly at: string };
type Seat = { readonly nodeId: string; readonly sessionName: string; readonly runtime?: string | null };

/** Why a pending notice has not been written, in the words `rig ps` / `rig health` show. */
export type NoticeReason = "queue unavailable" | "no escalation owner" | "ambiguous escalation owner"
  | "escalation owner unavailable" | "delivery pending";

export function noticeReasonForOutcome(route: EscalationOwner, sessionName: string): NoticeReason {
  // The outcome names the failure before the missing owner does: ambiguous and unavailable both have
  // no owner, but a person reading the count needs the real reason, not "no escalation owner".
  if (route.outcome === "ambiguous") return "ambiguous escalation owner";
  if (route.outcome === "unavailable" || route.outcome === "cycle" || route.outcome === "unknown") {
    return "escalation owner unavailable";
  }
  if (!route.owner || route.owner === sessionName || route.outcome === "self" || route.outcome === "none") {
    return "no escalation owner";
  }
  return "delivery pending";
}

function hasPendingTable(db: QueueRepository["db"]): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'seat_turn_failure_notices_pending'").get());
}

/** The queue item one failure episode's notice takes: keyed on (node, generation, episode), so the
 *  delivered notice itself is the idempotency record a later reconstruction checks. */
export function turnFailureQitemId(nodeId: string, generation: string, episode: number): string {
  const key = createHash("sha256").update(JSON.stringify([nodeId, generation, episode])).digest("hex").slice(0, 24);
  return `qitem-seat-turn-failure-${key}`;
}

/**
 * Store one pending obligation per failure episode, read from the SAME projection `rig ps` /
 * `rig health` display. The episode is the merged one: whichever of the live report or the Pi
 * usage entry witnessed the first failure keys it, a live retry is not a final failure, and a
 * repeated read of the same episode keeps the one row. Delivery may later fail; the row stays.
 * Every episode the window still shows is re-recorded — ended ones too — because a notice whose
 * write failed after the failure row was stored must stay recoverable behind a later success;
 * reconstruction is idempotent: the pending row and the delivered qitem are both keyed on the
 * episode, so an episode never owes a second notice.
 */
export function recordFailureObligation(db: QueueRepository["db"], seat: Seat): void {
  if (!hasPendingTable(db)) return;
  const window = currentTurnResultsWindow(db, seat.nodeId, seat.runtime ?? null);
  if (!window.generation) return;
  const { failureEpisodes } = projectTurnResults(db, seat.nodeId, window.generation, window.bootAt ?? undefined);
  const delivered = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'queue_items'").get()
    ? db.prepare("SELECT 1 FROM queue_items WHERE qitem_id = ?") : null;
  for (const { episode, at } of failureEpisodes) {
    if (delivered?.get(turnFailureQitemId(seat.nodeId, window.generation, episode))) continue;
    db.prepare(`INSERT OR IGNORE INTO seat_turn_failure_notices_pending (node_id, generation, sequence, observed_at)
      VALUES (?, ?, ?, ?)`).run(seat.nodeId, window.generation, episode, at);
  }
}

/** Delivery is driven by the report paths and the queue's existing periodic sweep: retry every owed
 *  notice once, and record why each still-owed one could not be written. A failure does not block
 *  later episodes, so nothing waits behind the first one silently. */
export async function deliverPendingTurnFailureNotices(queue: QueueRepository, seat: Seat): Promise<void> {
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

export async function reconcilePendingTurnFailureNotices(queue: QueueRepository, seat: Seat): Promise<void> {
  recordFailureObligation(queue.db, seat);
  await deliverPendingTurnFailureNotices(queue, seat);
}

/** Every seat whose turn results can owe a notice. Used by the queue sweep, which has no request scope. */
export function turnFailureNoticeSeats(db: QueueRepository["db"]): Seat[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('seat_turn_results', 'seat_turn_failure_notices_pending')").get()) {
    return [];
  }
  return db.prepare(`SELECT DISTINCT n.id AS nodeId, n.runtime, s.session_name AS sessionName
    FROM nodes n
    JOIN sessions s ON s.id = (SELECT id FROM sessions WHERE node_id = n.id ORDER BY id DESC LIMIT 1)
    WHERE s.session_name IS NOT NULL AND (
      n.runtime IN ('pi', 'omp', 'omp-tui')
      OR EXISTS (SELECT 1 FROM seat_turn_results r WHERE r.node_id = n.id)
      OR EXISTS (SELECT 1 FROM seat_turn_failure_notices_pending p WHERE p.node_id = n.id)
    )`).all() as Seat[];
}

/** The queue sweep's reconciliation: no new loop, and a sweep with no turn-result tables is a no-op. */
export async function reconcilePendingTurnFailureNoticesForSeats(db: QueueRepository["db"], queue: QueueRepository): Promise<void> {
  for (const seat of turnFailureNoticeSeats(db)) {
    await reconcilePendingTurnFailureNotices(queue, seat);
  }
}

async function noticeTurnFailure(queue: QueueRepository, seat: Seat,
  episode: PendingEpisode): Promise<NoticeReason | "sent"> {
  const { nodeId, sessionName } = seat;
  const qitemId = turnFailureQitemId(nodeId, episode.generation, episode.sequence);
  if (queue.getById(qitemId)) return "sent";
  const route = resolveEscalationOwnerOfNode(queue.db, nodeId, sessionName, destination => queue.acceptsDestination(destination));
  if (!route.owner || route.owner === sessionName) return noticeReasonForOutcome(route, sessionName);
  if (!queue.acceptsDestination(route.owner)) return "escalation owner unavailable";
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
