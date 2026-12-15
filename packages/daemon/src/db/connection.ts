import Database from "better-sqlite3";
import fs from "node:fs";
import { dirname } from "node:path";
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

/**
 * Create a SQLite database connection.
 * Defaults to in-memory for tests. Pass a file path for persistence.
 */
/** Owner-only mode for database files and their WAL/SHM sidecars on POSIX. */
export const DAEMON_DB_FILE_MODE = 0o600;

/** Live connections per resolved database path in this process. A second `createDb` on the
 *  same file must not open and close a descriptor on its `-shm`/`-wal` sidecars: closing any
 *  descriptor for a file releases every POSIX record lock this process holds on it. */
const liveDbPaths = new Map<string, number>();

/**
 * Resolve a path the way the kernel walks it: each existing symlink is followed before the
 * remaining components, so a `..` after a symlinked directory applies to the link's target
 * rather than to the lexical parent. Missing trailing components are kept literally. Returns
 * null when a link cannot be read or the chain is too deep.
 */
function resolvePathComponents(input: string, maxLinks = 32): string | null {
  let links = 0;
  let resolved = input.startsWith("/") ? "/" : process.cwd();
  const pending = input.split("/").filter((part) => part.length > 0);
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === ".") continue;
    if (part === "..") { resolved = dirname(resolved); continue; }
    const next = resolved === "/" ? `/${part}` : `${resolved}/${part}`;
    let stat: fs.Stats;
    try { stat = fs.lstatSync(next); }
    catch { resolved = next; continue; }
    if (!stat.isSymbolicLink()) { resolved = next; continue; }
    if (++links > maxLinks) return null;
    let target: string;
    try { target = fs.readlinkSync(next); } catch { return null; }
    if (target.startsWith("/")) resolved = "/";
    pending.unshift(...target.split("/").filter((part) => part.length > 0));
  }
  return resolved;
}

function tightenOneDbFile(candidate: string): void {
  // O_NOFOLLOW refuses a symlink entry itself instead of chmodding its target, so a
  // planted sidecar link cannot redirect this tightening onto an unrelated file.
  const flags = fs.constants.O_RDWR | fs.constants.O_NOFOLLOW;
  let fd: number;
  try { fd = fs.openSync(candidate, flags); }
  catch { return; /* Missing, a symlink, or not openable read-write: leave it alone. */ }
  try {
    if (fs.fstatSync(fd).isFile()) fs.fchmodSync(fd, DAEMON_DB_FILE_MODE);
  } catch { /* Best effort: opening the database reports any real failure. */ }
  finally { fs.closeSync(fd); }
}

function tightenDbFileMode(filePath: string): void {
  if (process.platform === "win32") return;
  // SQLite derives sidecars from the resolved database path, so a symlinked main file
  // uses the target's -wal/-shm, never the alias's. Resolve before deriving them.
  const resolved = resolvePathComponents(filePath) ?? filePath;
  for (const candidate of [resolved, `${resolved}-wal`, `${resolved}-shm`]) tightenOneDbFile(candidate);
}

/**
 * Create a missing database file at owner-only mode before SQLite opens it, so a database
 * in a pre-existing world-readable parent directory never exists at a looser mode, not even
 * briefly. Existing files are left untouched here; `tightenDbFileMode` narrows them after open.
 * A symlinked path is followed component by component: `realpathSync` fails on a dangling
 * link, and SQLite would otherwise create the link's target at the default mode before the
 * tightening pass.
 */
function createMissingDbFile(filePath: string): void {
  if (process.platform === "win32") return;
  const candidate = resolvePathComponents(filePath);
  if (candidate === null) return;
  try {
    const fd = fs.openSync(candidate, "wx", DAEMON_DB_FILE_MODE);
    fs.closeSync(fd);
  } catch { /* Exists already, or opening the database below reports the real failure. */ }
}

export function createDb(filePath?: string): Database.Database {
  // Match the opener's trimmed filename; anonymous databases and file: names keep their existing handling.
  const filename = filePath?.trim();
  const isFileDb = Boolean(filename && filename !== ":memory:" && !filename.startsWith("file:"));
  try {
    if (isFileDb) fs.mkdirSync(dirname(filename!), { recursive: true, mode: 0o700 });
  } catch { /* Best-effort preparation: let the database open report any actual failure as before. */ }
  const key = isFileDb ? resolvePathComponents(filename!) ?? filename! : "";
  if (isFileDb) createMissingDbFile(filename!);
  const canTighten = isFileDb && (liveDbPaths.get(key) ?? 0) === 0;
  const db = new Database(filePath ?? ":memory:");
  // Skip the tightening pass while another connection in this process holds locks on the
  // same database: opening and closing its sidecars would release those POSIX locks.
  if (canTighten) tightenDbFileMode(filename!);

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
  // and wrapped for timing once per connection.
  const wrapped = withStatementCache(withSqliteTiming(db));
  if (isFileDb) {
    liveDbPaths.set(key, (liveDbPaths.get(key) ?? 0) + 1);
    const close = wrapped.close.bind(wrapped) as (error?: Error) => Database.Database;
    let counted = true;
    wrapped.close = ((error?: Error) => {
      try { return close(error); }
      finally {
        if (counted) {
          counted = false;
          const remaining = (liveDbPaths.get(key) ?? 1) - 1;
          if (remaining <= 0) liveDbPaths.delete(key); else liveDbPaths.set(key, remaining);
        }
      }
    }) as typeof wrapped.close;
  }
  return wrapped;
}
