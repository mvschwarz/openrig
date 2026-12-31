import type { Migration } from "../migrate.js";

/** The authority a run-bound grant carries. Existing grants are runner grants. */
export const activityGrantScopeSchema: Migration = {
  name: "166_activity_grant_scope.sql",
  sql: `
    ALTER TABLE activity_grants ADD COLUMN scope TEXT NOT NULL DEFAULT 'runner'
      CHECK (scope IN ('runner', 'context_report'));
  `,
};
