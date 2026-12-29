import type { WorkItem } from "@openrig/work-rules/queue-decisions";
import type { QueueItem } from "./queue-repository.js";

/** The queue_items columns a WorkItem is made of. A caller that needs only the shared rules' inputs reads these, not a
 *  full QueueItem with its delivery, owner-notification and waiting views. */
export const WORK_ITEM_COLUMNS = "qitem_id, state, source_session, destination_session, body, blocked_on, closure_reason, closure_target, handed_off_to, handed_off_from";

/** One row of WORK_ITEM_COLUMNS. */
export interface WorkItemRow {
  qitem_id: string; state: string; source_session: string; destination_session: string; body: string | null; blocked_on: string | null;
  closure_reason: string | null; closure_target: string | null; handed_off_to: string | null; handed_off_from: string | null;
}

/** The same record workItemOf makes, from those columns. */
export function workItemOfRow(row: WorkItemRow): WorkItem {
  return {
    id: row.qitem_id, state: row.state as WorkItem["state"], source: row.source_session, destination: row.destination_session, body: row.body ?? "",
    blockedOn: row.blocked_on, closureReason: row.closure_reason, closureTarget: row.closure_target,
    handedOffTo: row.handed_off_to, handedOffFrom: row.handed_off_from, claimedBy: null,
  };
}

/** A queue row as the shared work rules read it. The daemon records no claimant: only the destination can claim. */
export function workItemOf(row: QueueItem): WorkItem {
  return {
    id: row.qitemId, state: row.state, source: row.sourceSession, destination: row.destinationSession, body: row.body,
    blockedOn: row.blockedOn, closureReason: row.closureReason, closureTarget: row.closureTarget,
    handedOffTo: row.handedOffTo, handedOffFrom: row.handedOffFrom, claimedBy: null,
  };
}
