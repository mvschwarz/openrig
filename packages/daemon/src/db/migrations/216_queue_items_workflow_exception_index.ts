import type { Migration } from "../migrate.js";

/** Two reads walked every queue row, parsing each row's tags, for the few rows a workflow exception left behind:
 *  - a workflow instance's exception obligations (`exceptionObligations`), read on every `rig workflow show`;
 *  - the earlier item of an overdue packet's occurrence (`makeEnsureStuckExceptionItem`), read each time the keep-alive
 *    or the boot sweep finds a packet still overdue.
 *  The index lists only rows whose tags name `workflow-exception`, in the obligations' own order, so each read covers
 *  those rows alone. Both reads keep their exact tag tests; the index condition only narrows where they look. */
export const queueItemsWorkflowExceptionIndexSchema: Migration = {
  name: "216_queue_items_workflow_exception_index.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_queue_items_workflow_exception ON queue_items(ts_created, qitem_id)
      WHERE tags LIKE '%"workflow-exception"%';
  `,
};
