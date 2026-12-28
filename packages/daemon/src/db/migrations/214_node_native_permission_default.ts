import type { Migration } from "../migrate.js";

/** Self-hosted Claude seats start in Claude Code's own Auto mode: a seat a rig spec
 *  materializes from now on is marked here. A marked Claude seat with no explicit permission choice and no member or rig
 *  policy launches without a permission flag, so Claude's own order decides its mode (a defaultMode in the person's
 *  settings, else Auto where it's available, else Manual). NULL is a seat created before this, which keeps the
 *  acceptEdits floor it has always launched with, on resume and upgrade alike. */
export const nodeNativePermissionDefaultSchema: Migration = {
  name: "214_node_native_permission_default.sql",
  sql: `
    ALTER TABLE nodes ADD COLUMN native_permission_default INTEGER;
  `,
};
