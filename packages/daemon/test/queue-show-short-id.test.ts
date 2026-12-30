import { describe, it, expect, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { queueTransitionsArchiveSchema } from "../src/db/migrations/054_queue_transitions_archive.js";
import { archiveIdentityProvenanceSchema } from "../src/db/migrations/082_archive_identity_provenance.js";
import { identityPrincipalSchema } from "../src/db/migrations/140_identity_principal.js";
import { missionControlActionsSchema } from "../src/db/migrations/037_mission_control_actions.js";
import { queueTransferActivationSchema } from "../src/db/migrations/191_queue_transfer_activation.js";
import { queueTransitionsArchiveActorIndexSchema } from "../src/db/migrations/201_queue_transitions_archive_actor_index.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { inboxEntriesSchema } from "../src/db/migrations/026_inbox_entries.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { queueTargetRepoSchema } from "../src/db/migrations/039_queue_target_repo.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { i3IdentityProvenanceSchema } from "../src/db/migrations/067_i3_identity_provenance.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { InboxHandler } from "../src/domain/inbox-handler.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { queueRoutes } from "../src/routes/queue.js";

function buildApp(deps: {
  db: Database.Database;
  eventBus: EventBus;
  queueRepo: QueueRepository;
  inboxHandler: InboxHandler;
  outboxHandler: OutboxHandler;
}): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("db" as never, deps.db as never);
    c.set("eventBus" as never, deps.eventBus);
    c.set("queueRepo" as never, deps.queueRepo);
    c.set("inboxHandler" as never, deps.inboxHandler);
    c.set("outboxHandler" as never, deps.outboxHandler);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  return app;
}

describe("GET /api/queue/:qitemId short id resolution (#5607)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: QueueRepository;
  let app: Hono;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema,
      eventsSchema,
      streamItemsSchema,
      queueItemsSchema,
      queueTransitionsSchema,
      queueTransitionsArchiveSchema,
      watchdogJobsSchema,
      inboxEntriesSchema,
      outboxEntriesSchema,
      queueTargetRepoSchema,
      queueItemSummarySchema,
      i3IdentityProvenanceSchema,
      archiveIdentityProvenanceSchema,
      identityPrincipalSchema,
      missionControlActionsSchema,
      queueTransferActivationSchema,
      queueTransitionsArchiveActorIndexSchema,
    ]);
    bus = new EventBus(db);
    queueRepo = new QueueRepository(db, bus);
    const inboxHandler = new InboxHandler(db, bus, queueRepo);
    const outboxHandler = new OutboxHandler(db, bus);
    app = buildApp({ db, eventBus: bus, queueRepo, inboxHandler, outboxHandler });
  });

  async function seedItem(qitemId: string, state: "pending" | "done" | "canceled" | "handed-off" = "pending") {
    const item = await queueRepo.create({
      qitemId,
      sourceSession: "lead@rig",
      destinationSession: "worker@rig",
      body: `body for ${qitemId}`,
      summary: `summary for ${qitemId}`,
    });
    if (state !== "pending") {
      db.prepare("UPDATE queue_items SET state = ? WHERE qitem_id = ?").run(state, item.qitemId);
    }
    return item;
  }

  it("resolves a unique 6+ hex prefix of the trailing id segment (case-insensitive) when allowShortId=1", async () => {
    const fullId = "qitem-20261226120000-5819abcd";
    await seedItem(fullId);

    const res = await app.request("/api/queue/5819AB?allowShortId=1");
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.qitemId).toBe(fullId);
    expect(body.hubQitemId).toBeUndefined();
  });

  it("includes closed items (done, canceled, handed-off) in short id resolution", async () => {
    for (const [state, suffix] of [
      ["done", "aa11bb22"],
      ["canceled", "cc33dd44"],
      ["handed-off", "ee55ff66"],
    ] as const) {
      const fullId = `qitem-20261226120000-${suffix}`;
      await seedItem(fullId, state);

      const res = await app.request(`/api/queue/${suffix.slice(0, 6)}?allowShortId=1`);
      expect(res.status).toBe(200);
      const body = await res.json() as { qitemId: string; state: string };
      expect(body.qitemId).toBe(fullId);
      expect(body.state).toBe(state);
    }
  });

  it("gives exact id precedence over short id prefix matches", async () => {
    const exactId = "abcdef12";
    const prefixedId = "qitem-20261226120000-abcdef12";
    await seedItem(exactId);
    await seedItem(prefixedId);

    const res = await app.request(`/api/queue/${exactId}?allowShortId=1`);
    expect(res.status).toBe(200);
    const body = await res.json() as { qitemId: string };
    expect(body.qitemId).toBe(exactId);
  });

  it("resolves a unique 6+ hex prefix of a caller-supplied dashless id when allowShortId=1", async () => {
    const fullId = "abcdef1234";
    await seedItem(fullId);

    const res = await app.request("/api/queue/abcdef?allowShortId=1");
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.qitemId).toBe(fullId);
    expect(body.hubQitemId).toBeUndefined();
  });

  it("does not resolve a short id matching only a middle segment (like the timestamp)", async () => {
    await seedItem("qitem-20261226120000-deadbeef");

    const res = await app.request("/api/queue/20261226?allowShortId=1");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "qitem_not_found", shortIdChecked: true });
  });

  it("returns 409 qitem_id_ambiguous with a bounded candidate list when multiple items match", async () => {
    for (let i = 0; i < 12; i++) {
      await seedItem(`qitem-2026122612000${String(i).padStart(2, "0")}-aabbcc${i.toString(16).padStart(2, "0")}`);
    }

    const res = await app.request("/api/queue/aabbcc?allowShortId=1");
    expect(res.status).toBe(409);
    const body = await res.json() as {
      error: string;
      shortId: string;
      totalMatches: number;
      hasMore: boolean;
      qitemIds: string[];
      matches: Array<{ qitemId: string }>;
      message: string;
    };
    expect(body.error).toBe("qitem_id_ambiguous");
    expect(body.shortId).toBe("aabbcc");
    expect(body.totalMatches).toBe(12);
    expect(body.hasMore).toBe(true);
    expect(body.qitemIds).toHaveLength(10);
    expect(body.matches).toHaveLength(10);
    expect(body.message).toContain("and 2 more");
  });

  it("returns 404 qitem_not_found with shortIdChecked: true when a 6+ hex short id has no match", async () => {
    await seedItem("qitem-20261226120000-11223344");

    const res = await app.request("/api/queue/998877?allowShortId=1");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "qitem_not_found", shortIdChecked: true });
  });

  it("does not resolve short ids without allowShortId=1, for <6 hex, for non-hex, or on mutating/transitions routes", async () => {
    const fullId = "qitem-20261226120000-feedface";
    await seedItem(fullId);

    const noFlag = await app.request("/api/queue/feedfa");
    expect(noFlag.status).toBe(404);
    expect(await noFlag.json()).toEqual({ error: "qitem_not_found" });

    const tooShort = await app.request("/api/queue/feedf?allowShortId=1");
    expect(tooShort.status).toBe(404);
    expect(await tooShort.json()).toEqual({ error: "qitem_not_found" });

    const nonHex = await app.request("/api/queue/feedfz?allowShortId=1");
    expect(nonHex.status).toBe(404);
    expect(await nonHex.json()).toEqual({ error: "qitem_not_found" });

    const transitions = await app.request("/api/queue/feedfa/transitions?allowShortId=1");
    expect(transitions.status).toBe(404);
    expect(await transitions.json()).toEqual({ error: "qitem_not_found" });

    const claim = await app.request("/api/queue/feedfa/claim?allowShortId=1", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "worker@rig" },
      body: JSON.stringify({}),
    });
    expect(claim.status).toBe(404);
  });

  it("gives a 6+ hex network hub id precedence over a short-id prefix match", async () => {
    const hubId = "abcdef";
    const hubLinkedId = "qitem-20261226120000-12345678";
    const shortMatchId = "qitem-20261226120001-abcdef99";
    await queueRepo.create({
      qitemId: hubLinkedId,
      sourceSession: "lead@rig",
      destinationSession: "worker@rig",
      body: "hub linked item",
      summary: "hub linked item",
      tags: [`network-hub-item:${hubId}`],
    });
    await seedItem(shortMatchId);

    const res = await app.request(`/api/queue/${hubId}?allowShortId=1`);
    expect(res.status).toBe(200);
    const body = await res.json() as { qitemId: string; hubQitemId?: string };
    expect(body.qitemId).toBe(hubLinkedId);
    expect(body.hubQitemId).toBe(hubId);
  });

  it("scans a file-backed WAL database cooperatively without capping matches", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-short-id-"));
    const dbPath = path.join(dir, "queue.db");
    const fileDb = createDb(dbPath);
    try {
      migrate(fileDb, [
        coreSchema,
        eventsSchema,
        streamItemsSchema,
        queueItemsSchema,
        queueTransitionsSchema,
        queueTransitionsArchiveSchema,
        watchdogJobsSchema,
        inboxEntriesSchema,
        outboxEntriesSchema,
        queueTargetRepoSchema,
        queueItemSummarySchema,
        i3IdentityProvenanceSchema,
        archiveIdentityProvenanceSchema,
        identityPrincipalSchema,
        missionControlActionsSchema,
        queueTransferActivationSchema,
        queueTransitionsArchiveActorIndexSchema,
      ]);
      const fileBus = new EventBus(fileDb);
      const fileRepo = new QueueRepository(fileDb, fileBus);
      const fileInbox = new InboxHandler(fileDb, fileBus, fileRepo);
      const fileOutbox = new OutboxHandler(fileDb, fileBus);
      const fileApp = buildApp({
        db: fileDb,
        eventBus: fileBus,
        queueRepo: fileRepo,
        inboxHandler: fileInbox,
        outboxHandler: fileOutbox,
      });
      const insert = fileDb.prepare(
        "INSERT INTO queue_items (qitem_id, state, source_session, destination_session, body, summary, ts_created, ts_updated) VALUES (?, 'pending', 'lead@rig', 'worker@rig', 'body', 'summary', ?, ?)",
      );
      const spreadPositions = new Set([10, 20, 30, 40, 260, 270, 280, 290, 520, 530, 540, 550]);
      const spreadIds: Array<{ id: string; ts: string }> = [];
      let spreadIdx = 0;
      fileDb.transaction(() => {
        for (let i = 1; i <= 600; i++) {
          const ts = `2026-12-26T12:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
          if (i === 580) {
            insert.run("qitem-20261226120000-cafebabe", ts, ts);
          } else if (spreadPositions.has(i)) {
            const id = `qitem-20261226120000-deadbe${spreadIdx.toString(16).padStart(2, "0")}`;
            const matchTs = `2026-12-27T00:00:${String(20 - spreadIdx).padStart(2, "0")}.000Z`;
            spreadIds.push({ id, ts: matchTs });
            insert.run(id, matchTs, matchTs);
            spreadIdx += 1;
          } else {
            insert.run(`qitem-20261226120000-0000${String(i).padStart(4, "0")}`, ts, ts);
          }
        }
      })();

      const miss = await fileApp.request("/api/queue/998877?allowShortId=1");
      expect(miss.status).toBe(404);
      expect(await miss.json()).toEqual({ error: "qitem_not_found", shortIdChecked: true });

      const late = await fileApp.request("/api/queue/cafeba?allowShortId=1");
      expect(late.status).toBe(200);
      expect((await late.json() as { qitemId: string }).qitemId).toBe("qitem-20261226120000-cafebabe");

      const spread = await fileApp.request("/api/queue/deadbe?allowShortId=1");
      expect(spread.status).toBe(409);
      const spreadBody = await spread.json() as {
        error: string;
        totalMatches: number;
        hasMore: boolean;
        qitemIds: string[];
      };
      const expectedNewestTen = [...spreadIds]
        .sort((a, b) => (a.ts > b.ts ? -1 : a.ts < b.ts ? 1 : a.id > b.id ? -1 : 1))
        .slice(0, 10)
        .map((x) => x.id);
      expect(spreadBody.error).toBe("qitem_id_ambiguous");
      expect(spreadBody.totalMatches).toBe(12);
      expect(spreadBody.hasMore).toBe(true);
      expect(spreadBody.qitemIds).toEqual(expectedNewestTen);
    } finally {
      fileDb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
