import { createHash } from "node:crypto";
import { OPENRIG_SENDER } from "../lib/pane-envelope.js";
import { resolveEscalationOwnerOfNode } from "./escalation-owner.js";
import type { QueueRepository } from "./queue-repository.js";

type PendingEpisode = { readonly generation: string; readonly sequence: number; readonly at: string };

export async function deliverPendingTurnFailureNotices(queue: QueueRepository, seat: { nodeId: string; sessionName: string }): Promise<void> {
  const pending = queue.db.prepare(`SELECT generation, sequence, observed_at AS at
    FROM seat_turn_failure_notices_pending WHERE node_id = ? ORDER BY observed_at, generation, sequence`);
  const delivered = queue.db.prepare(`DELETE FROM seat_turn_failure_notices_pending WHERE node_id = ? AND generation = ? AND sequence = ?`);
  for (const episode of pending.all(seat.nodeId) as PendingEpisode[]) {
    if (!await noticeTurnFailure(queue, seat, episode)) return;
    delivered.run(seat.nodeId, episode.generation, episode.sequence);
  }
}

async function noticeTurnFailure(queue: QueueRepository, seat: { nodeId: string; sessionName: string },
  episode: PendingEpisode): Promise<boolean> {
  const { nodeId, sessionName } = seat;
  const key = createHash("sha256").update(JSON.stringify([nodeId, episode.generation, episode.sequence])).digest("hex").slice(0, 24);
  const qitemId = `qitem-seat-turn-failure-${key}`;
  if (queue.getById(qitemId)) return true;
  const route = resolveEscalationOwnerOfNode(queue.db, nodeId, sessionName, destination => queue.acceptsDestination(destination));
  if (!route.owner || route.owner === sessionName || !queue.acceptsDestination(route.owner)) return false;
  await queue.create({ qitemId, sourceSession: OPENRIG_SENDER, destinationSession: route.owner, wakeTrigger: "openrig",
    summary: `Turn failure at ${sessionName}`, tags: ["seat-turn-failure"],
    body: `${sessionName} reported a terminal failure (observed ${episode.at}). Inspect its recent turn results with rig ps --nodes or rig health --seat ${nodeId}. This notice did not stop the seat, pause redelivery, or change pending work.`,
  });
  return true;
}
