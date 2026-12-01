import type { Migration } from "../migrate.js";

// The sweep classifies polling conversations by their recorded route and basis. The state-keyed routed-row index
// makes each absent address walk all routed history. Seek the address instead; this also serves the existing issued
// address check. Index-only: preserve every row, and keep the state/blocked-on indexes used by return delivery.
export const queueReturnRouteLookupSchema: Migration = {
  name: "204_queue_return_route_lookup.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_queue_items_return_route
      ON queue_items(return_route, return_route_basis)
      WHERE return_route IS NOT NULL;
  `,
};
