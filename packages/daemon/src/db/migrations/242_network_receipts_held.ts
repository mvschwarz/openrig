import type { Migration } from "../migrate.js";

/** When the connector told the hub that a request is held on this OpenRig (parked on anything but a requester question):
 *  said once, with no detail, so the requester never reads a held request as one that hasn't started. */
export const networkReceiptsHeldSchema: Migration = {
  name: "242_network_receipts_held.sql",
  sql: `
    ALTER TABLE network_receipts ADD COLUMN held_sent_at TEXT;
  `,
};
