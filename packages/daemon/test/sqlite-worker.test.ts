import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { startSqliteWorker, type SqliteWorkerSpec } from "../src/db/sqlite-worker.js";

// #3895: the lifecycle the checkpoint and heartbeat workers share. Here, a stop that comes while the worker is still
// starting: it waits, within the stop bound, for the start to end (terminating a thread while it loads the native SQLite
// module aborts the whole process), and a "ready" that comes after the stop began never makes the worker active.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fileDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-worker-"));
  const file = path.join(dir, "openrig.sqlite");
  const db = createDb(file);
  cleanups.push(() => { if (db.open) db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { db, file };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A stand-in that says ready only after `readyAfterMs`, as a worker opening the file on a stalled disk would. */
function slowStarter(readyAfterMs: number, spawned: Worker[]) {
  return (_source: URL, options: ConstructorParameters<typeof Worker>[1]) => {
    const worker = new Worker(
      `const { parentPort } = require("node:worker_threads");
       setTimeout(() => parentPort.postMessage({ type: "ready" }), ${readyAfterMs});
       parentPort.on("message", (m) => { if (m === "stop") { parentPort.postMessage({ type: "stopped" }); parentPort.close(); } });`,
      { ...options, eval: true },
    );
    spawned.push(worker);
    return worker;
  };
}

/** A stand-in that says ready after `readyAfterMs` and then never answers "stop", like a worker stuck in a write. */
function readyButSilent(readyAfterMs: number, spawned: Worker[]) {
  return (_source: URL, options: ConstructorParameters<typeof Worker>[1]) => {
    const worker = new Worker(
      `const { parentPort } = require("node:worker_threads");
       setTimeout(() => parentPort.postMessage({ type: "ready" }), ${readyAfterMs});
       parentPort.on("message", () => {});
       setInterval(() => {}, 1000);`,
      { ...options, eval: true },
    );
    spawned.push(worker);
    return worker;
  };
}

function spec(file: string, over: Partial<SqliteWorkerSpec>): SqliteWorkerSpec {
  return {
    file, source: new URL("data:text/javascript,"), workerData: {}, watchMs: 20,
    onStartFailed: vi.fn(), onLost: vi.fn(), onReady: vi.fn(), onStopped: vi.fn(),
    ...over,
  };
}

describe("startSqliteWorker: stop() while the worker is still starting", () => {
  it("waits for the start to end instead of terminating, then stops a worker that came up the normal way; it never becomes active", async () => {
    const { db, file } = fileDb();
    const spawned: Worker[] = [];
    const s = spec(file, { spawn: slowStarter(400, spawned), stopTimeoutMs: 2000 });
    const worker = startSqliteWorker(db, s)!;
    const terminated = vi.spyOn(spawned[0]!, "terminate");
    const posted = vi.spyOn(spawned[0]!, "postMessage");
    await sleep(30);
    const t0 = Date.now();
    await worker.stop();
    // It waited for the ~400 ms start, well inside the 2000 ms bound, and asked the worker to stop rather than ending it.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(posted).toHaveBeenCalledWith("stop");
    expect(vi.mocked(terminated).mock.invocationCallOrder[0] ?? Infinity).toBeGreaterThan(vi.mocked(posted).mock.invocationCallOrder[0]!);
    expect(await worker.ready).toBe(false);
    expect(worker.active).toBe(false);
    expect(s.onReady).not.toHaveBeenCalled();
    expect(s.onStartFailed).not.toHaveBeenCalled();
    expect(s.onLost).not.toHaveBeenCalled();
    expect(s.onStopped).toHaveBeenCalledTimes(1);
  });

  it("does not terminate a worker whose start fails while stop() waits: stop() returns when its thread ends", async () => {
    const { db, file } = fileDb();
    const spawned: Worker[] = [];
    // As the real workers do when they can't open the file: post failed, then exit.
    const failsLate = (_source: URL, options: ConstructorParameters<typeof Worker>[1]) => {
      const worker = new Worker(
        `const { parentPort } = require("node:worker_threads");
         setTimeout(() => { parentPort.postMessage({ type: "failed", message: "disk" }); process.exit(1); }, 200);`,
        { ...options, eval: true },
      );
      spawned.push(worker);
      return worker;
    };
    const s = spec(file, { spawn: failsLate, stopTimeoutMs: 2000 });
    const worker = startSqliteWorker(db, s)!;
    const terminated = vi.spyOn(spawned[0]!, "terminate");
    await sleep(30);
    const t0 = Date.now();
    await worker.stop();
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(terminated).not.toHaveBeenCalled();
    expect(await worker.ready).toBe(false);
    expect(worker.active).toBe(false);
    expect(s.onReady).not.toHaveBeenCalled();
    expect(s.onLost).not.toHaveBeenCalled();
    expect(s.onStopped).toHaveBeenCalledTimes(1);
  });

  it("terminates a start that is still running when the stop bound runs out, without waiting past the bound", async () => {
    const { db, file } = fileDb();
    const spawned: Worker[] = [];
    // A start that never ends on its own (a file open on a stalled disk).
    const s = spec(file, { spawn: slowStarter(60_000, spawned), stopTimeoutMs: 200 });
    const worker = startSqliteWorker(db, s)!;
    const terminated = vi.spyOn(spawned[0]!, "terminate");
    const exited = new Promise<void>((resolve) => spawned[0]!.once("exit", () => resolve()));
    await sleep(30);
    const t0 = Date.now();
    await worker.stop();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(terminated).toHaveBeenCalledTimes(1);
    await exited;
    expect(await worker.ready).toBe(false);
    expect(worker.active).toBe(false);
    expect(s.onReady).not.toHaveBeenCalled();
    expect(s.onStopped).toHaveBeenCalledTimes(1);
  });

  it("a ready worker keeps the stop handshake: asked to stop, it answers stopped", async () => {
    const { db, file } = fileDb();
    const spawned: Worker[] = [];
    const s = spec(file, { spawn: slowStarter(0, spawned), stopTimeoutMs: 2000 });
    const worker = startSqliteWorker(db, s)!;
    expect(await worker.ready).toBe(true);
    expect(worker.active).toBe(true);
    expect(s.onReady).toHaveBeenCalledTimes(1);
    const posted = vi.spyOn(spawned[0]!, "postMessage");
    await worker.stop();
    expect(posted).toHaveBeenCalledWith("stop");
    expect(worker.active).toBe(false);
    expect(s.onStopped).toHaveBeenCalledTimes(1);
    expect(s.onLost).not.toHaveBeenCalled();
  });
  it("a ready that was already on its way when stop() began does not make the worker active", async () => {
    const { db, file } = fileDb();
    // The stand-in posts ready as soon as it runs; stop() is called before that message can be handled.
    const ready = (_source: URL, options: ConstructorParameters<typeof Worker>[1]) => new Worker(
      `const { parentPort } = require("node:worker_threads"); parentPort.postMessage({ type: "ready" }); setInterval(() => {}, 1000);`,
      { ...options, eval: true },
    );
    const s = spec(file, { spawn: ready, stopTimeoutMs: 2000 });
    const worker = startSqliteWorker(db, s)!;
    // Let the thread start and post ready, without letting the main thread handle that message.
    const until = Date.now() + 300;
    while (Date.now() < until) { /* busy wait: no event-loop turn */ }
    await worker.stop();
    await sleep(50);
    expect(await worker.ready).toBe(false);
    expect(worker.active).toBe(false);
    expect(s.onReady).not.toHaveBeenCalled();
  });
});

describe("startSqliteWorker: a stop during the start keeps one bound, whatever the system clock does", () => {
  // The wait for the start and the wait for the worker to end share stopTimeoutMs. Elapsed time is read from
  // performance.now(), which a system clock change doesn't move.
  it.each([
    ["back", -3_000],
    ["forward", 3_000],
  ])("a system clock set %s while the stop waits for the start neither stretches nor cuts the bound", async (_direction, stepMs) => {
    const { db, file } = fileDb();
    const spawned: Worker[] = [];
    const s = spec(file, { spawn: readyButSilent(150, spawned), stopTimeoutMs: 600 });
    const worker = startSqliteWorker(db, s)!;
    const terminated = vi.spyOn(spawned[0]!, "terminate");
    const posted = vi.spyOn(spawned[0]!, "postMessage");
    await sleep(30);
    const wallClock = Date.now.bind(Date);
    let restoreClock = () => {};
    cleanups.push(() => restoreClock());
    // The system clock moves once, after the stop began and before the worker says ready.
    setTimeout(() => {
      const clock = vi.spyOn(Date, "now").mockImplementation(() => wallClock() + stepMs);
      restoreClock = () => clock.mockRestore();
    }, 60);
    const t0 = performance.now();
    await worker.stop();
    const took = performance.now() - t0;
    restoreClock();
    // The worker came up inside the bound and was asked to stop; it never answered, so it was ended when the one
    // 600 ms bound ran out: not 3 s later (clock set back), and not as soon as it came up (clock set forward).
    expect(posted).toHaveBeenCalledWith("stop");
    expect(took).toBeGreaterThanOrEqual(500);
    expect(took).toBeLessThan(1_000);
    expect(terminated).toHaveBeenCalledTimes(1);
    expect(worker.active).toBe(false);
    expect(s.onReady).not.toHaveBeenCalled();
    expect(s.onStopped).toHaveBeenCalledTimes(1);
  });

  it("a start that ends late leaves the stop only the rest of the bound, not a fresh one", async () => {
    const { db, file } = fileDb();
    const spawned: Worker[] = [];
    const s = spec(file, { spawn: readyButSilent(500, spawned), stopTimeoutMs: 1_000 });
    const worker = startSqliteWorker(db, s)!;
    const terminated = vi.spyOn(spawned[0]!, "terminate");
    const posted = vi.spyOn(spawned[0]!, "postMessage");
    await sleep(30);
    const t0 = performance.now();
    await worker.stop();
    const took = performance.now() - t0;
    // Ready came about halfway through the bound; a fresh bound for the stop would have taken about 1,500 ms.
    expect(posted).toHaveBeenCalledWith("stop");
    expect(took).toBeGreaterThanOrEqual(900);
    expect(took).toBeLessThan(1_400);
    expect(terminated).toHaveBeenCalledTimes(1);
    expect(s.onStopped).toHaveBeenCalledTimes(1);
  });
});

describe("startSqliteWorker: an onReady hook that throws", () => {
  it("is a failed start: onStartFailed once, ready settles false, the thread is terminated, nothing escapes", async () => {
    const { db, file } = fileDb();
    const spawned: Worker[] = [];
    const s = spec(file, { spawn: slowStarter(0, spawned), onReady: vi.fn(() => { throw new Error("main connection gone"); }) });
    const worker = startSqliteWorker(db, s)!;
    const exited = new Promise<void>((resolve) => spawned[0]!.once("exit", () => resolve()));
    expect(await worker.ready).toBe(false);
    expect(s.onReady).toHaveBeenCalledTimes(1);
    expect(s.onStartFailed).toHaveBeenCalledTimes(1);
    expect(vi.mocked(s.onStartFailed).mock.calls[0]![0]).toMatch(/main connection gone/);
    expect(worker.active).toBe(false);
    await exited;
    await worker.stop();
    expect(s.onLost).not.toHaveBeenCalled();
  });
});

describe("startSqliteWorker: stop() after a failed start", () => {
  it("waits for the failed start's cleanup no longer than the stop timeout, and the cleanup still settles ready", async () => {
    const { db, file } = fileDb();
    const spawned: Worker[] = [];
    // The stand-in fails its start at once; its termination is held back ~800 ms, as a thread inside a synchronous
    // SQLite call on a stalled disk would be. That is inside the 1000 ms failed-start bound, far beyond a 50 ms stop timeout.
    const failing = (_source: URL, options: ConstructorParameters<typeof Worker>[1]) => {
      const worker = new Worker(
        `const { parentPort } = require("node:worker_threads"); parentPort.postMessage({ type: "failed", message: "disk" }); setInterval(() => {}, 1000);`,
        { ...options, eval: true },
      );
      const terminate = worker.terminate.bind(worker);
      vi.spyOn(worker, "terminate").mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(terminate()), 800)));
      spawned.push(worker);
      return worker;
    };
    const s = spec(file, { spawn: failing, stopTimeoutMs: 50 });
    const worker = startSqliteWorker(db, s)!;
    await vi.waitFor(() => expect(s.onStartFailed).toHaveBeenCalledTimes(1));
    const posted = vi.spyOn(spawned[0]!, "postMessage");
    const t0 = Date.now();
    await worker.stop();
    // The failed-start branch: bounded by the 50 ms stop timeout, not the ~800 ms termination.
    expect(Date.now() - t0).toBeLessThan(400);
    // Not the ready branch (no stop handshake) and not the starting branch (no second terminate).
    expect(posted).not.toHaveBeenCalled();
    expect(vi.mocked(spawned[0]!.terminate)).toHaveBeenCalledTimes(1);
    expect(s.onStopped).toHaveBeenCalledTimes(1);
    expect(s.onReady).not.toHaveBeenCalled();
    expect(s.onLost).not.toHaveBeenCalled();
    // The original cleanup goes on after stop() returns and still settles ready false.
    expect(await worker.ready).toBe(false);
  });
});
