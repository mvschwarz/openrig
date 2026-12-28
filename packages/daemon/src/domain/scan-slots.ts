/** At most `size` scans run at once on this daemon; a further one waits for a slot up to `waitMs`, then is told no. A record scan is
 *  CPU-bound for up to about 2 s (the record routes' `find`), so a few people searching big records at once never take every core.
 *  At most `maxWaiting` wait at once (any more are told no at once), and a waiter whose reader has gone (its signal aborted) leaves the
 *  line, so an abandoned request never takes a slot from another conversation's search. */
export function createScanSlots(size: number, waitMs: number, maxWaiting = size * 4) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return {
    /** -> a release function (call it once, when the scan ends), or null when no slot came free within waitMs, the line is full, or the
     *  signal aborted first. */
    async take(signal?: AbortSignal): Promise<(() => void) | null> {
      const release = () => {
        active--;
        const next = waiting.shift();
        if (next) next();
      };
      if (signal?.aborted) return null;
      if (active < size) {
        active++;
        return release;
      }
      if (waiting.length >= maxWaiting) return null;
      return new Promise((resolve) => {
        const leave = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", leave);
          const i = waiting.indexOf(go);
          if (i >= 0) waiting.splice(i, 1);
          resolve(null);
        };
        const go = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", leave);
          active++;
          resolve(release);
        };
        const timer = setTimeout(leave, waitMs);
        signal?.addEventListener("abort", leave, { once: true });
        waiting.push(go);
      });
    },
    get active() { return active; },
    get waiting() { return waiting.length; },
  };
}
