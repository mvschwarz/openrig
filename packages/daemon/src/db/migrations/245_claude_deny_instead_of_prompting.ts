import type { Migration } from "../migrate.js";

export const claudeDenyInsteadOfPromptingSchema: Migration = {
  name: "245_claude_deny_instead_of_prompting.sql",
  sql: `ALTER TABLE nodes ADD COLUMN claude_deny_instead_of_prompting INTEGER CHECK (claude_deny_instead_of_prompting IN (0,1));
    ALTER TABLE applied_launch_observations ADD COLUMN claude_deny_instead_of_prompting_json TEXT;`,
};
