import type { Migration } from "../migrate.js";

/** A create with `--return-route auto` under a conversation key looks for the address OpenRig first issued that
 *  conversation (`conversationIssuedAddress`). With only the creation-order index, that read visited queue rows oldest
 *  first until it met one, so a conversation's first create visited every row and each later one every row older than its
 *  first handover. The index lists only the rows that hold an issued address, in the read's own order, and its condition
 *  is that read's own, so the read covers those rows alone. Index-only: no table, trigger or backfill. */
export const queueItemsIssuedRouteIndexSchema: Migration = {
  name: "216_queue_items_issued_route_index.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_queue_items_issued_route ON queue_items(ts_created)
      WHERE return_route_basis IN ('issued', 'issued-actor');
  `,
};
