import type { HubItem } from "./hub-client.js";

// How often a pass reads a hub item that it only watches: a take given back while its seat couldn't be woken (whose is it now?), and
// an answer waiting on a requester question (is the wait still reflected?). Each pass read them all, every 30 s, for as long as they
// stayed open, which could be days. Now an item read and found unchanged waits longer before the next read: 30 s, then 1, 2, 5 and
// 15 minutes; any change brings it back to 30 s. A change here (the question answered, the item taken) starts a new watch at once,
// since what's watched names it.

export const WATCH_STEPS_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000, 900_000];
const MAX_WATCHED = 10_000;

/** What a read of a watched hub item is compared by: what reporting acts on, and the hub's own change time when it gives one. */
export function hubFingerprint(...items: Array<HubItem | null | undefined>): string {
  return items.map((i) => i ? [i.state, i.claimedByConnection ?? "", i.blockedOn ?? "", i.closureReason ?? "", i.successor ?? "", i.updatedAt ?? ""].join("|") : "-").join("\n");
}

export class ReportWatch {
  private readonly watched = new Map<string, { step: number; nextAt: number; seen: string }>();

  /** Whether `key` is due for a read now: always, the first time. */
  due(key: string, now: number): boolean {
    const w = this.watched.get(key);
    return !w || now >= w.nextAt;
  }

  /** A read of `key` came back as `fingerprint`: unchanged, it waits one step longer; changed (or new), 30 s. */
  saw(key: string, fingerprint: string, now: number): void {
    const w = this.watched.get(key);
    const step = w && w.seen === fingerprint ? Math.min(w.step + 1, WATCH_STEPS_MS.length - 1) : 0;
    this.watched.delete(key);
    this.watched.set(key, { step, nextAt: now + WATCH_STEPS_MS[step]!, seen: fingerprint });
    // Bounded: the longest unseen go first (a Map keeps insertion order, and each read moves its key to the end).
    while (this.watched.size > MAX_WATCHED) this.watched.delete(this.watched.keys().next().value!);
  }

  /** Stop watching (a receipt settled). */
  forget(key: string): void { this.watched.delete(key); }

  get size(): number { return this.watched.size; }
}
