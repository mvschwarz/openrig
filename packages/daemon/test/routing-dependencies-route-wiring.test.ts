// #5129 maintainer request: the routing-dependencies route picks the database file through cooperativeReadFile and answers
// "no-file" when it returns null. These tests mount the PRODUCTION route (routingDependenciesRoutes, not an injected `run`),
// which the injected-run tests in routing-dependencies-worker.test.ts cannot reach. Real database handles and real files;
// the worker is spied (called through unless a test says otherwise) and node:child_process.spawn is counted, so "no child"
// is observed, not assumed.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as childProcess from "node:child_process";
import { Hono } from "hono";
import Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { routingWorkerSlotsInUse, runRoutingWorker } from "../src/domain/routing-dependencies-process.js";
import { routingDependenciesRoutes } from "../src/routes/routing-dependencies.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock("../src/domain/routing-dependencies-process.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/domain/routing-dependencies-process.js")>();
  return { ...actual, runRoutingWorker: vi.fn(actual.runRoutingWorker) };
});

const dirs: string[] = [];
const handles: Database.Database[] = [];
afterEach(() => {
  vi.mocked(runRoutingWorker).mockClear();
  vi.mocked(childProcess.spawn).mockClear();
  for (const db of handles.splice(0)) if (db.open) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "routing-route-")));
  dirs.push(dir);
  return dir;
}
function track<T extends Database.Database>(db: T): T { handles.push(db); return db; }

/** A migrated WAL database file; returns its real path. */
function walFile(dir: string): string {
  const file = join(dir, "real.sqlite");
  const seed = createDb(file);
  migrate(seed, ALL_MIGRATIONS);
  expect(seed.pragma("journal_mode", { simple: true })).toBe("wal");
  seed.close();
  return file;
}

/** The production route over `db`, mounted the way the daemon mounts it (the queue repository carries the connection). */
function app(db: Database.Database): Hono {
  const a = new Hono();
  a.use("*", async (c, next) => { c.set("queueRepo" as never, { db } as never); await next(); });
  a.route("/api/routing-dependencies", routingDependenciesRoutes);
  return a;
}

describe("the production routing-dependencies route picks its file with cooperativeReadFile", () => {
  it("hands the worker the file the connection reports as main, not the name it was opened with", async () => {
    const dir = scratch();
    const file = walFile(dir);
    // The same file opened under a spelled-out path: SQLite reports the normalised absolute file, `db.name` keeps the spelling.
    const spelled = `${dir}/./real.sqlite`;
    const db = track(createDb(spelled)); // the daemon's own kind of handle
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    const main = (db.pragma("database_list") as Array<{ name: string; file: string }>).find((entry) => entry.name === "main")!.file;
    expect(db.name).toBe(spelled);
    expect(main).not.toBe(db.name); // precondition: the two spellings differ, or this test cannot tell the wirings apart
    expect(main).toBe(realpathSync(file));

    const pragma = vi.spyOn(db, "pragma"); // called through
    const worker = vi.mocked(runRoutingWorker).mockResolvedValueOnce({ kind: "unavailable", why: "timeout" });

    const response = await app(db).request("/api/routing-dependencies?rigId=rig-team&delete=1");

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "routing_report_unavailable", why: "timeout" });
    expect(worker).toHaveBeenCalledTimes(1);
    const [filename, request, signal] = worker.mock.calls[0]!;
    expect(filename).toBe(main);
    expect(filename).not.toBe(db.name);
    expect(request).toEqual({ rigId: "rig-team", delete: true });
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(childProcess.spawn).not.toHaveBeenCalled();
    // The helper's own two metadata PRAGMAs are all the route asked the daemon's connection.
    expect(pragma.mock.calls.map((call) => call[0])).toEqual(["database_list", "journal_mode"]);
  });

  // Each of these has no file a second connection could read a consistent snapshot of. The helper says null; the route
  // turns that into the empty name; the REAL runRoutingWorker answers no-file before it looks at a slot or spawns.
  const NO_FILE: Array<[string, () => Database.Database]> = [
    ["an open transaction on a WAL file", () => {
      const db = track(createDb(walFile(scratch())));
      db.exec("BEGIN IMMEDIATE");
      expect(db.inTransaction).toBe(true);
      return db;
    }],
    ["a rollback-journal (DELETE) file", () => {
      const db = track(new Database(join(scratch(), "delete.sqlite")));
      expect(db.pragma("journal_mode", { simple: true })).toBe("delete");
      return db;
    }],
    // Same HTTP answer on the old wiring for both of these (the worker already says no-file for ":memory:" and ""). The
    // memory case still tells the wirings apart on the exact-argument check below (old: ":memory:", new: ""); the
    // temporary database cannot (its db.name is already ""), so it only pins the behaviour.
    ["a memory database", () => track(new Database(":memory:"))],
    ["a temporary database", () => track(new Database(""))],
  ];

  it.each(NO_FILE)("answers 503 no-file, with no child, for %s", async (_name, open) => {
    const db = open();
    const worker = vi.mocked(runRoutingWorker);
    expect(routingWorkerSlotsInUse()).toEqual({ host: false, rig: false });

    const response = await app(db).request("/api/routing-dependencies");

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "routing_report_unavailable", why: "no-file" });
    expect(worker).toHaveBeenCalledTimes(1);
    expect(worker.mock.calls[0]![0]).toBe("");
    expect(childProcess.spawn).not.toHaveBeenCalled();
    expect(routingWorkerSlotsInUse()).toEqual({ host: false, rig: false });
    // The rig-scoped request answers no-file too, still with no child and no slot taken.
    const again = await app(db).request("/api/routing-dependencies?rigId=rig-team");
    expect(await again.json()).toEqual({ error: "routing_report_unavailable", why: "no-file" });
    expect(childProcess.spawn).not.toHaveBeenCalled();
    expect(routingWorkerSlotsInUse()).toEqual({ host: false, rig: false });
  });

  it("still answers a bad request before it asks the connection anything", async () => {
    const db = track(new Database(":memory:"));
    const pragma = vi.spyOn(db, "pragma");
    const response = await app(db).request("/api/routing-dependencies?rigId=");
    expect(response.status).toBe(400);
    expect(pragma).not.toHaveBeenCalled();
    expect(runRoutingWorker).not.toHaveBeenCalled();
  });
});
