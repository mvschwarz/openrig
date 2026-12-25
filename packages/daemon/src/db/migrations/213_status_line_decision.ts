import type { Migration } from "../migrate.js";

/** The latest launch's status line choice shares the existing generation-scoped launch record. */
export const statusLineDecisionSchema: Migration = {
  name: "213_status_line_decision.sql",
  sql: "ALTER TABLE applied_launch_observations ADD COLUMN status_line_decision_json TEXT;",
};
