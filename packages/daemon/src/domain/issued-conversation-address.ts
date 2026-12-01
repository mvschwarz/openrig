import { createHash } from "node:crypto";
import type Database from "better-sqlite3";

/** The rig an issued conversation address names: the kernel's, as the rigs skill's agreed addresses do. Nothing is launched
 *  or written for it; the queue takes tasks for any canonical address. */
export const RETURN_ROUTE_RIG = "kernel";
/** How many hex characters of the create's hash an issued address carries. */
export const ISSUED_ADDRESS_HASH_LENGTH = 12;
const ISSUED_ADDRESS_PREFIX = "conversation-";

/** The address `--return-route auto` issues for one create. It's derived from the create's own id, so an exact retry (the
 *  CLI's `--id`) and a restarted daemon issue the same address, and two creates never share one, unless they're one
 *  conversation's (return-route.ts's `conversationIssuedAddress`). */
export function issuedReturnAddress(qitemId: string): string {
  return `${ISSUED_ADDRESS_PREFIX}${createHash("sha256").update(qitemId).digest("hex").slice(0, ISSUED_ADDRESS_HASH_LENGTH)}@${RETURN_ROUTE_RIG}`;
}

// What issuedReturnAddress makes, alone or carried from another host with that host after it (return-route.ts's splitRoute:
// a non-empty third part, no whitespace).
const ISSUED_ADDRESS_SHAPE = new RegExp(`^${ISSUED_ADDRESS_PREFIX}[0-9a-f]{${ISSUED_ADDRESS_HASH_LENGTH}}@${RETURN_ROUTE_RIG}(?:@[^@\\s]+)?$`);

/** Whether an address has the shape of every address OpenRig issues (`conversation-<hash>@kernel`), alone or carried from
 *  another host (`…@kernel@<host>`: a forwarded route, and the sender `rig send`'s SSH relay names on the remote). Any other
 *  name, such as a seat's, is recorded as issued only when a queue transfer maps an issued route to it, so a caller that
 *  can miss that case can skip reading the queue for it. */
export function hasIssuedAddressShape(address: string): boolean {
  return ISSUED_ADDRESS_SHAPE.test(address);
}

/** Whether OpenRig issued this address to a person's own conversation on this daemon: a row records it as its `issued` or
 *  `issued-actor` return route. One carried from another host keeps that host in its route, so only that host-qualified
 *  address matches it, such as the origin `rig send`'s SSH relay names its sender by. Nothing pushes work there; the
 *  conversation reads its own queue. False when no row records it, or the record can't be read. */
export function isIssuedConversationAddress(db: Database.Database, address: string): boolean {
  try {
    // Reads idx_queue_items_open_routed (routed rows only), not the whole queue.
    return !!db.prepare(`SELECT 1 FROM queue_items WHERE return_route = ? AND return_route_basis IN ('issued', 'issued-actor')
        LIMIT 1`).get(address);
  } catch { return false; }
}

/** Whether this address handed work over here naming itself as that work's return route (`--return-route self`, or the
 *  MCP server's `returnRoute: "self"`; basis `caller`): a conversation under the name its person gave it, such as
 *  `rig mcp serve --front-door` with `OPENRIG_SESSION_NAME`, which reads its own queue just as an issued address's
 *  conversation does. A route someone else named, or one carried from another host, isn't. False when no row records it,
 *  or the record can't be read. */
export function isSelfRoutedAddress(db: Database.Database, address: string): boolean {
  try {
    return !!db.prepare(`SELECT 1 FROM queue_items WHERE return_route = ? AND return_route_basis = 'caller' LIMIT 1`).get(address);
  } catch { return false; }
}
