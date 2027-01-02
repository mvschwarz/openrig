import type { Migration } from "../migrate.js";

/** The evidence a closing update itself named (--evidence-ref on the close), and its writer's roots (JSON, as
 *  evidence_ref_roots), kept apart from the row's evidence_ref, which any update may set. A network answer sends a file only
 *  from these, so a close that names none sends none. Every state write sets them: a final state to the close's own
 *  reference, or NULL when it names none; any other state to NULL. Notes and later evidence leave them as they are. NULL on
 *  rows written before this column: no selection. */
export const queueItemCloseEvidenceSchema: Migration = {
  name: "239_queue_item_close_evidence.sql",
  sql: `
    ALTER TABLE queue_items ADD COLUMN close_evidence_ref TEXT;
    ALTER TABLE queue_items ADD COLUMN close_evidence_ref_roots TEXT;
  `,
};
