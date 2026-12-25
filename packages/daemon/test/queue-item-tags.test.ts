// A tag filter reads the rows carrying the tag from queue_item_tags (migration 231), kept in step with
// queue_items.tags by triggers, instead of reading every row's tags as JSON along a timestamp index.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, type QueueListOptions } from "../src/domain/queue-repository.js";
import { cloneAllMigrationsTestDb, createMigratedTestDb } from "./helpers/test-db-template.js";

const TAGS = ["a", "b", "c", "network-hub-item:h1", "kind:x"];
let db: Database.Database;
let repo: QueueRepository;
const insertSql = `INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, tags)
  VALUES (?, ?, ?, ?, ?, ?, 'body', ?)`;

function seed(target: Database.Database, n = 300): void {
  let x = 7;
  const rnd = (m: number) => (x = (x * 1103515245 + 12345) % 2147483648) % m;
  const insert = target.prepare(insertSql);
  target.transaction(() => {
    for (let i = 0; i < n; i++) {
      // Coarse timestamps make ties, so the tie order is exercised too.
      const created = new Date(Date.UTC(2026, 11, 1, 0, rnd(60))).toISOString();
      const updated = new Date(Date.UTC(2026, 11, 2, 0, rnd(60))).toISOString();
      const pick = rnd(10);
      const tags = pick === 0 ? null : pick === 1 ? "not json" : pick === 2 ? JSON.stringify(["a", 5, ["b"], { c: 1 }])
        : JSON.stringify(TAGS.filter(() => rnd(3) === 0));
      insert.run(`q-${i}`, created, updated, `s${rnd(3)}@r`, `d${rnd(3)}@r`, ["pending", "done", "blocked", "in-progress"][rnd(4)], tags);
    }
  })();
}

function reference(target: Database.Database, opts: QueueListOptions): string[] {
  const rows = target.prepare("SELECT rowid AS rid, * FROM queue_items").all() as Array<Record<string, any>>;
  const tags = opts.tag === undefined ? [] : Array.isArray(opts.tag) ? opts.tag : [opts.tag];
  const states = opts.state === undefined ? null : Array.isArray(opts.state) ? opts.state : [opts.state];
  const key = opts.sortByUpdated ? "ts_updated" : "ts_created";
  return rows.filter((row) => {
    let parsed: unknown[] = [];
    try { parsed = row.tags ? JSON.parse(row.tags) : []; } catch { parsed = []; }
    return tags.every((tag) => Array.isArray(parsed) && parsed.includes(tag))
      && (!states || states.includes(row.state))
      && (!opts.destinationSession || row.destination_session === opts.destinationSession);
  }).sort((p, q) => (p[key] < q[key] ? 1 : p[key] > q[key] ? -1 : q.rid - p.rid))
    .slice(0, opts.limit === -1 ? undefined : opts.limit ?? 100).map((row) => row.qitem_id);
}

beforeEach(() => {
  db = cloneAllMigrationsTestDb();
  repo = new QueueRepository(db, new EventBus(db), { loadHumanRegistry: () => ({ ok: true, entities: [] }) });
});
afterEach(() => { vi.restoreAllMocks(); db.close(); });

const ids = (opts: QueueListOptions) => repo.list({ ...opts, compact: true }).map((item) => item.qitemId);

describe("queue list tag filters through queue_item_tags", () => {
  it("lists what an exact tag match over every row lists, in the same order", () => {
    seed(db);
    // Malformed tags would fail the json_each filter outright; take them out so the old answer exists to compare with.
    const withoutMalformed = cloneAllMigrationsTestDb();
    seed(withoutMalformed);
    withoutMalformed.prepare("UPDATE queue_items SET tags = NULL WHERE NOT json_valid(tags)").run();
    const other = new QueueRepository(withoutMalformed, new EventBus(withoutMalformed), { loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    const oldSql = (opts: QueueListOptions) => {
      const tags = Array.isArray(opts.tag) ? opts.tag : [opts.tag!];
      const key = opts.sortByUpdated ? "ts_updated" : "ts_created";
      return (withoutMalformed.prepare(`SELECT qitem_id FROM queue_items WHERE ${tags.map(() => "EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value = ?)").join(" AND ")}
        ORDER BY ${key} DESC LIMIT ?`).all(...tags, opts.limit ?? 100) as Array<{ qitem_id: string }>).map((row) => row.qitem_id);
    };
    for (const tag of [...TAGS, "missing", ["a", "b"], ["a", "kind:x"], "5"] as Array<string | string[]>) {
      for (const sortByUpdated of [false, true]) {
        for (const limit of [3, 100, -1]) {
          const opts = { tag, sortByUpdated, limit };
          expect(ids(opts), JSON.stringify(opts)).toEqual(reference(db, opts));
          // The old order among equal timestamps was whatever its plan walked; compare the timestamps in order, and the
          // rows themselves wherever the list isn't cut inside a run of equal timestamps.
          const key = sortByUpdated ? "tsUpdated" : "tsCreated";
          const ours = other.list({ ...opts, compact: true });
          if (limit !== -1) {
            const theirs = oldSql(opts);
            const at = (id: string) => (withoutMalformed.prepare(`SELECT ${sortByUpdated ? "ts_updated" : "ts_created"} AS ts FROM queue_items WHERE qitem_id = ?`).get(id) as { ts: string }).ts;
            expect(ours.map((item) => (item as any)[key]), JSON.stringify(opts)).toEqual(theirs.map(at));
            if (ours.length < limit) expect(ours.map((item) => item.qitemId).sort(), JSON.stringify(opts)).toEqual([...theirs].sort());
          }
        }
        for (const state of ["pending", ["pending", "blocked"]] as const) {
          const opts = { tag, sortByUpdated, state: state as never, limit: 50 };
          expect(ids(opts), JSON.stringify(opts)).toEqual(reference(db, opts));
        }
        const opts = { tag, sortByUpdated, destinationSession: "d1@r", limit: 50 };
        expect(ids(opts), JSON.stringify(opts)).toEqual(reference(db, opts));
      }
    }
    withoutMalformed.close();
  });

  it("follows inserts, tag changes, id changes and deletes", () => {
    const insert = db.prepare(insertSql);
    insert.run("one", "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z", "s@r", "d@r", "pending", JSON.stringify(["a", "b"]));
    expect(ids({ tag: "a" })).toEqual(["one"]);
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = 'one'").run(JSON.stringify(["b", "c"]));
    expect(ids({ tag: "a" })).toEqual([]);
    expect(ids({ tag: "c" })).toEqual(["one"]);
    db.prepare("UPDATE queue_items SET tags = 'broken' WHERE qitem_id = 'one'").run();
    expect(ids({ tag: "b" })).toEqual([]);
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = 'one'").run(JSON.stringify(["b"]));
    db.prepare("UPDATE queue_items SET qitem_id = 'two' WHERE qitem_id = 'one'").run();
    expect(ids({ tag: "b" })).toEqual(["two"]);
    db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = 'two'").run();
    expect(ids({ tag: "b" })).toEqual(["two"]);
    db.prepare("DELETE FROM queue_items WHERE qitem_id = 'two'").run();
    expect(ids({ tag: "b" })).toEqual([]);
    expect(db.prepare("SELECT count(*) AS n FROM queue_item_tags").get()).toEqual({ n: 0 });
  });

  it("backfills the tags of rows written before the migration", () => {
    const before = ALL_MIGRATIONS.filter((migration) => migration.name < "231_");
    const old = createMigratedTestDb(before);
    seed(old, 120);
    migrate(old, ALL_MIGRATIONS);
    const fresh = cloneAllMigrationsTestDb();
    seed(fresh, 120);
    const all = (target: Database.Database) => target.prepare("SELECT tag, qitem_id FROM queue_item_tags ORDER BY tag, qitem_id").all();
    expect(all(old)).toEqual(all(fresh));
    expect(all(old).length).toBeGreaterThan(50);
    old.close(); fresh.close();
  });

  /** The query plan of each list statement `run` executes, with the parameters it ran with. */
  function listPlans(run: () => void): string[] {
    const prepare = db.prepare.bind(db);
    const plans: string[] = [];
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const statement = prepare(sql);
      if (!/^SELECT .* FROM queue_items WHERE .* ORDER BY .* LIMIT \?$/s.test(sql)) return statement;
      return new Proxy(statement, { get(target, key) {
        if (key === "all") return (...args: unknown[]) => {
          plans.push((prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>).map((row) => row.detail).join(" | "));
          return target.all(...args);
        };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      } });
    });
    run();
    vi.restoreAllMocks();
    return plans;
  }

  /** 400 rows tagged "dense", three of them also "rare". */
  function seedDenseAndRare(): void {
    const insert = db.prepare(insertSql);
    db.transaction(() => {
      for (let i = 0; i < 400; i++) {
        const ts = new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString();
        insert.run(`q-${i}`, ts, ts, "s@r", "d@r", ["pending", "done"][i % 2], JSON.stringify(i % 150 === 0 ? ["dense", "rare"] : ["dense"]));
      }
    })();
  }
  const reads = (plan: string) => /queue_item_tags/.test(plan) && !/SCAN queue_items/.test(plan)
    && !/idx_queue_items_ts_updated|idx_queue_items_created/.test(plan);

  it("reads a sparse tag's rows instead of walking a timestamp index over every row", () => {
    seedDenseAndRare();
    const plans = listPlans(() => { for (const sortByUpdated of [false, true]) ids({ tag: "rare", sortByUpdated, limit: 10 }); });
    expect(plans).toHaveLength(2);
    for (const plan of plans) expect(reads(plan), plan).toBe(true);
  });

  it("walks the timestamp index for a dense tag, looking each row up by id, and stops at the limit without a sort", () => {
    seedDenseAndRare();
    const plans = listPlans(() => { for (const sortByUpdated of [false, true]) ids({ tag: "dense", sortByUpdated, limit: 10 }); });
    expect(plans).toHaveLength(2);
    expect(plans[0]).toMatch(/SCAN queue_items USING INDEX idx_queue_items_created/);
    expect(plans[1]).toMatch(/SCAN queue_items USING INDEX idx_queue_items_ts_updated/);
    for (const plan of plans) {
      // One row's tag looked up by its id (through either of the table's two keys), never the tagged rows read whole.
      expect(plan).toMatch(/SEARCH queue_item_tags (EXISTS )?USING (PRIMARY KEY \(tag=\? AND qitem_id=\?\)|COVERING INDEX idx_queue_item_tags_qitem \(qitem_id=\? AND tag=\?\))/);
      // No sort of the walked rows. The creation index is descending, so its rowid tail runs the other way: SQLite sorts
      // only each run of equal times by rowid ("LAST TERM"), and still stops at the limit.
      expect(plan).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/);
    }
    expect(plans[1]).not.toMatch(/TEMP B-TREE/);
    expect(ids({ tag: "dense", sortByUpdated: true, limit: 10 })).toEqual(Array.from({ length: 10 }, (_, i) => `q-${399 - i}`));
  });

  it("reads the tagged rows of a dense tag when no plan can stop early: an active-first order, no limit, or a rare tag beside it", () => {
    seedDenseAndRare();
    const plans = listPlans(() => {
      ids({ tag: "dense", activeOnly: true, limit: 10 });
      ids({ tag: "dense", limit: -1 });
      ids({ tag: ["dense", "rare"], limit: 10 });
    });
    expect(plans).toHaveLength(3);
    for (const plan of plans) expect(reads(plan), plan).toBe(true);
    expect(ids({ tag: ["dense", "rare"], limit: 10 })).toEqual(["q-300", "q-150", "q-0"]);
  });

  it("a walk and a read give the same rows when the limit falls among equal times: rowid decides, newest first", () => {
    const insert = db.prepare(insertSql);
    const tied = "2026-12-02T00:00:00.000Z";
    db.transaction(() => {
      for (let i = 0; i < 400; i++) {
        const ts = new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString();
        insert.run(`q-${i}`, ts, ts, "s@r", "d@r", "pending", JSON.stringify(["dense"]));
      }
      // Twelve newer rows share one time; "few" is on them alone, so it's read while "dense" is walked.
      for (let i = 0; i < 12; i++) insert.run(`t-${i}`, tied, tied, "s@r", "d@r", "pending", JSON.stringify(["dense", "few"]));
    })();
    const walked = listPlans(() => ids({ tag: "dense", sortByUpdated: true, limit: 5 }));
    const read = listPlans(() => ids({ tag: "few", sortByUpdated: true, limit: 5 }));
    expect(walked[0]).toMatch(/SCAN queue_items USING INDEX idx_queue_items_ts_updated/);
    expect(reads(read[0]!), read[0]).toBe(true);
    const newestTied = ["t-11", "t-10", "t-9", "t-8", "t-7"];
    expect(ids({ tag: "dense", sortByUpdated: true, limit: 5 })).toEqual(newestTied);
    expect(ids({ tag: "few", sortByUpdated: true, limit: 5 })).toEqual(newestTied);
  });

  it("the same list gives the same rows, ties included, when its tag crosses from walked to read", () => {
    const insert = db.prepare(insertSql);
    const tied = "2026-12-02T00:00:00.000Z";
    db.transaction(() => {
      for (let i = 0; i < 28; i++) {
        const ts = new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString();
        insert.run(`q-${i}`, ts, ts, "s@r", "d@r", "pending", JSON.stringify(["flip"]));
      }
      for (let i = 0; i < 12; i++) insert.run(`t-${i}`, tied, tied, "s@r", "d@r", "pending", JSON.stringify(["flip"]));
    })();
    const list = { tag: "flip", sortByUpdated: true, limit: 5 } as const;
    // 40 tagged of 40 rows: 6 x 40² > 5 x 40, so it walks.
    const walkedPlans = listPlans(() => ids(list));
    const walked = ids(list);
    // 2,000 older untagged rows later: 6 x 40² < 5 x 2,040, so the same list reads its tagged rows.
    db.transaction(() => {
      for (let i = 0; i < 2000; i++) {
        const ts = new Date(Date.UTC(2026, 10, 1, 0, 0, i)).toISOString();
        insert.run(`old-${i}`, ts, ts, "s@r", "d@r", "pending", JSON.stringify(["other"]));
      }
    })();
    const readPlans = listPlans(() => ids(list));
    expect(walkedPlans[0]).toMatch(/SCAN queue_items USING INDEX idx_queue_items_ts_updated/);
    expect(reads(readPlans[0]!), readPlans[0]).toBe(true);
    expect(walked).toEqual(["t-11", "t-10", "t-9", "t-8", "t-7"]);
    expect(ids(list)).toEqual(walked);
    expect(ids({ ...list, limit: 40 })).toEqual([...Array.from({ length: 12 }, (_, i) => `t-${11 - i}`), ...Array.from({ length: 28 }, (_, i) => `q-${27 - i}`)]);
  });
});
