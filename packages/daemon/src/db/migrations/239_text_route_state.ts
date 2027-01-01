import type { Migration } from "../migrate.js";

/** The daemon's own records for urgent text routes (domain/gateway/text-route-store.ts). The person's choices live in
 *  gateway/text-routes.yaml; these are what the daemon must never lose or repeat.
 *
 *  - `text_reply_codes`: every reply code a text carried, unique per person and never reused, stored with the text
 *    decision it was allocated for BEFORE that decision is buffered, so a very fast reply or a lost acknowledgement still
 *    resolves exactly. `delivery_id` is unique: a replayed decision finds its code again rather than taking a new one.
 *  - `text_route_verifications`: the inbound proof that the phone is the person's (the join phrase seen by the bridge)
 *    and the round trip (their reply to the test text's code).
 *
 *  Older daemons don't read either table, so a rollback leaves the person registry and Slack as they were. */
export const textRouteStateSchema: Migration = {
  name: "239_text_route_state.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS text_reply_codes (
      entity_id TEXT NOT NULL,
      code TEXT NOT NULL,
      seq INTEGER NOT NULL,
      connector_ref TEXT NOT NULL,
      delivery_id TEXT NOT NULL UNIQUE,
      purpose TEXT NOT NULL CHECK (purpose IN ('ask', 'verify')),
      notification_key TEXT,
      qitem_id TEXT,
      reply_ref TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (entity_id, code),
      UNIQUE (entity_id, seq)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_text_reply_codes_qitem ON text_reply_codes(qitem_id);

    CREATE TABLE IF NOT EXISTS text_route_verifications (
      entity_id TEXT NOT NULL,
      connector_ref TEXT NOT NULL,
      joined_at TEXT,
      test_delivery_id TEXT,
      verified_at TEXT,
      PRIMARY KEY (entity_id, connector_ref)
    ) WITHOUT ROWID;
  `,
};
