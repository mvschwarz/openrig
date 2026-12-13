import { readFileSync } from "node:fs";
import { writeTextAtomically } from "../atomic-text-write.js";

export function requestCancel(path: string, processStart: string): void {
  writeTextAtomically(path, JSON.stringify({ processStart }), "ACP cancel request");
}

/** Windows cannot deliver a catchable SIGINT to another Node process. Poll only
 * this run's private request file, bound to the recorded process start identity. */
export function watchCancelRequest(path: string, processStart: string | undefined, cancel: () => void): () => void {
  let requested = false;
  const timer = setInterval(() => {
    if (requested || processStart === undefined) return;
    let request: { processStart?: string };
    try {
      request = JSON.parse(readFileSync(path, "utf8")) as { processStart?: string };
    } catch { return; }
    if (request?.processStart !== processStart) return;
    requested = true;
    cancel();
  }, 100);
  timer.unref();
  return () => clearInterval(timer);
}
