import type { Migration } from "../migrate.js";

/** The person's choice about sharing this machine's fleet inventory with one network: "on" shares
 *  it, "off" doesn't, even on a network they own, and NULL, no choice, shares it only on a network they own. Every
 *  enrollment made before this release reads as no choice, so nothing is shared with a network that isn't theirs until
 *  they choose to share it. */
export const networkInstallationInventorySharingSchema: Migration = {
  name: "212_network_installation_inventory_sharing.sql",
  sql: `
    ALTER TABLE network_installations ADD COLUMN inventory_sharing TEXT CHECK (inventory_sharing IN ('on', 'off'));
  `,
};
