import type { Migration } from "../migrate.js";

/** Reopening is evidence about a later start, separate from the original fork's continuity. */
export const claudeForkReopenEvidence: Migration = {
  name: "213_claude_fork_reopen_evidence.sql",
  sql: `
    ALTER TABLE sessions ADD COLUMN fork_reopen_result TEXT
      CHECK (fork_reopen_result IN ('ready', 'unavailable', 'unknown'));
    ALTER TABLE sessions ADD COLUMN fork_reopen_native_id TEXT;
    ALTER TABLE sessions ADD COLUMN fork_reopen_attempt_id TEXT;
    ALTER TABLE sessions ADD COLUMN fork_reopen_generation TEXT;
  `,
};
