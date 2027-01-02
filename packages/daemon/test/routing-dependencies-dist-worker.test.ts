// #5129 combined round: the installed daemon runs the COMPILED worker, found beside the compiled process module. These
// tests run that build with its default entry and the DEFAULT 850 ms deadline (no deadline is raised here), against real
// database files: a complete report; the output cap applied in the child; a single query that never ends, killed at the
// deadline with its read lock gone and the daemon side responsive meanwhile; and corrupt stores.
//
// The repository's `npm test` builds the daemon before the workspace tests, so dist exists there. A process module built
// without its worker always fails here; no build at all fails in CI and is skipped elsewhere, saying so.
import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";

type ProcessModule = typeof import("../src/domain/routing-dependencies-process.js");
const DIST_PROCESS = fileURLToPath(new URL("../dist/domain/routing-dependencies-process.js", import.meta.url));
const DIST_WORKER = fileURLToPath(new URL("../dist/domain/routing-dependencies-worker.js", import.meta.url));
const processBuilt = existsSync(DIST_PROCESS);
const inCi = process.env.CI === "true";
const compiled = async () => await import(pathToFileURL(DIST_PROCESS).href) as ProcessModule;
const never = () => new AbortController().signal;

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempFile(name = "openrig.sqlite") {
  const dir = mkdtempSync(join(tmpdir(), "routing-dist-worker-"));
  dirs.push(dir);
  return join(dir, name);
}

/** A migrated daemon store with one rig and one seat, closed. */
function daemonStore(): string {
  const file = tempFile();
  const db = createDb(file);
  migrate(db, ALL_MIGRATIONS);
  db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-team', 'team')").run();
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-1', 'rig-team', 'orch.lead', 'claude-code')").run();
  db.close();
  return file;
}

function gone(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** Whether `pid` holds any file lock (Linux /proc/locks; its fifth field is the owner's pid). */
function holdsLock(pid: number): boolean {
  try { return readFileSync("/proc/locks", "utf8").split("\n").some((line) => line.trim().split(/\s+/)[4] === String(pid)); }
  catch { return false; }
}

async function slotsFree(module: ProcessModule, timeoutMs = 5_000) {
  const started = Date.now();
  while (module.routingWorkerSlotsInUse().host || module.routingWorkerSlotsInUse().rig) {
    if (Date.now() - started > timeoutMs) throw new Error("a worker slot was never released");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const UNCHECKED_WORKER = fileURLToPath(new URL("./fixtures/routing-worker-unchecked.mjs", import.meta.url));

/** Runs a worker script directly (no parent validation) for one rig request and returns every message it emitted on IPC,
 *  each message's UTF-8 size, and its exit code. */
async function emitted(script: string, filename: string, maxBytes: number) {
  const child = spawn(process.execPath, [script], { stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "json" });
  const messages: unknown[] = [];
  child.on("message", (message) => messages.push(message));
  const guard = setTimeout(() => child.kill("SIGKILL"), 10_000);
  child.send({ filename, rigId: "rig-team", selfHostId: null, maxBytes });
  const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
  clearTimeout(guard);
  return { messages, bytes: messages.map((m) => Buffer.byteLength(JSON.stringify(m), "utf8")), code };
}

/** The small fixed too-large envelope, and nothing else, is what was put on the channel. */
function isTooLargeEnvelope(result: { messages: unknown[]; bytes: number[] }): boolean {
  return result.messages.length === 1 && JSON.stringify(result.messages[0]) === JSON.stringify({ kind: "unavailable", why: "too-large" })
    && (result.bytes[0] ?? Infinity) < 100;
}

/** A WAL store whose `rigs` is a view over a recursive query that runs far longer than any deadline: the rig lookup can
 *  only be ended by the parent killing the child. The owner connection stays open, as the daemon's does. */
function neverEndingStore() {
  const file = tempFile();
  const owner = new Database(file);
  owner.pragma("journal_mode = WAL");
  owner.exec(`CREATE TABLE writes (n INTEGER);
    CREATE VIEW rigs AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 10000000000)
      SELECT 'rig-team' AS id, NULL AS archived_at, 'team' AS name FROM c WHERE x = 10000000000;`);
  owner.prepare("INSERT INTO writes (n) VALUES (0)").run(); // frames in the WAL, which the reader's snapshot pins
  return { file, owner };
}

/** Polls `ready` every 5 ms; its time when it first holds, or null once `stop` holds first or after `timeoutMs`. */
async function until(ready: () => boolean, stop: () => boolean, timeoutMs = 2_000): Promise<number | null> {
  const started = performance.now();
  while (performance.now() - started < timeoutMs) {
    if (ready()) return performance.now();
    if (stop()) return null;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return null;
}

/** The parent's event-loop lag, sampled every 10 ms. */
function lagMeter() {
  let max = 0;
  let last = performance.now();
  const timer = setInterval(() => { const now = performance.now(); max = Math.max(max, now - last - 10); last = now; }, 10);
  return { stop: () => clearInterval(timer), max: () => max };
}

describe("the compiled routing worker (dist), at the default deadline", () => {
  it("is built beside the compiled process module", () => {
    if (!processBuilt && !inCi) {
      console.log(`compiled routing worker: not checked, ${DIST_PROCESS} isn't built (run the daemon build first)`);
      return;
    }
    expect(processBuilt, `${DIST_PROCESS} is missing: the daemon must be built before this test in CI`).toBe(true);
    expect(existsSync(DIST_WORKER), `${DIST_WORKER} is missing beside the compiled process module`).toBe(true);
  });

  it.skipIf(!processBuilt)("runs from the default entry, with no loader, and returns a complete report", async () => {
    const module = await compiled();
    expect(module.ROUTING_WORKER_DEADLINE_MS).toBe(850);
    const file = daemonStore();
    let cmdline = "";
    const started = performance.now();
    const outcome = await module.runRoutingWorker(file, { rigId: "rig-team" }, never(), {
      onSpawn: (pid) => {
        if (process.platform === "linux") {
          try { cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" "); } catch { /* exited already */ }
        }
      },
    });
    console.log(`compiled routing worker: ${(performance.now() - started).toFixed(1)} ms, ${outcome.kind}`);
    expect(outcome).toMatchObject({ kind: "report", report: { scope: "rig", rigId: "rig-team", unavailable: [] } });
    if (process.platform === "linux" && cmdline) {
      expect(cmdline).toContain(DIST_WORKER);
      expect(cmdline).not.toContain("--import");
    }
    expect(await module.runRoutingWorker(file, { rigId: "nope" }, never())).toEqual({ kind: "not-found" });
  });

  it.skipIf(!processBuilt)("caps its answer in the child: what the compiled worker EMITS is the small too-large envelope", async () => {
    const module = await compiled();
    const file = daemonStore();
    // A seat name whose report is small in UTF-16 units but larger in UTF-8 bytes than the cap given.
    const db = new Database(file);
    db.prepare("UPDATE nodes SET logical_id = ? WHERE id = 'node-1'").run(`orch.${"日".repeat(300)}`);
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s1', 'node-1', 'x@team', 'exited')").run();
    db.close();

    // The worker run directly, with no parent validation in between: these are the messages it put on the IPC channel.
    const uncapped = await emitted(DIST_WORKER, file, 1_000_000_000);
    expect(uncapped.code).toBe(0);
    expect(uncapped.messages).toHaveLength(1);
    expect(uncapped.messages[0]).toMatchObject({ kind: "report" });
    const json = JSON.stringify(uncapped.messages[0]);
    const reportBytes = Buffer.byteLength(json, "utf8");
    // A cap between the report's UTF-16 length and its UTF-8 size: only a byte count refuses it.
    const cap = json.length + Math.floor((reportBytes - json.length) / 2);
    expect(cap).toBeGreaterThan(json.length);
    expect(cap).toBeLessThan(reportBytes);

    const capped = await emitted(DIST_WORKER, file, cap);
    expect(capped.code).toBe(0);
    expect(isTooLargeEnvelope(capped), JSON.stringify(capped.bytes)).toBe(true);

    // Negative control: the same read with the child-side check removed (fixtures/routing-worker-unchecked.mjs). What it
    // emits is the whole report, over the cap, and the assertion above fails on it. Through the parent it still ends as
    // too-large, which is why only the emitted message, not the final outcome, can prove the child's check.
    const unchecked = await emitted(UNCHECKED_WORKER, file, cap);
    expect(unchecked.messages[0]).toMatchObject({ kind: "report" });
    expect(unchecked.bytes[0]).toBeGreaterThan(cap);
    expect(isTooLargeEnvelope(unchecked)).toBe(false);
    expect(await module.runRoutingWorker(file, { rigId: "rig-team" }, never(),
      { entry: { script: UNCHECKED_WORKER, args: [], execArgv: [] }, maxMessageBytes: cap }))
      .toEqual({ kind: "unavailable", why: "too-large" });
  });

  it.skipIf(!processBuilt || process.platform !== "linux")(
    "a single query that never ends is killed at the default deadline; writes go through while its reader holds the lock, and the lock goes with it",
    async () => {
      const module = await compiled();
      const { file, owner } = neverEndingStore();
      let pid = 0;
      const lag = lagMeter();
      const started = performance.now();
      let rigSettledAt = Number.POSITIVE_INFINITY;
      const rig = module.runRoutingWorker(file, { rigId: "rig-team" }, never(), { onSpawn: (p) => { pid = p; } });
      void rig.then(() => { rigSettledAt = performance.now(); });

      // Synchronize on the reader itself: its lock must be observed while the worker is still unsettled.
      const lockSeenAt = await until(() => pid !== 0 && holdsLock(pid), () => rigSettledAt !== Number.POSITIVE_INFINITY);
      expect(lockSeenAt, "the reader's lock was never observed before the worker settled").not.toBeNull();

      // During: writes to the same store, as a teardown makes, with zero busy wait.
      const writer = new Database(file, { timeout: 0 });
      for (let i = 1; i <= 5; i += 1) writer.prepare("INSERT INTO writes (n) VALUES (?)").run(i);
      const writesDoneAt = performance.now();
      const lockAfterWrites = holdsLock(pid);
      const slotAfterWrites = module.routingWorkerSlotsInUse().rig;

      const outcome = await rig;
      lag.stop();
      const settledMs = rigSettledAt - started;
      console.log(`never-ending query: ${JSON.stringify(outcome)}; lock seen at ${(lockSeenAt! - started).toFixed(1)} ms, `
        + `writes done at ${(writesDoneAt - started).toFixed(1)} ms, settled at ${settledMs.toFixed(1)} ms; max event-loop lag ${lag.max().toFixed(1)} ms`);

      expect(outcome).toEqual({ kind: "unavailable", why: "timeout" });
      expect(writesDoneAt).toBeLessThan(rigSettledAt);
      expect(lockAfterWrites).toBe(true); // the reader still held its lock when the writes completed
      expect(slotAfterWrites).toBe(true);
      expect(settledMs).toBeGreaterThanOrEqual(840);
      expect(settledMs).toBeLessThan(2_000);
      expect(lag.max()).toBeLessThan(250);
      await slotsFree(module);
      expect(gone(pid)).toBe(true);
      // No reader is left: a full checkpoint that must wait for every reader completes at once, with zero busy wait.
      const [checkpoint] = writer.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;
      expect(checkpoint?.busy).toBe(0);
      expect(statSync(`${file}-wal`).size).toBe(0);
      writer.close();
      owner.close();
    });

  it.skipIf(!processBuilt || process.platform !== "linux")(
    "while that reader holds its lock, an independent host report completes in its own slot",
    async () => {
      const module = await compiled();
      const { file, owner } = neverEndingStore();
      const otherStore = daemonStore();
      let pid = 0;
      let rigSettledAt = Number.POSITIVE_INFINITY;
      const controller = new AbortController();
      // This test proves overlap, not the deadline (the test above does): the reader is ended by an abort once the
      // overlap has been observed, so the host worker's start-up never has to win a race against 850 ms.
      const rig = module.runRoutingWorker(file, { rigId: "rig-team" }, controller.signal, { deadlineMs: 30_000, onSpawn: (p) => { pid = p; } });
      void rig.then(() => { rigSettledAt = performance.now(); });
      const lockSeenAt = await until(() => pid !== 0 && holdsLock(pid), () => rigSettledAt !== Number.POSITIVE_INFINITY, 10_000);
      expect(lockSeenAt, "the reader's lock was never observed").not.toBeNull();

      const host = await module.runRoutingWorker(otherStore, {}, never());
      const hostDoneAt = performance.now();
      const lockAfterHost = holdsLock(pid);
      const slotAfterHost = module.routingWorkerSlotsInUse().rig;
      controller.abort();
      const outcome = await rig;

      expect(host).toMatchObject({ kind: "report", report: { scope: "host" } });
      expect(hostDoneAt).toBeLessThan(rigSettledAt);
      expect(lockAfterHost).toBe(true);
      expect(slotAfterHost).toBe(true);
      expect(outcome).toEqual({ kind: "unavailable", why: "aborted" });
      await slotsFree(module);
      expect(gone(pid)).toBe(true);
      const writer = new Database(file, { timeout: 0 });
      const [checkpoint] = writer.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;
      expect(checkpoint?.busy).toBe(0);
      writer.close();
      owner.close();
    });

  it.skipIf(!processBuilt)("a store whose schema is wrong names the part it couldn't read; a file that isn't a database is never a report", async () => {
    const module = await compiled();
    // Rigs readable, nodes missing the columns the seat read needs.
    const wrong = tempFile();
    const db = new Database(wrong);
    db.exec("CREATE TABLE rigs (id TEXT PRIMARY KEY, name TEXT, archived_at TEXT); CREATE TABLE nodes (id TEXT PRIMARY KEY);");
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-team', 'team')").run();
    db.close();
    expect(await module.runRoutingWorker(wrong, { rigId: "rig-team" }, never()))
      .toEqual({ kind: "report", report: { scope: "rig", rigId: "rig-team", findings: [], unavailable: ["seats"] } });
    // Not a SQLite file at all.
    const garbage = tempFile();
    writeFileSync(garbage, Buffer.alloc(8_192, 0x5a));
    const rig = await module.runRoutingWorker(garbage, { rigId: "rig-team" }, never());
    expect(rig.kind).toBe("unavailable");
    const host = await module.runRoutingWorker(garbage, {}, never());
    expect(host.kind === "report" ? host.report.unavailable.length > 0 : host.kind === "unavailable").toBe(true);
  });
});
