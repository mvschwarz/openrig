// A queue listing builds ONE recovery index (withRecoveryIndex) instead of one json_each scan of every
// recovery-tagged row per listed row, and findQueueRecovery still chooses exactly the row the query chooses.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { RECOVERY_INDEX_SQL, createRecoveryLookup, findQueueRecovery, recoveryTag, withRecoveryIndex } from "../src/domain/queue-recovery.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RECOVERY_INDEX_MIN_ROWS } from "../src/domain/queue-wake-ladder.js";

describe("withRecoveryIndex: one recovery index per listing", () => {
  let db: Database.Database, repo: QueueRepository;
  const at = "2026-10-09T10:00:00.000Z";
  function row(id: string, state = "done", tags: string | null = "[]", updated = at, destination = "worker@r") {
    db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body)
      VALUES (?, ?, ?, 'sender@r', ?, ?, ?, 'body')`).run(id, at, updated, destination, state, tags);
  }
  const indexBuilds = (run: () => unknown): number => {
    const prepare = db.prepare.bind(db); let n = 0;
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => { if (sql === RECOVERY_INDEX_SQL) n++; return prepare(sql); });
    try { run(); } finally { spy.mockRestore(); }
    return n;
  };
  const recoveryLookups = (run: () => unknown): number => {
    const prepare = db.prepare.bind(db); let n = 0;
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      // the per-row recovery lookup (findQueueRecovery's query), not the cheap per-qitem tag checks
      if (sql.includes("json_each(tags) WHERE value = ?") && sql.includes("qitem_id DESC LIMIT 1")) n++;
      return prepare(sql);
    });
    try { run(); } finally { spy.mockRestore(); }
    return n;
  };

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  it("chooses the same recovery row as the query, for every ordering and excludeTag case", () => {
    row("qitem-a", "pending"); row("qitem-b", "pending"); row("qitem-c", "pending"); row("qitem-d", "pending");
    // a: an active recovery beats a newer closed one; b: the newest of two closed; c: excludeTag skips one;
    // d: escaped JSON text (the LIKE '%\%' arm) and an object-shaped tags value; e: no recovery at all
    row("rec-a1", "done", JSON.stringify([recoveryTag("qitem-a")]), "2026-10-09T12:00:00.000Z");
    row("rec-a2", "in-progress", JSON.stringify([recoveryTag("qitem-a")]), "2026-10-09T11:00:00.000Z");
    row("rec-b1", "done", JSON.stringify([recoveryTag("qitem-b")]), "2026-10-09T11:00:00.000Z");
    row("rec-b2", "done", JSON.stringify([recoveryTag("qitem-b")]), "2026-10-09T13:00:00.000Z");
    row("rec-c1", "blocked", JSON.stringify([recoveryTag("qitem-c"), "prompt-alert"]), "2026-10-09T14:00:00.000Z");
    row("rec-c2", "blocked", JSON.stringify([recoveryTag("qitem-c")]), "2026-10-09T12:00:00.000Z");
    row("rec-d1", "pending", `["recovery-for:qitem-\\u0064"]`, "2026-10-09T12:00:00.000Z");
    row("rec-d2", "pending", JSON.stringify({ k: recoveryTag("qitem-d") }), "2026-10-09T13:00:00.000Z");
    row("rec-x", "pending", "not json", "2026-10-09T15:00:00.000Z");
    const ids = ["qitem-a", "qitem-b", "qitem-c", "qitem-d", "qitem-e"];
    const asks: Array<string | undefined> = [undefined, "prompt-alert", "slack-undeliverable"];
    const before = ids.flatMap((id) => asks.map((ex) => findQueueRecovery(db, id, ex)));
    const inside = withRecoveryIndex(db, () => ids.flatMap((id) => asks.map((ex) => findQueueRecovery(db, id, ex))));
    expect(inside).toEqual(before);
    expect(before.map((r) => r?.qitemId ?? null).filter((_, i) => i % 3 === 0)).toEqual(["rec-a2", "rec-b2", "rec-c1", "rec-d2", null]);
    expect(before[7]?.qitemId).toBe("rec-c2"); // qitem-c with excludeTag prompt-alert
  });

  it("matches json_each on a duplicated object key and keeps the query's truthy excludeTag ('')", () => {
    row("qitem-k", "pending"); row("qitem-z", "pending");
    // json_each sees both values of a duplicated key (JSON.parse would keep only the last one)
    row("rec-k", "pending", `{"k":"${recoveryTag("qitem-k")}","k":"other"}`, "2026-10-09T12:00:00.000Z");
    row("rec-z", "pending", JSON.stringify([recoveryTag("qitem-z"), ""]), "2026-10-09T12:00:00.000Z");
    const asks: Array<[string, string | undefined]> = [["qitem-k", undefined], ["qitem-k", "other"], ["qitem-z", ""], ["qitem-z", undefined]];
    const before = asks.map(([id, ex]) => findQueueRecovery(db, id, ex));
    expect(before.map((r) => r?.qitemId ?? null)).toEqual(["rec-k", null, "rec-z", "rec-z"]);
    expect(withRecoveryIndex(db, () => asks.map(([id, ex]) => findQueueRecovery(db, id, ex)))).toEqual(before);
  });

  it("compares nested arrays and objects as their JSON text, like the query's value = ?", () => {
    row("qitem-n1", "pending"); row("qitem-n2", "pending");
    row("rec-n1", "pending", JSON.stringify([recoveryTag("qitem-n1"), ["nested"]]), "2026-10-09T12:00:00.000Z");
    row("rec-n2", "pending", JSON.stringify([recoveryTag("qitem-n2"), { k: "v" }]), "2026-10-09T12:00:00.000Z");
    const asks: Array<[string, string | undefined]> = [["qitem-n1", '["nested"]'], ["qitem-n2", '{"k":"v"}'], ["qitem-n1", undefined]];
    const before = asks.map(([id, ex]) => findQueueRecovery(db, id, ex));
    expect(before.map((r) => r?.qitemId ?? null)).toEqual([null, null, "rec-n1"]);
    expect(withRecoveryIndex(db, () => asks.map(([id, ex]) => findQueueRecovery(db, id, ex)))).toEqual(before);
  });

  it("builds the index lazily: a compact listing never builds it, a full one once, nested calls share it", () => {
    for (let i = 0; i < 5; i++) {
      row(`qitem-${i}`, "pending", "[]", at, "orq@r");
      row(`rec-${i}`, "done", JSON.stringify([recoveryTag(`qitem-${i}`)]));
    }
    expect(indexBuilds(() => repo.list({ destinationSession: "orq@r", state: ["pending"], limit: 1000, compact: true }))).toBe(0);
    expect(indexBuilds(() => repo.list({ destinationSession: "orq@r", state: ["pending"], limit: 1000 }))).toBe(1);
    expect(indexBuilds(() => withRecoveryIndex(db, () => {
      findQueueRecovery(db, "qitem-0");
      withRecoveryIndex(db, () => findQueueRecovery(db, "qitem-1"));
    }))).toBe(1);
    expect(indexBuilds(() => withRecoveryIndex(db, () => null))).toBe(0);
  });

  it("a listing reads the recovery rows once, not once per listed row", () => {
    for (let i = 0; i < 30; i++) {
      row(`qitem-${i}`, "pending", "[]", at, "orq@r");
      row(`rec-${i}`, "done", JSON.stringify([recoveryTag(`qitem-${i}`)]));
    }
    const outside = recoveryLookups(() => { for (let i = 0; i < 30; i++) findQueueRecovery(db, `qitem-${i}`); });
    expect(outside).toBe(30);
    const listing = recoveryLookups(() => repo.list({ destinationSession: "orq@r", state: ["pending"], limit: 1000 }));
    expect(listing).toBe(0);
  });

  it("an attention listing reads the recovery rows once, not once per listed row, and finds the same recovery", () => {
    for (let i = 0; i < 30; i++) {
      row(`qitem-${i}`, "pending", "[]", at, "human-alice@kernel");
      row(`rec-${i}`, i % 2 ? "done" : "in-progress", JSON.stringify([recoveryTag(`qitem-${i}`)]));
    }
    const perRow = recoveryLookups(() => repo.list({ destinationSession: "human-alice@kernel", state: ["pending"], limit: 1000 }));
    expect(perRow).toBe(0);
    const backstops = (items: Array<{ qitemId: string; waiting?: { nextBackstop?: unknown } }>) =>
      Object.fromEntries(items.map((item) => [item.qitemId, item.waiting?.nextBackstop ?? null]));
    const expected = backstops(repo.list({ destinationSession: "human-alice@kernel", state: ["pending"], limit: 1000 }));
    // The recovery rows are what each row's waiting view reports, so the comparison below reads them.
    expect(Object.values(expected).filter((b) => (b as { recovery?: unknown } | null)?.recovery)).toHaveLength(30);
    let attention: ReturnType<QueueRepository["listAttention"]> = [];
    expect(recoveryLookups(() => { attention = repo.listAttention({ limit: 1000 }); })).toBe(0);
    expect(attention).toHaveLength(30);
    expect(backstops(attention)).toEqual(expected);
    // Below the threshold a short attention listing reads each row's recovery itself, and builds no index.
    let few: ReturnType<QueueRepository["listAttention"]> = [];
    expect(indexBuilds(() => { few = repo.listAttention({ limit: RECOVERY_INDEX_MIN_ROWS - 2 }); })).toBe(0);
    expect(backstops(few)).toEqual(Object.fromEntries(few.map((item) => [item.qitemId, expected[item.qitemId]])));
  });

  // A write between two rows' lookups (here from inside the listing, as a projection callback could make, or from another
  // connection) must read as the per-row query reads it after that write: the shared index is only a cache of unchanged data.
  describe("a recovery-affecting write during a shared-index listing reads as the per-row query reads it", () => {
    const setupRows = () => {
      // Five attention rows, newest first in the listing; each has its own destination, so the activity reader can tell them apart.
      for (let i = 0; i < 5; i++) row(`qitem-w${i}`, "pending", "[]", `2026-10-09T10:0${i}:00.000Z`, `human-w${i}@kernel`);
      db.prepare("UPDATE queue_items SET ts_created = ts_updated WHERE qitem_id LIKE 'qitem-w%'").run();
      for (let i = 0; i < 5; i++) row(`rec-w${i}`, "in-progress", JSON.stringify([recoveryTag(`qitem-w${i}`)]), "2026-10-09T11:00:00.000Z");
    };
    const recoveryOf = (items: ReturnType<QueueRepository["listAttention"]>, id: string) =>
      ((items.find((item) => item.qitemId === id) as { waiting?: { nextBackstop?: { recovery?: { qitemId: string; state: string } } } } | undefined)
        ?.waiting?.nextBackstop?.recovery ?? null);
    // Runs `write` once, when the listing reaches the second row (after the first row's lookup built the index).
    const listWithWriteAtSecondRow = (write: () => void) => {
      let fired = false;
      repo.attachActivityReader((session: string) => {
        if (!fired && session === "human-w3@kernel") { fired = true; write(); }
        return null;
      });
      const builds = { n: 0 };
      const items = (() => { let out: ReturnType<QueueRepository["listAttention"]> = []; builds.n = indexBuilds(() => { out = repo.listAttention({ limit: 100 }); }); return out; })();
      expect(fired).toBe(true);
      expect(builds.n).toBe(1);
      return items;
    };
    const cases: Array<[string, () => void, { qitemId: string; state: string } | null]> = [
      ["a new recovery candidate", () => row("rec-w3-new", "pending", JSON.stringify([recoveryTag("qitem-w3")]), "2026-10-09T12:00:00.000Z"),
        { qitemId: "rec-w3-new", state: "pending" }],
      ["a candidate closed, so another one now ranks first",
        () => { row("rec-w3-old", "blocked", JSON.stringify([recoveryTag("qitem-w3")]), "2026-10-09T09:00:00.000Z");
          db.prepare("UPDATE queue_items SET state = 'done', ts_updated = '2026-10-09T12:00:00.000Z' WHERE qitem_id = 'rec-w3'").run(); },
        { qitemId: "rec-w3-old", state: "blocked" }],
      ["a candidate folded into the backlog, so it no longer counts",
        () => db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = 'rec-w3'").run(JSON.stringify([recoveryTag("qitem-w3"), "stuck-sweep-folded-into-backlog"])),
        null],
    ];
    it.each(cases)("%s", (_name, write, expected) => {
      setupRows();
      // Without the write, every row's recovery is its own active row.
      expect(recoveryOf(repo.listAttention({ limit: 100 }), "qitem-w3")).toEqual({ qitemId: "rec-w3", state: "in-progress" });
      const items = listWithWriteAtSecondRow(write);
      expect(recoveryOf(items, "qitem-w3")).toEqual(expected);
      // Exactly what the per-row query reads after the write, and the rows after it agree too.
      expect(recoveryOf(items, "qitem-w3")).toEqual(findQueueRecovery(db, "qitem-w3"));
      for (const id of ["qitem-w4", "qitem-w2", "qitem-w1", "qitem-w0"]) expect(recoveryOf(items, id)).toEqual(findQueueRecovery(db, id));
    });

    it("a write by another connection reads the same way", () => {
      setupRows();
      const dir = mkdtempSync(join(tmpdir(), "recovery-index-"));
      const file = join(dir, "db.sqlite");
      writeFileSync(file, db.serialize());
      db.close();
      db = new Database(file);
      db.pragma("journal_mode = WAL");
      const other = new Database(file);
      repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
      try {
        const items = listWithWriteAtSecondRow(() => other.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body)
          VALUES ('rec-w3-other', ?, ?, 'sender@r', 'worker@r', 'pending', ?, 'body')`).run(at, "2026-10-09T12:00:00.000Z", JSON.stringify([recoveryTag("qitem-w3")])));
        expect(recoveryOf(items, "qitem-w3")).toEqual({ qitemId: "rec-w3-other", state: "pending" });
      } finally { other.close(); rmSync(dir, { recursive: true, force: true }); }
    });

    // The counters can't always be read (a closing or failing connection): an index nobody can check is never trusted.
    const failCounters = (from: () => boolean) => {
      const prepare = db.prepare.bind(db);
      const counts = { builds: 0, perRow: 0 };
      const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
        if (sql.includes("pragma_data_version") && from()) throw new Error("counter read failed");
        if (sql === RECOVERY_INDEX_SQL) counts.builds++;
        if (sql.includes("json_each(tags) WHERE value = ?") && sql.includes("qitem_id DESC LIMIT 1")) counts.perRow++;
        return prepare(sql);
      });
      return { counts, restore: () => spy.mockRestore() };
    };

    it("when the counters can't be read from the start, the listing builds no index and reads each row itself", () => {
      setupRows();
      repo.attachActivityReader(() => null);
      const expected = Object.fromEntries(["qitem-w0", "qitem-w1", "qitem-w2", "qitem-w3", "qitem-w4"].map((id) => [id, findQueueRecovery(db, id)]));
      const failing = failCounters(() => true);
      let items: ReturnType<QueueRepository["listAttention"]> = [];
      try { items = repo.listAttention({ limit: 100 }); } finally { failing.restore(); }
      expect(failing.counts.builds).toBe(0);
      expect(failing.counts.perRow).toBe(5);
      for (const id of Object.keys(expected)) expect(recoveryOf(items, id)).toEqual(expected[id]);
    });

    it("when the counters stop being readable after the index was built, a write they would have shown still reads fresh", () => {
      setupRows();
      let broken = false;
      const failing = failCounters(() => broken);
      let items: ReturnType<QueueRepository["listAttention"]> = [];
      let fired = false;
      repo.attachActivityReader((session: string) => {
        if (!fired && session === "human-w3@kernel") {
          fired = true;
          row("rec-w3-new", "pending", JSON.stringify([recoveryTag("qitem-w3")]), "2026-10-09T12:00:00.000Z");
          broken = true;
        }
        return null;
      });
      try { items = repo.listAttention({ limit: 100 }); } finally { failing.restore(); }
      expect(fired).toBe(true);
      expect(failing.counts.builds).toBe(1);
      expect(recoveryOf(items, "qitem-w3")).toEqual({ qitemId: "rec-w3-new", state: "pending" });
      for (const id of ["qitem-w3", "qitem-w2", "qitem-w1", "qitem-w0"]) expect(recoveryOf(items, id)).toEqual(findQueueRecovery(db, id));
    });

    it("a held lookup's index, built by find(), is still shared by the lookups run() lends it to while nothing is written", () => {
      setupRows();
      const lookup = createRecoveryLookup(db);
      expect(lookup.find("qitem-w0")).toEqual({ qitemId: "rec-w0", state: "in-progress" });
      expect(recoveryLookups(() => lookup.run(() => findQueueRecovery(db, "qitem-w1")))).toBe(0);
      lookup.invalidate();
      row("rec-w1-new", "pending", JSON.stringify([recoveryTag("qitem-w1")]), "2026-10-09T12:00:00.000Z");
      expect(lookup.run(() => findQueueRecovery(db, "qitem-w1"))).toEqual(findQueueRecovery(db, "qitem-w1"));
    });

    it("a write that a lent lookup sees leaves find()'s snapshot as it was until invalidate(), with no rebuild", () => {
      setupRows();
      const lookup = createRecoveryLookup(db);
      expect(lookup.find("qitem-w1")).toEqual({ qitemId: "rec-w1", state: "in-progress" });
      row("rec-w1-new", "pending", JSON.stringify([recoveryTag("qitem-w1")]), "2026-10-09T12:00:00.000Z");
      // The lookup run() lends it to sees the write, and reads the row itself.
      expect(lookup.run(() => findQueueRecovery(db, "qitem-w1"))).toEqual({ qitemId: "rec-w1-new", state: "pending" });
      // find() is a snapshot from its first lookup until invalidate(): no rebuild, and the row it was built with.
      let snapshot: unknown;
      expect(indexBuilds(() => { snapshot = lookup.find("qitem-w1"); })).toBe(0);
      expect(snapshot).toEqual({ qitemId: "rec-w1", state: "in-progress" });
      lookup.invalidate();
      expect(lookup.find("qitem-w1")).toEqual({ qitemId: "rec-w1-new", state: "pending" });
    });

    it("with no write, the listing keeps one index for every row", () => {
      setupRows();
      repo.attachActivityReader(() => null);
      expect(recoveryLookups(() => repo.listAttention({ limit: 100 }))).toBe(0);
    });
  });

  it("is scoped to the call: after it, a new recovery row is seen at once; nested calls reuse the index", () => {
    row("qitem-n", "pending");
    withRecoveryIndex(db, () => {
      expect(findQueueRecovery(db, "qitem-n")).toBeNull();
      expect(withRecoveryIndex(db, () => findQueueRecovery(db, "qitem-n"))).toBeNull();
    });
    row("rec-n", "pending", JSON.stringify([recoveryTag("qitem-n")]));
    expect(findQueueRecovery(db, "qitem-n")?.qitemId).toBe("rec-n");
    expect(withRecoveryIndex(db, () => findQueueRecovery(db, "qitem-n"))?.qitemId).toBe("rec-n");
  });

  it("another database never reads this one's index", () => {
    const other = cloneAllMigrationsTestDb();
    try {
      row("qitem-o", "pending"); row("rec-o", "pending", JSON.stringify([recoveryTag("qitem-o")]));
      withRecoveryIndex(db, () => expect(findQueueRecovery(other, "qitem-o")).toBeNull());
    } finally { other.close(); }
  });
});
