/** At most `size` scans run at once on this daemon; a further one waits for a slot up to `waitMs`, then is told no. A record scan is
 *  CPU-bound for up to about 2 s (the record routes' `find`), so a few people searching big records at once never take every core. */
export function createScanSlots(size: number, waitMs: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return {
    /** -> a release function (call it once, when the scan ends), or null when no slot came free within waitMs. */
    async take(): Promise<(() => void) | null> {
      const release = () => {
        active--;
        const next = waiting.shift();
        if (next) next();
      };
      if (active < size) {
        active++;
        return release;
      }
      return new Promise((resolve) => {
        const go = () => {
          clearTimeout(timer);
          active++;
          resolve(release);
        };
        const timer = setTimeout(() => {
          const i = waiting.indexOf(go);
          if (i >= 0) waiting.splice(i, 1);
          resolve(null);
        }, waitMs);
        waiting.push(go);
      });
    },
    get active() { return active; },
    get waiting() { return waiting.length; },
  };
}
