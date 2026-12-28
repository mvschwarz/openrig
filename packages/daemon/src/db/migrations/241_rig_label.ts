import type { Migration } from "../migrate.js";

/** A rig's readable team name: its rig spec's top-level `label:`, stored when the rig is created from the spec. Rigs
 *  created before this migration, or from a spec without one, keep it NULL. */
export const rigLabelSchema: Migration = {
  name: "241_rig_label.sql",
  sql: `
    ALTER TABLE rigs ADD COLUMN label TEXT;
  `,
};
