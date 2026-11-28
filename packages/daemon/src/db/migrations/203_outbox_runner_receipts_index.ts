import type { Migration } from "../migrate.js";

// #4101: every connected native runner's channel reads its current run's receipts four times a second, and again on
// every outbox change (runner-channel.ts `frames` → OutboxHandler.runnerReceipts). No index could serve
// json_extract(guard_delivery,'$.runner.nodeId'), so each read scanned and parsed the whole outbox: the cost grew with
// every message the outbox kept, and at about 26k rows and 14 runners it filled the daemon's one thread.
// This partial index holds only runner receipts, keyed by node and run, which is what all four runner queries filter on.
// Its first WHERE term keeps a malformed guard_delivery out of the index, so neither this migration nor a later write
// can fail on one. The runner queries repeat that term byte for byte (RUNNER_RECEIPT_ROWS in outbox-handler.ts), which
// is what lets SQLite use a partial index, and the `nodeId = ?` they already carry implies the second term.
// A second partial index lets runner reads report malformed custody without scanning valid entries.
// Index-only: no table change, trigger or backfill, and no row is changed or removed.
export const outboxRunnerReceiptsIndexSchema: Migration = {
  name: "203_outbox_runner_receipts_index.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_outbox_entries_runner_receipts
      ON outbox_entries(json_extract(guard_delivery,'$.runner.nodeId'), json_extract(guard_delivery,'$.runner.runId'))
      WHERE json_valid(guard_delivery) AND json_extract(guard_delivery,'$.runner.nodeId') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_outbox_entries_malformed_receipts
      ON outbox_entries(outbox_id)
      WHERE guard_delivery IS NOT NULL AND NOT json_valid(guard_delivery);
  `,
};
