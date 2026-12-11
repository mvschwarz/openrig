import type { Migration } from "../migrate.js";

/** The wake ladder reads its choice-prompt alert rows on every tick (every 300 s by default), synchronously: the closed
 *  alerts' tags (`closedEpisode`), and the permission alerts' episode tags in creation order (`permissionAlertTags`).
 *  No index could serve their tag test, so each walked every queue row; on a large queue that is seconds with the event
 *  loop held, once per tick. The index lists only rows whose tag text could hold `wake-prompt-refusal` (verbatim, or any
 *  row with a backslash, since valid JSON may escape it, as 099 and 216 do), in creation order, so each read covers those
 *  rows alone. The reads keep their exact tag tests, which decide; the index condition only narrows where they look.
 *  Keep the parenthesised group byte-identical to PROMPT_ALERT_ROWS in queue-wake-ladder.ts. */
export const queueItemsPromptAlertIndexSchema: Migration = {
  name: "223_queue_items_prompt_alert_index.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_queue_items_prompt_alert ON queue_items(ts_created, qitem_id)
      WHERE (tags LIKE '%"wake-prompt-refusal"%' OR tags LIKE '%\\%');
  `,
};
