// updateBinding reads the seat's binding, then updates or inserts it, in one transaction. Another connection to the same database
// (the daemon's heartbeat, or another process writing it) can commit a write between that read and the write. In WAL mode a deferred
// transaction then fails its write on a stale snapshot ("database is locked"), which no busy timeout waits out. updateBinding
// reserves the writer first, so the other writer meets SQLITE_BUSY instead, and the binding is written.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { migrationsForFullTestDb } from "./helpers/test-app.js";

let dir: string;
let db: Database.Database;
let other: Database.Database;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "binding-writer-"));
  db = createDb(join(dir, "openrig.sqlite"));
  migrate(db, migrationsForFullTestDb);
  db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'test-rig')").run();
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime) VALUES ('node-1', 'rig-1', 'dev-impl', 'worker', 'claude-code')").run();
  // The competing writer gives up at once on a held lock, so the test reads which connection held the writer.
  other = new Database(join(dir, "openrig.sqlite"), { timeout: 0 });
});
afterEach(() => { other.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });

/** Runs `fn` while the other connection tries one write right after updateBinding's first read; returns what that write met. */
function withCompetingWrite(fn: () => void): { competing: string; error: Error | null } {
  const proto = Object.getPrototypeOf(db.prepare("SELECT 1")) as { get: (...a: unknown[]) => unknown };
  const get = proto.get;
  let competing = "not reached";
  proto.get = function (this: { database: Database.Database; source: string }, ...args: unknown[]) {
    const value = get.apply(this, args);
    if (competing === "not reached" && this.database === db && db.inTransaction && this.source.includes("SELECT * FROM bindings WHERE node_id")) {
      try { other.prepare("INSERT INTO rigs (id, name) VALUES ('rig-other', 'other')").run(); competing = "committed"; }
      catch (err) { competing = (err as { code?: string }).code ?? "error"; }
    }
    return value;
  };
  let error: Error | null = null;
  try { fn(); } catch (err) { error = err as Error; } finally { proto.get = get; }
  return { competing, error };
}

describe("updateBinding under a competing writer", () => {
  it.each([
    ["a first binding (insert)", false],
    ["an existing binding (update)", true],
  ])("%s is written: the competing write meets the reserved writer", (_case, existing) => {
    const registry = new SessionRegistry(db);
    if (existing) registry.updateBinding("node-1", { tmuxSession: "dev-impl@test-rig" });
    const r = withCompetingWrite(() => registry.updateBinding("node-1", { tmuxSession: "dev-impl@test-rig", tmuxPane: "%3" }));
    expect(r.error).toBeNull();
    expect(r.competing).toBe("SQLITE_BUSY");
    expect(registry.getBindingForNode("node-1")).toMatchObject({ tmuxSession: "dev-impl@test-rig", tmuxPane: "%3" });
  });

  it("inside a caller's transaction it's a savepoint: the caller's own mode decides, and the unit stays one", () => {
    const registry = new SessionRegistry(db);
    const unit = db.transaction(() => {
      registry.updateBinding("node-1", { tmuxSession: "dev-impl@test-rig" });
      throw new Error("the caller's unit fails after the binding");
    });
    expect(() => unit.immediate()).toThrow("the caller's unit fails after the binding");
    expect(registry.getBindingForNode("node-1")).toBeNull();
  });
});
