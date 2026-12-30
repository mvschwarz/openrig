import type { Migration } from "../migrate.js";

/** A binding made through an account whose key the network refused (its owner disconnected the connection there, say)
 *  ends here, so it takes no work and its key isn't used again, but it stays in its enrollment's participant list:
 *  leaving it out would tell the account to drop the connection, with its work and history. `awaiting_reconnect_at` is
 *  when that began. When the account answers the same connection with a new key (after its owner reconnects it), the same
 *  binding takes the key and is active again. A person's disconnect, an unenroll, a replace or the account's refusal ends
 *  the wait. */
export const networkBindingAwaitingReconnectSchema: Migration = {
  name: "233_network_binding_awaiting_reconnect.sql",
  sql: `
    ALTER TABLE network_bindings ADD COLUMN awaiting_reconnect_at TEXT;
  `,
};
