import type { Migration } from "../migrate.js";

// #4551: the result file of a community launch whose launcher hadn't reported its conversation within the launch wait.
// It belongs to this session row, one occupant's launch attempt, so the refresh before a snapshot reads that attempt's
// late record (through the same checks) and never a replacement's. NULL: no such launch, or a legacy row.
export const sessionLaunchResultFileSchema: Migration = {
  name: "213_session_launch_result_file.sql",
  sql: `ALTER TABLE sessions ADD COLUMN launch_result_file TEXT;`,
};
