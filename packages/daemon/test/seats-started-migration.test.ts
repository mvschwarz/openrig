import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { seatsStartedSchema } from "../src/db/migrations/207_seats_started.js";
import { neverStarted } from "../src/domain/seat-stop-before-start.js";

describe("seats started migration", () => {
  it("counts every seat with earlier history as started, then records each ready write after, whoever makes it", () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS.filter((migration) => migration.name !== seatsStartedSchema.name));
      db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'upgrade')").run();
      const node = (id: string) => db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, 'rig-1', ?)").run(id, `dev.${id}`);
      const session = (id: string, nodeId: string, status: string, startup: string, extra: { origin?: string; completedAt?: string } = {}) =>
        db.prepare("INSERT INTO sessions (id, node_id, session_name, status, origin, startup_status, startup_completed_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(id, nodeId, `dev-${nodeId}@upgrade`, status, extra.origin ?? "launched", startup, extra.completedAt ?? null);
      for (const id of ["ready", "timed", "adopted", "handover", "switched", "rolled", "none", "later"]) node(id);

      // History from before the migration. A session still ready; one whose ready was overwritten but keeps its completion
      // time; an adopted one overwritten.
      session("s-ready", "ready", "superseded", "ready");
      session("s-timed", "timed", "superseded", "attention_required", { completedAt: "2026-12-01T00:00:00.000Z" });
      session("s-adopted", "adopted", "superseded", "attention_required", { origin: "claimed" });
      // A handed-over and a runtime-switched successor, written as those services write them: registered ready and claimed,
      // then marked launched, with no completion time. Later the reaper marks it for attention, a replacement supersedes it,
      // and that replacement is rolled back before it's ready.
      for (const id of ["handover", "switched"]) {
        session(`s-${id}`, id, "running", "ready", { origin: "claimed" });
        db.prepare("UPDATE sessions SET origin = 'launched' WHERE id = ?").run(`s-${id}`);
        db.prepare("UPDATE sessions SET startup_status = 'attention_required' WHERE id = ?").run(`s-${id}`);
        db.prepare("UPDATE sessions SET status = 'superseded' WHERE id = ?").run(`s-${id}`);
        session(`s-${id}-replacement`, id, "superseded", "pending");
      }
      // A seat whose only history is a launch rolled back before ready. From these rows it reads the same as the successors
      // above, so it counts as started too: its stop keeps the refusal it had, instead of being called never started.
      session("s-rolled", "rolled", "superseded", "pending");
      session("s-later", "later", "superseded", "pending");
      expect(db.prepare("SELECT origin, startup_status, startup_completed_at FROM sessions WHERE id = 's-handover'").get())
        .toEqual({ origin: "launched", startup_status: "attention_required", startup_completed_at: null });

      migrate(db, ALL_MIGRATIONS);
      const started = () => (db.prepare("SELECT node_id FROM seats_started ORDER BY node_id").all() as Array<{ node_id: string }>).map((row) => row.node_id);
      expect(started()).toEqual(["adopted", "handover", "later", "ready", "rolled", "switched", "timed"]);
      const read = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, neverStarted(db, id)]));
      expect(read(["ready", "timed", "adopted", "handover", "switched", "rolled", "none"])).toEqual({
        ready: false, timed: false, adopted: false, handover: false, switched: false, rolled: false, none: true });

      // After it, the triggers record each start exactly: a direct ready write, then overwritten, is recorded; a seat whose
      // first launch is rolled back before it's ready is still never started.
      node("fresh");
      session("s-fresh", "fresh", "superseded", "pending");
      expect(neverStarted(db, "fresh")).toBe(true);
      node("direct");
      session("s-direct", "direct", "running", "pending");
      db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = 's-direct'").run();
      db.prepare("UPDATE sessions SET startup_status = 'attention_required', status = 'superseded' WHERE id = 's-direct'").run();
      expect(neverStarted(db, "direct")).toBe(false);

      migrate(db, ALL_MIGRATIONS);
      expect(started()).toEqual(["adopted", "direct", "handover", "later", "ready", "rolled", "switched", "timed"]);
      expect(db.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE name = ?").get(seatsStartedSchema.name)).toEqual({ count: 1 });
    } finally {
      db.close();
    }
  });
});
