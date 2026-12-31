import type { Migration } from "../migrate.js";

/** NULL means an older request's create history is unknown. New requests explicitly record 0; the sender records 1
 *  durably immediately before calling hub.create, so only a known never-attempted mirror can release an absent copy. */
export const networkRequestCreateAttemptSchema: Migration = {
  name: "243_network_request_create_attempt.sql",
  sql: `ALTER TABLE network_requests ADD COLUMN create_attempted INTEGER CHECK (create_attempted IN (0, 1));`,
};
