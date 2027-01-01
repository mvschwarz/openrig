import type { Migration } from "../migrate.js";

/** The transition that last added or removed one of the row's project:, mission: or slice: tags through `rig queue tag`, written
 *  in the same transaction as the tags. NULL when none has since the row was created, and on rows from before this column. It is
 *  the filing version a correction from an earlier view (--expect-filing) is checked against, so a note's text never moves it.
 *  Local to this host: a transfer doesn't carry it, and a moved row starts at NULL. */
export const queueItemFilingTransitionSchema: Migration = {
  name: "241_queue_item_filing_transition.sql",
  sql: `
    ALTER TABLE queue_items ADD COLUMN filing_transition_id INTEGER;
  `,
};
