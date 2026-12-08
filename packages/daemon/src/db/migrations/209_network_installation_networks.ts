import type { Migration } from "../migrate.js";

/** One OpenRig can be enrolled in several networks at the same account site: an enrollment is keyed on the site and the
 *  account's network id, not on the site alone. The network id, its handle (the network's address) and its label (the
 *  person's renamable name for it) are learned from the account's answers; until then an enrollment's network is not yet
 *  known, which is never read as a duplicate. An enrollment that was unenrolled stays as history, with when it ended and
 *  whether the account confirmed it, so the bindings made through it still say what happened to their names there.
 *
 *  This changes the schema contract: the one-enrollment-per-site index is dropped. Rows are kept as they are. An older
 *  daemon's name-only connect refuses a database holding more than one enrollment (installation_ambiguous). */
export const networkInstallationNetworksSchema: Migration = {
  name: "209_network_installation_networks.sql",
  sql: `
    DROP INDEX IF EXISTS idx_network_installations_site;
    ALTER TABLE network_installations ADD COLUMN network_id TEXT;
    ALTER TABLE network_installations ADD COLUMN network_handle TEXT;
    ALTER TABLE network_installations ADD COLUMN network_label TEXT;
    ALTER TABLE network_installations ADD COLUMN ended_at TEXT;
    ALTER TABLE network_installations ADD COLUMN account_unenroll TEXT CHECK (account_unenroll IN ('confirmed', 'unconfirmed'));
    CREATE UNIQUE INDEX IF NOT EXISTS idx_network_installations_site_network
      ON network_installations(site, network_id) WHERE network_id IS NOT NULL AND ended_at IS NULL;
  `,
};
