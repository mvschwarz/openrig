import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { networkRequestsSchema } from "../src/db/migrations/184_network_requests.js";
import { networkRequestCreateAttemptSchema } from "../src/db/migrations/243_network_request_create_attempt.js";

it("upgrading never calls an older request unsent; only an explicit fresh record proves no create attempt", () => {
  const db = new Database(":memory:");
  try {
    db.exec(networkRequestsSchema.sql);
    const insert = (id: string) => db.prepare(`INSERT INTO network_requests
      (local_qitem_id, binding_id, node_id, hub_url, hub_seat, peer, hub_qitem_id, body_sha256, created_at)
      VALUES (?, 'binding', 'node', 'https://hub.example', 'seat', 'peer', ?, 'hash', '2026-12-31T00:00:00Z')`).run(id, "hub-" + id);
    insert("older");
    db.exec(networkRequestCreateAttemptSchema.sql);
    insert("unmarked");
    expect(db.prepare("SELECT local_qitem_id, create_attempted FROM network_requests ORDER BY local_qitem_id").all()).toEqual([
      { local_qitem_id: "older", create_attempted: null }, { local_qitem_id: "unmarked", create_attempted: null },
    ]);
    db.prepare("UPDATE network_requests SET create_attempted = 0 WHERE local_qitem_id = 'unmarked'").run();
    expect(db.prepare("SELECT create_attempted FROM network_requests WHERE local_qitem_id = 'unmarked'").get()).toEqual({ create_attempted: 0 });
    expect(() => db.prepare("UPDATE network_requests SET create_attempted = 2").run()).toThrow();
  } finally { db.close(); }
});
