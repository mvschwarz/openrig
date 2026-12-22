// #5129 combined round: the routing report runs in a disposable child with one read-only snapshot, zero busy wait and a
// parent-enforced deadline. These tests use real child processes and real database files; no timer is mocked.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import type { RoutingWorkerOptions } from "../src/domain/routing-dependencies-process.js";
import { createRoutingDependenciesRoutes } from "../src/routes/routing-dependencies.js";

// The process module is imported inside each test, not at the top, so that before it exists every test here still loads
// and fails on its own (a fail-first red per test, not one suite-load error).
const processModule = () => import("../src/domain/routing-dependencies-process.js");
type ProcessModule = typeof import("../src/domain/routing-dependencies-process.js");
const runRoutingWorker = async (...args: Parameters<ProcessModule["runRoutingWorker"]>) =>
  (await processModule()).runRoutingWorker(...args);

const FIXTURE = fileURLToPath(new URL("./fixtures/routing-worker-fixture.mjs", import.meta.url));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function dbFile() {
  const dir = mkdtempSync(join(tmpdir(), "routing-worker-"));
  dirs.push(dir);
  const file = join(dir, "openrig.sqlite");
  const db = createDb(file);
  migrate(db, ALL_MIGRATIONS);
  db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-team', 'team')").run();
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-1', 'rig-team', 'orch.lead', 'claude-code')").run();
  return { file, db };
}

// The production deadline unless a test shortens it: the fixture is plain JS and starts with no loader.
const fixture = (mode: string, extra: Partial<RoutingWorkerOptions> = {}): RoutingWorkerOptions =>
  ({ entry: { script: FIXTURE, args: [mode], execArgv: [] }, ...extra });
const never = () => new AbortController().signal;

/** Waits until both slots are free: a slot is held until its child has actually exited. */
async function slotsFree(timeoutMs = 5_000) {
  let inUse: () => { host: boolean; rig: boolean };
  try { inUse = (await processModule()).routingWorkerSlotsInUse; } catch { return; } // the test itself reports the missing module
  const started = Date.now();
  while (inUse().host || inUse().rig) {
    if (Date.now() - started > timeoutMs) throw new Error("a worker slot was never released");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function gone(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

describe("WorkerSettlement: one predicate for message (M), deadline or cancel (T) and close (C)", () => {
  const request = { rigId: "rig-team" };
  const report = { kind: "report", report: { scope: "rig", rigId: "rig-team", findings: [], unavailable: [] } };
  const run = async (order: string) => {
    const { WorkerSettlement } = await processModule();
    const settle = new WorkerSettlement(request, 1_000_000);
    for (const event of order) {
      if (event === "M") settle.message(report);
      if (event === "T") settle.deadline();
      if (event === "C") settle.close(0);
    }
    return settle.outcome;
  };

  it("accepts only M then a clean C before any T", async () => {
    expect(await run("MCT")).toEqual(report);
    for (const order of ["MTC", "TMC", "TCM", "CMT", "CTM"]) expect(await run(order), order).toMatchObject({ kind: "unavailable" });
  });

  it("names why: timeout before close, no report on a clean close, failed on a dirty one", async () => {
    const { WorkerSettlement } = await processModule();
    expect(await run("TCM")).toEqual({ kind: "unavailable", why: "timeout" });
    expect(await run("CMT")).toEqual({ kind: "unavailable", why: "no-report" });
    const dirty = new WorkerSettlement(request, 1_000_000);
    dirty.message(report);
    dirty.close(3);
    expect(dirty.outcome).toEqual({ kind: "unavailable", why: "failed" });
  });

  it("decides once: duplicate callbacks change nothing, and a second message makes the report unusable", async () => {
    const { WorkerSettlement } = await processModule();
    const settle = new WorkerSettlement(request, 1_000_000);
    settle.message(report);
    settle.close(0);
    settle.close(1);
    settle.deadline();
    expect(settle.outcome).toEqual(report);
    const twice = new WorkerSettlement(request, 1_000_000);
    twice.message(report);
    twice.message(report);
    twice.close(0);
    expect(twice.outcome).toEqual({ kind: "unavailable", why: "malformed" });
  });

  it("is undecided until it has a close or a deadline", async () => {
    const { WorkerSettlement } = await processModule();
    const settle = new WorkerSettlement(request, 1_000_000);
    settle.message(report);
    expect(settle.outcome).toBeNull();
  });

  it("rejects a message for another scope or rig, a malformed one and one over the size cap", async () => {
    const { WorkerSettlement } = await processModule();
    const check = (value: unknown, cap = 1_000_000) => {
      const settle = new WorkerSettlement(request, cap);
      settle.message(value);
      settle.close(0);
      return settle.outcome;
    };
    expect(check({ kind: "report", report: { scope: "host", findings: [], unavailable: [] } })).toEqual({ kind: "unavailable", why: "mismatch" });
    expect(check({ kind: "report", report: { scope: "rig", rigId: "other", findings: [], unavailable: [] } })).toEqual({ kind: "unavailable", why: "mismatch" });
    expect(check({ kind: "report", report: { scope: "rig", rigId: "rig-team", findings: "x", unavailable: [] } })).toEqual({ kind: "unavailable", why: "malformed" });
    expect(check(report, 10)).toEqual({ kind: "unavailable", why: "too-large" });
    expect(check({ kind: "not-found" })).toEqual({ kind: "not-found" });
    expect(check({ kind: "unavailable", why: "rigs-unreadable" })).toEqual({ kind: "unavailable", why: "rigs-unreadable" });
    expect(check({ kind: "unavailable", why: "anything else" })).toEqual({ kind: "unavailable", why: "malformed" });
  });
});

describe("runRoutingWorker with a real child", () => {
  afterEach(async () => { await slotsFree(); });

  it("has the contract's deadline", async () => {
    expect((await processModule()).ROUTING_WORKER_DEADLINE_MS).toBe(850);
  });

  it("returns a validated report, and not-found as such", async () => {
    expect(await runRoutingWorker("/tmp/x.sqlite", { rigId: "rig-team" }, never(), fixture("report")))
      .toEqual({ kind: "report", report: { scope: "rig", rigId: "rig-team", findings: [], unavailable: [] } });
    expect(await runRoutingWorker("/tmp/x.sqlite", { rigId: "rig-team" }, never(), fixture("not-found"))).toEqual({ kind: "not-found" });
  });

  it.each([
    ["exit-no-report", "no-report"], ["malformed", "malformed"], ["wrong-rig", "mismatch"], ["twice", "malformed"],
    ["report-then-crash", "failed"],
  ] as const)("%s is unavailable (%s), never a report", async (mode, why) => {
    expect(await runRoutingWorker("/tmp/x.sqlite", { rigId: "rig-team" }, never(), fixture(mode))).toEqual({ kind: "unavailable", why });
  });

  it("an oversized message is unavailable", async () => {
    expect(await runRoutingWorker("/tmp/x.sqlite", { rigId: "rig-team" }, never(), fixture("oversized", { maxMessageBytes: 16 * 1024 })))
      .toEqual({ kind: "unavailable", why: "too-large" });
  });

  it("a hung child is killed and reaped at the deadline, and its slot is held until it exits", async () => {
    let pid = 0;
    const started = Date.now();
    const outcome = await runRoutingWorker("/tmp/x.sqlite", {}, never(),
      fixture("hang", { deadlineMs: 300, onSpawn: (p) => { pid = p; } }));
    expect(outcome).toEqual({ kind: "unavailable", why: "timeout" });
    expect(Date.now() - started).toBeLessThan(2_000);
    await slotsFree();
    expect(pid).toBeGreaterThan(0);
    expect(gone(pid)).toBe(true);
  });

  it("a report followed by a hang still times out: the late close can't turn it into success", async () => {
    expect(await runRoutingWorker("/tmp/x.sqlite", {}, never(), fixture("report-then-hang", { deadlineMs: 300 })))
      .toEqual({ kind: "unavailable", why: "timeout" });
  });

  it("a busy slot answers at once with no backlog; host and rig slots are independent", async () => {
    // The module is taken first, so the three calls start in order with no import in between.
    const { runRoutingWorker } = await processModule();
    let spawned = 0;
    const count = { onSpawn: () => { spawned += 1; } };
    const first = runRoutingWorker("/tmp/x.sqlite", {}, never(), fixture("hang", { deadlineMs: 600, ...count }));
    const started = Date.now();
    expect(await runRoutingWorker("/tmp/x.sqlite", {}, never(), fixture("report", count))).toEqual({ kind: "unavailable", why: "busy" });
    expect(Date.now() - started).toBeLessThan(100);
    expect(await runRoutingWorker("/tmp/x.sqlite", { rigId: "rig-team" }, never(), fixture("report", count)))
      .toMatchObject({ kind: "report" });
    expect(await first).toEqual({ kind: "unavailable", why: "timeout" });
    expect(spawned).toBe(2);
  });

  it("an abort before spawn spawns nothing; an abort while reading kills the child", async () => {
    const aborted = new AbortController();
    aborted.abort();
    let spawned = 0;
    expect(await runRoutingWorker("/tmp/x.sqlite", {}, aborted.signal, fixture("report", { onSpawn: () => { spawned += 1; } })))
      .toEqual({ kind: "unavailable", why: "aborted" });
    expect(spawned).toBe(0);
    const during = new AbortController();
    let pid = 0;
    const pending = runRoutingWorker("/tmp/x.sqlite", {}, during.signal, fixture("hang", { onSpawn: (p) => { pid = p; setTimeout(() => during.abort(), 50); } }));
    expect(await pending).toEqual({ kind: "unavailable", why: "aborted" });
    await slotsFree();
    expect(gone(pid)).toBe(true);
  });

  it("broken IPC: a child that drops its channel and exits is no report; one that keeps running is killed at the default deadline", async () => {
    expect(await runRoutingWorker("/tmp/x.sqlite", { rigId: "rig-team" }, never(), fixture("disconnect-exit")))
      .toEqual({ kind: "unavailable", why: "no-report" });
    let pid = 0;
    const started = Date.now();
    expect(await runRoutingWorker("/tmp/x.sqlite", { rigId: "rig-team" }, never(), fixture("disconnect-hang", { onSpawn: (p) => { pid = p; } })))
      .toEqual({ kind: "unavailable", why: "timeout" });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(800);
    expect(elapsed).toBeLessThan(2_000);
    await slotsFree();
    expect(gone(pid)).toBe(true);
  });

  it("an abort after the message and before the close is unavailable, and the child is killed and reaped", async () => {
    const controller = new AbortController();
    let pid = 0;
    let messages = 0;
    const outcome = await runRoutingWorker("/tmp/x.sqlite", { rigId: "rig-team" }, controller.signal, fixture("report-then-hang", {
      onSpawn: (p) => { pid = p; },
      // Exactly between M and C: the valid report has been recorded, and the child hasn't closed.
      onMessage: () => { messages += 1; controller.abort(); },
    }));
    expect(messages).toBe(1);
    expect(outcome).toEqual({ kind: "unavailable", why: "aborted" });
    await slotsFree();
    expect(gone(pid)).toBe(true);
  });

  it("a store with no file is unavailable without a child", async () => {
    for (const name of ["", ":memory:"]) expect(await runRoutingWorker(name, {}, never(), fixture("report"))).toEqual({ kind: "unavailable", why: "no-file" });
  });

  it("a script that can't start is unavailable", async () => {
    expect(await runRoutingWorker("/tmp/x.sqlite", {}, never(), { entry: { script: "/nonexistent/worker.mjs", args: [], execArgv: [] }, deadlineMs: 2_000 }))
      .toMatchObject({ kind: "unavailable" });
  });
});

describe("the real worker on a real database file", () => {
  // The source-tree worker starts through the tsx loader, which can be slow cold; the deadline here is generous because
  // these tests prove the read and the lock behaviour, not the 850 ms bound (the fixture tests above prove the deadline).
  const generous = { deadlineMs: 15_000 };
  afterEach(async () => { await slotsFree(); });

  it("reads one rig, says not-found for an unknown rig, and changes nothing in the file", async () => {
    const { file, db } = dbFile();
    const before = db.serialize();
    const outcome = await runRoutingWorker(file, { rigId: "rig-team" }, never(), generous);
    expect(outcome).toMatchObject({ kind: "report", report: { scope: "rig", rigId: "rig-team" } });
    expect(await runRoutingWorker(file, { rigId: "nope" }, never(), generous)).toEqual({ kind: "not-found" });
    expect(Buffer.compare(db.serialize(), before)).toBe(0);
    db.close();
  });

  it("a locked database fails at once (zero busy wait) instead of waiting, and the lock holder is unaffected", async () => {
    // The rig lookup is the first read, so a locked store is named as that read failing (one of the fixed reasons); a host
    // request has no lookup, so its first part, the seats, is named instead. Neither waits on the lock.
    const { file, db } = dbFile();
    db.close();
    const holder = new Database(file);
    holder.pragma("locking_mode = EXCLUSIVE");
    holder.prepare("BEGIN EXCLUSIVE").run();
    holder.prepare("UPDATE rigs SET name = 'team' WHERE id = 'rig-team'").run();
    const started = Date.now();
    const outcome = await runRoutingWorker(file, { rigId: "rig-team" }, never(), generous);
    // better-sqlite3's default busy timeout is 5 s; a worker that waited on the lock would take at least that long.
    expect(outcome).toEqual({ kind: "unavailable", why: "rigs-unreadable" });
    expect(Date.now() - started).toBeLessThan(4_500);
    const hostStarted = Date.now();
    const host = await runRoutingWorker(file, {}, never(), generous);
    expect(host).toEqual({ kind: "report", report: { scope: "host", findings: [], unavailable: ["seats"] } });
    expect(Date.now() - hostStarted).toBeLessThan(4_500);
    holder.prepare("COMMIT").run();
    holder.close();
    const after = new Database(file, { readonly: true });
    expect(after.prepare("SELECT name FROM rigs WHERE id = 'rig-team'").get()).toEqual({ name: "team" });
    after.close();
  });
});

// These inject `run`, so they check parameter passing and outcome mapping, not the production file selection (that is
// routing-dependencies-route-wiring.test.ts, where the helper's two metadata PRAGMAs on this connection are expected).
// The stub connection throws on any query: no routing data is read from it.
describe("GET /api/routing-dependencies runs no query on the daemon's own connection", () => {
  function app(run: Parameters<typeof createRoutingDependenciesRoutes>[0]["run"], db: unknown = { name: "/tmp/x.sqlite", prepare: () => { throw new Error("the route queried the live connection"); } }) {
    const a = new Hono();
    a.use("*", async (c, next) => { c.set("queueRepo" as never, { db } as never); await next(); });
    a.route("/api/routing-dependencies", createRoutingDependenciesRoutes({ run }));
    return a;
  }

  it("passes rigId and delete to the worker, and maps its outcomes", async () => {
    const seen: unknown[] = [];
    const report = { scope: "rig" as const, rigId: "rig-team", findings: [], unavailable: [] };
    const ok = app(async (_db, request) => { seen.push(request); return { kind: "report", report }; });
    const response = await ok.request("/api/routing-dependencies?rigId=rig-team&delete=1");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(report);
    expect(seen).toEqual([{ rigId: "rig-team", delete: true }]);
    expect((await app(async () => ({ kind: "not-found" })).request("/api/routing-dependencies?rigId=x")).status).toBe(404);
    const unavailable = await app(async () => ({ kind: "unavailable", why: "timeout" })).request("/api/routing-dependencies");
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: "routing_report_unavailable", why: "timeout" });
  });

  it("refuses an empty rigId before any worker runs", async () => {
    let ran = false;
    const response = await app(async () => { ran = true; return { kind: "not-found" }; }).request("/api/routing-dependencies?rigId=");
    expect(response.status).toBe(400);
    expect(ran).toBe(false);
  });
});
