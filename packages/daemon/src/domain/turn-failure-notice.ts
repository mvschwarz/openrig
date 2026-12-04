import { createHash } from "node:crypto";
import { OPENRIG_SENDER } from "../lib/pane-envelope.js";
import { resolveEscalationOwnerOfNode } from "./escalation-owner.js";
import type { QueueRepository } from "./queue-repository.js";

export async function noticeTurnFailure(queue: QueueRepository, seat: { nodeId: string; sessionName: string },
  episode: { generation: string; sequence: number; at: string }): Promise<void> {
  const { nodeId, sessionName } = seat;
  const key = createHash("sha256").update(JSON.stringify([nodeId, episode.generation, episode.sequence])).digest("hex").slice(0, 24);
  const qitemId = `qitem-seat-turn-failure-${key}`;
  if (queue.getById(qitemId)) return;
  const route = resolveEscalationOwnerOfNode(queue.db, nodeId, sessionName, destination => queue.acceptsDestination(destination));
  if (!route.owner || route.owner === sessionName || !queue.acceptsDestination(route.owner)) return;
  await queue.create({ qitemId, sourceSession: OPENRIG_SENDER, destinationSession: route.owner, wakeTrigger: "openrig",
    summary: `Turn failure at ${sessionName}`, tags: ["seat-turn-failure"],
    body: `${sessionName} reported a terminal failure (observed ${episode.at}). Inspect its recent turn results with rig ps --nodes or rig health --seat ${nodeId}. This notice did not stop the seat, pause redelivery, or change pending work.`,
  });
}
