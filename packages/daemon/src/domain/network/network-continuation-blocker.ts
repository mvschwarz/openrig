import { typedGateBlockerPrefix } from "../queue-blocker.js";

/** A gate-shaped caller id stays the request's id. Its continuation uses the receipt's hub identity so
 * the queue can release that local dependency without interpreting the caller id as a different gate. */
export function networkContinuationBlocker(requestId: string, hubQitemId: string): string {
  return typedGateBlockerPrefix(requestId) ? `external:network-request-local/${hubQitemId}` : requestId;
}
