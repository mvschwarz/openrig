import type { Migration } from "../migrate.js";

// A create this host pushed to another host's daemon. The receiving host keeps the row and matches a same-id retry from
// this sender there; this is only this sender's note that the id went to that host, so a later retry of the same id that
// the routing sends through the network instead (after the host's entry was removed, say) isn't a second delivery. Nothing
// else on this side records a push: a pull stage (queue_pull_staged) is work waiting for its receiver, which a pull lists
// and takes, and network_requests is the network's own record of a request it sent.
//
// One row per id, kept under the id without surrounding spaces, as a network request records its id. `host` is the
// location the push went to. `delivered_at` is when a host answered with its row; NULL means the push was sent and whether
// it arrived isn't known (no answer, an interrupted one, or a server error, which can come after the write). A push the
// host refused, or one stopped here before it was sent, leaves no row. No body or session address is kept.
export const queueHostForwardsSchema: Migration = {
  name: "239_queue_host_forwards.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS queue_host_forwards (
      qitem_id TEXT PRIMARY KEY,
      host TEXT NOT NULL,
      sent_at TEXT NOT NULL,
      delivered_at TEXT
    );
  `,
};
