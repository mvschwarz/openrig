import type { EventBus } from "./event-bus.js";
import type { QueueRepository } from "./queue-repository.js";
import { queueWaitsEnded, trackQueueWait } from "./queue-read-wait.js";
import { lastMeaningfulTransitionMany } from "./queue-waiting.js";
import { STREAM_INTAKE_TAG } from "./stream-intake.js";

/** One row of new work, as the waiter needs it to decide and claim: never its body (read it with rig queue show). */
export interface InboxWork {
  qitemId: string;
  sourceSession: string;
  /** The address the row names: the seat's own, or another current address of it (an attached seat's physical name). */
  destinationSession: string;
  summary: string | null;
  priority: string;
  tsCreated: string;
  tags: string[] | null;
}

export interface InboxWaitResult {
  seat: string;
  /** Pending rows addressed to the seat that changed after `since` (all of them, with no `since`), oldest first. */
  items: InboxWork[];
  /** Pass as `since` next time: the latest queue change this answer saw. Rows that change after it are new then. */
  cursor: number;
  /** "work": items is non-empty. "timeout": nothing new arrived in `seconds`. */
  outcome: "work" | "timeout";
  seconds: number;
}

/** The seat's new work: pending rows addressed to it whose latest change is past the cursor, and the cursor now. One read
 *  of the queue's own tables, so a row and the cursor can't disagree. A claimed row is in progress, so it isn't new work.
 *  A change is what the wake ladder and the stuck sweep count as one (lastMeaningfulTransition): OpenRig's own delivery
 *  bookkeeping on the row, such as a wake attempt's note, doesn't make unchanged work new again. */
export function readInboxWork(repo: QueueRepository, seat: string, since: number | null): { items: InboxWork[]; cursor: number } {
  const db = repo.db;
  // The seat's current addresses, as list and claim read them, so work addressed to an attached seat's physical name counts.
  const addresses = repo.sessionAddresses(seat);
  // Not deferred: getById's waiting view runs seat-activity arbitration, which can emit an event.
  return db.transaction(() => {
    const cursor = (db.prepare("SELECT COALESCE(MAX(transition_id), 0) AS id FROM queue_transitions").get() as { id: number }).id;
    const pending = db.prepare(`
      SELECT q.qitem_id AS id FROM queue_items q
       WHERE q.destination_session IN (${addresses.map(() => "?").join(",")}) AND q.state = 'pending'
       ORDER BY q.ts_created, q.qitem_id`).all(...addresses) as Array<{ id: string }>;
    let ids = pending;
    if (since !== null) {
      // Folded stream observations change inbox work without counting as a seat's progress.
      const changed = lastMeaningfulTransitionMany(db, pending.map(({ id }) => id), { inboxIntakeTag: STREAM_INTAKE_TAG });
      ids = pending.filter(({ id }) => (changed.get(id)?.id ?? 0) > since);
    }
    // A row a transfer relinquished to another host stays pending here behind its fence, and a claim of it is refused
    // (qitem_fenced), so it isn't this seat's work, as dispatch doesn't count it either.
    const items = ids.flatMap(({ id }) => {
      const item = repo.transferFence(id) ? undefined : repo.getById(id);
      return item ? [{ qitemId: item.qitemId, sourceSession: item.sourceSession, destinationSession: item.destinationSession,
        summary: item.summary ?? null, priority: item.priority, tsCreated: item.tsCreated, tags: item.tags ?? null }] : [];
    });
    return { items, cursor };
  })();
}

/** A seat counts as listening for this long after it last read its own queue (a wait, or a list of its inbox). Each wait
 *  records that read when it starts and when it answers, so a seat that keeps calling waits of 45 seconds or less stays
 *  listening. It's reporting only: never a claim, a pickup or a hold. */
export const LISTENING_GRACE_MS = 2 * 60_000;

/** Whether anything can hear new work addressed to a seat right now, as a fact for a create's receipt and a pending row's
 *  show. `listening` is null when the record of its queue reads can't be read: unknown, never "no". */
export interface DestinationReachability {
  code: "destination_reachability";
  destinationSession: string;
  listening: boolean | null;
  lastCheckInAt: string | null;
  /** "none": positive evidence that no wake can land now (no transport, a shell or TUI, a stopped session). Otherwise one
   *  may, and the row's wake receipt says whether it did. */
  wakeReceiver: "none" | "possible";
  message: string;
}

export function destinationReachability(repo: QueueRepository, seat: string, now: Date = new Date()): DestinationReachability {
  const checkIn = repo.lastInboxCheckIn(seat);
  const lastCheckInAt = checkIn.state === "seen" ? checkIn.at : null;
  const listening = checkIn.state === "unknown" ? null
    : lastCheckInAt !== null && now.getTime() - Date.parse(lastCheckInAt) <= LISTENING_GRACE_MS;
  const wakeReceiver = repo.noWakeReceiverNow(seat) ? "none" as const : "possible" as const;
  const lastRead = lastCheckInAt ? `it last read its own queue at ${lastCheckInAt}` : "no read of its own queue is recorded here";
  const message = listening === true
    ? `${seat} is listening: it read its own queue at ${lastCheckInAt}, within the last 2 minutes. Listening isn't a pickup; its claim is.`
    : wakeReceiver === "none"
      ? listening === null
        ? `No wake can reach ${seat} now, and whether it's listening isn't known (its queue reads can't be read). The work waits until it next reads its queue.`
        : `Nothing can hear this now: no wake can reach ${seat} (no running agent pane or wake trigger), and it isn't listening (${lastRead}). The work waits until it next reads its queue.`
      : listening === null
        ? `Whether ${seat} is listening isn't known (its queue reads can't be read). A wake can still reach it; the row's wake receipt says whether one did.`
        : `${seat} isn't listening (${lastRead}). A wake can still reach it; the row's wake receipt says whether one did.`;
  return { code: "destination_reachability", destinationSession: seat, listening, lastCheckInAt, wakeReceiver, message };
}

/** Wait up to `seconds` for new work addressed to `seat`, then answer: the work, or that nothing new arrived, with a cursor
 *  for the next call. Already-pending work answers at once on a call with no cursor. It subscribes to queue changes before
 *  its first read, so work that lands between the read and the wait can't be missed, and it reads the queue itself, never
 *  an event's payload. An open wait is listening, not a pickup: the caller claims what it takes. */
export function waitForInboxWork(repo: QueueRepository, bus: EventBus, seat: string | (() => string), since: number | null, seconds: number,
  signal: AbortSignal): Promise<InboxWaitResult> {
  // A daemon that's stopping answers with what's there now (answerOpenQueueWaits).
  if (queueWaitsEnded()) seconds = 0;
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe = () => {};
    let settled = false;
    const untrack = trackQueueWait(() => read(true));
    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      untrack();
      signal.removeEventListener("abort", abort);
    };
    const abort = () => { if (settled) return; cleanup(); reject(signal.reason ?? new Error("Inbox wait canceled")); };
    const read = (timedOut = false) => {
      if (settled) return;
      try {
        const address = typeof seat === "string" ? seat : seat();
        const { items, cursor } = readInboxWork(repo, address, since);
        if (items.length === 0 && !timedOut && seconds > 0) return;
        cleanup();
        resolve({ seat: address, items, cursor, outcome: items.length ? "work" : "timeout", seconds });
      } catch (error) { cleanup(); reject(error); }
    };
    unsubscribe = bus.subscribe((event) => { if ("qitemId" in event) read(); });
    if (seconds > 0) timer = setTimeout(() => read(true), seconds * 1000);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort(); else read();
  });
}
