import type { Migration } from "../migrate.js";

/** The wake drain runs at every daemon start and on delivery-drain requests (`drainPendingWakeIntents`). Planned through
 *  idx_outbox_entries_delivery_state, its two reads walked every pending, failed and indeterminate outbox entry of every
 *  kind: indeterminate wake intents are kept, so on a long-running daemon that is tens of thousands of rows per read,
 *  synchronously, while the few it acts on belong to pending queue rows. With these indexes the retirement of superseded
 *  pending wakes reads only pending wake intents, and the drain reads only wakes about a claim override; its other half
 *  starts from the pending queue rows. Keep the WHEREs byte-identical to PENDING_WAKE_INTENT and OPEN_CLAIM_OVERRIDDEN_WAKE
 *  in queue-repository.ts. */
export const outboxOpenWakeIntentIndexesSchema: Migration = {
  name: "240_outbox_open_wake_intent_indexes.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_outbox_entries_pending_wake_intent ON outbox_entries(audit_pointer)
      WHERE delivery_state = 'pending' AND substr(outbox_id, 1, 12) = 'wake-intent-';
    CREATE INDEX IF NOT EXISTS idx_outbox_entries_open_claim_overridden_wake ON outbox_entries(audit_pointer)
      WHERE delivery_state IN ('pending','failed','indeterminate') AND substr(outbox_id, 1, 29) = 'wake-intent-claim-overridden-';
  `,
};
