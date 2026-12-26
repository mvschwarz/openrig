// A daemon whose default bind found no Tailscale address when it started listens on loopback only. That is the usual case
// for a daemon an OS manager starts at boot (`rig daemon startup on`): a systemd user unit can't order itself after the
// system's network or tailscaled, and a launchd agent can start before Tailscale does. This watch adds the tailnet listener
// once an address appears, as the start would have, so the daemon doesn't stay loopback-only until someone restarts it.

export interface TailnetWatch {
  /** Checks once now (the interval calls it too). Resolves when that check is done. */
  tick(): Promise<void>;
  stop(): void;
}

/** Every `intervalMs`, while no tailnet listener was added: `detect()` the Tailscale address and, when there is one,
 *  `listen()` on it. A listen that fails is logged once per reason and tried again on the next check, never the exit a
 *  failed bind takes at start: the daemon is already serving on loopback. */
export function watchForTailnet(input: {
  detect: () => string | null;
  listen: (host: string) => Promise<void>;
  log: (line: string) => void;
  intervalMs?: number;
  setInterval?: (run: () => void, ms: number) => { unref?: () => void };
  clearInterval?: (timer: { unref?: () => void }) => void;
}): TailnetWatch {
  const intervalMs = input.intervalMs ?? 30_000;
  const every = input.setInterval ?? ((run, ms) => setInterval(run, ms));
  const clear = input.clearInterval ?? ((timer) => clearInterval(timer as ReturnType<typeof setInterval>));
  let busy = false;
  let done = false;
  let lastFailure: string | undefined;
  const timer = every(() => { void tick(); }, intervalMs);
  timer.unref?.();
  async function tick(): Promise<void> {
    if (busy || done) return;
    let host: string | null;
    try { host = input.detect(); } catch { host = null; }
    if (!host) return;
    busy = true;
    try {
      await input.listen(host);
      done = true;
      clear(timer);
    } catch (error) {
      const why = (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error));
      if (why !== lastFailure) input.log(`[bind] The tailnet address ${host} appeared, but its listener couldn't bind (${why}); trying again every ${intervalMs / 1000} s.`);
      lastFailure = why;
    } finally {
      busy = false;
    }
  }
  return { tick, stop: () => { done = true; clear(timer); } };
}
