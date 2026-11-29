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
