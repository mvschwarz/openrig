import type { Migration } from "../migrate.js";

/** Each queue row's tags, one row per text tag, kept in step with `queue_items.tags` by triggers. A tag filter
 *  (`rig queue list --tag`, and a read by network hub id) matched `json_each(queue_items.tags)` on every row it
 *  visited, and with the newest-first order it visited them along a timestamp index: one random table read per queue
 *  row on the main connection whenever the tag was rare, seconds on a large queue with a cold cache. The filter now
 *  finds the rows carrying the tag here: a rare tag's rows are read from this table, and a dense tag is checked here
 *  for each row a timestamp walk visits, so that walk still stops at the limit (QueueRepository's list).
 *
 *  Only text tags are indexed. The old json_each filter also matched a nested array or object tag whose JSON text
 *  equalled the filter string; that match is dropped. Numbers never matched and still don't. Tags that aren't valid JSON
 *  are left out, where the json_each filter would have failed the whole read. The backfill reads every row once, at
 *  this migration. */
export const queueItemTagsSchema: Migration = {
  name: "231_queue_item_tags.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS queue_item_tags (
      tag TEXT NOT NULL,
      qitem_id TEXT NOT NULL,
      PRIMARY KEY (tag, qitem_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_queue_item_tags_qitem ON queue_item_tags(qitem_id);

    INSERT OR IGNORE INTO queue_item_tags (tag, qitem_id)
      SELECT tag.value, q.qitem_id FROM queue_items q, json_each(q.tags) tag
       WHERE q.tags IS NOT NULL AND json_valid(q.tags) AND tag.type = 'text';

    CREATE TRIGGER IF NOT EXISTS trg_queue_item_tags_insert AFTER INSERT ON queue_items
    WHEN NEW.tags IS NOT NULL AND json_valid(NEW.tags)
    BEGIN
      INSERT OR IGNORE INTO queue_item_tags (tag, qitem_id)
        SELECT value, NEW.qitem_id FROM json_each(NEW.tags) WHERE type = 'text';
    END;

    CREATE TRIGGER IF NOT EXISTS trg_queue_item_tags_update AFTER UPDATE OF qitem_id, tags ON queue_items
    BEGIN
      DELETE FROM queue_item_tags WHERE qitem_id = OLD.qitem_id;
      INSERT OR IGNORE INTO queue_item_tags (tag, qitem_id)
        SELECT value, NEW.qitem_id FROM json_each(CASE WHEN json_valid(NEW.tags) THEN NEW.tags ELSE '[]' END) WHERE type = 'text';
    END;

    CREATE TRIGGER IF NOT EXISTS trg_queue_item_tags_delete AFTER DELETE ON queue_items
    BEGIN
      DELETE FROM queue_item_tags WHERE qitem_id = OLD.qitem_id;
    END;
  `,
};
