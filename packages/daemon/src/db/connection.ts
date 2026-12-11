import Database from "better-sqlite3";
import { withSqliteTiming } from "./sqlite-timing.js";

/**
 * SQLite page cache for the daemon's connection, in KiB (negative pragma form).
 *
 * better-sqlite3 builds SQLite with SQLITE_DEFAULT_CACHE_SIZE=-16000 (~16 MB).
 * Every daemon read runs synchronously on the event loop, so a working set
 * larger than the cache turns each statement into a run of cold page reads
 * (pread) while the loop is frozen. Profiling a busy daemon found about 7%
 * of busy wall time inside synchronous SQLite spans, almost all in
 * readDbPage -> pread, on a 2.8 GB database. The cache is allocated lazily
 * page by page, so this is a 16x ceiling, not an upfront allocation.
 */
export const DAEMON_SQLITE_CACHE_KIB = 256 * 1024;

/**
 * Create a SQLite database connection.
 * Defaults to in-memory for tests. Pass a file path for persistence.
 */
export function createDb(filePath?: string): Database.Database {
  const db = new Database(filePath ?? ":memory:");

  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  // Keep temp tables, sort spills and statement journals in memory rather
  // than in a host-chosen temp directory (/var/tmp, /usr/tmp, /tmp). A
  // sandbox can let that directory pass access() yet deny writes to it,
  // which fails nested writes inside a transaction with SQLITE_CANTOPEN.
  db.pragma("temp_store = MEMORY");
  db.pragma(`cache_size = -${DAEMON_SQLITE_CACHE_KIB}`);

  // Slow statements, pragmas and transactions are named in the slow-operations log (#3895).
  return withSqliteTiming(db);
}
