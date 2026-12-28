// #5537: what counts as a usable usage reading, shared by the host rollup and the usage windows.

/** A reading is too old to claim current capacity after this (Ops' openrig.subscription-usage.v1 rule). */
export const USAGE_FRESH_FOR_MS = 15 * 60_000;
/** An observation up to this far in the future is clock skew within tolerance (same rule). */
export const USAGE_CLOCK_TOLERANCE_MS = 60_000;

/** A used percentage says something only from 0 to 100. Anything else is unknown: never room left, and never a limit. */
export function isReadablePercent(value: number | null | undefined): value is number {
  return typeof value === "number" && value >= 0 && value <= 100;
}

/** A provider's reset in epoch seconds. A reported value that can't be read is marked, so it isn't taken for a window
 *  without a reset; the value itself isn't kept. */
export function resetFromEpochSeconds(value: unknown): { resetsAt: string | null; resetUnreadable?: true } {
  if (value === null || value === undefined) return { resetsAt: null };
  if (typeof value !== "number" || !(value >= 0 && value <= 8_640_000_000_000)) return { resetsAt: null, resetUnreadable: true };
  return { resetsAt: new Date(value * 1000).toISOString() };
}

/** Why a reported value isn't read, with the value as it came. */
export const unreadablePercentReason = (value: unknown): string => `reported ${String(value)}, not a percentage from 0 to 100`;
export const unreadableResetReason = (value: unknown): string => `reported a reset time that can't be read: ${JSON.stringify(value)}`;
