import type { Migration } from "../migrate.js";

// A registration whose occupant-tenure mint failed while the ledger (060) exists. Without a mark, the node's newest
// tenure row is still the PREVIOUS occupant's, and currentOccupantTenure would report it as this occupant's. The
// registry inserts each session row with the mark set and clears it once the mint succeeds, so a failed mint
// needs no second write. A marked newest session reads as generation UNKNOWN (null), which generation-scoped
// consumers already treat as unknown, never as a match.
export const sessionOccupantTenureUnknownSchema: Migration = {
  name: "209_session_occupant_tenure_unknown.sql",
  sql: `
    ALTER TABLE sessions ADD COLUMN occupant_tenure_unknown INTEGER NOT NULL DEFAULT 0;
  `,
};
