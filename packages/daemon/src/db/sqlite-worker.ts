import { Worker, type WorkerOptions } from "node:worker_threads";
import type Database from "better-sqlite3";

/**
 * The lifecycle shared by the daemon's SQLite worker threads (#3895): the checkpoint worker (wal-checkpointer.ts) and
 * the heartbeat worker (heartbeat-worker.ts). Each opens its own connection to the daemon's file in its own thread;
 * this helper starts that thread, runs the ready/failed/stopped handshake with its timeouts, stops it within a bounded
 * wait, and tells the caller when to fall back to the main thread. What the worker does, and what falling back means,
 * stays with each caller.
 *
 * The worker's source must:
 * - post `{ type: "ready" }` once its connection is open, or `{ type: "failed", message }` and exit if it can't open;
 * - on the message "stop", close its connection, post `{ type: "stopped" }` and close its port.
 * It is given `workerData.file` (the database file) and `workerData.requireFrom` (where to resolve better-sqlite3 from),
 * besides the caller's own workerData.
 *
 * Stopping is the same whatever state the worker is in:
 * - Ready: the worker is asked to stop and given `stopTimeoutMs` to close its connection.
 * - Still starting: stop() waits for the start to end, because terminating a thread while it loads the native SQLite
 *   module can abort the whole process (better-sqlite3's init has no way back from a failure there). A worker that comes
 *   up is then asked to stop the normal way, one that fails or ends is left to end, and only a start still running when
 *   the wait runs out (a file open on a stalled disk) is terminated. The wait for the start and the stop after it share
 *   the one `stopTimeoutMs`. A "ready" that arrives after stop() began never makes the worker active.
 * - Failed or lost: nothing is left to stop.
 * Every stop() call shares the one bounded wait, so a second call made after the wait ran out does not wait again on a
 * thread that is still inside a synchronous SQLite call.
 */

export const SQLITE_WORKER_START_TIMEOUT_MS = 10_000;
export const SQLITE_WORKER_STOP_TIMEOUT_MS = 5_000;
/** How long a start that failed waits for the worker thread to end before startup goes on without it. */
export const SQLITE_WORKER_START_FAILED_EXIT_WAIT_MS = 1_000;

export interface SqliteWorkerMessage {
  type: string;
  message?: string;
}

export interface SqliteWorkerSpec {
  /** The database file the worker opens (cooperativeReadFile's answer). */
  file: string;
  source: URL;
  workerData: Record<string, unknown>;
  /** How often to check that the main connection is still open; a closed one stops the worker. */
  watchMs: number;
  /** Called once if the worker fails to start (a throw from spawn, a "failed" message, an error or exit, a timeout). */
  onStartFailed(why: string): void;
  /** Called synchronously when the worker says it is ready, before it counts as active. Not called after stop(). If it
   *  throws, the start counts as failed (onStartFailed, `ready` false). */
  onReady?(): void;
  /** Called once if the worker ends on its own after it was ready, unless stop() has begun. */
  onLost(why: string): void;
  /** The worker's own messages (anything but ready, failed and stopped). */
  onMessage?(message: SqliteWorkerMessage): void;
  /** Called once when stop() has finished its wait, whatever state the worker was in. */
  onStopped?(): void;
  stopTimeoutMs?: number;
  startTimeoutMs?: number;
  spawn?: (source: URL, options: WorkerOptions) => Worker;
}

export interface SqliteWorker {
  /** True from "ready" until stop() begins or the worker is lost. */
  readonly active: boolean;
  /** True once stop() has been called. */
  readonly stopping: boolean;
  /** Resolves true once the worker is active; false if it failed to start or stop() came first. Never rejects. */
  readonly ready: Promise<boolean>;
  /** Ends the worker in whatever state it is in; see above. Safe to call more than once. */
  stop(): Promise<void>;
}

type Phase = "starting" | "active" | "ended";

const BOUND = Symbol("bound");

/** One bound for several waits in a row: each races `over`, which settles BOUND `ms` after this was called, so a later
 *  wait gets only what the earlier ones left. Node's timers run on libuv's monotonic clock, so a change to the system
 *  clock between the waits neither stretches the bound nor cuts it short. */
function sharedBound(ms: number): { over: Promise<typeof BOUND>; clear(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const over = new Promise<typeof BOUND>((resolve) => { timer = setTimeout(() => resolve(BOUND), ms); });
  return { over, clear: () => clearTimeout(timer) };
}

function boundedWait(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work.then(() => undefined, () => undefined),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Starts a SQLite worker thread. Returns null, after onStartFailed, if the thread can't be created at all; otherwise a
 * handle whose `ready` says how the start ended.
 */
export function startSqliteWorker(db: Database.Database, spec: SqliteWorkerSpec): SqliteWorker | null {
  const stopTimeoutMs = spec.stopTimeoutMs ?? SQLITE_WORKER_STOP_TIMEOUT_MS;
  // execArgv: [] as in profile-resolution-worker.ts: the worker needs none of the daemon's loaders or flags.
  // new Worker() can throw where it stands (no thread to be had, for one), before there is a worker to listen to.
  let worker: Worker;
  try {
    worker = (spec.spawn ?? ((source, options) => new Worker(source, options)))(spec.source, {
      execArgv: [],
      workerData: { ...spec.workerData, file: spec.file, requireFrom: import.meta.url },
    });
  } catch (error) {
    spec.onStartFailed(`could not start (${error instanceof Error ? error.message : String(error)})`);
    return null;
  }

  let phase: Phase = "starting";
  let stopping: Promise<void> | undefined;
  let startFailing: Promise<void> | undefined;
  let closedWatch: ReturnType<typeof setInterval> | undefined;
  let resolveReady: (ready: boolean) => void = () => {};
  const ready = new Promise<boolean>((resolve) => { resolveReady = resolve; });
  // Settles when the worker says "stopped", or its thread ends.
  let ended: () => void = () => {};
  const endedPromise = new Promise<void>((resolve) => { ended = resolve; });
  // Settles when the start is over, whatever stop() has done meanwhile: "ready", or "ended" (it failed, or its thread ended).
  let startOver: (how: "ready" | "ended") => void = () => {};
  const startOverPromise = new Promise<"ready" | "ended">((resolve) => { startOver = resolve; });

  const startTimer = setTimeout(() => startFailed("did not start in time"), spec.startTimeoutMs ?? SQLITE_WORKER_START_TIMEOUT_MS);

  function startFailed(why: string): void {
    if (phase !== "starting" || stopping) return;
    phase = "ended";
    clearTimeout(startTimer);
    spec.onStartFailed(why);
    // terminate() resolves when the thread has ended, and a thread inside a synchronous SQLite call (opening the file
    // on a stalled disk) ends only when that call returns. Startup waits a moment for a tidy end and then goes on
    // without it: the thread ends at its next return to JavaScript.
    worker.unref();
    startFailing = boundedWait(worker.terminate(), SQLITE_WORKER_START_FAILED_EXIT_WAIT_MS).then(() => resolveReady(false));
  }

  function becameReady(): void {
    if (phase !== "starting" || stopping) return;
    clearTimeout(startTimer);
    // The caller's hook runs inside the worker's message listener, where a throw would escape as an uncaught exception
    // and leave `ready` unsettled. (The checkpointer's hook writes a pragma on the main connection, which throws if that
    // connection was closed while the worker started.) A hook that throws is a failed start: the caller falls back,
    // `ready` settles false, and the thread is terminated within the start-failure bound.
    try {
      spec.onReady?.();
    } catch (error) {
      startFailed(`could not take over (${error instanceof Error ? error.message : String(error)})`);
      return;
    }
    // Never keeps the process alive on its own.
    worker.unref();
    phase = "active";
    // A caller that closes the connection without stop() (a test, a startup that failed later) must not leave the
    // worker working on a file nobody else has open.
    closedWatch = setInterval(() => { if (!db.open) void stop(); }, spec.watchMs);
    closedWatch.unref();
    resolveReady(true);
  }

  function threadEnded(why: string): void {
    ended();
    startOver("ended");
    if (phase === "starting") { startFailed(why); return; }
    if (phase !== "active" || stopping) return;
    phase = "ended";
    clearInterval(closedWatch);
    spec.onLost(why);
  }

  worker.on("message", (message: SqliteWorkerMessage) => {
    if (message.type === "ready") { startOver("ready"); becameReady(); }
    else if (message.type === "failed") { startOver("ended"); startFailed(`could not start (${message.message})`); }
    else if (message.type === "stopped") ended();
    else spec.onMessage?.(message);
  });
  worker.on("error", (error) => threadEnded(`stopped with an error (${error.message})`));
  worker.on("exit", () => threadEnded("exited"));

  function stop(): Promise<void> {
    stopping ??= stopOnce();
    return stopping;
  }
  async function stopOnce(): Promise<void> {
    clearInterval(closedWatch);
    const was = phase;
    phase = "ended";
    if (was === "starting" && !startFailing) {
      // Shutdown came before readiness. Terminating now could land while the thread loads the native SQLite module, and a
      // failure there aborts the whole process. So the start is waited for, within the same bound a ready worker gets: a
      // worker that comes up is asked to stop the normal way, one that failed or ended is left to end, and only a start
      // still running when the bound runs out (a file open on a stalled disk) is terminated. Its "ready" never makes it
      // active: the phase is already "ended".
      clearTimeout(startTimer);
      worker.unref();
      // The wait for the start and the wait for the worker to end share one timer, so the second gets the remainder.
      const bound = sharedBound(stopTimeoutMs);
      try {
        const how = await Promise.race([startOverPromise, bound.over]);
        if (how === "ready") {
          worker.postMessage("stop");
          await Promise.race([endedPromise, bound.over]);
          void worker.terminate().catch(() => undefined);
        } else if (how === "ended") {
          if (await Promise.race([endedPromise, bound.over]) === BOUND) void worker.terminate().catch(() => undefined);
        } else {
          void worker.terminate().catch(() => undefined);
        }
      } finally {
        bound.clear();
      }
      resolveReady(false);
    } else if (startFailing) {
      // A failed start's cleanup keeps its own bound and still settles `ready`; stop() waits for it only as long as
      // the caller's stop timeout allows.
      await boundedWait(startFailing, stopTimeoutMs);
    } else {
      worker.postMessage("stop");
      // Work in flight on a throttled disk can outlast the wait; shutdown goes on without it.
      await boundedWait(endedPromise, stopTimeoutMs);
      void worker.terminate().catch(() => undefined);
    }
    spec.onStopped?.();
  }

  return {
    get active() { return phase === "active" && !stopping; },
    get stopping() { return stopping !== undefined; },
    ready,
    stop,
  };
}
