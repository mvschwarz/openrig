import { afterEach, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { QueueTransitionLog } from "../src/domain/queue-transition-log.js";

// Slack ask settlement lists, at every daemon start, the asks whose owner notification was posted or marked.
// That read must use migration 239's partial indexes on both the live and the archived transitions instead of
// scanning every transition, and must return exactly what the unindexed read returned.

const databases: ReturnType<typeof createDb>[] = [];
afterEach(() => databases.splice(0).forEach((db) => db.close()));

function database(migrations = ALL_MIGRATIONS) {
  const db = createDb();
  databases.push(db);
  migrate(db, migrations);
  return db;
}

const TS = "2026-12-01T00:00:00.000Z";
function item(db: ReturnType<typeof createDb>, id: string) {
  db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body)
    VALUES (?, ?, ?, 'a@r', 'b@r', 'pending', 'x')`).run(id, TS, TS);
}
let nextTransition = 1;
function transition(db: ReturnType<typeof createDb>, table: "queue_transitions" | "queue_transitions_archive", qitemId: string, note: string | null) {
  const id = nextTransition++;
  if (table === "queue_transitions") {
    db.prepare("INSERT INTO queue_transitions (transition_id, qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, ?, 'pending', 'a@r', ?)")
      .run(id, qitemId, TS, note);
  } else {
    db.prepare(`INSERT INTO queue_transitions_archive (transition_id, qitem_id, ts, state, actor_session, transition_note, archived_at)
      VALUES (?, ?, ?, 'pending', 'a@r', ?, ?)`).run(id, qitemId, TS, note, TS);
  }
  return id;
}

/** The read as it was before migration 239, run on the same history source. */
function unindexedRead(db: ReturnType<typeof createDb>, log: QueueTransitionLog): string[] {
  const source = (log as unknown as { localHistorySource: string }).localHistorySource;
  return (db.prepare(`SELECT DISTINCT qitem_id FROM ${source}
    WHERE (transition_note LIKE 'slack-owner-notification-posted %' OR transition_note LIKE 'slack-owner-notification-marked %')
      AND qitem_id IN (SELECT qitem_id FROM queue_items)
      AND instr(' ' || transition_note || ' ', ' kind=human-required ') > 0`).all() as Array<{ qitem_id: string }>).map((r) => r.qitem_id);
}

/** The exact SQL postedHumanAskIds prepares. */
function postedAsksSql(db: ReturnType<typeof createDb>, log: QueueTransitionLog): string {
  const seen: string[] = [];
  const prepare = db.prepare.bind(db);
  (db as { prepare: unknown }).prepare = (sql: string) => { seen.push(sql); return prepare(sql); };
  try { log.postedHumanAskIds(); } finally { (db as { prepare: unknown }).prepare = prepare; }
  const sql = seen.find((s) => s.includes("slack-owner-notification-posted"));
  if (!sql) throw new Error("postedHumanAskIds prepared no matching statement");
  return sql;
}

it("reads posted asks through the partial indexes on both live and archived transitions", () => {
  const db = database();
  const log = new QueueTransitionLog(db);
  const plan = (db.prepare(`EXPLAIN QUERY PLAN ${postedAsksSql(db, log)}`).all() as Array<{ detail: string }>).map((r) => r.detail);
  expect(plan.some((d) => d.includes("idx_queue_transitions_slack_owner_notice"))).toBe(true);
  expect(plan.some((d) => d.includes("idx_queue_transitions_archive_slack_owner_notice"))).toBe(true);
  expect(plan.some((d) => /^SCAN (queue_transitions|queue_transitions_archive)\b/.test(d))).toBe(false);
});

it("returns exactly what the unindexed read returned", () => {
  const db = database();
  // The fixture holds rows integrity would refuse (a transition with no queue row, an origin with no transfer record):
  // both reads must treat them the same.
  db.pragma("foreign_keys = OFF");
  for (const id of ["live-posted", "archived-marked", "both", "other-kind", "other-note", "upper", "transferred"]) item(db, id);
  transition(db, "queue_transitions", "live-posted", "slack-owner-notification-posted notification_key=k1 kind=human-required");
  transition(db, "queue_transitions_archive", "archived-marked", "slack-owner-notification-marked notification_key=k2 kind=human-required reason=x");
  transition(db, "queue_transitions", "both", "slack-owner-notification-posted kind=human-required");
  transition(db, "queue_transitions_archive", "both", "slack-owner-notification-marked kind=human-required");
  transition(db, "queue_transitions", "other-kind", "slack-owner-notification-posted kind=human-decision-resolved");
  transition(db, "queue_transitions", "other-note", "slack-owner-notification-failed kind=human-required");
  transition(db, "queue_transitions", "other-note", "note kind=human-required slack-owner-notification-posted");
  // LIKE is case-insensitive for ASCII: the old read matched this, so the new one must too.
  transition(db, "queue_transitions", "upper", "SLACK-OWNER-NOTIFICATION-POSTED kind=human-required");
  // A transition whose queue row is gone is not listed.
  transition(db, "queue_transitions", "no-row", "slack-owner-notification-posted kind=human-required");
  transition(db, "queue_transitions", "plain", null);
  // A transition that arrived by transfer is not local history.
  const moved = transition(db, "queue_transitions", "transferred", "slack-owner-notification-posted kind=human-required");
  db.prepare(`INSERT INTO queue_transfer_transition_origins (transition_id, record_id, origin_transition_id, origin_host_id, origin_minted_at)
    VALUES (?, 'rec', 1, 'host', ?)`).run(moved, TS);

  const log = new QueueTransitionLog(db);
  const now = log.postedHumanAskIds().sort();
  expect(now).toEqual(unindexedRead(db, log).sort());
  expect(now).toEqual(["archived-marked", "both", "live-posted", "upper"]);
});

it("returns the same answer on a schema without migration 239", () => {
  const db = database(ALL_MIGRATIONS.filter((m) => m.name < "239"));
  item(db, "q");
  transition(db, "queue_transitions", "q", "slack-owner-notification-posted kind=human-required");
  const log = new QueueTransitionLog(db);
  expect(log.postedHumanAskIds()).toEqual(["q"]);
});
