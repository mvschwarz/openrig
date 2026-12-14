import { typedGateBlockerPrefix } from "@openrig/work-rules/queue-blocker";

/** Gate- and person-shaped caller ids stay the request's id. The continuation uses the receipt's hub identity
 * so the queue can release that local dependency without treating the caller id as a gate or person. */
export function networkContinuationBlocker(
  requestId: string, hubQitemId: string, isPersonAddress: (id: string) => boolean,
): string {
  return typedGateBlockerPrefix(requestId) || isPersonAddress(requestId)
    ? `external:network-request-local/${hubQitemId}` : requestId;
}
