// The routing report's child (see routing-dependencies-process.ts). Adapted from #5078 by @PohpeDJH
// (routing-diagnostics-reader.ts): the existing store opened read-only with zero busy wait, one read transaction for the
// whole report, closed before the answer is sent, and IPC disconnected after the send completes. Here the whole request,
// rig lookup included, is read inside that transaction, and a failure exits non-zero with nothing written anywhere.
import Database from "better-sqlite3";
import { setNetworkLocations, setSelfHostId } from "./hosts/fanout-contract.js";
import { readRoutingRequest, type RoutingReadOutcome } from "./routing-dependencies.js";
import type { RoutingWorkerRequest } from "./routing-dependencies-process.js";

/** The whole read in one read-only transaction with zero busy wait; the store is closed before anything is sent. Throws on
 *  a store that can't be opened or a transaction that fails. */
function read(request: RoutingWorkerRequest): RoutingReadOutcome {
  const db = new Database(request.filename, { readonly: true, fileMustExist: true, timeout: 0 });
  try {
    return db.transaction(() => readRoutingRequest(db, {
      ...(request.rigId !== undefined ? { rigId: request.rigId } : {}),
      ...(request.delete ? { delete: true } : {}),
    }))();
  } finally {
    db.close();
  }
}

process.once("message", (message: unknown) => {
  const request = message as RoutingWorkerRequest;
  let outcome: RoutingReadOutcome | null = null;
  try {
    setSelfHostId(request.selfHostId);
    setNetworkLocations(request.networkLocations ?? []);
    outcome = read(request);
  } catch {
    outcome = null;
  }
  if (outcome === null) {
    process.exit(1);
    return;
  }
  // Bound the answer here, before IPC: Node's JSON channel would otherwise make the daemon receive and decode all of it
  // before its own check could refuse it. Counted in UTF-8 bytes, as the parent counts.
  let size: number;
  try { size = Buffer.byteLength(JSON.stringify(outcome), "utf8"); } catch { size = Infinity; }
  const maxBytes = typeof request.maxBytes === "number" && request.maxBytes > 0 ? request.maxBytes : 0;
  const answer: RoutingReadOutcome | { kind: "unavailable"; why: "too-large" } = size > maxBytes ? { kind: "unavailable", why: "too-large" } : outcome;
  // Node may still be draining queued IPC messages during this handler: disconnect only once the send has completed.
  process.send!(answer, (error: Error | null) => {
    if (error) process.exit(1);
    else process.disconnect();
  });
});
