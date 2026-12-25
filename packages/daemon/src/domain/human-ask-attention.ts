import type { QueueRepository, QueueItem } from "./queue-repository.js";
import { isHumanSeatSessionRef } from "./session-name.js";

/** Shared queue attention membership; projection and delivery details remain with each reader. `seats`: only those seats'
 *  questions (a network member's room: an ask one of them sent, or a row one of them holds parked), read before the
 *  1,000-row bound, so other seats' questions never fill it. */
export function humanAskAttention(queue: QueueRepository, opts: { seats?: readonly string[] } = {}) {
  const rows = queue.listAttention({ limit: 1001, includeWaiting: false, ...(opts.seats ? { questionsOf: opts.seats } : {}) });
  const bounded = rows.slice(0, 1000);
  const asked = new Set(bounded.filter(q => queue.isCurrentHumanAsk(q.qitemId)).map(q => q.qitemId));
  const current = bounded.filter(q => isHumanSeatSessionRef(q.destinationSession) || asked.has(q.qitemId)
    || q.state === "blocked" && isHumanSeatSessionRef(q.blockedOn ?? "")
    // A team's question in the person's own conversation: theirs in both places until one answer settles it.
    || queue.isOpenConversationQuestion(q));
  return { current, asked, partial: rows.length >= 1001 };
}

/** This job handles structured human asks only, with the existing whole-thread answer semantics. */
export function appAskUnsupported(queue: QueueRepository, item: QueueItem): string | null {
  if (item.contentErasedAt) return "source_unavailable";
  if (!queue.isPersonAddress(item.destinationSession) || queue.isSharedChannel(item.destinationSession)
    || item.humanIntent === "update" || !item.humanQuestions?.length || item.evidenceRef?.startsWith("pair-request:")) return "unsupported_request_kind";
  if (item.state !== "pending") return "request_not_pending";
  return null;
}
