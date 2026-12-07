import Database from "better-sqlite3";
import { ALL_MIGRATIONS } from "../../src/db/all-migrations.js";
import { createDb } from "../../src/db/connection.js";
import { migrate, type Migration } from "../../src/db/migrate.js";
import { withSqliteTiming } from "../../src/db/sqlite-timing.js";

const templates = new Map<Migration[], Buffer>();

function templateFor(migrations: Migration[]): Buffer {
  let template = templates.get(migrations);
  if (template === undefined) {
    const seeded = createDb();
    migrate(seeded, migrations);
    template = seeded.serialize();
    seeded.close();
    templates.set(migrations, template);
  }
  return template;
}

export function createMigratedTestDb(migrations: Migration[]): Database.Database {
  const db = new Database(templateFor(migrations));
  db.pragma("foreign_keys = ON");
  db.pragma("temp_store = MEMORY");
  return withSqliteTiming(db);
}

export function createAllMigrationsTestDb(): Database.Database {
  return createMigratedTestDb(ALL_MIGRATIONS);
}

export function cloneAllMigrationsTestDb(): Database.Database {
  return new Database(templateFor(ALL_MIGRATIONS));
}
