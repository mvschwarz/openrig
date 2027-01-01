import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { startHeartbeatWorker, startLifecycleHeartbeat } from "../src/db/heartbeat-worker.js";
import { DaemonLifecycleStore } from "../src/domain/daemon-lifecycle-store.js";

// #3895 (cause 2): the lifecycle heartbeat, the one timed write an idle daemon makes whatever its state, leaves the
// event loop for a worker connection.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fileDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heartbeat-worker-"));
  const file = path.join(dir, "openrig.sqlite");
  const db = createDb(file);
  db.exec(`CREATE TABLE daemon_lifecycle (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), boot_epoch TEXT NOT NULL, started_at TEXT NOT NULL,
    last_heartbeat_at TEXT, stopped_at TEXT)`);
  const store = new DaemonLifecycleStore(db);
  store.recordBoot("epoch-1", "2026-01-01T00:00:00.000Z");
  cleanups.push(() => { if (db.open) db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { db, file, store };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check: () => boolean, ms = 5000) {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("condition not met in time");
    await sleep(20);
  }
}

describe("startHeartbeatWorker", () => {
  it("leaves a memory database alone", async () => {
    const db = createDb();
    expect(await startHeartbeatWorker(db, { intervalMs: 20 })).toBeNull();
    db.close();
  });

  it("advances last-seen from its own connection", async () => {
    const { db, store } = fileDb();
    const worker = await startHeartbeatWorker(db, { intervalMs: 20 });
    cleanups.push(() => worker?.stop());
    expect(worker?.active).toBe(true);
    await waitFor(() => store.get()!.lastHeartbeatAt !== null);
    const first = store.get()!.lastHeartbeatAt!;
    await waitFor(() => store.get()!.lastHeartbeatAt! > first);
  });

  it("never moves last-seen past the stop mark", async () => {
    const { db, store } = fileDb();
    const worker = await startHeartbeatWorker(db, { intervalMs: 10 });
    cleanups.push(() => worker?.stop());
    await waitFor(() => store.get()!.lastHeartbeatAt !== null);
    store.recordStop("epoch-1", "2026-01-01T00:00:01.000Z");
    const atStop = store.get()!.lastHeartbeatAt;
    await sleep(100);
    expect(store.get()!.lastHeartbeatAt).toBe(atStop);
  });

  it("writes nothing after stop()", async () => {
    const { db, store } = fileDb();
    const worker = (await startHeartbeatWorker(db, { intervalMs: 10 }))!;
    await waitFor(() => store.get()!.lastHeartbeatAt !== null);
    await worker.stop();
    expect(worker.active).toBe(false);
    const after = store.get()!.lastHeartbeatAt;
    await sleep(80);
    expect(store.get()!.lastHeartbeatAt).toBe(after);
  });

  it("returns null, with one warning, when the worker can't be started", async () => {
    const { db } = fileDb();
    const warn = vi.fn();
    const worker = await startHeartbeatWorker(db, { intervalMs: 20, warn, spawn: () => { throw new Error("no threads"); } });
    expect(worker).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/no threads/);
  });

  it("returns null when the worker reports it failed to open the file", async () => {
    const { db } = fileDb();
    const warn = vi.fn();
    const worker = await startHeartbeatWorker(db, {
      intervalMs: 20, warn,
      spawn: (_source, options) => new Worker(
        `const { parentPort } = require("node:worker_threads"); parentPort.postMessage({ type: "failed", message: "disk gone" }); process.exit(1);`,
        { ...options, eval: true },
      ),
    });
    expect(worker).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/disk gone/);
  });

  it("a second stop() after the wait ran out does not wait again", async () => {
    const { db } = fileDb();
    // A stand-in that says ready and then never answers "stop", like a worker stuck in a write.
    const worker = (await startHeartbeatWorker(db, {
      intervalMs: 20, stopTimeoutMs: 50,
      spawn: (_source, options) => new Worker(
        `const { parentPort } = require("node:worker_threads"); parentPort.postMessage({ type: "ready" }); parentPort.on("message", () => {}); setInterval(() => {}, 1000);`,
        { ...options, eval: true },
      ),
    }))!;
    const t0 = Date.now();
    await worker.stop();
    const t1 = Date.now();
    await worker.stop();
    expect(t1 - t0).toBeLessThan(1000);
    expect(Date.now() - t1).toBeLessThan(25);
  });
});

describe("startLifecycleHeartbeat", () => {
  it("moves the heartbeat off the main thread once the worker is ready", async () => {
    const { db, store } = fileDb();
    const onMain = vi.fn((nowIso: string) => store.recordHeartbeat(nowIso));
    const heartbeat = startLifecycleHeartbeat(db, onMain, 20);
    cleanups.push(() => heartbeat.stop());
    await waitFor(() => heartbeat.where === "worker");
    const callsAtHandover = onMain.mock.calls.length;
    const before = store.get()!.lastHeartbeatAt;
    await waitFor(() => store.get()!.lastHeartbeatAt !== before);
    await sleep(100);
    // last-seen kept moving, and none of it was written by the main thread.
    expect(onMain.mock.calls.length).toBe(callsAtHandover);
  });

  it("keeps the heartbeat on the main thread when the worker can't start", async () => {
    const { db, store } = fileDb();
    const onMain = vi.fn((nowIso: string) => store.recordHeartbeat(nowIso));
    const heartbeat = startLifecycleHeartbeat(db, onMain, 20, { warn: () => {}, spawn: () => { throw new Error("no threads"); } });
    cleanups.push(() => heartbeat.stop());
    await waitFor(() => onMain.mock.calls.length >= 3);
    expect(heartbeat.where).toBe("main");
  });

  it("takes the heartbeat back when the worker is lost", async () => {
    const { db, store } = fileDb();
    const onMain = vi.fn((nowIso: string) => store.recordHeartbeat(nowIso));
    const warn = vi.fn();
    // A stand-in that says ready, then exits as a worker lost to an error would.
    const heartbeat = startLifecycleHeartbeat(db, onMain, 20, {
      warn,
      spawn: (_source, options) => new Worker(
        `const { parentPort } = require("node:worker_threads"); parentPort.postMessage({ type: "ready" }); setTimeout(() => process.exit(1), 150);`,
        { ...options, eval: true },
      ),
    });
    cleanups.push(() => heartbeat.stop());
    await waitFor(() => heartbeat.where === "worker");
    const callsWhileWorker = onMain.mock.calls.length;
    await waitFor(() => heartbeat.where === "main");
    await waitFor(() => onMain.mock.calls.length >= callsWhileWorker + 2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/exited/);
  });

  it("stop() ends the heartbeat wherever it runs", async () => {
    const { db, store } = fileDb();
    const heartbeat = startLifecycleHeartbeat(db, (nowIso) => store.recordHeartbeat(nowIso), 10);
    await waitFor(() => heartbeat.where === "worker");
    await heartbeat.stop();
    const after = store.get()!.lastHeartbeatAt;
    await sleep(80);
    expect(store.get()!.lastHeartbeatAt).toBe(after);
  });

  it("a stop() before the worker is ready leaves no worker running", async () => {
    const { db, store } = fileDb();
    const heartbeat = startLifecycleHeartbeat(db, (nowIso) => store.recordHeartbeat(nowIso), 10);
    await heartbeat.stop();
    const after = store.get()!.lastHeartbeatAt;
    await sleep(120);
    expect(store.get()!.lastHeartbeatAt).toBe(after);
    expect(heartbeat.where).toBe("main");
  });
});

describe("startLifecycleHeartbeat: shutdown before the worker is ready", () => {
  it("stop() waits, within its bound, for a worker that is still starting, and that worker never takes the heartbeat", async () => {
    const { db, store } = fileDb();
    const onMain = vi.fn((nowIso: string) => store.recordHeartbeat(nowIso));
    let spawned: Worker | undefined;
    // A stand-in that says ready only after 2 s, as a slow start might. The stop waits for it (ending a thread while it
    // loads the native SQLite module can abort the process), well inside the 5 s default stop bound.
    const heartbeat = startLifecycleHeartbeat(db, onMain, 20, {
      spawn: (_source, options) => (spawned = new Worker(
        `const { parentPort } = require("node:worker_threads"); setTimeout(() => parentPort.postMessage({ type: "ready" }), 2000);`,
        { ...options, eval: true },
      )),
    });
    const exited = new Promise<void>((resolve) => spawned!.once("exit", () => resolve()));
    await sleep(50);
    const t0 = Date.now();
    await heartbeat.stop();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1500);
    expect(Date.now() - t0).toBeLessThan(4500);
    await expect(Promise.race([exited.then(() => "exited"), sleep(0).then(() => "running")])).resolves.toBe("exited");
    const calls = onMain.mock.calls.length;
    await sleep(100);
    expect(onMain.mock.calls.length).toBe(calls);
    expect(heartbeat.where).toBe("main");
  });
});
