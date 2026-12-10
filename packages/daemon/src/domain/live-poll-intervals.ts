import { statSync } from "node:fs";
import { resolveSeatPollIntervalMs, SEAT_POLL_INTERVAL_KEY } from "./seat-activity-service.js";
import { resolveIdentityPollIntervalMs, IDENTITY_POLL_INTERVAL_KEY } from "./seat-identity-reconciler.js";
import { SettingsStore } from "./user-settings/settings-store.js";

/** How often the daemon checks whether config.json changed, so a saved poll setting applies within about a second. */
export const POLL_SETTINGS_CHECK_MS = 1000;

interface Poller {
  runningIntervalMs(): number | null;
  setPollIntervalMs(intervalMs: number): void;
}

type ReadSetting = () => { value: unknown; source?: string };
type ResolveInterval = (read: ReadSetting, warn: (message: string) => void) => number;

/**
 * Applies `daemon.seat_poll_interval_ms` and `daemon.identity_poll_interval_ms` to the running pollers without a daemon
 * restart. Once a second it checks config.json's size and modification time. When the file changed, it resolves both
 * settings the way the daemon start does (environment > config.json > default; a value outside the range keeps the
 * default, with a warning) and moves each poller whose cadence differs. The environment can't change under a running
 * daemon, so a saved value it masks changes nothing. A read that fails (config.json malformed, unreadable or caught
 * mid-write) keeps the running cadence, not the startup default, and is tried again at the next check. It's reported once,
 * and again only when the file or the failure changes; a read that works again after one says so. Other warnings come
 * once per change of the file, not every second.
 */
export function followPollIntervals(opts: {
  seat: Poller[];
  identity: Poller[];
  store?: Pick<SettingsStore, "resolveOne" | "configPath">;
  /** The file's identity for change detection; null when it can't be read (tried again at the next check). */
  fileStamp?: () => string | null;
  log?: (message: string) => void;
  warn?: (message: string) => void;
  checkMs?: number;
}): { check(): void; stop(): void } {
  const store = opts.store ?? new SettingsStore();
  const log = opts.log ?? ((message: string) => console.log(message));
  const warn = opts.warn ?? ((message: string) => console.warn(message));
  const fileStamp = opts.fileStamp ?? (() => {
    try {
      const st = statSync(store.configPath);
      return `${st.size}:${st.mtimeMs}`;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : null;
    }
  });
  let lastStamp: string | null = null;
  // The failure last reported, as the file stamp and the store's message, so each one is reported once.
  let reported: string | null = null;
  const cadence = (pollers: Poller[]): string => {
    const ms = pollers.map((poller) => poller.runningIntervalMs()).find((value) => value !== null);
    return ms === undefined || ms === null ? "their current cadence" : `${ms} ms`;
  };

  const follow =(key: string, resolve: ResolveInterval, pollers: Poller[], label: string): void => {
    const setting = store.resolveOne(key as never);
    const ms = resolve(() => setting, warn);
    for (const poller of pollers) {
      const was = poller.runningIntervalMs();
      if (was === null || was === ms) continue;
      poller.setPollIntervalMs(ms);
      log(`[${label}] ${key} is now ${ms} ms (was ${was} ms); applied from the next poll`);
    }
  };

  const check = (): void => {
    const stamp = fileStamp();
    if (stamp === null || stamp === lastStamp) return;
    try {
      follow(SEAT_POLL_INTERVAL_KEY, resolveSeatPollIntervalMs, opts.seat, "seat-activity");
      follow(IDENTITY_POLL_INTERVAL_KEY, resolveIdentityPollIntervalMs, opts.identity, "seat-identity");
      lastStamp = stamp;
      if (reported !== null) {
        reported = null;
        log("[poll settings] config.json can be read again; the poll settings follow it from now on");
      }
    } catch (err) {
      // Keep the running cadence and look again at the next check. The store's messages name the file and the problem,
      // never its contents.
      const reason = err instanceof Error ? err.message : String(err);
      if (`${stamp} ${reason}` !== reported) {
        reported = `${stamp} ${reason}`;
        warn(`[poll settings] config.json could not be read (${reason}); seat polls stay at ${cadence(opts.seat)} and `
          + `identity polls at ${cadence(opts.identity)} until it can`);
      }
    }
  };

  const timer = setInterval(check, opts.checkMs ?? POLL_SETTINGS_CHECK_MS);
  timer.unref?.();
  return { check, stop: () => clearInterval(timer) };
}
