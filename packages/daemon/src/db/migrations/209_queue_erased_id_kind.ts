import type { Migration } from "../migrate.js";

// #4345: what an erased id was here: a queue row (`queue-row`) or a staged pull item (`staged-pull`), or NULL when that
// isn't known (a marker from before this column, one copied by queue transfer, a plain id with nothing behind it, or
// both kinds under one id). On a sender, a queue-row marker never hides a waiting staged item with the same id; a NULL
// one keeps today's rule.
export const queueErasedIdKindSchema: Migration = {
  name: "209_queue_erased_id_kind.sql",
  sql: `
    ALTER TABLE queue_erased_ids ADD COLUMN record_kind TEXT;
  `,
};
