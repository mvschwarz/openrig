import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import { migrate, type Migration } from "../src/db/migrate.js";
import { migrationsForFullTestDb } from "./helpers/test-app.js";
import { cloneAllMigrationsTestDb, createAllMigrationsTestDb, createMigratedTestDb } from "./helpers/test-db-template.js";


function snapshot(db: Database.Database) {
  return {
    objects: db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all(),
    ledger: db.prepare("SELECT name, content_hash FROM schema_migrations ORDER BY name").all(),
  };
}

function settings(db: Database.Database) {
  return {
    memory: db.memory,
    foreign_keys: db.pragma("foreign_keys", { simple: true }),
    temp_store: db.pragma("temp_store", { simple: true }),
    journal_mode: db.pragma("journal_mode", { simple: true }),
  };
}

describe("test-db-template: a clone is the database the migrations would have built", () => {
  it.each([
    ["ALL_MIGRATIONS", ALL_MIGRATIONS],
    ["migrationsForFullTestDb", migrationsForFullTestDb],
  ] as [string, Migration[]][])("a clone of %s has the schema objects and ledger a fresh migrate() writes", (_listName, migrations) => {
    const reference = createDb();
    migrate(reference, migrations);
    const clone = createMigratedTestDb(migrations);
    expect(snapshot(clone)).toEqual(snapshot(reference));
    reference.close();
    clone.close();
  });

  it("a clone is its own database: what one clone changes, the next never sees", () => {
    const first = createAllMigrationsTestDb();
    first.exec("CREATE TABLE template_probe (id TEXT)");
    first.prepare("INSERT INTO schema_migrations (name, content_hash) VALUES (?, ?)").run("999_template_probe.sql", "probe");
    first.close();

    const second = createAllMigrationsTestDb();
    expect(second.prepare("SELECT name FROM sqlite_master WHERE name = ?").all("template_probe")).toEqual([]);
    expect(second.prepare("SELECT name FROM schema_migrations WHERE name = ?").all("999_template_probe.sql")).toEqual([]);
    second.close();
  });

  it("each clone keeps the connection settings of the call pair it replaces", () => {
    const fromCreateDb = createDb();
    migrate(fromCreateDb, ALL_MIGRATIONS);
    const wrappedClone = createAllMigrationsTestDb();
    expect(settings(wrappedClone)).toEqual(settings(fromCreateDb));
    wrappedClone.close();
    fromCreateDb.close();

    const fromPlainMemoryDb = new Database(":memory:");
    migrate(fromPlainMemoryDb, ALL_MIGRATIONS);
    const plainClone = cloneAllMigrationsTestDb();
    expect(settings(plainClone)).toEqual(settings(fromPlainMemoryDb));
    plainClone.close();
    fromPlainMemoryDb.close();
  });
});
