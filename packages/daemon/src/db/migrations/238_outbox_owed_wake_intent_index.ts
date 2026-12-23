import type { Migration } from "../migrate.js";

/** When a returned result's wake is claimed, the claim gathers the destination's other owed wake intents for the same
 *  return (the group-claim peers read in the wake-intent drain), synchronously and inside the claim's transaction. Planned
 *  through idx_outbox_entries_destination, that read walked every outbox entry ever sent to the destination, delivered
 *  or not, then sorted the few owed wake intents among them. This index lists only owed wake intents, per destination in
 *  outbox_id order, so the read covers those rows alone and needs no sort.
 *  Keep the WHERE byte-identical to OWED_WAKE_INTENT_ROWS in queue-repository.ts.
 *  After release, change this index with a new migration that drops and recreates it; don't edit this one. */
export const outboxOwedWakeIntentIndexSchema: Migration = {
  name: "238_outbox_owed_wake_intent_index.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_outbox_entries_owed_wake_intent ON outbox_entries(destination_session, outbox_id)
      WHERE substr(outbox_id, 1, 12) = 'wake-intent-' AND delivery_state IN ('pending','failed','indeterminate');
  `,
};
