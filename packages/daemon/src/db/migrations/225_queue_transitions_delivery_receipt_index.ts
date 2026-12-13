import type { Migration } from "../migrate.js";

/** Queue delivery projections need receipt notes, not the ordinary transitions in each item's history. */
export const queueTransitionsDeliveryReceiptIndexSchema: Migration = {
  name: "225_queue_transitions_delivery_receipt_index.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_queue_transitions_delivery_receipt
      ON queue_transitions(qitem_id, transition_id DESC, transition_note)
      WHERE (transition_note LIKE 'slack-owner-notification-posted %'
          OR transition_note LIKE 'relay-owner-notification-accepted %'
          OR transition_note LIKE 'slack-owner-notification-transport-failed %'
          OR transition_note LIKE 'relay-owner-notification-transport-failed %');
  `,
};
