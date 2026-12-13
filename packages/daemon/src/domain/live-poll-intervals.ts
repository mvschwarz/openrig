import { closeSync, openSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolveSeatPollIntervalMs, SEAT_POLL_INTERVAL_KEY } from "./seat-activity-service.js";
import { resolveIdentityPollIntervalMs, IDENTITY_POLL_INTERVAL_KEY } from "./seat-identity-reconciler.js";
import { SettingsStore } from "./user-settings/settings-store.js";

/** How often the daemon checks whether config.json changed, so a saved poll setting applies within about a second. */
export const POLL_SETTINGS_CHECK_MS = 1000;
/** Config files at or below this size also get a content check; larger files keep stat-based detection. */
const CONTENT_CHECK_BYTES = 64 * 1024;

interface Poller {
  runningIntervalMs(): number | null;
  setPollIntervalMs(intervalMs: number): void;
}

type ReadSetting = () => { value: unknown; source?: string };
type ResolveInterval = (read: ReadSetting, warn: (message: string) => void) => number;

/**
 * Applies `daemon.seat_poll_interval_ms` and `daemon.identity_poll_interval_ms` to the running pollers without a daemon
 * restart. Once a second it checks config.json's size and modification time, plus its content up to 64 KiB so equal-size
 * edits within one timestamp tick are detected. Larger files keep stat-only detection. When the file changed, it resolves both
 * settings the way the daemon start does (environment > config.json > default; a value outside the range keeps the
 * default, with a warning) and moves each poller whose cadence differs. The environment can't change under a running
 * daemon, so a saved value it masks changes nothing. A read that fails (config.json malformed, unreadable, caught
 * mid-write, or not even checkable because its folder can't be searched) keeps the running cadence, not the startup
 * default, and is tried again at the next check. It's reported once, and again only when the file or the failure changes;
 * a read that works again after one says so. Other warnings come once per change of the file, not every second.
 */
export function followPollIntervals(opts: {
  seat: Poller[];
  identity: Poller[];
  store?: Pick<SettingsStore, "resolveOne" | "configPath">;
  /** The file's identity for change detection. It throws, or returns null, when the file can't be checked; that's reported
   *  like a failed read and tried again at the next check. */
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
      const stamp = `${st.size}:${st.mtimeMs}`;
      if (st.size > CONTENT_CHECK_BYTES) return stamp;
      const fd = openSync(store.configPath, "r");
      try {
        // One extra byte detects growth past the budget between stat and read, without reading the whole large file.
        const content = Buffer.alloc(CONTENT_CHECK_BYTES + 1);
        let size = 0;
        while (size < content.length) {
          const read = readSync(fd, content, size, content.length - size, null);
          if (read === 0) break;
          size += read;
        }
        if (size > CONTENT_CHECK_BYTES) return stamp;
        return `${stamp}:${createHash("sha256").update(content.subarray(0, size)).digest("hex")}`;
      } finally { closeSync(fd); }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
      throw err;
    }
  });
  let lastStamp: string | null = null;
  // The failure last reported, as the file stamp and the store's message (or "stat" and the check's own error when the
  // file couldn't be checked), so each one is reported once.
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

  // Keep the running cadence and look again at the next check. The messages name the file and the problem, never its
  // contents; `key` says which failure this is, so each one is reported once.
  const report = (key: string, reason: string): void => {
    if (key === reported) return;
    reported = key;
    warn(`[poll settings] config.json could not be read (${reason}); seat polls stay at ${cadence(opts.seat)} and `
      + `identity polls at ${cadence(opts.identity)} until it can`);
  };
  const readable = (): void => {
    if (reported === null) return;
    reported = null;
    log("[poll settings] config.json can be read again; the poll settings follow it from now on");
  };
  const reasonOf = (err: unknown): string => err instanceof Error ? err.message : String(err);

  const check = (): void => {
    let stamp: string | null;
    try {
      stamp = fileStamp();
    } catch (err) {
      report(`stat ${reasonOf(err)}`, reasonOf(err));
      return;
    }
    if (stamp === null) {
      report("stat", "its size and modification time could not be read");
      return;
    }
    if (stamp === lastStamp) {
      // Checkable again and unchanged since its last good read: the settings in force are still the file's.
      if (reported?.startsWith("stat")) readable();
      return;
    }
    try {
      follow(SEAT_POLL_INTERVAL_KEY, resolveSeatPollIntervalMs, opts.seat, "seat-activity");
      follow(IDENTITY_POLL_INTERVAL_KEY, resolveIdentityPollIntervalMs, opts.identity, "seat-identity");
      lastStamp = stamp;
      readable();
    } catch (err) {
      report(`${stamp} ${reasonOf(err)}`, reasonOf(err));
    }
  };

  const timer = setInterval(check, opts.checkMs ?? POLL_SETTINGS_CHECK_MS);
  timer.unref?.();
  return { check, stop: () => clearInterval(timer) };
}
