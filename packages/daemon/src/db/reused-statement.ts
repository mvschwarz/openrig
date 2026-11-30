import type Database from "better-sqlite3";

/** Statements prepared once per connection and reused. Preparing parses and plans the SQL every time, and the fixed
 *  texts that use this run on hot reads: the queue's waiting view, sweep and ladder, and the current-address lookup
 *  behind every seat name. A prepared statement still reads the current data each time it runs, and SQLite
 *  re-prepares it itself after a schema change, so reuse changes no result. Keyed by the connection, so they go with
 *  it, and by SQL text. Callers pass fixed texts only; the cap is a backstop. */
const REUSED_STATEMENT_CAP = 32;
const reusedStatements = new WeakMap<Database.Database, Map<string, Database.Statement>>();
export function reusedStatement(db: Database.Database, sql: string): Database.Statement {
  let byText = reusedStatements.get(db);
  if (!byText) {
    byText = new Map();
    reusedStatements.set(db, byText);
  }
  let statement = byText.get(sql);
  if (!statement) {
    statement = db.prepare(sql);
    if (byText.size < REUSED_STATEMENT_CAP) byText.set(sql, statement);
  }
  return statement;
}
