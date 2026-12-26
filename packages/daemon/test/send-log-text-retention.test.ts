// The send log's text retention (retention.send_log_text_days, default 90): a completed message keeps who sent it, to whom,
// when, its tags and its outcome, and loses its text once it's older than the window, but never in the first 14 days after
// this retention arrived. Held and in-flight messages, queue notifications and native-route requests are never touched. An
// agent that saved its messages first (rig queue outbox-list --limit -1 --json, or --rig) still has them. Each step reads at
// most one batch, and a delivery id still names the same input after its text goes. Every row here is synthetic, in a fresh
// database.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { RETENTION_DEFAULTS, SEND_LOG_TEXT_KEPT_ROWS, SEND_LOG_WALK_SQL, runQueueRetentionSweep, scrubAgedSendLogText,
  type SendLogCursor } from "../src/domain/queue-retention.js";
import { sendLogRetentionLine, startQueueRetentionScheduler } from "../src/index.js";
import { queueRoutes } from "../src/routes/queue.js";
import { createAllMigrationsTestDb, createMigratedTestDb } from "./helpers/test-db-template.js";

const NOW = "2026-12-15T04:00:00.000Z";
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString();
const MIGRATION = "239_outbox_text_scrubbed.sql";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

let db: Database.Database;
let outbox: OutboxHandler;
let dir: string;
/** When this retention arrived: the first archive window runs 14 days from then. */
const arrived = (iso: string) => db.prepare("UPDATE schema_migrations SET applied_at = ? WHERE name = ?").run(iso, MIGRATION);
beforeEach(() => {
  db = createAllMigrationsTestDb();
  outbox = new OutboxHandler(db);
  dir = mkdtempSync(join(tmpdir(), "send-log-retention-"));
  // Outside the first-archive-window cases, this retention arrived 30 days ago, so its window is over.
  arrived(ago(30));
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

/** A sent message, as the outbox records one, moved to a state and an age. */
function sent(id: string, daysAgo: number, state: string, extra: { auditPointer?: string; guardDelivery?: unknown; sender?: string; destination?: string } = {}) {
  outbox.record({ outboxId: id, senderSession: extra.sender ?? "lead@team", destinationSession: extra.destination ?? "worker@team",
    body: `text of ${id}`, tags: ["label"], ...(extra.auditPointer ? { auditPointer: extra.auditPointer } : {}) });
  db.prepare("UPDATE outbox_entries SET ts_dispatched = ?, delivery_state = ?, delivered_at = ?, guard_delivery = ? WHERE outbox_id = ?")
    .run(ago(daysAgo), state, state === "delivered" ? ago(daysAgo) : null,
      extra.guardDelivery === undefined ? null : JSON.stringify(extra.guardDelivery), id);
}
type Row = { outbox_id: string; sender_session: string; destination_session: string; body: string; tags: string | null;
  ts_dispatched: string; delivery_state: string; delivered_at: string | null; audit_pointer: string | null; text_scrubbed_at: string | null;
  guard_delivery: string | null };
const row = (id: string) => db.prepare("SELECT * FROM outbox_entries WHERE outbox_id = ?").get(id) as Row;

describe("the send log's text retention", () => {
  it("defaults to 90 days", () => {
    expect(RETENTION_DEFAULTS.sendLogTextDays).toBe(90);
  });

  it("removes a completed message's text after the window, and keeps who, to whom, when, its tags and its outcome", async () => {
    for (const [id, state] of [["old-delivered", "delivered"], ["old-failed", "failed"], ["old-unknown", "indeterminate"]] as const) sent(id, 91, state);
    const before = Object.fromEntries(["old-delivered", "old-failed", "old-unknown"].map((id) => [id, row(id)]));
    const summary = await runQueueRetentionSweep(db, { nowIso: NOW });
    expect(summary.sendLogScrubbed).toBe(3);
    for (const id of ["old-delivered", "old-failed", "old-unknown"]) {
      const { body, text_scrubbed_at, ...kept } = row(id);
      const { body: wasBody, text_scrubbed_at: wasScrubbed, ...was } = before[id]!;
      expect(wasBody).toBe(`text of ${id}`);
      expect(wasScrubbed).toBeNull();
      expect(body, id).toBe("");
      expect(text_scrubbed_at, id).toBe(NOW);
      expect(kept, id).toEqual(was);
    }
    expect(outbox.getById("old-delivered")).toMatchObject({ body: "", textScrubbedAt: NOW, senderSession: "lead@team",
      destinationSession: "worker@team", deliveryState: "delivered", tags: ["label"] });
  });

  it("never touches a held, in-flight, queue-notification, native-route or young message, or one already scrubbed", async () => {
    const repo = new QueueRepository(db, new EventBus(db));
    await repo.create({ qitemId: "task-notice-1", sourceSession: "lead@team", destinationSession: "worker@team", body: "task body", summary: "a task" });
    sent("held", 200, "retained");
    sent("held-coalesced", 200, "retired");
    sent("in-flight", 200, "pending");
    sent("sending", 200, "sending");
    sent("wake-intent-old-task", 200, "delivered");
    sent("task-notice", 200, "delivered", { auditPointer: "task-notice-1" });
    sent("native-input", 200, "delivered", { guardDelivery: { runner: { requestId: "native-input", inputRoute: "native", payload: { text: "native text" } } } });
    sent("native-member", 200, "delivered", { guardDelivery: { nativeRequestId: "native-input" } });
    sent("native-route", 200, "delivered", { guardDelivery: { ids: ["native-route"], inputRoute: "native" } });
    sent("young", 89, "delivered");
    sent("scrubbed-earlier", 200, "delivered");
    db.prepare("UPDATE outbox_entries SET body = '', text_scrubbed_at = ? WHERE outbox_id = 'scrubbed-earlier'").run(ago(10));
    const untouched = ["held", "held-coalesced", "in-flight", "sending", "wake-intent-old-task", "task-notice", "native-input",
      "native-member", "native-route", "young", "scrubbed-earlier"];
    const before = Object.fromEntries(untouched.map((id) => [id, row(id)]));
    const summary = await runQueueRetentionSweep(db, { nowIso: NOW });
    expect(summary.sendLogScrubbed).toBe(0);
    for (const id of untouched) expect(row(id), id).toEqual(before[id]);
  });

  // A model-divergence alert's delivery is re-sent from its stored text after a restart (startup.ts sendToSession reads
  // `previous.body` for a guarded delivery id), so that text is kept, as a wake intent's is: never re-sent blank.
  it("keeps a model-divergence alert's text, which a restart re-sends from the stored row", async () => {
    sent("guard-model-occ1-orch@team", 200, "delivered", { guardDelivery: { ids: ["guard-model-occ1-orch@team"], expectedIdentity: { generation: "g1" } } });
    sent("ordinary-old", 200, "delivered");
    const summary = await runQueueRetentionSweep(db, { nowIso: NOW });
    expect(summary.sendLogScrubbed).toBe(1);
    expect(row("guard-model-occ1-orch@team")).toMatchObject({ body: "text of guard-model-occ1-orch@team", text_scrubbed_at: null });
    expect(row("ordinary-old").body).toBe("");
  });

  // A held message's retry that the guard refused before writing anything (a changed occupant, or the retry not admitted)
  // is finalized failed, then returned to its held list (QueueRepository's held-retry pass, retainUnwritten). Its text is
  // kept, so a later retry never types a blank message. Other failures lose their text as before.
  it("keeps the text of a held retry refused before writing, which goes back on hold; other failures' text goes", async () => {
    const refused = (reason: string) => ({ ids: ["x"], result: { ok: false, sent: false, inputPhase: "not_reached", reason } });
    sent("held-retry-not-admitted", 200, "failed", { guardDelivery: refused("held_retry_not_admitted") });
    sent("held-retry-occupant-changed", 200, "failed", { guardDelivery: refused("guard_target_changed") });
    sent("failed-written", 200, "failed", { guardDelivery: { ids: ["x"], result: { ok: false, sent: true, inputPhase: "written", reason: "guard_target_changed" } } });
    sent("failed-other", 200, "failed", { guardDelivery: refused("tmux_error") });
    await runQueueRetentionSweep(db, { nowIso: NOW });
    for (const id of ["held-retry-not-admitted", "held-retry-occupant-changed"]) {
      expect(row(id), id).toMatchObject({ body: `text of ${id}`, text_scrubbed_at: null });
      expect(outbox.retainUnwritten(id)).toBe(true);
      expect(row(id), id).toMatchObject({ delivery_state: "retained", body: `text of ${id}` });
    }
    expect(row("failed-written").body).toBe("");
    expect(row("failed-other").body).toBe("");
  });

  it("a typed checked send's receipt doesn't make it a native request: its text goes", async () => {
    sent("checked", 91, "delivered", { guardDelivery: { ids: ["checked"], inputRoute: "typed", expectedIdentity: { nodeId: "n", sessionName: "worker@team", runtime: "codex", nativeId: "c" } } });
    await runQueueRetentionSweep(db, { nowIso: NOW });
    expect(row("checked")).toMatchObject({ body: "", text_scrubbed_at: NOW });
  });

  it("0 keeps every message's text", async () => {
    sent("old", 400, "delivered");
    const summary = await runQueueRetentionSweep(db, { nowIso: NOW, sendLogTextDays: 0 });
    expect(summary.sendLogScrubbed).toBe(0);
    expect(row("old")).toMatchObject({ body: "text of old", text_scrubbed_at: null });
  });

  // A window longer than JavaScript's dates: its cutoff stops at the earliest date (cutoffIso), so no message is old enough,
  // and the sweep goes on to the passes after this one instead of ending at a thrown error.
  it.each([1e9, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE])("a window of %s days keeps every text, and the events pass after it still runs", async (huge) => {
    sent("ancient", 400, "delivered");
    const event = db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES ('rig-a', NULL, 'queue.claimed', '{}', ?)");
    event.run(ago(400).slice(0, 19).replace("T", " "));
    // The events pass never deletes the newest event, so a newer one leaves the old one to it.
    event.run(NOW.slice(0, 19).replace("T", " "));
    const summary = await runQueueRetentionSweep(db, { nowIso: NOW, sendLogTextDays: huge, eventsRetentionDays: 14, eventsYield: async () => {} });
    expect(summary).toMatchObject({ sendLogScrubbed: 0, sendLogScanned: 0, eventsDeleted: 1 });
    expect(row("ancient")).toMatchObject({ body: "text of ancient", text_scrubbed_at: null });
  });

  it("a shorter window an operator chose is the one that applies", async () => {
    sent("week-old", 8, "delivered");
    sent("day-old", 1, "delivered");
    await runQueueRetentionSweep(db, { nowIso: NOW, sendLogTextDays: 7 });
    expect(row("week-old").body).toBe("");
    expect(row("day-old").body).toBe("text of day-old");
  });

  it("works through a backlog in bounded batches, oldest first", () => {
    for (let i = 0; i < 5; i++) sent(`backlog-${i}`, 100 + i, "delivered");
    expect(scrubAgedSendLogText(db, { nowIso: NOW, batchSize: 2 }).scrubbedRows).toBe(2);
    expect(["backlog-4", "backlog-3"].map((id) => row(id).body)).toEqual(["", ""]);
    expect(row("backlog-2").body).toBe("text of backlog-2");
  });

  it("drains a backlog across batches in one sweep", async () => {
    for (let i = 0; i < 5; i++) sent(`backlog-${i}`, 100 + i, "delivered");
    const summary = await runQueueRetentionSweep(db, { nowIso: NOW, batchSize: 2 });
    expect(summary).toMatchObject({ sendLogScrubbed: 5, sendLogBatches: 3 });
  });

  it("a message saved through the send-log list before the window keeps its text there; the log keeps the truthful record", async () => {
    sent("to-keep", 120, "delivered", { sender: "lead@team", destination: "worker@team" });
    sent("received", 120, "delivered", { sender: "lead@other", destination: "worker@team" });
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("db" as never, db as never); c.set("outboxHandler" as never, outbox as never); await next(); });
    app.route("/api/queue", queueRoutes());
    // What `rig queue outbox-list --rig team --limit -1 --json` reads: everything sent from or to the rig's seats.
    const listed = await app.request("/api/queue/outbox/list?rig=team&limit=-1");
    expect(listed.status).toBe(200);
    const archive = join(dir, "send-log-archive.json");
    writeFileSync(archive, await listed.text());

    await runQueueRetentionSweep(db, { nowIso: NOW });

    const saved = JSON.parse(readFileSync(archive, "utf8")) as Array<{ outboxId: string; body: string; senderSession: string }>;
    expect(saved.map((m) => [m.outboxId, m.body]).sort()).toEqual([["received", "text of received"], ["to-keep", "text of to-keep"]]);
    const after = await (await app.request("/api/queue/outbox/list?rig=team&limit=-1")).json() as Array<Record<string, unknown>>;
    expect(after.map((m) => [m.outboxId, m.body, m.textScrubbedAt, m.senderSession, m.destinationSession, m.deliveryState]).sort()).toEqual([
      ["received", "", NOW, "lead@other", "worker@team", "delivered"],
      ["to-keep", "", NOW, "lead@team", "worker@team", "delivered"],
    ]);
  });
});

describe("the first archive window", () => {
  it("an upgraded database's old messages keep their text for 14 days from the upgrade, and a restart doesn't move that", async () => {
    // A database from before this retention, holding messages already older than 90 days.
    db.close();
    db = createMigratedTestDb(ALL_MIGRATIONS.filter((m) => m.name !== MIGRATION));
    outbox = new OutboxHandler(db);
    sent("old-delivered", 200, "delivered");
    sent("old-failed", 120, "failed");
    // The upgraded daemon's first start applies the migration, then sweeps at once.
    const before = Date.now();
    migrate(db, ALL_MIGRATIONS);
    const first = await runQueueRetentionSweep(db, { nowIso: new Date().toISOString() });
    expect(first.sendLogScrubbed).toBe(0);
    const keptUntil = Date.parse(first.sendLogKeptUntil!);
    expect(keptUntil).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000 + 14 * DAY);
    expect(keptUntil).toBeLessThanOrEqual(Date.now() + 14 * DAY);
    expect([row("old-delivered").body, row("old-failed").body]).toEqual(["text of old-delivered", "text of old-failed"]);

    // A restart 13 days later: the window is where it was.
    migrate(db, ALL_MIGRATIONS);
    const restarted = await runQueueRetentionSweep(db, { nowIso: new Date(keptUntil - DAY).toISOString() });
    expect(restarted).toMatchObject({ sendLogScrubbed: 0, sendLogKeptUntil: first.sendLogKeptUntil });
    expect(await runQueueRetentionSweep(db, { nowIso: new Date(keptUntil - 1).toISOString() })).toMatchObject({ sendLogScrubbed: 0 });

    // From the window's end, the setting applies.
    const after = await runQueueRetentionSweep(db, { nowIso: new Date(keptUntil).toISOString() });
    expect(after).toMatchObject({ sendLogScrubbed: 2, sendLogKeptUntil: null });
    expect([row("old-delivered").body, row("old-failed").body]).toEqual(["", ""]);
  });

  it("an explicit setting waits for the window too, and 0 keeps the text throughout", async () => {
    arrived(ago(3));
    const ends = new Date(Date.parse(ago(3)) + 14 * DAY).toISOString();
    sent("week-old", 8, "delivered");
    for (const days of [7, 90]) {
      expect(await runQueueRetentionSweep(db, { nowIso: NOW, sendLogTextDays: days }), String(days)).toMatchObject({ sendLogScrubbed: 0, sendLogKeptUntil: ends });
    }
    expect(await runQueueRetentionSweep(db, { nowIso: NOW, sendLogTextDays: 0 })).toMatchObject({ sendLogScrubbed: 0, sendLogKeptUntil: null });
    expect(await runQueueRetentionSweep(db, { nowIso: ends, sendLogTextDays: 0 })).toMatchObject({ sendLogScrubbed: 0, sendLogKeptUntil: null });
    expect(row("week-old").body).toBe("text of week-old");
    expect(await runQueueRetentionSweep(db, { nowIso: ends, sendLogTextDays: 7 })).toMatchObject({ sendLogScrubbed: 1, sendLogKeptUntil: null });
    expect(row("week-old").body).toBe("");
  });

  it("an install upgraded from the newest schema before it applies this migration where a new install does", () => {
    // The newest migration when this one was numbered: this one sorts after it, so an upgrade appends it in its sorted place.
    const NEWEST_BEFORE = "238_outbox_owed_wake_intent_index.sql";
    expect(ALL_MIGRATIONS.some((m) => m.name === NEWEST_BEFORE)).toBe(true);
    const upgraded = createMigratedTestDb(ALL_MIGRATIONS.filter((m) => m.name !== MIGRATION && m.name <= NEWEST_BEFORE));
    try {
      migrate(upgraded, ALL_MIGRATIONS);
      const order = (d: Database.Database) => (d.prepare("SELECT name FROM schema_migrations ORDER BY rowid").all() as Array<{ name: string }>).map((r) => r.name);
      expect(order(upgraded).indexOf(MIGRATION)).toBeGreaterThan(-1);
      expect(order(upgraded).indexOf(MIGRATION)).toBe(order(db).indexOf(MIGRATION));
    } finally {
      upgraded.close();
    }
  });

  it("with no record of when it arrived, every text is kept", async () => {
    db.prepare("DELETE FROM schema_migrations WHERE name = ?").run(MIGRATION);
    sent("old", 200, "delivered");
    expect(await runQueueRetentionSweep(db, { nowIso: NOW })).toMatchObject({ sendLogScrubbed: 0, sendLogKeptUntil: "unknown" });
    expect(row("old").body).toBe("text of old");
  });
});

describe("bounded reads", () => {
  const planOf = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all({ cutoff: NOW, fromTs: ago(200), fromRowid: 5, window: 100 }) as Array<{ detail: string }>)
    .map((r) => r.detail).join(" | ");
  // An always-true term evaluated once per row that passes the statement's other terms. Both walk statements seek to exactly
  // their range (the plan test), so every index entry they visit passes, and this counts every visit. On a statement that
  // filters visited rows instead (the earlier walk), it undercounts: that side's work is measured by wrapping its rejecting
  // rowid filter, as the independent review did.
  const countingVisits = (sql: string) => sql.replace("ORDER BY", "AND review_visit(rowid) > 0 ORDER BY");

  it("reads through the partial index in two seeks past the cursor, with no sort", () => {
    const index = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_outbox_entries_text_kept'").get() as { sql: string } | undefined;
    expect(index?.sql).toContain(`WHERE ${SEND_LOG_TEXT_KEPT_ROWS}`);
    const same = planOf(SEND_LOG_WALK_SQL.same), later = planOf(SEND_LOG_WALK_SQL.later);
    expect(same).toMatch(/SEARCH outbox_entries USING INDEX idx_outbox_entries_text_kept \(ts_dispatched=\? AND rowid>\?\)/);
    expect(later).toMatch(/SEARCH outbox_entries USING INDEX idx_outbox_entries_text_kept \(ts_dispatched>\? AND ts_dispatched<\?\)/);
    for (const plan of [same, later]) {
      expect(plan).not.toContain("TEMP B-TREE");
      expect(plan).not.toContain("idx_outbox_entries_delivery_state");
    }
    // The visit counter used below doesn't change either plan.
    db.function("review_visit", (rid: number) => rid);
    expect(planOf(countingVisits(SEND_LOG_WALK_SQL.same))).toBe(same);
    expect(planOf(countingVisits(SEND_LOG_WALK_SQL.later))).toBe(later);
  });

  it.each([["one timestamp", 0], ["distinct timestamps", 1]] as const)("visits at most two index entries per one-row step past 256 kept rows at %s", (_label, spread) => {
    for (let i = 0; i < 256; i++) sent(`native-${i}`, 200 - (spread * i) / 1000, "delivered", { guardDelivery: { ids: [`native-${i}`], inputRoute: "native" } });
    sent("eligible", 150, "delivered");
    let visits = 0;
    db.function("review_visit", (rid: number) => { visits++; return rid; });
    const rawPrepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) => rawPrepare(sql.includes("SELECT rowid AS rid, outbox_id, body") ? countingVisits(sql) : sql)) as typeof db.prepare);
    const perStep: number[] = [];
    let next: SendLogCursor | null = null, returned = 0, scrubbed = 0;
    for (let i = 0; i < 400; i++) {
      visits = 0;
      const step = scrubAgedSendLogText(db, { nowIso: NOW, batchSize: 1 }, next);
      perStep.push(visits); returned += step.scannedRows; scrubbed += step.scrubbedRows; next = step.next;
      if (!next) break;
    }
    vi.restoreAllMocks();
    expect({ returned, scrubbed }).toEqual({ returned: 257, scrubbed: 1 });
    expect(Math.max(...perStep)).toBeLessThanOrEqual(2);
    expect(perStep.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(2 * perStep.length);
    expect(row("native-0").body).toBe("text of native-0");
    expect(row("eligible").body).toBe("");
  });

  it("walks a large prefix of messages it keeps in steps of at most one batch, and converges", () => {
    // 600 completed native-route requests, older than the 3 ordinary completed messages after them.
    for (let i = 0; i < 600; i++) sent(`native-${i}`, 300 - i / 10, "delivered", { guardDelivery: { ids: [`native-${i}`], inputRoute: "native" } });
    for (let i = 0; i < 3; i++) sent(`ordinary-${i}`, 150 - i, "delivered");
    const steps: Array<{ scanned: number; scrubbed: number }> = [];
    let next: SendLogCursor | null = null;
    do {
      const step = scrubAgedSendLogText(db, { nowIso: NOW, batchSize: 100 }, next);
      steps.push({ scanned: step.scannedRows, scrubbed: step.scrubbedRows });
      next = step.next;
    } while (next && steps.length < 50);
    expect(steps.map((s) => s.scanned)).toEqual([100, 100, 100, 100, 100, 100, 3]);
    expect(steps.map((s) => s.scrubbed)).toEqual([0, 0, 0, 0, 0, 0, 3]);
    expect(["native-0", "native-599"].map((id) => row(id).body)).toEqual(["text of native-0", "text of native-599"]);
    expect(row("ordinary-2").body).toBe("");
  });

  it("a sweep in batches of one goes past the kept messages, reading each once", async () => {
    for (let i = 0; i < 50; i++) sent(`wake-intent-${i}`, 200 - i / 1000, "delivered");
    sent("ordinary-a", 150, "delivered");
    sent("ordinary-b", 149, "failed");
    const summary = await runQueueRetentionSweep(db, { nowIso: NOW, batchSize: 1 });
    expect(summary).toMatchObject({ sendLogScrubbed: 2, sendLogScanned: 52, sendLogBatches: 52 });
    expect(row("wake-intent-0").body).toBe("text of wake-intent-0");
  });

  it("a capped sweep keeps its place, so later sweeps reach an eligible row behind a permanent kept prefix", async () => {
    for (let i = 0; i < 5; i++) sent(`wake-intent-${i}`, 100 - i / 1000, "delivered");
    sent("eligible", 99, "delivered");
    const mark = () => db.prepare("SELECT resume_ts AS ts, resume_rowid AS rowid FROM send_log_retention_marks WHERE id = 1").get() as { ts: string | null; rowid: number | null } | undefined;
    const sweep = (day: number) => runQueueRetentionSweep(db, { nowIso: new Date(Date.parse(NOW) + day * DAY).toISOString(), batchSize: 2, maxBatchesPerTable: 2 });
    const first = await sweep(0);
    expect(first).toMatchObject({ sendLogScanned: 4, sendLogScrubbed: 0, sendLogBatches: 2 });
    expect(mark()).toMatchObject({ ts: row("wake-intent-3").ts_dispatched });
    expect(row("eligible").body).toBe("text of eligible");
    // The next sweep (a later day, or after a restart: the place is in the database) goes on from there.
    const second = await sweep(1);
    expect(second).toMatchObject({ sendLogScanned: 2, sendLogScrubbed: 1, sendLogBatches: 1 });
    expect(row("eligible").body).toBe("");
    expect(mark()).toMatchObject({ ts: null, rowid: null });
    // With the place cleared, the next walk starts again from the oldest row; every kept row keeps its text.
    expect(await sweep(2)).toMatchObject({ sendLogScanned: 4, sendLogBatches: 2 });
    expect([0, 1, 2, 3, 4].map((i) => row(`wake-intent-${i}`).body)).toEqual([0, 1, 2, 3, 4].map((i) => `text of wake-intent-${i}`));
  });

  it("a kept place at or past a later-chosen longer window's cutoff ends the walk there, reading nothing, and is cleared", async () => {
    sent("week-old", 8, "delivered");
    db.prepare("INSERT OR REPLACE INTO send_log_retention_marks (id, resume_ts, resume_rowid, updated_at) VALUES (1, ?, 1, ?)").run(ago(20), NOW);
    const summary = await runQueueRetentionSweep(db, { nowIso: NOW, sendLogTextDays: 30 });
    expect(summary).toMatchObject({ sendLogScanned: 0, sendLogScrubbed: 0, sendLogBatches: 0 });
    expect(db.prepare("SELECT resume_ts AS ts, resume_rowid AS rowid FROM send_log_retention_marks WHERE id = 1").get()).toEqual({ ts: null, rowid: null });
    expect(row("week-old").body).toBe("text of week-old");
  });

  it("the same budget without a kept prefix converges as before, and text removal turned off leaves the place alone", async () => {
    for (let i = 0; i < 5; i++) sent(`ordinary-${i}`, 100 - i / 1000, "delivered");
    const results = [];
    for (let i = 0; i < 2; i++) results.push((await runQueueRetentionSweep(db, { nowIso: NOW, batchSize: 2, maxBatchesPerTable: 2 })).sendLogScrubbed);
    expect(results).toEqual([4, 1]);
    db.prepare("INSERT OR REPLACE INTO send_log_retention_marks (id, resume_ts, resume_rowid, updated_at) VALUES (1, ?, 7, ?)").run(ago(50), NOW);
    await runQueueRetentionSweep(db, { nowIso: NOW, sendLogTextDays: 0 });
    expect(db.prepare("SELECT resume_ts AS ts, resume_rowid AS rowid FROM send_log_retention_marks WHERE id = 1").get()).toEqual({ ts: ago(50), rowid: 7 });
  });

  it("messages sent at the same moment are each read once, in order", async () => {
    for (let i = 0; i < 7; i++) sent(`same-${i}`, 120, "delivered");
    const summary = await runQueueRetentionSweep(db, { nowIso: NOW, batchSize: 3 });
    expect(summary).toMatchObject({ sendLogScrubbed: 7, sendLogScanned: 7, sendLogBatches: 3 });
  });
});

describe("a delivery id after its text is removed", () => {
  const expected = { nodeId: "node-1", sessionName: "worker@team", runtime: "codex", nativeId: "conversation-1" };
  const bind = (body: string) => outbox.bindExpectedIdentity({ outboxId: "bound", senderSession: "lead@team", destinationSession: "worker@team", body }, expected as never);
  const receipt = (id: string) => JSON.parse(row(id).guard_delivery!) as { inputDigest?: string };

  it("the receipt keeps the input's digest from the first bind; the same text again restores it, and different text conflicts", async () => {
    bind("text of bound");
    expect(receipt("bound").inputDigest).toBe(sha256("text of bound"));
    db.prepare("UPDATE outbox_entries SET delivery_state = 'failed', ts_dispatched = ? WHERE outbox_id = 'bound'").run(ago(91));
    expect((await runQueueRetentionSweep(db, { nowIso: NOW })).sendLogScrubbed).toBe(1);
    expect(row("bound")).toMatchObject({ body: "", text_scrubbed_at: NOW });
    expect(receipt("bound").inputDigest).toBe(sha256("text of bound"));
    let conflict: unknown;
    try { bind("other text"); } catch (error) { conflict = error; }
    expect(conflict).toMatchObject({ code: "delivery_identity_conflict" });
    expect(row("bound").body).toBe("");
    bind("text of bound");
    expect(row("bound")).toMatchObject({ body: "text of bound", text_scrubbed_at: null, delivery_state: "failed" });
  });

  it("an empty input under a scrubbed ID is different input, not a match to the removed text", async () => {
    bind("text of bound");
    db.prepare("UPDATE outbox_entries SET delivery_state = 'failed', ts_dispatched = ? WHERE outbox_id = 'bound'").run(ago(91));
    const conflict = (body: string) => { try { bind(body); return null; } catch (error) { return error; } };
    expect(conflict("")).toMatchObject({ code: "delivery_identity_conflict" });
    expect((await runQueueRetentionSweep(db, { nowIso: NOW })).sendLogScrubbed).toBe(1);
    expect(row("bound")).toMatchObject({ body: "", text_scrubbed_at: NOW });
    // The removed text's empty body names nothing: only the kept digest says what was sent.
    expect(conflict("")).toMatchObject({ code: "delivery_identity_conflict" });
    expect(row("bound")).toMatchObject({ body: "", text_scrubbed_at: NOW });
    expect(conflict("text of bound")).toBeNull();
    expect(row("bound")).toMatchObject({ body: "text of bound", text_scrubbed_at: null });
  });

  it("a send bound before digests were kept gets one from its text before the text goes", async () => {
    sent("legacy-bound", 91, "failed", { guardDelivery: { ids: ["legacy-bound"], expectedIdentity: expected } });
    await runQueueRetentionSweep(db, { nowIso: NOW });
    expect(row("legacy-bound").body).toBe("");
    expect(receipt("legacy-bound").inputDigest).toBe(sha256("text of legacy-bound"));
    outbox.bindExpectedIdentity({ outboxId: "legacy-bound", senderSession: "lead@team", destinationSession: "worker@team", body: "text of legacy-bound" }, expected as never);
    expect(row("legacy-bound")).toMatchObject({ body: "text of legacy-bound", text_scrubbed_at: null });
  });
});

describe("the daemon log", () => {
  it("says how many messages lost their text, or until when the first window keeps it, and nothing otherwise", () => {
    expect(sendLogRetentionLine({ sendLogScrubbed: 3, sendLogKeptUntil: null }, 90))
      .toMatch(/^\[queue-retention\] Removed the text of 3 completed sent message\(s\) older than 90 days; .*rig queue outbox-list --rig <rig> --limit -1 --json.*retention\.send_log_text_days 0/);
    expect(sendLogRetentionLine({ sendLogScrubbed: 3, sendLogKeptUntil: null }, 90))
      .toMatch(/on this machine, once for each rig, .*--json > <rig>-messages\.json` \(a message sent to another machine is in that machine's log\)/);
    expect(sendLogRetentionLine({ sendLogScrubbed: 0, sendLogKeptUntil: "2026-12-29T04:00:00.000Z" }, 90))
      .toMatch(/keep their text until 2026-12-29T04:00:00\.000Z, the end of the first archive window\. Before then, save messages/);
    expect(sendLogRetentionLine({ sendLogScrubbed: 0, sendLogKeptUntil: "unknown" }, 90)).toMatch(/no recorded start date/);
    expect(sendLogRetentionLine({ sendLogScrubbed: 0, sendLogKeptUntil: null }, 90)).toBeNull();
  });

  it("the daemon's sweep at start logs the messages whose text it removed", async () => {
    sent("aged", 120, "delivered");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const handle = startQueueRetentionScheduler({ rigRepo: { db }, settingsStore: { resolveOne: (key: string) => ({ value: key === "retention.enabled" ? true : undefined }) } });
    try {
      await expect.poll(() => log.mock.calls.map((c) => String(c[0])).find((line) => line.startsWith("[queue-retention] Removed")), { timeout: 5000 })
        .toMatch(/Removed the text of 1 completed sent message\(s\) older than 90 days/);
      expect(row("aged").body).toBe("");
    } finally {
      if (handle) clearInterval(handle);
      log.mockRestore();
    }
  });

  it("the log names the window the sweep used, even when the setting changes while the sweep runs", async () => {
    sent("aged", 120, "delivered");
    // The setting reads 90 when the sweep starts and 0 on any later read, as if it were changed meanwhile.
    let reads = 0;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const handle = startQueueRetentionScheduler({ rigRepo: { db }, settingsStore: { resolveOne: (key: string) =>
      ({ value: key === "retention.enabled" ? true : key === "retention.send_log_text_days" ? (reads++ === 0 ? 90 : 0) : undefined }) } });
    try {
      await expect.poll(() => log.mock.calls.map((c) => String(c[0])).find((line) => line.startsWith("[queue-retention] Removed")), { timeout: 5000 })
        .toMatch(/Removed the text of 1 completed sent message\(s\) older than 90 days/);
    } finally {
      if (handle) clearInterval(handle);
      log.mockRestore();
    }
  });
});
