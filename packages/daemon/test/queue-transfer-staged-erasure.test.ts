import Database from "better-sqlite3";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { eraseQueue } from "../src/domain/queue-erasure.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { buildQueueTransfer } from "../src/domain/queue-transfer-export.js";
import { QUEUE_TRANSFER_MAX_BYTES, sealQueueTransfer } from "../src/domain/queue-transfer-format.js";
import { parseQueueTransfer } from "../src/domain/queue-transfer-parse.js";
import { QueueTransferSource } from "../src/domain/queue-transfer-relinquish.js";
import { QueueTransferStaging } from "../src/domain/queue-transfer-staging.js";
import { QueueTransferActivation } from "../src/domain/queue-transfer-activation.js";
import { AUTHORIZATION_KIND, parseAuthorization } from "../src/domain/queue-transfer-records.js";
import { replayTransfer } from "../src/domain/queue-transfer-recovery.js";
import { queueRoutes } from "../src/routes/queue.js";

let source: Database.Database;
let destination: Database.Database;
beforeEach(() => {
  source = new Database(":memory:");
  destination = new Database(":memory:");
  for (const db of [source, destination]) migrate(db, ALL_MIGRATIONS);
  source.exec("INSERT INTO self_host_identity VALUES (1, 'origin', 'minted', 'reconciled')");
  destination.exec("INSERT INTO self_host_identity VALUES (1, 'target', 'minted', 'reconciled')");
  source.exec("INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES ('qitem-live', '1', '1', 'a@old', 'b@old', 'pending', 'unrelated live work')");
});
afterEach(() => { source.close(); destination.close(); });

async function stagedErasure(markerKind?: "staged-pull") {
  const report = await eraseQueue(source, { apply: true, nowIso: "2026-12-03T00:00:00Z",
    scope: { kind: "ids", entries: [{ qitemId: "qitem-live", action: "delete", record: "staged-pull", batch: "staged-erase", originHostId: "staged-sender", markerKind }],
      commits: [{ batch: "staged-erase", committed: true }] } });
  expect(report.error).toBeUndefined();
  expect(source.prepare("SELECT body FROM queue_items WHERE qitem_id = 'qitem-live'").get()).toEqual({ body: "unrelated live work" });
  expect(source.prepare("SELECT origin_host_id, record_kind FROM queue_erased_ids WHERE qitem_id = 'qitem-live'").get())
    .toEqual({ origin_host_id: "staged-sender", record_kind: markerKind ?? null });
}

function snapshot(archiveText = buildQueueTransfer(source, { kind: "host" }).archive) {
  const archive = parseQueueTransfer(archiveText);
  const authorization = parseAuthorization({ kind: AUTHORIZATION_KIND, operationId: "transfer-live-and-marker", archiveDigest: archive.digest, origin: archive.origin,
    destination: { hostId: "target", authorizedAt: "3", seatMapping: archive.rows.length ? [{ from: "b@old", to: "daemon@kernel" }] : [] },
    intervention: { kind: "online-handshake", actor: "operator", recordedAt: "3", limits: "local" } });
  return { archiveText, archive, authorization, intervention: "dispatch relinquished", actor: { actorSession: "operator" } };
}

it.each([
  { staged: false, markerKind: undefined },
  { staged: true, markerKind: undefined },
  { staged: true, markerKind: "staged-pull" as const },
])("whole-host transfer preserves the row and its independent marker (staged erasure=$staged, kind=$markerKind)", async ({ staged, markerKind }) => {
  if (staged) await stagedErasure(markerKind);
  const input = snapshot();
  const wire = JSON.parse(input.archiveText);
  expect(wire.format).toBe(staged ? "openrig.queue-transfer/v3" : "openrig.queue-transfer/v2");
  expect(wire.scope.qitemIds).toEqual(["qitem-live"]);
  expect(input.archive.erasedIds).toEqual([]); // The live row is not an erased queue item.
  expect(input.archive.erasedIdRows).toHaveLength(staged ? 1 : 0);
  if (staged) expect(input.archive.erasedIdRows[0]).not.toHaveProperty("recordKind");
  const importer = new QueueTransferStaging(destination);
  const imported = importer.import(input.archiveText);
  expect(imported.stage).not.toBeNull();
  const repo = new QueueRepository(destination, new EventBus(destination));
  repo.attachOutbox(new OutboxHandler(destination));
  const origin = new QueueTransferSource(new QueueRepository(source, new EventBus(source)));
  expect(origin.relinquish({ ...input, dryRun: true })).toMatchObject({ archiveCurrent: true, fenced: [] });
  const relinquished = origin.relinquish(input);
  expect(relinquished.fenced).toEqual(["qitem-live"]);
  expect(origin.relinquish(input)).toMatchObject({ replayed: true });
  const activated = new QueueTransferActivation(repo).activate({ importId: imported.stage!.importId, authorization: input.authorization,
    receipt: relinquished.receipt, actor: input.actor });
  expect(activated.rows).toMatchObject({ total: 1, created: 1, runnable: ["qitem-live"], erased: [] });
  expect(repo.getById("qitem-live")).toMatchObject({ body: "unrelated live work", state: "pending" });
  expect(destination.prepare("SELECT content_erased_at FROM queue_items WHERE qitem_id = 'qitem-live'").get()).toEqual({ content_erased_at: null });
  expect(destination.prepare("SELECT origin_host_id, record_kind FROM queue_erased_ids WHERE qitem_id = 'qitem-live'").get())
    .toEqual(staged ? { origin_host_id: "staged-sender", record_kind: null } : undefined);
  expect(replayTransfer(destination, activated)).toMatchObject({ restore: "complete" });
  if (staged) {
    destination.prepare("DELETE FROM queue_erased_ids WHERE qitem_id = 'qitem-live'").run();
    expect(replayTransfer(destination, activated)).toMatchObject({ restore: "incomplete", missingRows: ["qitem-live"] });
    expect(repo.getById("qitem-live")?.body).toBe("unrelated live work");
  }
});

it("transfers a scrubbed queue row and keeps the erased stage's marker on the staging host", async () => {
  source.exec(`INSERT INTO queue_pull_staged (qitem_id, receiver, source_session, destination_session, payload, digest, staged_at)
    VALUES ('qitem-live', 'receiver', 'a@old@origin', 'b@old', '{"create":{"body":"staged work"}}', 'sha256:x', '2026-12-01T00:00:00Z')`);
  const nowIso = "2026-12-07T00:00:00Z";
  const report = await eraseQueue(source, { apply: true, nowIso,
    scope: { kind: "ids", entries: [{ qitemId: "qitem-live", action: "scrub" }] } });
  expect(report.error).toBeUndefined();
  expect(source.prepare("SELECT 1 FROM queue_pull_staged").get()).toBeUndefined();

  const input = snapshot();
  expect(JSON.parse(input.archiveText).format).toBe("openrig.queue-transfer/v2");
  expect(input.archive.erasedIds).toEqual([]);
  expect(input.archive.erasedIdRows).toEqual([]);
  expect(input.archive.rows).toEqual([expect.objectContaining({ qitemId: "qitem-live", state: "pending",
    wire: expect.objectContaining({ contentErasedAt: nowIso, body: "" }) })]);
  const imported = new QueueTransferStaging(destination).import(input.archiveText);
  expect(imported.stage).not.toBeNull();
  const origin = new QueueTransferSource(new QueueRepository(source, new EventBus(source)));
  // An older archive can carry the stage marker. Require a fresh export before issuing a receipt.
  const legacy = snapshot(sealQueueTransfer({ ...JSON.parse(input.archiveText), format: "openrig.queue-transfer/v3",
    erasedIds: [{ qitemId: "qitem-live", erasedAt: nowIso, reason: "erase-by-id", originHostId: "origin" }] }, QUEUE_TRANSFER_MAX_BYTES));
  expect(() => origin.relinquish(legacy)).toThrow(expect.objectContaining({ code: "archive_stale",
    detail: expect.objectContaining({ changed: ["qitem-live"], next: expect.stringContaining("Re-export") }) }));
  expect(source.prepare("SELECT 1 FROM queue_transfer_relinquished").get()).toBeUndefined();
  const relinquished = origin.relinquish(input);
  expect(relinquished.fenced).toEqual(["qitem-live"]);
  const eventBus = new EventBus(destination);
  const repo = new QueueRepository(destination, eventBus);
  repo.attachOutbox(new OutboxHandler(destination));
  const activated = new QueueTransferActivation(repo).activate({ importId: imported.stage!.importId, authorization: input.authorization,
    receipt: relinquished.receipt, actor: input.actor });
  expect(activated.rows).toMatchObject({ total: 1, created: 1, runnable: [], erased: ["qitem-live"] });
  expect(repo.getById("qitem-live")).toMatchObject({ body: "", state: "pending", contentErasedAt: nowIso });
  const marker = "SELECT origin_host_id, record_kind FROM queue_erased_ids WHERE qitem_id = 'qitem-live'";
  expect(source.prepare(marker).get()).toEqual({ origin_host_id: "origin", record_kind: "staged-pull" });
  expect(destination.prepare(marker).get()).toBeUndefined();
  expect(replayTransfer(destination, activated)).toMatchObject({ restore: "complete" });
  const transferred = repo.getById("qitem-live")!;
  const create = { qitemId: transferred.qitemId, sourceSession: transferred.sourceSession,
    destinationSession: transferred.destinationSession, body: "different content", nudge: false };
  await expect(repo.create(create)).resolves.toMatchObject({ qitemId: "qitem-live", body: "", contentErasedAt: nowIso });
  await expect(repo.create({ ...create, destinationSession: "other@kernel" })).rejects.toMatchObject({ code: "qitem_id_reuse" });

  const app = new Hono<{ Variables: { db: Database.Database; queueRepo: QueueRepository; eventBus: EventBus } }>();
  app.use("*", async (c, next) => {
    c.set("db", destination);
    c.set("queueRepo", repo);
    c.set("eventBus", eventBus);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  const post = (destinationSession: string) => app.request("/api/queue/create", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-OpenRig-Session": create.sourceSession },
    body: JSON.stringify({ ...create, destinationSession }),
  }, { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
  setSelfHostId("target");
  try {
    const retry = await post(create.destinationSession);
    expect(retry.status).toBe(201);
    expect(retry.headers.get("X-OpenRig-Queue-Created")).toBe("0");
    expect(await retry.json()).toMatchObject({ qitemId: "qitem-live", body: "", contentErasedAt: nowIso });
    const conflict = await post("other@kernel");
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: "qitem_id_reuse" });
  } finally {
    setSelfHostId(null);
  }
  expect(destination.prepare("SELECT qitem_id FROM queue_items").pluck().all()).toEqual(["qitem-live"]);
  expect(repo.getById("qitem-live")).toEqual(transferred);
});

it.each(["row", "marker"])("relinquishment detects a changed %s without conflating same-id records", async (changed) => {
  await stagedErasure();
  const input = snapshot();
  if (changed === "row") source.exec("UPDATE queue_items SET body = 'late work' WHERE qitem_id = 'qitem-live'");
  else source.exec("UPDATE queue_erased_ids SET origin_host_id = 'another-sender' WHERE qitem_id = 'qitem-live'");
  const service = new QueueTransferSource(new QueueRepository(source, new EventBus(source)));
  expect(() => service.relinquish(input)).toThrow(expect.objectContaining({ code: "archive_stale", detail: expect.objectContaining({ changed: ["qitem-live"] }) }));
  expect(source.prepare("SELECT 1 FROM queue_transfer_relinquished").get()).toBeUndefined();
});

it.each(["row", "marker"])("relinquishment detects a disappeared %s even when the other same-id record remains", async (changed) => {
  await stagedErasure();
  const input = snapshot();
  source.exec(changed === "row" ? "DELETE FROM queue_items WHERE qitem_id = 'qitem-live'" : "DELETE FROM queue_erased_ids WHERE qitem_id = 'qitem-live'");
  const service = new QueueTransferSource(new QueueRepository(source, new EventBus(source)));
  expect(() => service.relinquish(input)).toThrow(expect.objectContaining({ code: "archive_stale", detail: expect.objectContaining({ changed: ["qitem-live"], missing: [] }) }));
  expect(source.prepare("SELECT 1 FROM queue_transfer_relinquished").get()).toBeUndefined();
});

it.each(["row", "marker"])("relinquishment detects a new same-id %s after the archive was exported", async (appeared) => {
  if (appeared === "row") {
    await stagedErasure();
    source.exec("DELETE FROM queue_items WHERE qitem_id = 'qitem-live'");
  }
  const input = snapshot();
  if (appeared === "marker") await stagedErasure();
  else source.exec("INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES ('qitem-live', '1', '1', 'a@old', 'b@old', 'pending', 'new live work')");
  const service = new QueueTransferSource(new QueueRepository(source, new EventBus(source)));
  expect(() => service.relinquish(input)).toThrow(expect.objectContaining({ code: "archive_stale", detail: expect.objectContaining({ changed: ["qitem-live"], missing: [] }) }));
  expect(source.prepare("SELECT 1 FROM queue_transfer_relinquished").get()).toBeUndefined();
});

it("keeps v2's duplicate-ID rule and v3's per-record-kind uniqueness", async () => {
  await stagedErasure();
  const { archive } = buildQueueTransfer(source, { kind: "host" });
  const value = JSON.parse(archive);
  expect(() => parseQueueTransfer(sealQueueTransfer({ ...value, format: "openrig.queue-transfer/v2" }, QUEUE_TRANSFER_MAX_BYTES)))
    .toThrow(expect.objectContaining({ code: "archive_invalid" }));
  for (const field of ["rows", "erasedIds"]) {
    const duplicate = { ...value, [field]: [...value[field], value[field][0]] };
    expect(() => parseQueueTransfer(sealQueueTransfer(duplicate, QUEUE_TRANSFER_MAX_BYTES)))
      .toThrow(expect.objectContaining({ code: "archive_invalid" }));
  }
});
