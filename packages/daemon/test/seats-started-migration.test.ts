import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { seatsStartedSchema } from "../src/db/migrations/207_seats_started.js";
import { neverStarted } from "../src/domain/seat-stop-before-start.js";

describe("seats started migration", () => {
  it("records the seats that started before it ran, then every ready write after, whoever makes it", () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS.filter((migration) => migration.name !== seatsStartedSchema.name));
      db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'upgrade')").run();
      for (const id of ["ready", "timed", "adopted", "rolled", "none", "later"]) {
        db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, 'rig-1', ?)").run(id, `dev.${id}`);
      }
      const session = (id: string, nodeId: string, startup: string, extra: { origin?: string; completedAt?: string } = {}) =>
        db.prepare("INSERT INTO sessions (id, node_id, session_name, status, origin, startup_status, startup_completed_at) VALUES (?, ?, ?, 'superseded', ?, ?, ?)")
          .run(id, nodeId, `dev-${nodeId}@upgrade`, extra.origin ?? "launched", startup, extra.completedAt ?? null);
      // Before the migration: a session still ready; one whose ready was overwritten but keeps its completion time; an
      // adopted one whose ready was overwritten; and launches rolled back before ready.
      session("s-ready", "ready", "ready");
      session("s-timed", "timed", "attention_required", { completedAt: "2026-12-01T00:00:00.000Z" });
      session("s-adopted", "adopted", "attention_required", { origin: "claimed" });
      session("s-rolled", "rolled", "pending");
      session("s-later", "later", "pending");

      migrate(db, ALL_MIGRATIONS);
      const started = () => (db.prepare("SELECT node_id FROM seats_started ORDER BY node_id").all() as Array<{ node_id: string }>).map((row) => row.node_id);
      expect(started()).toEqual(["adopted", "ready", "timed"]);
      expect(["ready", "timed", "adopted", "rolled", "none"].map((id) => neverStarted(db, id))).toEqual([false, false, false, true, true]);

      // After it, a direct write of ready, as the context monitor makes, is recorded too, and stays recorded when the
      // session's readiness is overwritten.
      db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = 's-later'").run();
      db.prepare("UPDATE sessions SET startup_status = 'attention_required' WHERE id = 's-later'").run();
      expect(started()).toEqual(["adopted", "later", "ready", "timed"]);
      expect(neverStarted(db, "later")).toBe(false);

      migrate(db, ALL_MIGRATIONS);
      expect(started()).toEqual(["adopted", "later", "ready", "timed"]);
      expect(db.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE name = ?").get(seatsStartedSchema.name)).toEqual({ count: 1 });
    } finally {
      db.close();
    }
  });
});
