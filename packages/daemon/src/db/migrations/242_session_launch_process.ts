import type { Migration } from "../migrate.js";

/** The agent process OpenRig's own launch started for a session (`{pid, startedAt}` JSON), where no other launch record holds
 *  it: a fresh Codex launch, and a handover's or runtime switch's successor of either runtime. (A Claude launch through startup
 *  records its process in `claude_launch`; a proven Codex resume in its resume anchor.) It's what lets a later no-launch
 *  reconcile, or the launch-ownership repair, prove that a live process is the one OpenRig launched. NULL on every other row,
 *  and on rows written before this column. */
/** `occupant_generation`: the occupant generation minted when this row was registered (occupant_tenures.generation_uuid),
 *  the durable tie between a launched row and its launch's tenure. NULL on rows written before this column, and where the
 *  mint failed. */
export const sessionLaunchProcessSchema: Migration = {
  name: "242_session_launch_process.sql",
  sql: `
    ALTER TABLE sessions ADD COLUMN launch_process TEXT;
    ALTER TABLE sessions ADD COLUMN occupant_generation TEXT;
  `,
};
