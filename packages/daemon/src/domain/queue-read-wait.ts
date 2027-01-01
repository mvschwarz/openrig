import type { EventBus } from "./event-bus.js";
import type { QueueItem, QueueRepository } from "./queue-repository.js";

/** Each open queue wait (a read waiting on its row, an inbox wait), as how to answer it now. */
const openQueueWaits = new Set<() => void>();
let daemonStopping = false;

/** The daemon is stopping: every open queue wait answers now with what's there, and one that starts from now on answers
 *  at once. An open wait holds its HTTP request, so without this shutdown's connections phase waits out the whole
 *  budget and the waiting caller's connection is cut instead of answered. */
export function answerOpenQueueWaits(): void {
  daemonStopping = true;
  for (const answer of [...openQueueWaits]) answer();
}

/** Track an open wait until it settles; `answer` ends it now with what's there. */
export function trackQueueWait(answer: () => void): () => void {
  openQueueWaits.add(answer);
  return () => { openQueueWaits.delete(answer); };
}

/** Whether a wait starting now should answer at once (the daemon is stopping). */
export function queueWaitsEnded(): boolean {
  return daemonStopping;
}

/** A read waits only while its own item remains actionable; a claim or progress note is not an answer. */
export function waitForQueueItem(repo: QueueRepository, bus: EventBus, qitemId: string, seconds: number,
  signal: AbortSignal): Promise<{ item: QueueItem | null; filingTransitionId: number | null; parked: boolean; waited?: { outcome: "timeout"; seconds: number } }> {
  // The item's filing version is read beside the item, in the same step, so the two always describe one moment: a write that lands
  // before the caller resumes can't pair these tags with a later version.
  if (seconds === 0 || queueWaitsEnded()) return Promise.resolve({ item: repo.getById(qitemId), filingTransitionId: repo.filingTransitionId(qitemId), parked: false });
  return new Promise((resolve, reject) => {
    let parked = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe = () => {};
    const untrack = trackQueueWait(() => read(true));
    const cleanup = () => {
      clearTimeout(timer);
      unsubscribe();
      untrack();
      signal.removeEventListener("abort", abort);
    };
    const abort = () => { cleanup(); reject(signal.reason ?? new Error("Queue read canceled")); };
    const read = (timedOut = false) => {
      try {
        const item = repo.getById(qitemId);
        const filingTransitionId = repo.filingTransitionId(qitemId);
        const active = item?.state === "pending" || item?.state === "in-progress";
        if (active && !timedOut) {
          parked = true;
          return;
        }
        cleanup();
        resolve({ item, filingTransitionId, parked, ...(active && timedOut ? { waited: { outcome: "timeout" as const, seconds } } : {}) });
      } catch (error) { cleanup(); reject(error); }
    };
    // Subscribe before the first read: completion between the two cannot be lost.
    // Read the authoritative row, never infer its state from an event's payload.
    unsubscribe = bus.subscribe(event => { if ("qitemId" in event && event.qitemId === qitemId) read(); });
    timer = setTimeout(() => read(true), seconds * 1000);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort(); else read();
  });
}

/** A conversation reads its next unconfirmed question on native queue events, without polling or consuming answers. */
export function waitForAnswerConversation(conversation: import("./queue-answer-conversation.js").QueueAnswerConversation,
  bus: EventBus, seconds: number, signal: AbortSignal) {
  const read = () => conversation.next();
  type Result = ReturnType<typeof read> | { conversationId: string; outcome: "timeout" | "interrupted" };
  return new Promise<Result>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe = () => {};
    let untrack = () => {};
    const cleanup = () => { clearTimeout(timer); unsubscribe(); untrack(); signal.removeEventListener("abort", abort); };
    const abort = () => { cleanup(); reject(signal.reason ?? new Error("Conversation wait canceled")); };
    const check = (end?: "timeout" | "interrupted") => {
      try {
        const result = read();
        if (result.outcome === "waiting" && seconds > 0 && !end) return;
        cleanup();
        resolve(result.outcome === "waiting" && end ? { conversationId: result.conversationId, outcome: end } : result);
      } catch (error) { cleanup(); reject(error); }
    };
    unsubscribe = bus.subscribe(event => {
      try { if (conversation.acceptsEvent(event)) check(); }
      catch (error) { cleanup(); reject(error); }
    });
    untrack = trackQueueWait(() => check("interrupted"));
    timer = setTimeout(() => check("timeout"), seconds * 1000);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort(); else check(seconds > 0 && queueWaitsEnded() ? "interrupted" : undefined);
  });
}
