import type { Migration } from "../migrate.js";

// #3269: the host id of the daemon that sent the erased work with its id: the sender recorded with a deleted row
// (queue_item_origins), this host for an erased staged item, or NULL when that isn't known. Where two origins meet
// under one id, the marker's origin becomes NULL. A NULL marker stops a pull of that id from every sender, as every
// marker did before this column; a marker with a known origin stops only that sender's.
export const queueErasedIdOriginSchema: Migration = {
  name: "207_queue_erased_id_origin.sql",
  sql: `
    ALTER TABLE queue_erased_ids ADD COLUMN origin_host_id TEXT;
  `,
};
