import type { Migration } from "../migrate.js";

/** A launch's own notes-directory overlay, alongside its existing settings observations. */
export const claudeNotesFolderSchema: Migration = {
  name: "243_claude_notes_folder.sql",
  sql: "ALTER TABLE applied_launch_observations ADD COLUMN claude_notes_folder TEXT;",
};
