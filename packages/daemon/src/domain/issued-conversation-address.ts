import type Database from "better-sqlite3";

/** Whether OpenRig issued this address to a person's own conversation on this daemon: a row records it as its `issued` or
 *  `issued-actor` return route (one carried from another host keeps that host in its route, so it never matches). Nothing
 *  pushes work there; the conversation reads its own queue. False when no row records it, or the record can't be read. */
export function isIssuedConversationAddress(db: Database.Database, address: string): boolean {
  try {
    // Reads idx_queue_items_open_routed (routed rows only), not the whole queue.
    return !!db.prepare(`SELECT 1 FROM queue_items WHERE return_route = ? AND return_route_basis IN ('issued', 'issued-actor')
        LIMIT 1`).get(address);
  } catch { return false; }
}
