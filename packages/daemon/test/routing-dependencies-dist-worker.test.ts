// #5129 combined round: the installed daemon runs the COMPILED worker, found beside the compiled process module. These
// tests run that build with its default entry and the DEFAULT 850 ms deadline (no deadline is raised here), against real
// database files: a complete report; the output cap applied in the child; a single query that never ends, killed at the
// deadline with its read lock gone and the daemon side responsive meanwhile; and corrupt stores.
//
// The repository's `npm test` builds the daemon before the workspace tests, so dist exists there. A process module built
// without its worker always fails here; no build at all fails in CI and is skipped elsewhere, saying so.
import { afterEach, describe, expect, it } from "vitest";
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

  it.skipIf(!processBuilt)("caps its answer in the child, in UTF-8 bytes, before anything is sent", async () => {
    const module = await compiled();
    const file = daemonStore();
    // A seat name whose report is small in UTF-16 units but larger in UTF-8 bytes than the cap given.
    const db = new Database(file);
    db.prepare("UPDATE nodes SET logical_id = ? WHERE id = 'node-1'").run(`orch.${"日".repeat(300)}`);
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s1', 'node-1', 'x@team', 'exited')").run();
    db.close();
    const complete = await module.runRoutingWorker(file, { rigId: "rig-team" }, never());
    expect(complete.kind).toBe("report");
    const json = JSON.stringify(complete);
    const bytes = Buffer.byteLength(json, "utf8");
    // A cap between the report's UTF-16 length and its UTF-8 size: only a byte count refuses it.
    const cap = json.length + Math.floor((bytes - json.length) / 2);
    expect(cap).toBeGreaterThan(json.length);
    expect(await module.runRoutingWorker(file, { rigId: "rig-team" }, never(), { maxMessageBytes: cap }))
      .toEqual({ kind: "unavailable", why: "too-large" });
  });

  it.skipIf(!processBuilt || process.platform !== "linux")(
    "a single query that never ends is killed at the deadline; its read lock goes with it, and the daemon side stays responsive",
    async () => {
      const module = await compiled();
      // The rig lookup reads `rigs`, here a view whose recursive query takes far longer than any deadline: only the
      // parent's kill can end it. WAL, as the daemon's store is.
      const file = tempFile();
      const owner = new Database(file);
      owner.pragma("journal_mode = WAL");
      owner.exec(`CREATE TABLE writes (n INTEGER);
        CREATE VIEW rigs AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 10000000000)
          SELECT 'rig-team' AS id, NULL AS archived_at, 'team' AS name FROM c WHERE x = 10000000000;`);
      owner.prepare("INSERT INTO writes (n) VALUES (0)").run(); // frames in the WAL, which the reader's snapshot pins
      const otherStore = daemonStore();

      let pid = 0;
      let sawLock = false;
      let maxLag = 0;
      let writesDuring = 0;
      let hostDuring: Awaited<ReturnType<ProcessModule["runRoutingWorker"]>> | undefined;
      let last = performance.now();
      const lag = setInterval(() => {
        const now = performance.now();
        maxLag = Math.max(maxLag, now - last - 10);
        last = now;
        if (pid && holdsLock(pid)) sawLock = true;
      }, 10);
      const started = performance.now();
      const rig = module.runRoutingWorker(file, { rigId: "rig-team" }, never(), { onSpawn: (p) => { pid = p; } });
      // While the rig worker is stuck: an independent host report completes in its own slot, and writes on the store
      // (as a teardown makes) go through at once.
      await new Promise((resolve) => setTimeout(resolve, 200));
      hostDuring = await module.runRoutingWorker(otherStore, {}, never());
      const writer = new Database(file, { timeout: 0 });
      for (let i = 1; i <= 5; i += 1) { writer.prepare("INSERT INTO writes (n) VALUES (?)").run(i); writesDuring += 1; }
      const outcome = await rig;
      const elapsed = performance.now() - started;
      clearInterval(lag);
      console.log(`never-ending query: ${outcome.kind}/${"why" in outcome ? outcome.why : ""} after ${elapsed.toFixed(1)} ms; `
        + `max event-loop lag ${maxLag.toFixed(1)} ms; reader lock seen ${sawLock}`);

      expect(outcome).toEqual({ kind: "unavailable", why: "timeout" });
      expect(elapsed).toBeGreaterThanOrEqual(840);
      expect(elapsed).toBeLessThan(2_000);
      expect(hostDuring).toMatchObject({ kind: "report", report: { scope: "host" } });
      expect(writesDuring).toBe(5);
      expect(maxLag).toBeLessThan(250);
      expect(sawLock).toBe(true); // the child really held its read lock before the kill
      await slotsFree(module);
      expect(gone(pid)).toBe(true);
      // No reader is left: a full checkpoint that must wait for every reader completes at once, with zero busy wait.
      const [checkpoint] = writer.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;
      expect(checkpoint?.busy).toBe(0);
      expect(statSync(`${file}-wal`).size).toBe(0);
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
