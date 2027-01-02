import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { networkRequestsSchema } from "../src/db/migrations/184_network_requests.js";
import { networkRequestFileOutcomeSchema } from "../src/db/migrations/246_network_request_file_outcome.js";

it("upgrading gives every older request no recorded file outcome, never a went or a refusal", () => {
  const db = new Database(":memory:");
  try {
    db.exec(networkRequestsSchema.sql);
    db.prepare(`INSERT INTO network_requests
      (local_qitem_id, binding_id, node_id, hub_url, hub_seat, peer, hub_qitem_id, body_sha256, created_at)
      VALUES ('older', 'binding', 'node', 'https://hub.example', 'seat', 'peer', 'hub-older', 'hash', '2026-12-31T00:00:00Z')`).run();
    db.exec(networkRequestFileOutcomeSchema.sql);
    expect(db.prepare("SELECT file_outcome FROM network_requests WHERE local_qitem_id = 'older'").get()).toEqual({ file_outcome: null });
  } finally { db.close(); }
});
