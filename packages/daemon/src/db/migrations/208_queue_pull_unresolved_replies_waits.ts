import type { Migration } from "../migrate.js";

// #4345: the waits of human updates an earlier build pulled with their link dropped, added once. The tag this host wrote
// on such a row names the parent (exactly one such tag, in exact case, and none added to the row later), and its receipt
// (from an entry, under a new local id) names the sender. A scrubbed row has no tags, an erased one no row, and a parent
// this sender's receipt already names is gone, so none of them waits.
export const queuePullUnresolvedRepliesFill: Migration = {
  name: "208_queue_pull_unresolved_replies_waits.sql",
  sql: `
    INSERT OR IGNORE INTO queue_pull_unresolved_replies (local_qitem_id, sender_host_id, remote_parent_id)
      SELECT q.qitem_id, r.sender_host_id, substr(t.value, length('pull-reply-to-unresolved:') + 1)
        FROM queue_items q
        JOIN queue_pull_receipts r ON r.local_qitem_id = q.qitem_id
        JOIN json_each(CASE WHEN json_valid(q.tags) AND json_type(q.tags) = 'array' THEN q.tags ELSE '[]' END) t
       WHERE q.reply_to IS NULL AND q.human_intent = 'update' AND q.tags IS NOT NULL
         AND r.sender_host_id IS NOT NULL AND r.sender_entry != '' AND r.local_qitem_id != r.remote_qitem_id
         AND t.value GLOB 'pull-reply-to-unresolved:?*' AND substr(t.value, length('pull-reply-to-unresolved:') + 1) != r.remote_qitem_id
         AND (SELECT COUNT(*) FROM json_each(CASE WHEN json_valid(q.tags) AND json_type(q.tags) = 'array' THEN q.tags ELSE '[]' END) u
           WHERE u.value GLOB 'pull-reply-to-unresolved:*') = 1
         AND NOT EXISTS (SELECT 1 FROM queue_transitions x WHERE x.qitem_id = q.qitem_id
           AND instr(x.transition_note, 'tags added:') = 1 AND instr(x.transition_note, json_quote(t.value)) > 0)
         AND NOT EXISTS (SELECT 1 FROM queue_transitions_archive x WHERE x.qitem_id = q.qitem_id
           AND instr(x.transition_note, 'tags added:') = 1 AND instr(x.transition_note, json_quote(t.value)) > 0)
         AND NOT EXISTS (SELECT 1 FROM queue_pull_receipts p WHERE p.sender_host_id = r.sender_host_id
           AND p.remote_qitem_id = substr(t.value, length('pull-reply-to-unresolved:') + 1));
  `,
};
