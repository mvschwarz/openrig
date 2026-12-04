import type { Migration } from "../migrate.js";

// #4345: a human update pulled before the item it answers: its local row, the host id its sender reported, and the
// sender's id for that item. Written in the accept's transaction when the pull drops the reply's link; read (by sender
// and parent id) and cleared when that sender's receipt for the parent is written or its push of the parent is kept under
// its own id; deleted with the row by queue erasure. 208_queue_pull_unresolved_replies_waits adds the waits of replies an earlier build pulled.
export const queuePullUnresolvedRepliesSchema: Migration = {
  name: "208_queue_pull_unresolved_replies_table.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS queue_pull_unresolved_replies (
      local_qitem_id TEXT PRIMARY KEY,
      sender_host_id TEXT NOT NULL,
      remote_parent_id TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_queue_pull_unresolved_replies_parent
      ON queue_pull_unresolved_replies(sender_host_id, remote_parent_id);
  `,
};
