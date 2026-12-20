import type { QueueRepository, QueueItem } from "./queue-repository.js";
import { isHumanSeatSessionRef } from "./session-name.js";

/** Shared queue attention membership; projection and delivery details remain with each reader. `seats`: only those seats'
 *  questions (a network member's room: an ask one of them sent, or a row one of them holds parked), read before the
 *  1,000-row bound, so other seats' questions never fill it. */
export function humanAskAttention(queue: QueueRepository, opts: { seats?: readonly string[]; offset?: number; oldestFirst?: boolean } = {}) {
  const rows = queue.listAttention({ limit: 1001, includeWaiting: false, ...(opts.seats ? { questionsOf: opts.seats } : {}),
    ...(opts.offset ? { offset: opts.offset } : {}), ...(opts.oldestFirst ? { oldestFirst: true } : {}) });
  const bounded = rows.slice(0, 1000);
  const asked = new Set(bounded.filter(q => queue.isCurrentHumanAsk(q.qitemId)).map(q => q.qitemId));
  const current = bounded.filter(q => isHumanSeatSessionRef(q.destinationSession) || asked.has(q.qitemId)
    || q.state === "blocked" && isHumanSeatSessionRef(q.blockedOn ?? "")
    // A team's question in the person's own conversation: theirs in both places until one answer settles it.
    || queue.isOpenConversationQuestion(q));
  return { current, asked, partial: rows.length >= 1001 };
}

/** Startup numbers every waiting ask, oldest first, without loading an unbounded queue into memory. Numbering changes only tags,
 * so the attention order and the next page's offset stay unchanged. Normal display reads keep their 1,000-card bound. */
export function assignWaitingAskReferences(queue: QueueRepository): number {
  let assigned = 0;
  for (let offset = 0; ; offset += 1000) {
    const page = humanAskAttention(queue, { offset, oldestFirst: true });
    assigned += queue.assignRefs(page.current.map((q) => q.qitemId));
    if (!page.partial) return assigned;
  }
}

/** This job handles structured human asks only, with the existing whole-thread answer semantics. */
export function appAskUnsupported(queue: QueueRepository, item: QueueItem): string | null {
  if (item.contentErasedAt) return "source_unavailable";
  if (!queue.isPersonAddress(item.destinationSession) || queue.isSharedChannel(item.destinationSession)
    || item.humanIntent === "update" || !item.humanQuestions?.length || item.evidenceRef?.startsWith("pair-request:")) return "unsupported_request_kind";
  if (item.state !== "pending") return "request_not_pending";
  return null;
}
