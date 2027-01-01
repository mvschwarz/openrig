import type { Migration } from "../migrate.js";

/** What became of a sent request's file, as the hub answered its create: JSON { sha256, name, outcome: "went" | "not_sent" | "unknown",
 *  code?, message }, kept for that file (its sha256). NULL: none recorded (no file, an older request, or a hub answer lost before it was
 *  kept), which is never read as the file having gone or been refused. */
export const networkRequestFileOutcomeSchema: Migration = {
  name: "246_network_request_file_outcome.sql",
  sql: `ALTER TABLE network_requests ADD COLUMN file_outcome TEXT;`,
};
