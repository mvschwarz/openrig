import type { SettingsStore } from "./user-settings/settings-store.js";

export const SLOW_OPERATIONS_MAX_BYTES_KEY = "daemon.slow_operations_max_bytes";
export const SLOW_OPERATIONS_BACKUPS_KEY = "daemon.slow_operations_backups";

/**
 * The slow-operation log's size and backup count as configured, read once when the daemon starts its recorder. The
 * settings store already drops a value that isn't valid (with its own notice) and answers the default; a read that
 * fails outright leaves that value to the recorder's default, with a notice, and keeps the other one. The recorder
 * checks both again (resolveSlowOpRetention).
 */
export function readSlowOpRetention(
  store: Pick<SettingsStore, "resolveOne">,
  notice: (message: string) => void = (message) => console.error(message),
): { maxBytes?: number; rotationCount?: number } {
  const read = (key: typeof SLOW_OPERATIONS_MAX_BYTES_KEY | typeof SLOW_OPERATIONS_BACKUPS_KEY): number | undefined => {
    try {
      const value = store.resolveOne(key).value;
      return typeof value === "number" ? value : undefined;
    } catch (error) {
      notice(`[slow-operation] could not read ${key} (${error instanceof Error ? error.message : String(error)}); using its default`);
      return undefined;
    }
  };
  return { maxBytes: read(SLOW_OPERATIONS_MAX_BYTES_KEY), rotationCount: read(SLOW_OPERATIONS_BACKUPS_KEY) };
}
