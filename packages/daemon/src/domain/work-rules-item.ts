import type { WorkItem } from "@openrig/work-rules/queue-decisions";
import type { QueueItem } from "./queue-repository.js";

/** A queue row as the shared work rules read it. The daemon records no claimant: only the destination can claim. */
export function workItemOf(row: QueueItem): WorkItem {
  return {
    id: row.qitemId, state: row.state, source: row.sourceSession, destination: row.destinationSession, body: row.body,
    blockedOn: row.blockedOn, closureReason: row.closureReason, closureTarget: row.closureTarget,
    handedOffTo: row.handedOffTo, handedOffFrom: row.handedOffFrom, claimedBy: null,
  };
}
