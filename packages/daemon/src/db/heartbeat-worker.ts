import { Worker, type WorkerOptions } from "node:worker_threads";
import type Database from "better-sqlite3";
import { cooperativeReadFile } from "../domain/execution-candidate-reader.js";
import { HEARTBEAT_SQL } from "../domain/daemon-lifecycle-store.js";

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

const START_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 5_000;
const START_FAILED_EXIT_WAIT_MS = 1_000;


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
  /** Ends the worker. Safe to call more than once; every call shares the one bounded wait. */
  stop(): Promise<void>;
}

export interface HeartbeatWorkerOptions {
  intervalMs: number;
  /** Called once if the worker stops on its own after it started; the caller takes the heartbeat back. */
  onLost?: (why: string) => void;
  warn?: (message: string) => void;
  /** Logs a failed write; the main-thread heartbeat logs the same way and goes on. */
  logError?: (message: string) => void;
  stopTimeoutMs?: number;
  spawn?: (source: URL, options: WorkerOptions) => Worker;
}

/**
 * Starts the heartbeat worker for a file database in WAL mode. Returns null, with nothing started, for a memory
 * database or one not in WAL mode, and when the worker fails to start (after one warning): the caller then runs the
 * heartbeat on the main thread.
 */
export async function startHeartbeatWorker(db: Database.Database, opts: HeartbeatWorkerOptions): Promise<HeartbeatWorker | null> {
  const warn = opts.warn ?? ((message: string) => console.warn(message));
  const logError = opts.logError ?? ((message: string) => console.error(`[lifecycle-heartbeat] write failed (non-fatal) ${message}`));
  const file = cooperativeReadFile(db);
  if (!file) return null;
  const busyTimeoutMs = db.pragma("busy_timeout", { simple: true }) as number;

  let active = false;
  let stopping: Promise<void> | undefined;
  let closedWatch: ReturnType<typeof setInterval> | undefined;
  let worker: Worker;
  try {
    worker = (opts.spawn ?? ((source, options) => new Worker(source, options)))(SOURCE, {
      execArgv: [],
      workerData: { file, intervalMs: opts.intervalMs, sql: HEARTBEAT_SQL, busyTimeoutMs, requireFrom: import.meta.url },
    });
  } catch (error) {
    warn(`Warning: SQLite heartbeat worker could not start (${error instanceof Error ? error.message : String(error)}); the daemon writes its heartbeat on its main thread.`);
    return null;
  }
  let stopped: () => void = () => {};
  const stoppedPromise = new Promise<void>((resolve) => { stopped = resolve; });

  function stop(): Promise<void> {
    stopping ??= stopOnce();
    return stopping;
  }
  async function stopOnce(): Promise<void> {
    active = false;
    clearInterval(closedWatch);
    worker.postMessage("stop");
    // A write in flight on a throttled disk can outlast the wait; shutdown goes on, and the write's guard keeps it
    // from passing the stop mark.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([stoppedPromise, new Promise<void>((resolve) => { timer = setTimeout(resolve, opts.stopTimeoutMs ?? STOP_TIMEOUT_MS); })]);
    clearTimeout(timer);
    void worker.terminate().catch(() => undefined);
  }
  const lost = (why: string) => {
    if (stopping || !active) return;
    active = false;
    warn(`Warning: SQLite heartbeat worker ${why}; the daemon writes its heartbeat on its main thread again.`);
    opts.onLost?.(why);
  };

  let startFailure: string | null = null;
  const ready = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => { startFailure ??= "did not start in time"; resolve(false); }, START_TIMEOUT_MS);
    worker.on("message", (message: { type: string; message?: string }) => {
      if (message.type === "ready") { clearTimeout(timer); resolve(true); }
      else if (message.type === "failed") { clearTimeout(timer); startFailure = `could not start (${message.message})`; resolve(false); }
      else if (message.type === "write-error") logError(message.message ?? "");
      else if (message.type === "stopped") stopped();
    });
    worker.on("error", (error) => { clearTimeout(timer); startFailure ??= `stopped with an error (${error.message})`; lost(`stopped with an error (${error.message})`); resolve(false); stopped(); });
    worker.on("exit", () => { clearTimeout(timer); startFailure ??= "exited"; lost("exited"); resolve(false); stopped(); });
  });

  if (!ready) {
    warn(`Warning: SQLite heartbeat worker ${startFailure ?? "did not start"}; the daemon writes its heartbeat on its main thread.`);
    worker.unref();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      worker.terminate().catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, START_FAILED_EXIT_WAIT_MS); }),
    ]);
    clearTimeout(timer);
    return null;
  }
  worker.unref();
  active = true;
  // A caller that closes the connection without stop() (a test, a startup that failed later) must not leave the
  // worker writing to a file nobody else has open.
  closedWatch = setInterval(() => { if (!db.open) void stop(); }, opts.intervalMs);
  closedWatch.unref();
  return {
    get active() { return active; },
    stop,
  };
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
  opts: Omit<HeartbeatWorkerOptions, "intervalMs" | "onLost"> & { useWorker?: boolean } = {},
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
  const starting = opts.useWorker === false ? Promise.resolve() : startHeartbeatWorker(db, {
    ...opts,
    intervalMs,
    onLost: () => { worker = null; onMain(); },
  }).then((started) => {
    if (!started) return;
    if (stopped) { void started.stop(); return; }
    worker = started;
    offMain();
  }).catch(() => undefined);
  return {
    get where() { return worker?.active ? "worker" as const : "main" as const; },
    stop() {
      stopping ??= (async () => {
        stopped = true;
        offMain();
        await starting;
        await worker?.stop();
        worker = null;
      })();
      return stopping;
    },
  };
}
