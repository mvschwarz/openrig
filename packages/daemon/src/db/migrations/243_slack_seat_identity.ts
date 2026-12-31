import type { Migration } from "../migrate.js";

export const slackSeatIdentitySchema: Migration = {
  name: "243_slack_seat_identity.sql",
  sql: `
    CREATE TABLE slack_seat_owners (
      kind TEXT NOT NULL CHECK(kind IN ('root','part','source')),
      reference TEXT NOT NULL,
      node_id TEXT NOT NULL,
      PRIMARY KEY(kind, reference)
    );
    CREATE INDEX idx_slack_seat_owner ON slack_seat_owners(node_id);
  `,
};
