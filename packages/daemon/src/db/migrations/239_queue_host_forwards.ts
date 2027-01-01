import type { Migration } from "../migrate.js";

// A create this host pushed to another host's daemon. The receiving host keeps the row and matches a same-id retry from
// this sender there; this is only this sender's note that the id went to that host, so a later retry of the same id that
// the routing sends through the network instead (after the host's entry was removed, say) knows about the push: refused
// when that host confirmed it, and delivered with a possible-duplicate advisory when its outcome isn't known. Nothing
// else on this side records a push: a pull stage (queue_pull_staged) is work waiting for its receiver, which a pull lists
// and takes, and network_requests is the network's own record of a request it sent.
//
// One row per id and host, kept under the id without surrounding spaces, as a network request records its id, for every
// push of that id to that host. Each host's pushes are kept apart, so a host that refused is never the one a later answer
// names while a push of the id to another host may have arrived:
// - `host`: where the pushes went.
// - `outstanding`: pushes to that host noted and not settled yet. Each push adds one before it's sent and takes it off when
//   its outcome is kept, so one push's refusal never removes the note while another is still out. A crash between the two
//   leaves it counted, which reads as an unknown outcome.
// - `unknown_outcome`: 1 once a push's outcome was unknown (no answer, an interrupted one, or a server error, which can
//   come after the write): it may have arrived.
// - `delivered_at`, `remote_qitem_id`: when that host first answered with its row, and the id it gave that row, which can
//   differ from this id (a receiver that already holds the id for other work gives the item another).
// A row whose pushes were all refused, or never left here, is removed. No body or session address is kept.
// After release, change this table with a new migration; don't edit this one.
export const queueHostForwardsSchema: Migration = {
  name: "239_queue_host_forwards.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS queue_host_forwards (
      qitem_id TEXT NOT NULL,
      host TEXT NOT NULL,
      sent_at TEXT NOT NULL,
      outstanding INTEGER NOT NULL DEFAULT 0,
      unknown_outcome INTEGER NOT NULL DEFAULT 0,
      delivered_at TEXT,
      remote_qitem_id TEXT,
      PRIMARY KEY (qitem_id, host)
    );
  `,
};
