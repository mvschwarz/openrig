import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Waits until the daemon's heartbeat worker has written once (fixtures/heartbeat-interleaving.cjs marks it). The race
 * needs that worker writing: arming earlier lets a slow start, or a heartbeat still on the main thread, which the paused
 * daemon can't run, read as the transaction's own failure.
 */
export async function heartbeatWorkerWriting(control: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(join(control, "worker-beat"))) {
    if (Date.now() > deadline) throw new Error(`the daemon's heartbeat worker didn't write within ${timeoutMs} ms, so the race couldn't be set up`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
