import type { Worker, WorkerOptions } from "node:worker_threads";
import type Database from "better-sqlite3";
import { cooperativeReadFile } from "../domain/execution-candidate-reader.js";
import { HEARTBEAT_SQL } from "../domain/daemon-lifecycle-store.js";
import { startSqliteWorker } from "./sqlite-worker.js";

/**
 * Writes the daemon's lifecycle heartbeat from a worker thread with its own connection (#3895, cause 2).
 *
 * Under buffered disk load the kernel throttles a thread in `balance_dirty_pages` whenever it dirties a page, and a
 * SQLite commit dirties pages through the WAL append. On the main thread that stalls every request. The heartbeat
 * is the one write an idle daemon makes on a timer whatever its state (every HEARTBEAT_INTERVAL_MS, with no seats
 * running), so with it here an idle daemon with no seats no longer writes the WAL from its event loop at all.
 *
 * The statement is the one `DaemonLifecycleStore.recordHeartbeat` runs, with the same not-stopped guard, so a tick
 * that lands after the stop mark still cannot move last-seen past it.
 *
 * Not covered:
 * - Every other write, request-path or timed, stays on the main thread.
 * - While this connection holds the write lock, a write on the main connection waits for it (its busy timeout). A
 *   heartbeat holds the lock for one small commit; under the same throttling that commit can take as long as the
 *   main thread's own would have, and a main-thread write that arrives then waits out the rest of it.
 *
 * If the worker can't start, or stops, the caller writes the heartbeat on the main thread as before (one warning).
 */

const SOURCE = new URL(`data:text/javascript,${encodeURIComponent(`
import { parentPort, workerData } from "node:worker_threads";
import { createRequire } from "node:module";
let db;
let beat;
try {
  const Database = createRequire(workerData.requireFrom)("better-sqlite3");
  db = new Database(workerData.file, { fileMustExist: true, timeout: workerData.busyTimeoutMs });
  if (db.pragma("journal_mode", { simple: true }) !== "wal") throw new Error("database is not in WAL mode");
  // This connection must never checkpoint inside its own commit: that would put the checkpoint's fsyncs back on a
  // writer. The checkpoint worker, or the main connection when it has none, does that.
  db.pragma("wal_autocheckpoint = 0");
  beat = db.prepare(workerData.sql);
} catch (error) {
  parentPort.postMessage({ type: "failed", message: String(error && error.message || error) });
  process.exit(1);
}
const tick = () => {
  try { beat.run(new Date().toISOString()); }
  catch (error) { parentPort.postMessage({ type: "write-error", message: String(error && error.message || error) }); }
};
const timer = setInterval(tick, workerData.intervalMs);
parentPort.on("message", (message) => {
  if (message !== "stop") return;
  clearInterval(timer);
  try { db.close(); } catch {}
  parentPort.postMessage({ type: "stopped" });
  parentPort.close();
});
parentPort.postMessage({ type: "ready" });
`)}`);

export interface HeartbeatWorker {
  /** True while the worker writes the heartbeat. */
  readonly active: boolean;
  /** Resolves true once the worker writes the heartbeat; false if it failed to start or was stopped first. */
  readonly ready: Promise<boolean>;
  /** Ends the worker, even one still starting. Safe to call more than once; every call shares the one bounded wait. */
  stop(): Promise<void>;
}

export interface HeartbeatWorkerOptions {
  intervalMs: number;
  /** Called once if the worker stops on its own after it started; the caller takes the heartbeat back. */
  onLost?: (why: string) => void;
  /** Called when the worker is ready, before it counts as active; the caller hands it the heartbeat. */
  onReady?: () => void;
  warn?: (message: string) => void;
  /** Logs a failed write; the main-thread heartbeat logs the same way and goes on. */
  logError?: (message: string) => void;
  stopTimeoutMs?: number;
  spawn?: (source: URL, options: WorkerOptions) => Worker;
}

/**
 * Starts the heartbeat worker for a file database in WAL mode and returns at once, without waiting for it to be ready.
 * Returns null, with nothing started, for a memory database or one not in WAL mode, and when the worker thread can't
 * be created (after one warning). If it fails to start later, `ready` resolves false after one warning: the caller then
 * runs the heartbeat on the main thread. The lifecycle (start, handshake, timeouts, bounded stop, a stop while still
 * starting) is the one the checkpoint worker shares (sqlite-worker.ts).
 */
export function launchHeartbeatWorker(db: Database.Database, opts: HeartbeatWorkerOptions): HeartbeatWorker | null {
  const warn = opts.warn ?? ((message: string) => console.warn(message));
  const logError = opts.logError ?? ((message: string) => console.error(`[lifecycle-heartbeat] write failed (non-fatal) ${message}`));
  const file = cooperativeReadFile(db);
  if (!file) return null;
  const busyTimeoutMs = db.pragma("busy_timeout", { simple: true }) as number;

  // A tick that lands after the stop mark is held by the statement's own guard, so a write cut short by the stop's
  // bound cannot move last-seen past it.
  const worker = startSqliteWorker(db, {
    file,
    source: SOURCE,
    workerData: { intervalMs: opts.intervalMs, sql: HEARTBEAT_SQL, busyTimeoutMs },
    watchMs: opts.intervalMs,
    stopTimeoutMs: opts.stopTimeoutMs,
    spawn: opts.spawn,
    onStartFailed: (why) => warn(`Warning: SQLite heartbeat worker ${why}; the daemon writes its heartbeat on its main thread.`),
    onReady: opts.onReady,
    onLost: (why) => {
      warn(`Warning: SQLite heartbeat worker ${why}; the daemon writes its heartbeat on its main thread again.`);
      opts.onLost?.(why);
    },
    onMessage: (message) => { if (message.type === "write-error") logError(message.message ?? ""); },
  });
  if (!worker) return null;
  return {
    get active() { return worker.active; },
    ready: worker.ready,
    stop: worker.stop,
  };
}

/** Starts the heartbeat worker and waits until it is ready: the worker, or null if it couldn't start (see launchHeartbeatWorker). */
export async function startHeartbeatWorker(db: Database.Database, opts: HeartbeatWorkerOptions): Promise<HeartbeatWorker | null> {
  const worker = launchHeartbeatWorker(db, opts);
  if (!worker || !(await worker.ready)) return null;
  return worker;
}

export interface LifecycleHeartbeat {
  /** Where the heartbeat is written now. */
  readonly where: "main" | "worker";
  /** Stops the heartbeat, wherever it runs. Safe to call more than once. */
  stop(): Promise<void>;
}

/**
 * Starts the lifecycle heartbeat. It begins on the main thread at once, so there is never a gap in last-seen, and moves
 * to the worker when the worker is ready. If the worker can't start, or is lost later, the main thread keeps (or takes
 * back) the heartbeat.
 */
export function startLifecycleHeartbeat(
  db: Database.Database,
  recordHeartbeat: (nowIso: string) => void,
  intervalMs: number,
  opts: Omit<HeartbeatWorkerOptions, "intervalMs" | "onLost" | "onReady"> & { useWorker?: boolean } = {},
): LifecycleHeartbeat {
  let timer: ReturnType<typeof setInterval> | null = null;
  let worker: HeartbeatWorker | null = null;
  let stopped = false;
  let stopping: Promise<void> | undefined;
  const onMain = () => {
    if (timer || stopped) return;
    timer = setInterval(() => {
      try {
        recordHeartbeat(new Date().toISOString());
      } catch (err) {
        console.error("[lifecycle-heartbeat] write failed (non-fatal)", err);
      }
    }, intervalMs);
  };
  const offMain = () => { if (timer) clearInterval(timer); timer = null; };
  onMain();
  // The worker takes the heartbeat when it is ready (synchronously, so the two never both write), and the main thread
  // takes it back if the worker is lost.
  if (opts.useWorker !== false) {
    try {
      worker = launchHeartbeatWorker(db, {
        ...opts,
        intervalMs,
        onReady: offMain,
        onLost: () => { worker = null; onMain(); },
      });
    } catch {
      // The heartbeat stays on the main thread.
    }
  }
  return {
    get where() { return worker?.active ? "worker" as const : "main" as const; },
    stop() {
      stopping ??= (async () => {
        stopped = true;
        offMain();
        // A worker still starting is waited for, then stopped, all within the stop's one bound (sqlite-worker.ts), so
        // this stays within that bound whatever state the worker is in.
        await worker?.stop();
      })();
      return stopping;
    },
  };
}
