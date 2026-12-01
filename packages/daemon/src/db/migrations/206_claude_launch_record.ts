import type { Migration } from "../migrate.js";

/** #3766: what a Claude launch started, recorded at the launch on every path (classic, managed, restore, fork, and an
 *  in-place restart's relaunch). It is JSON: the launched process (pid and start time), the installation's launcher as the
 *  launch named or resolved it, the file that launcher selected then, and that file's `--version` read then. It applies
 *  only to the process it names: an in-place restart reads the running Claude's version from it ("running before"),
 *  since `--version` on a file replaced since would read the new one. */
export const claudeLaunchRecordSchema: Migration = {
  name: "206_claude_launch_record.sql",
  sql: `ALTER TABLE sessions ADD COLUMN claude_launch TEXT;`,
};
