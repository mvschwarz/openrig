import type { Migration } from "../migrate.js";

// Two more Codex launch facts, kept with that generation's other launch facts so the printed recovery command can repeat
// what the seat's last managed launch or in-place restart recorded. network_override: 1 = it ran the plain workspace-write
// floor with -c sandbox_workspace_write.network_access=true, 0 = without it, NULL = not recorded. codex_version: the Codex
// version it recorded (NULL when it read none), which decides whether a resume leaves out an empty writable_roots (Codex
// 0.178.0 and later) or sends writable_roots=[] (older Codex).
export const appliedLaunchCodexResumeFactsSchema: Migration = {
  name: "237_applied_launch_codex_resume_facts.sql",
  sql: `
    ALTER TABLE applied_launch_observations ADD COLUMN network_override INTEGER;
    ALTER TABLE applied_launch_observations ADD COLUMN codex_version TEXT;
  `,
};
