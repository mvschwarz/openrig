import type { Migration } from "../migrate.js";

/** A network request that mirrors a local card (askPerson with mirrorOf): the card's qitem id. The network copy is built from
 *  that card, its answer is recorded on that card, and a card answered here closes the copy as answered elsewhere. One live
 *  copy per card (the unique partial index, beside the request's own check). NULL on every other request, and on rows written before this column. */
export const networkRequestMirrorOfSchema: Migration = {
  name: "242_network_request_mirror_of.sql",
  sql: `
    ALTER TABLE network_requests ADD COLUMN mirror_of TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_network_requests_mirror_open ON network_requests(mirror_of) WHERE mirror_of IS NOT NULL AND settled_at IS NULL;
  `,
};
