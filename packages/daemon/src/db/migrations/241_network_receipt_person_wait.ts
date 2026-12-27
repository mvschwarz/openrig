import type { Migration } from "../migrate.js";

/** What an incoming network item's receipt last told the hub about a wait on the seat's own person: none, `person`,
 *  `pending` (a hold sent whose answer wasn't seen) or `yielded` (the hub item waits on something else, so it's left as it
 *  is). The connector tells the hub only when that changes: a held item costs no hub call while it stays held. Receipts
 *  written before this release have none, so a wait already in place is told once. */
export const networkReceiptPersonWaitSchema: Migration = {
  name: "241_network_receipt_person_wait.sql",
  sql: `
    ALTER TABLE network_receipts ADD COLUMN wait_sent TEXT;
  `,
};
