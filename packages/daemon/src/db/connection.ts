import Database from "better-sqlite3";
import fs from "node:fs";
import { dirname } from "node:path";
import { withUnplannedBoundLimits } from "./bound-limit.js";
import { withSqliteTiming } from "./sqlite-timing.js";
import { withStatementCache } from "./statement-cache.js";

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
 * Memory-mapped read window for the daemon's connection, in bytes. SQLite clamps the request to its compile-time
 * ceiling (SQLITE_MAX_MMAP_SIZE, 2,147,418,112 bytes in this build), so a larger file is mapped up to that point and
 * read with pread beyond it.
 *
 * In WAL mode a commit from any other connection makes this connection drop its whole page cache when its next read
 * transaction starts (pagerBeginReadTransaction -> pager_reset). The daemon's heartbeat worker commits on its own
 * connection every few seconds, so the cache above rarely outlives a few seconds, and each statement after a reset
 * reread its pages with pread while the loop was held. With the file mapped, a page read after a reset comes from the
 * mapping (the OS page cache) without a system call or a copy. Pages whose newest version is in the WAL are still read
 * from it.
 */
export const DAEMON_SQLITE_MMAP_BYTES = 2 * 1024 * 1024 * 1024;

/*
 * On a createDb connection, a transaction reserves the writer when it begins (`BEGIN IMMEDIATE`), unless its caller asks for
 * `.deferred()`. The lifecycle heartbeat writes on its own connection (heartbeat-worker.ts). A deferred transaction
 * that reads and then writes takes its read snapshot at the first read; a heartbeat commit after that read fails the
 * first write with SQLITE_BUSY_SNAPSHOT ("database is locked") at once, which no busy timeout waits out, and the
 * transaction's callback has by then already run up to that write. Reserved first, the transaction waits for a
 * heartbeat commit on its busy timeout at BEGIN, before its callback runs, and then cannot meet one. #4665, #4679
 * and #5014 reserved the writer in single transactions; createDb makes it the connection's default.
 * A transaction that only reads asks for `.deferred()` so it takes no writer. Nested transactions are savepoints and
 * are unchanged. Statements run outside a transaction are unchanged: SQLite retries an autocommit write's lock through
 * the busy handler.
 */

/**
 * Create a SQLite database connection.
 * Defaults to in-memory for tests. Pass a file path for persistence.
 */
export function createDb(filePath?: string): Database.Database {
  // Match the opener's trimmed filename; anonymous databases and file: names keep their existing handling.
  try {
    const filename = filePath?.trim();
    if (filename && filename !== ":memory:" && !filename.startsWith("file:")) {
      fs.mkdirSync(dirname(filename), { recursive: true });
    }
  } catch { /* Best-effort preparation: let the database open report any actual failure as before. */ }
  const db = new Database(filePath ?? ":memory:");

  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  // Keep temp tables, sort spills and statement journals in memory rather
  // than in a host-chosen temp directory (/var/tmp, /usr/tmp, /tmp). A
  // sandbox can let that directory pass access() yet deny writes to it,
  // which fails nested writes inside a transaction with SQLITE_CANTOPEN.
  db.pragma("temp_store = MEMORY");
  db.pragma(`cache_size = -${DAEMON_SQLITE_CACHE_KIB}`);
  if (filePath) db.pragma(`mmap_size = ${DAEMON_SQLITE_MMAP_BYTES}`);

  // Slow statements, pragmas and transactions are named in the slow-operations log (#3895). Each SQL text is compiled
  // and wrapped for timing once per connection, and a bound LIMIT doesn't compile it again on each run (bound-limit.ts).
  return withStatementCache(withSqliteTiming(withUnplannedBoundLimits(db), { transactionDefault: "immediate" }));
}
