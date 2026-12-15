import { describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import { workflowInstancesSchema } from "../src/db/migrations/034_workflow_instances.js";
import { usageSamplesSchema } from "../src/db/migrations/062_usage_samples.js";
import {
  archiveAgedTerminalTransitions,
  pruneWatchdogHistory,
  runQueueRetentionSweep,
  DEFAULT_TERMINAL_STATES,
  type RetentionOptions,
} from "../src/domain/queue-retention.js";

// OPR.0.4.6.FS-1 W2 — queue-retention unit tests. HAND-BUILT minimal schema:
// only the columns the retention functions touch, NO FKs — an isolated unit test
// of the retention LOGIC. Table/column names mirror migrations 024/025/054/034/032.
// The full-schema byte-identity + real-incident-data behavior is the W3 VM proof.
function makeDb(): Database.Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE queue_items (qitem_id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE queue_transitions (
      transition_id INTEGER PRIMARY KEY AUTOINCREMENT,
      qitem_id TEXT NOT NULL, ts TEXT NOT NULL, state TEXT NOT NULL,
      transition_note TEXT, actor_session TEXT NOT NULL,
      closure_reason TEXT, closure_target TEXT
    );
    CREATE TABLE queue_transitions_archive (
      transition_id INTEGER PRIMARY KEY, qitem_id TEXT NOT NULL, ts TEXT NOT NULL,
      state TEXT NOT NULL, transition_note TEXT, actor_session TEXT NOT NULL,
      closure_reason TEXT, closure_target TEXT, archived_at TEXT NOT NULL
    );
    CREATE TABLE workflow_instances (
      instance_id TEXT PRIMARY KEY, workflow_name TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      current_frontier_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE watchdog_history (
      history_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, evaluated_at TEXT NOT NULL
    );
  `);
  // 51-08 A2: the sweep now drains a usage_samples pass — the fixture installs
  // the REAL migration (the module contract is "runs post-migration").
  db.exec(usageSamplesSchema.sql);
  return db;
}

function seedQitem(db: Database.Database, id: string, state: string, tsList: string[]): void {
  db.prepare("INSERT INTO queue_items (qitem_id, state) VALUES (?, ?)").run(id, state);
  const ins = db.prepare(
    "INSERT INTO queue_transitions (qitem_id, ts, state, actor_session) VALUES (?, ?, ?, ?)",
  );
  for (const ts of tsList) ins.run(id, ts, state, "seat@rig");
}

const count = (db: Database.Database, sql: string, ...args: unknown[]): number =>
  (db.prepare(sql).get(...args) as { c: number }).c;

const NOW = "2026-07-08T00:00:00.000Z";
const OLD = "2026-01-01T00:00:00.000Z"; // > 30d before NOW (aged)
const RECENT = "2026-07-07T00:00:00.000Z"; // < 30d before NOW (fresh)
const opts = (over: Partial<RetentionOptions> = {}): RetentionOptions => ({ nowIso: NOW, ...over });

describe("queue-retention — archiveAgedTerminalTransitions", () => {
  it("archives a terminal qitem whose LAST transition is older than the window (move, not delete)", () => {
    const db = makeDb();
    seedQitem(db, "q-done-old", "done", [OLD, OLD]);
    const r = archiveAgedTerminalTransitions(db, opts());
    expect(r.archivedQitems).toBe(1);
    expect(r.archivedRows).toBe(2);
    expect(count(db, "SELECT COUNT(*) c FROM queue_transitions WHERE qitem_id=?", "q-done-old")).toBe(0);
    expect(count(db, "SELECT COUNT(*) c FROM queue_transitions_archive WHERE qitem_id=?", "q-done-old")).toBe(2);
    // provenance: archived_at stamped with nowIso; original ts preserved (moved, not rewritten).
    const row = db
      .prepare("SELECT archived_at, ts FROM queue_transitions_archive WHERE qitem_id=? LIMIT 1")
      .get("q-done-old") as { archived_at: string; ts: string };
    expect(row.archived_at).toBe(NOW);
    expect(row.ts).toBe(OLD);
  });

  it("does NOT archive a terminal qitem whose last transition is WITHIN the window", () => {
    const db = makeDb();
    seedQitem(db, "q-done-recent", "done", [OLD, RECENT]); // MAX(ts)=RECENT → not aged
    expect(archiveAgedTerminalTransitions(db, opts()).archivedQitems).toBe(0);
    expect(count(db, "SELECT COUNT(*) c FROM queue_transitions WHERE qitem_id=?", "q-done-recent")).toBe(2);
  });

  it("ACTIVE-FRONTIER INVARIANT: never archives a NON-terminal qitem, at any age", () => {
    const db = makeDb();
    seedQitem(db, "q-inprogress-old", "in-progress", [OLD, OLD]);
    expect(archiveAgedTerminalTransitions(db, opts()).archivedQitems).toBe(0);
    expect(count(db, "SELECT COUNT(*) c FROM queue_transitions WHERE qitem_id=?", "q-inprogress-old")).toBe(2);
  });

  it("archives `handed-off` too (the FULL terminal set, arch D3-REFINEMENT — not done-only)", () => {
    const db = makeDb();
    seedQitem(db, "q-handed", "handed-off", [OLD]);
    expect(archiveAgedTerminalTransitions(db, opts()).archivedQitems).toBe(1);
    expect([...DEFAULT_TERMINAL_STATES]).toEqual(["done", "handed-off"]);
  });

  // P2 — THE NAMED VACUOUS-TODAY FRONTIER-LIVENESS TEST (arch P2 pin).
  it("P2 frontier-liveness (vacuous today): a terminal+aged qitem referenced by a LIVE workflow frontier is NOT archived; once the instance is terminal it archives", () => {
    const db = makeDb();
    seedQitem(db, "q-frontier", "done", [OLD]);
    // A LIVE (active) workflow instance references q-frontier in its frontier.
    db.prepare(
      "INSERT INTO workflow_instances (instance_id, workflow_name, status, current_frontier_json) VALUES (?, ?, ?, ?)",
    ).run("wi-1", "wf", "active", JSON.stringify(["q-frontier"]));
    // Guarded: the NOT EXISTS excludes it while the instance is live.
    expect(archiveAgedTerminalTransitions(db, opts()).archivedQitems).toBe(0);
    expect(count(db, "SELECT COUNT(*) c FROM queue_transitions WHERE qitem_id=?", "q-frontier")).toBe(1);
    // Flip the instance terminal (completed) + empty frontier → no longer live → archives.
    db.prepare("UPDATE workflow_instances SET status='completed', current_frontier_json='[]' WHERE instance_id=?").run("wi-1");
    expect(archiveAgedTerminalTransitions(db, opts()).archivedQitems).toBe(1);
    expect(count(db, "SELECT COUNT(*) c FROM queue_transitions WHERE qitem_id=?", "q-frontier")).toBe(0);
  });

  it("bounded batch: honors batchSize (returns only up to batchSize qitems per call)", () => {
    const db = makeDb();
    for (let i = 0; i < 5; i++) seedQitem(db, `q${i}`, "done", [OLD]);
    const r = archiveAgedTerminalTransitions(db, opts({ batchSize: 2 }));
    expect(r.archivedQitems).toBe(2);
    expect(count(db, "SELECT COUNT(*) c FROM queue_items q WHERE EXISTS (SELECT 1 FROM queue_transitions t WHERE t.qitem_id=q.qitem_id)", )).toBe(3);
  });
});

describe("queue-retention — pruneWatchdogHistory", () => {
  const insHist = (db: Database.Database) =>
    db.prepare("INSERT INTO watchdog_history (history_id, job_id, evaluated_at) VALUES (?, ?, ?)");

  it("deletes rows older than the window that are BEYOND keep-K per job, keeps the recent-K", () => {
    const db = makeDb();
    const ins = insHist(db);
    ins.run("a1", "jobA", "2026-01-01T00:00:00.000Z");
    ins.run("a2", "jobA", "2026-01-02T00:00:00.000Z");
    ins.run("a3", "jobA", "2026-01-03T00:00:00.000Z");
    const r = pruneWatchdogHistory(db, opts({ watchdogRetentionDays: 14, watchdogKeepPerJob: 2 }));
    expect(r.deletedRows).toBe(1); // only a1 (oldest, rank 3 > keep 2, older than 14d)
    const remaining = (db.prepare("SELECT history_id FROM watchdog_history WHERE job_id='jobA' ORDER BY evaluated_at").all() as Array<{ history_id: string }>).map((x) => x.history_id);
    expect(remaining).toEqual(["a2", "a3"]);
  });

  it("keeps a recent-K row even when it is older than the window (keep-per-job wins)", () => {
    const db = makeDb();
    insHist(db).run("b1", "jobB", "2026-01-01T00:00:00.000Z");
    expect(pruneWatchdogHistory(db, opts({ watchdogKeepPerJob: 50 })).deletedRows).toBe(0);
  });
});

describe("queue-retention — runQueueRetentionSweep", () => {
  it("drains both passes in bounded batches and reports a summary", async () => {
    const db = makeDb();
    seedQitem(db, "q1", "done", [OLD]);
    seedQitem(db, "q2", "handed-off", [OLD]);
    db.prepare("INSERT INTO watchdog_history (history_id, job_id, evaluated_at) VALUES ('h1','j','2026-01-01T00:00:00.000Z')").run();
    const s = await runQueueRetentionSweep(db, opts({ watchdogKeepPerJob: 0, batchSize: 1 }));
    expect(s.archivedQitems).toBe(2); // both terminal qitems archived across bounded batches
    expect(s.watchdogDeleted).toBe(1);
    expect(count(db, "SELECT COUNT(*) c FROM queue_transitions")).toBe(0);
  });
});

// ── 51-08 A2 (plan-lock rev-1, PM decision 2: 14d rollover-then-delete, tunable) ──
// usage_samples is TELEMETRY (the watchdog_history contract — plain bounded
// DELETE, no audit archive). A seat idle past the window loses its rows and the
// query surfaces render honest-unknown — never a fabricated last value.
// RED-first: written before pruneUsageSamples existed.
import { pruneUsageSamples, RETENTION_DEFAULTS } from "../src/domain/queue-retention.js";

function makeUsageDb(): Database.Database {
  return makeDb(); // makeDb installs the REAL 062 migration
}

function seedSample(db: Database.Database, seat: string, capturedAt: string): void {
  db.prepare(
    `INSERT INTO usage_samples (lane, seat_session, captured_at, used_percentage)
     VALUES ('context', ?, ?, 10)`,
  ).run(seat, capturedAt);
}

describe("51-08 A2 — pruneUsageSamples", () => {
  const NOW = "2026-08-21T00:00:00.000Z"; // cutoff at 14d default = 2026-08-07T00:00:00.000Z
  const count = (db: Database.Database) =>
    (db.prepare("SELECT COUNT(*) AS n FROM usage_samples").get() as { n: number }).n;

  it("default is the PM-ruled 14 days", () => {
    expect(RETENTION_DEFAULTS.usageSamplesRetentionDays).toBe(14);
  });

  it("BOUNDARY TWINS (absolute): just-outside deleted, exact-cutoff and just-inside survive", () => {
    const db = makeUsageDb();
    seedSample(db, "a@r", "2026-08-06T23:59:59.999Z"); // just outside → deleted
    seedSample(db, "b@r", "2026-08-07T00:00:00.000Z"); // exact cutoff → survives (< semantics)
    seedSample(db, "c@r", "2026-08-07T00:00:00.001Z"); // just inside → survives
    const res = pruneUsageSamples(db, { nowIso: NOW });
    expect(res.deletedRows).toBe(1);
    expect(count(db)).toBe(2);
    const seats = (db.prepare("SELECT seat_session AS s FROM usage_samples ORDER BY s").all() as Array<{ s: string }>).map((r) => r.s);
    expect(seats).toEqual(["b@r", "c@r"]);
  });

  it("retention window is tunable: usageSamplesRetentionDays overrides the default", () => {
    const db = makeUsageDb();
    seedSample(db, "a@r", "2026-08-19T00:00:00.000Z"); // 2d old
    expect(pruneUsageSamples(db, { nowIso: NOW, usageSamplesRetentionDays: 1 }).deletedRows).toBe(1);
    expect(count(db)).toBe(0);
  });

  it("bounded batches: a batch returns at most batchSize deletions; the loop terminates on the served empty batch", () => {
    const db = makeUsageDb();
    for (let i = 0; i < 7; i += 1) seedSample(db, `s${i}@r`, "2026-01-01T00:00:00.000Z");
    expect(pruneUsageSamples(db, { nowIso: NOW, batchSize: 3 }).deletedRows).toBe(3);
    expect(pruneUsageSamples(db, { nowIso: NOW, batchSize: 3 }).deletedRows).toBe(3);
    expect(pruneUsageSamples(db, { nowIso: NOW, batchSize: 3 }).deletedRows).toBe(1);
    expect(pruneUsageSamples(db, { nowIso: NOW, batchSize: 3 }).deletedRows).toBe(0);
  });

  it("the sweep entry point drains the usage pass beside the queue passes", async () => {
    const db = makeUsageDb();
    for (let i = 0; i < 5; i += 1) seedSample(db, `s${i}@r`, "2026-01-01T00:00:00.000Z");
    seedSample(db, "fresh@r", "2026-08-20T00:00:00.000Z");
    const summary = await runQueueRetentionSweep(db, { nowIso: NOW, batchSize: 2 });
    expect(summary.usageSamplesDeleted).toBe(5);
    expect(count(db)).toBe(1); // the in-window row survives the full sweep
  });
});

// A long history's boot drain: the archive walks queue_items in rowid windows that shrink when a step runs long, and
// yields after each window, so a request waits behind one short step, not a 500-qitem batch. These pin that the steps
// follow the time target, that the same transitions end up archived as the unwindowed batches archive, and that a
// request scheduled during the drain runs before it ends.
describe("queue-retention — the archive drains in steps the event loop runs between", () => {
  function history(db: Database.Database, n: number): void {
    for (let i = 0; i < n; i++) {
      const kind = i % 7;
      const id = `h${String(i).padStart(4, "0")}`;
      if (kind === 3) seedQitem(db, id, "done", [OLD, RECENT]); // terminal, but its last transition is recent: kept
      else if (kind === 5) seedQitem(db, id, "pending", [OLD]); // non-terminal: never touched
      else seedQitem(db, id, kind === 1 ? "handed-off" : "done", Array.from({ length: 1 + (i % 4) }, () => OLD));
    }
    // A terminal, aged qitem a live workflow still references is kept.
    db.prepare("INSERT INTO workflow_instances (instance_id, status, current_frontier_json) VALUES ('w', 'active', ?)").run(JSON.stringify(["h0000"]));
  }
  const archived = (db: Database.Database) => db.prepare("SELECT transition_id, qitem_id FROM queue_transitions_archive ORDER BY transition_id").all();
  const kept = (db: Database.Database) => db.prepare("SELECT transition_id, qitem_id FROM queue_transitions ORDER BY transition_id").all();

  it("archives exactly what the unwindowed batches archive", async () => {
    const windowed = makeDb(); history(windowed, 300);
    const batches = makeDb(); history(batches, 300);
    const summary = await runQueueRetentionSweep(windowed, opts({ batchSize: 16 }));
    while (archiveAgedTerminalTransitions(batches, opts({ batchSize: 16 })).archivedQitems > 0) { /* drain */ }
    expect(archived(windowed)).toEqual(archived(batches));
    expect(kept(windowed)).toEqual(kept(batches));
    expect(summary.archivedQitems).toBe(count(batches, "SELECT COUNT(DISTINCT qitem_id) c FROM queue_transitions_archive"));
    expect(summary.archivedRows).toBe(count(batches, "SELECT COUNT(*) c FROM queue_transitions_archive"));
    expect(count(windowed, "SELECT COUNT(*) c FROM queue_transitions_archive WHERE qitem_id = 'h0000'")).toBe(0);
  });

  it("shrinks a step that runs past its time target down to one queue row", async () => {
    const db = makeDb(); history(db, 120);
    const eligible = count(db, `SELECT COUNT(*) c FROM queue_items q WHERE q.state IN ('done','handed-off')
      AND (SELECT MAX(ts) FROM queue_transitions t WHERE t.qitem_id = q.qitem_id) < '2026-06-08' AND q.qitem_id <> 'h0000'`);
    // A target no step can meet: every window is one row, so each archived qitem is its own step.
    const summary = await runQueueRetentionSweep(db, opts({ batchSize: 500, archiveStepTargetMs: 0 }));
    expect(summary.archivedQitems).toBe(eligible);
    expect(summary.transitionBatches).toBe(eligible);
  });

  it("lets a request scheduled during the drain run before the drain ends", async () => {
    const db = makeDb(); history(db, 200);
    let seenDuring: number | null = null;
    setImmediate(() => { seenDuring = count(db, "SELECT COUNT(DISTINCT qitem_id) c FROM queue_transitions_archive"); });
    const summary = await runQueueRetentionSweep(db, opts({ batchSize: 500, archiveStepTargetMs: 0 }));
    expect(seenDuring).not.toBeNull();
    expect(seenDuring!).toBeLessThan(summary.archivedQitems);
  });

  it("stops each step once its time is spent, even in a wide window, and still archives what the unwindowed batches archive", async () => {
    const windowed = makeDb(); history(windowed, 300);
    const batches = makeDb(); history(batches, 300);
    // A clock that moves 1 ms per reading: a window's queries look instant, so windows double toward 64 rows, while
    // each qitem moved takes one reading against the step's 6 ms.
    let clock = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += 1));
    let summary: Awaited<ReturnType<typeof runQueueRetentionSweep>>;
    try { summary = await runQueueRetentionSweep(windowed, opts({ batchSize: 64, archiveStepTargetMs: 6 })); }
    finally { now.mockRestore(); }
    while (archiveAgedTerminalTransitions(batches, opts({ batchSize: 64 })).archivedQitems > 0) { /* drain */ }
    expect(archived(windowed)).toEqual(archived(batches));
    expect(kept(windowed)).toEqual(kept(batches));
    // No step moved more than the six qitems its time allows.
    expect(summary.transitionBatches).toBeGreaterThanOrEqual(Math.ceil(summary.archivedQitems / 6));
  });

  it("rests after each step as long as the step ran, at most its target, so the loop is free between steps", async () => {
    const db = makeDb(); history(db, 120);
    let clock = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += 1));
    const timers = vi.spyOn(globalThis, "setTimeout");
    let summary: Awaited<ReturnType<typeof runQueueRetentionSweep>>;
    try { summary = await runQueueRetentionSweep(db, opts({ batchSize: 64, archiveStepTargetMs: 6 })); }
    finally { now.mockRestore(); }
    const rests = timers.mock.calls.map((call) => call[1]).filter((ms): ms is number => typeof ms === "number" && ms > 0 && ms <= 6);
    timers.mockRestore();
    expect(summary.archivedQitems).toBeGreaterThan(0);
    // One rest per step, archiving or not: at least one after every archiving step.
    expect(rests.length).toBeGreaterThanOrEqual(summary.transitionBatches);
  });
});

describe("queue-retention — a step that stops at its deadline, and the frontier exclusion", () => {
  it("stops after the qitem whose move passes the deadline, in rowid order, and the next step resumes after it", () => {
    const db = makeDb();
    db.exec("CREATE INDEX idx_queue_items_state ON queue_items(state)");
    // The first row is handed-off and the rest done: a state-ordered read would move s1 first and skip s0 on resume.
    seedQitem(db, "s0", "handed-off", [OLD, OLD]);
    for (let i = 1; i < 4; i++) seedQitem(db, `s${i}`, "done", [OLD, OLD]);
    const first = archiveAgedTerminalTransitions(db, opts(), { afterRowid: 0, throughRowid: 4, deadline: performance.now() - 1 });
    expect(first).toEqual({ archivedQitems: 1, archivedRows: 2, stoppedAfterRowid: 1 });
    expect(db.prepare("SELECT DISTINCT qitem_id FROM queue_transitions_archive").all()).toEqual([{ qitem_id: "s0" }]);
    const rest = archiveAgedTerminalTransitions(db, opts(), { afterRowid: first.stoppedAfterRowid!, throughRowid: 4 });
    expect(rest).toEqual({ archivedQitems: 3, archivedRows: 6 });
    expect(count(db, "SELECT COUNT(*) c FROM queue_transitions")).toBe(0);
  });

  it("keeps exactly the qitems a comparison with every live frontier keeps", async () => {
    const db = makeDb();
    const ids = ["named", "packet", "upper", "k_ep", "ended", "plain"];
    for (const id of ids) seedQitem(db, id, "done", [OLD]);
    const wi = db.prepare("INSERT INTO workflow_instances (instance_id, status, current_frontier_json) VALUES (?, ?, ?)");
    for (let i = 0; i < 40; i++) wi.run(`empty-${i}`, i % 2 ? "active" : "waiting", "[]");
    wi.run("w-named", "active", JSON.stringify(["named"]));
    wi.run("w-packet", "waiting", JSON.stringify([{ packet: "p", qitem: "packet" }]));
    wi.run("w-upper", "active", JSON.stringify(["UPPER"])); // LIKE ignores ASCII case
    wi.run("w-wildcard", "active", JSON.stringify(["kXep"])); // an id's "_" is a LIKE wildcard
    wi.run("w-ended", "completed", JSON.stringify(["ended"])); // not live
    const keptByFullComparison = db.prepare(`SELECT q.qitem_id FROM queue_items q WHERE EXISTS (SELECT 1 FROM workflow_instances wi
      WHERE wi.status IN ('active','waiting') AND wi.current_frontier_json LIKE '%"' || q.qitem_id || '"%') ORDER BY q.qitem_id`).pluck().all();
    expect(keptByFullComparison).toEqual(["k_ep", "named", "packet", "upper"]);
    await runQueueRetentionSweep(db, opts());
    expect(db.prepare("SELECT qitem_id FROM queue_transitions ORDER BY qitem_id").pluck().all()).toEqual(keptByFullComparison);
    expect(db.prepare("SELECT qitem_id FROM queue_transitions_archive ORDER BY qitem_id").pluck().all()).toEqual(["ended", "plain"]);
  });
});

// Independent QA: work follows existing rows, and yields preserve current eligibility and durable progress.
describe("queue-retention — sparse history and interrupted windows", () => {
  it("seeks past erased queue rows instead of spending archive steps on their rowid gaps", async () => {
    const db = makeDb();
    try {
      seedQitem(db, "first", "done", [OLD]);
      db.exec(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 20000)
        INSERT INTO queue_items (qitem_id, state) SELECT 'erased-' || x, 'done' FROM n`);
      seedQitem(db, "last", "done", [OLD]);
      db.prepare("DELETE FROM queue_items WHERE qitem_id LIKE 'erased-%'").run();
      let archiveReads = 0;
      const prepare = db.prepare;
      db.prepare = function(sql: string) {
        if (sql.includes(" AS qitemId") && sql.includes("FROM queue_items q")) archiveReads++;
        return prepare.call(this, sql);
      } as Database.Database["prepare"];
      const result = await runQueueRetentionSweep(db, opts({ batchSize: 500 }));
      expect(result.archivedQitems).toBe(2);
      expect(result.archivedRows).toBe(2);
      // Two remaining queue rows need at most two archive windows, plus one possible exhaustion read.
      expect(archiveReads).toBeGreaterThan(0);
      expect(archiveReads).toBeLessThanOrEqual(3);
    } finally { db.close(); }
  });

  it("counts only windows that archive toward the batch cap, and a later sweep finishes without duplicates", async () => {
    const db = makeDb();
    try {
      for (let i = 0; i < 5; i++) seedQitem(db, "pending-" + i, "pending", [OLD]);
      for (let i = 0; i < 3; i++) seedQitem(db, "closed-" + i, "done", [OLD, OLD]);
      const first = await runQueueRetentionSweep(db, opts({ batchSize: 1, maxBatchesPerTable: 2 }));
      expect(first.transitionBatches).toBe(2);
      expect(first.archivedQitems).toBe(2);
      expect(first.archivedRows).toBe(4);
      expect(db.prepare("SELECT DISTINCT qitem_id FROM queue_transitions_archive ORDER BY qitem_id").all())
        .toEqual([{ qitem_id: "closed-0" }, { qitem_id: "closed-1" }]);
      const second = await runQueueRetentionSweep(db, opts({ batchSize: 1, maxBatchesPerTable: 2 }));
      expect(second.archivedQitems).toBe(1);
      expect(count(db, "SELECT COUNT(*) c FROM queue_transitions_archive")).toBe(6);
      expect(count(db, "SELECT COUNT(*) c FROM queue_transitions")).toBe(5);
    } finally { db.close(); }
  });

  it("rechecks state, latest transition and workflow membership after a yield", async () => {
    const db = makeDb();
    try {
      seedQitem(db, "first", "done", [OLD]);
      seedQitem(db, "reopened", "done", [OLD]);
      seedQitem(db, "recent-note", "done", [OLD]);
      seedQitem(db, "workflow", "done", [OLD]);
      seedQitem(db, "newly-closed", "pending", [OLD]);
      setImmediate(() => {
        db.prepare("UPDATE queue_items SET state='pending' WHERE qitem_id='reopened'").run();
        db.prepare("INSERT INTO queue_transitions (qitem_id,ts,state,actor_session) VALUES (?,?,?,?)")
          .run("recent-note", RECENT, "done", "seat@rig");
        db.prepare("INSERT INTO workflow_instances (instance_id,status,current_frontier_json) VALUES ('changed','active',?)")
          .run(JSON.stringify(["workflow"]));
        db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id='newly-closed'").run();
      });
      const result = await runQueueRetentionSweep(db, opts({ batchSize: 1 }));
      expect(result.archivedQitems).toBe(2);
      expect(db.prepare("SELECT DISTINCT qitem_id FROM queue_transitions_archive ORDER BY qitem_id").all())
        .toEqual([{ qitem_id: "first" }, { qitem_id: "newly-closed" }]);
      expect(count(db, "SELECT COUNT(*) c FROM queue_transitions")).toBe(4);
    } finally { db.close(); }
  });

  it("revisits a row that became eligible behind the cursor on the next sweep", async () => {
    const db = makeDb();
    try {
      seedQitem(db, "earlier", "pending", [OLD]);
      seedQitem(db, "later", "done", [OLD]);
      setImmediate(() => db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id='earlier'").run());
      expect((await runQueueRetentionSweep(db, opts({ batchSize: 1 }))).archivedQitems).toBe(1);
      expect(db.prepare("SELECT qitem_id FROM queue_transitions_archive").all()).toEqual([{ qitem_id: "later" }]);
      expect((await runQueueRetentionSweep(db, opts({ batchSize: 1 }))).archivedQitems).toBe(1);
      expect(count(db, "SELECT COUNT(*) c FROM queue_transitions_archive")).toBe(2);
    } finally { db.close(); }
  });

  it("resumes from committed database state after a connection closes between windows", async () => {
    const db = makeDb();
    for (let i = 0; i < 4; i++) seedQitem(db, "resume-" + i, "done", [OLD, OLD]);
    let saved: Buffer | undefined;
    setImmediate(() => { saved = db.serialize(); db.close(); });
    await expect(runQueueRetentionSweep(db, opts({ batchSize: 1 }))).rejects.toThrow();
    expect(saved).toBeDefined();
    const reopened = new Database(saved!);
    try {
      expect(count(reopened, "SELECT COUNT(*) c FROM queue_transitions_archive")).toBe(2);
      const rest = await runQueueRetentionSweep(reopened, opts({ batchSize: 1 }));
      expect(rest.archivedQitems).toBe(3);
      expect(rest.archivedRows).toBe(6);
      expect(count(reopened, "SELECT COUNT(*) c FROM queue_transitions_archive")).toBe(8);
      expect(count(reopened, "SELECT COUNT(*) c FROM queue_transitions")).toBe(0);
    } finally { reopened.close(); }
  });
});


describe("retention frontier identity", () => {
  it.each([["active", 0], ["waiting", 0], ["completed", 1]] as const)("preserves the canonical NULL-id workflow exclusion for %s", (status, expected) => {
    const db = makeDb();
    try {
      db.exec("DROP TABLE workflow_instances");
      db.exec(workflowInstancesSchema.sql);
      seedQitem(db, "frontier-held", "done", [OLD, OLD]);
      db.prepare("INSERT INTO workflow_instances (instance_id,workflow_name,workflow_version,created_by_session,created_at,status,current_frontier_json) VALUES (NULL,'wf','1','author@rig',?,?,?)")
        .run(OLD, status, JSON.stringify(["frontier-held"]));
      const before = count(db, "SELECT COUNT(*) c FROM workflow_instances WHERE status IN ('active','waiting') AND current_frontier_json LIKE '%\"frontier-held\"%'");
      expect(before).toBe(expected === 0 ? 1 : 0);
      expect(archiveAgedTerminalTransitions(db, opts()).archivedQitems).toBe(expected);
    } finally { db.close(); }
  });
});
