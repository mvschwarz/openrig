import type { Migration } from "../migrate.js";

/** A binding's participant is known by the connection the hub issued it (`con_…`), which never changes, and by the network
 *  the hub named, beside its address (`hub_seat`, `pod-seat@rig@location`), which can: a rename or a location fix moves
 *  the address and keeps the connection. Both are learned from the hub's answers, so a binding made before this release
 *  has neither until the account answers its identities again at the daemon's start; until then it takes no work. One
 *  active binding per hub participant is now one per connection: the old index on the hub URL and address goes, so a
 *  freed address can be taken by another seat here before the first binding's answer arrives, and a front URL that changes
 *  with a network's handle doesn't make the same participant a second one.
 *
 *  A request receipt keeps the connection it was sent through, so a new binding for the same seat and connection takes it
 *  over after a rename, and the connection of the peer it was pinned to when it was recorded (`peer_connection`), which
 *  every create for it is addressed to, so a reused name never receives it. Receipts written before this release have
 *  neither, and only the binding that holds them reads them. An incoming item's receipt keeps the connection of the
 *  participant that sent it (`source_connection`), so its conversation is that peer's, whatever its address becomes;
 *  receipts written before this release have none. */
export const networkBindingConnectionsSchema: Migration = {
  name: "232_network_binding_connections.sql",
  sql: `
    ALTER TABLE network_bindings ADD COLUMN connection_id TEXT;
    ALTER TABLE network_bindings ADD COLUMN network_id TEXT;
    DROP INDEX IF EXISTS idx_network_bindings_active_participant;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_network_bindings_active_connection
      ON network_bindings(connection_id) WHERE state = 'active' AND connection_id IS NOT NULL;
    ALTER TABLE network_requests ADD COLUMN connection_id TEXT;
    ALTER TABLE network_requests ADD COLUMN peer_connection TEXT;
    ALTER TABLE network_receipts ADD COLUMN source_connection TEXT;
    DROP INDEX IF EXISTS idx_network_requests_open;
    CREATE INDEX IF NOT EXISTS idx_network_requests_open ON network_requests(node_id, connection_id) WHERE settled_at IS NULL;
  `,
};
