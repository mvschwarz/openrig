import type { Migration } from "../migrate.js";

/** The counters behind Needs you references (domain/queue-ref.ts): one row per code, the last number handed out. A row's
 *  reference itself is its own `ref:<CODE>-NNNN` tag; this table only keeps numbers from being reused. */
export const queueRefCountersSchema: Migration = {
  name: "235_queue_ref_counters.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS queue_ref_counters (
      code TEXT PRIMARY KEY,
      last INTEGER NOT NULL
    );
  `,
};
