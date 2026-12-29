import type { Migration } from "../migrate.js";

/** The location the account names this computer by on an enrollment's network: the last part of each seat's address
 *  there (`dev-build@starter@mac-mini`). NULL when the account names none, as every enrollment made before this release
 *  reads: its seats' addresses are at this machine's id, as before. */
export const networkInstallationLocationSchema: Migration = {
  name: "242_network_installation_location.sql",
  sql: `
    ALTER TABLE network_installations ADD COLUMN location TEXT;
  `,
};
