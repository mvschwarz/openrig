export const QUEUE_WAIT_MAX_SECONDS_KEY = "daemon.queue_wait_max_seconds";
export const DEFAULT_QUEUE_WAIT_MAX_SECONDS = 50;
export const QUEUE_WAIT_REQUEST_MARGIN_MS = 5_000;
// The daemon's timer and the MCP request deadline must fit in a Node timer.
export const MAX_QUEUE_WAIT_SECONDS = Math.floor((2 ** 31 - 1 - QUEUE_WAIT_REQUEST_MARGIN_MS) / 1_000);

export function isQueueWaitCeiling(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value)
    && value >= DEFAULT_QUEUE_WAIT_MAX_SECONDS && value <= MAX_QUEUE_WAIT_SECONDS;
}

export function validateQueueWaitCeiling(raw: string, value: unknown): void {
  if (!/^\d+$/.test(raw.trim()) || !isQueueWaitCeiling(value)) {
    throw new Error(`Invalid value for ${QUEUE_WAIT_MAX_SECONDS_KEY}: must be a whole number of seconds in [${DEFAULT_QUEUE_WAIT_MAX_SECONDS}, ${MAX_QUEUE_WAIT_SECONDS}], got "${raw}"`);
  }
}
