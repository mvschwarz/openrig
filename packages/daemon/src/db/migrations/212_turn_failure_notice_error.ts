import type { Migration } from "../migrate.js";

// A pending turn-failure notice can wait after the write that would deliver it fails.
// Keeping the last reason beside the obligation lets `rig ps` and `rig health` say why
// the notice is still owed (queue unavailable, no owner, ambiguous, unavailable)
// instead of showing an unexplained count.
export const turnFailureNoticeErrorSchema: Migration = {
  name: "212_turn_failure_notice_error.sql",
  sql: `ALTER TABLE seat_turn_failure_notices_pending ADD COLUMN delivery_error TEXT;`,
};
