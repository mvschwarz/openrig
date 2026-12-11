import Database from "better-sqlite3";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { eraseQueue } from "../src/domain/queue-erasure.js";
import { decidePush, LOCAL_CREATE_ORIGIN_DIGEST, originUncheckedMessage, pullPayloadDigest, RECEIPT_MATCH_UNCHECKED_NOTE, recordItemOrigin, recordPushReceipt } from "../src/domain/queue-pull.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { buildQueueTransfer } from "../src/domain/queue-transfer-export.js";
import { QUEUE_TRANSFER_MAX_BYTES, sealQueueTransfer } from "../src/domain/queue-transfer-format.js";
import { parseQueueTransfer } from "../src/domain/queue-transfer-parse.js";
import { QueueTransferSource } from "../src/domain/queue-transfer-relinquish.js";
import { QueueTransferStaging } from "../src/domain/queue-transfer-staging.js";
import { QueueTransferActivation } from "../src/domain/queue-transfer-activation.js";
import { mappingDigest } from "../src/domain/queue-transfer-mapping.js";
import { transferSelection } from "../src/domain/queue-transfer-operation.js";
import { AUTHORIZATION_KIND, RECEIPT_KIND, authorizationDigest, parseAuthorization, parseReceipt, rowsDigest } from "../src/domain/queue-transfer-records.js";
import { replayTransfer } from "../src/domain/queue-transfer-recovery.js";
import { queueRoutes } from "../src/routes/queue.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

let source: Database.Database;
let destination: Database.Database;
beforeEach(() => {
  source = cloneAllMigrationsTestDb();
  destination = cloneAllMigrationsTestDb();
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

function snapshot(
  archiveText = buildQueueTransfer(source, { kind: "host" }).archive,
  method: "online-handshake" | "operator-attestation" = "online-handshake",
) {
  const archive = parseQueueTransfer(archiveText);
  const authorization = parseAuthorization({ kind: AUTHORIZATION_KIND, operationId: "transfer-live-and-marker", archiveDigest: archive.digest, origin: archive.origin,
    destination: { hostId: "target", authorizedAt: "3", seatMapping: archive.rows.length ? [{ from: "b@old", to: "daemon@kernel" }] : [] },
    intervention: { kind: method, actor: "operator", recordedAt: "3", limits: "local" } });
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

type LegacyActivationMethod = "online-handshake" | "operator-attestation";

async function activateLegacyScrubbedRow(method: LegacyActivationMethod) {
  await stagedErasure();
  const scrubbedAt = "2026-12-07T00:00:00Z";
  const scrub = await eraseQueue(source, { apply: true, nowIso: scrubbedAt,
    scope: { kind: "ids", entries: [{ qitemId: "qitem-live", action: "scrub", record: "queue-row" }] } });
  expect(scrub.error).toBeUndefined();

  // A legacy writer serialized the marker without its kind. A marker with no recorded kind
  // produces the same shared-ID v3 shape, including the recorded stage sender.
  const input = snapshot(buildQueueTransfer(source, { kind: "host" }).archive, method);
  const { archive, authorization, actor } = input;
  expect(JSON.parse(input.archiveText).format).toBe("openrig.queue-transfer/v3");
  expect(archive.erasedIdRows).toEqual([expect.objectContaining({ qitemId: "qitem-live", originHostId: "staged-sender" })]);
  expect(archive.erasedIdRows[0]).not.toHaveProperty("recordKind");
  const staging = new QueueTransferStaging(destination).import(input.archiveText).stage;
  expect(staging).not.toBeNull();

  let receipt;
  if (method === "online-handshake") {
    const origin = new QueueTransferSource(new QueueRepository(source, new EventBus(source)));
    const issued = origin.relinquish(input);
    expect(issued.fenced).toEqual(["qitem-live"]);
    // The upgraded source now knows the kind. The existing receipt still names the old archive.
    source.prepare("UPDATE queue_erased_ids SET record_kind = 'staged-pull' WHERE qitem_id = ?").run("qitem-live");
    const replay = origin.relinquish(input);
    expect(replay).toMatchObject({ replayed: true, receipt: issued.receipt });
    receipt = replay.receipt;
  } else {
    receipt = parseReceipt({ kind: RECEIPT_KIND, transferId: archive.transferId, archiveDigest: archive.digest,
      origin: archive.origin, destination: { hostId: "target", mappingDigest: mappingDigest(authorization.destination.seatMapping) },
      sourceState: "isolated", method, intervention: "power removed", limits: "offline", actor: "operator",
      recordedAt: "3", rowsDigest: rowsDigest(transferSelection(archive)), authorizationDigest: authorizationDigest(authorization), note: "" });
  }

  const eventBus = new EventBus(destination);
  const repo = new QueueRepository(destination, eventBus);
  repo.attachOutbox(new OutboxHandler(destination));
  const activated = new QueueTransferActivation(repo).activate({ importId: staging!.importId, authorization, receipt, actor });
  expect(activated.rows).toMatchObject({ total: 1, created: 1, runnable: [], erased: ["qitem-live"] });
  const surviving = repo.getById("qitem-live")!;
  expect(surviving).toMatchObject({ body: "", contentErasedAt: scrubbedAt });
  expect(destination.prepare("SELECT origin_host_id, record_kind FROM queue_erased_ids WHERE qitem_id = ?").get("qitem-live"))
    .toEqual({ origin_host_id: "staged-sender", record_kind: null });

  const app = new Hono<{ Variables: { db: Database.Database; queueRepo: QueueRepository; eventBus: EventBus } }>();
  app.use("*", async (c, next) => {
    c.set("db", destination);
    c.set("queueRepo", repo);
    c.set("eventBus", eventBus);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  const retryInput = {
    qitemId: surviving.qitemId, sourceSession: surviving.sourceSession,
    destinationSession: surviving.destinationSession, body: "unrelated live work", nudge: false,
  };
  const local = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
  const post = (input: typeof retryInput, relay?: string, extraHeaders: Record<string, string> = {}) => app.request("/api/queue/create", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-OpenRig-Session": input.sourceSession,
      ...(relay ? { "X-OpenRig-Relay": relay, "X-OpenRig-Provenance": "transport:v1" } : {}), ...extraHeaders },
    body: JSON.stringify(input),
  }, relay ? undefined : local);
  const queueIds = () => destination.prepare("SELECT qitem_id FROM queue_items ORDER BY qitem_id").pluck().all();
  const writes = () => ({
    ids: queueIds(),
    markers: destination.prepare("SELECT * FROM queue_erased_ids ORDER BY qitem_id").all(),
    transitions: destination.prepare("SELECT count(*) FROM queue_transitions").pluck().get(),
    origins: destination.prepare("SELECT * FROM queue_item_origins ORDER BY qitem_id").all(),
    receipts: destination.prepare("SELECT * FROM queue_pull_receipts ORDER BY local_qitem_id").all(),
  });
  return { repo, surviving, scrubbedAt, retryInput, post, queueIds, writes };
}

it.each([
  ["online-handshake", false],
  ["online-handshake", true],
  ["operator-attestation", false],
  ["operator-attestation", true],
] as const)(
  "returns the scrubbed row after legacy v3 activation by %s (conflict first: %s)",
  async (method, conflictFirst) => {
    const { repo, surviving, scrubbedAt, retryInput, post, queueIds, writes } = await activateLegacyScrubbedRow(method);
    recordItemOrigin(destination, retryInput.qitemId, "target", LOCAL_CREATE_ORIGIN_DIGEST);
    const beforeRetry = writes();
    const eventTypes = () => destination.prepare("SELECT type FROM events ORDER BY seq").pluck().all();
    const eventsBeforeRetry = eventTypes();
    const checkConflict = async () => {
      for (const endpoints of [{ destinationSession: "other@kernel" }, { sourceSession: "other@old" }]) {
        const conflict = await post({ ...retryInput, ...endpoints });
        expect.soft(conflict.status).toBe(409);
        expect.soft(await conflict.json()).toMatchObject({ error: "qitem_id_reuse" });
      }
    };

    setSelfHostId("target");
    try {
      if (conflictFirst) await checkConflict();
      const changes = destination.prepare("SELECT total_changes()").pluck();
      const changesBeforeRetry = changes.get();
      const retry = await post(retryInput);
      expect.soft(retry.status).toBe(201);
      expect.soft(changes.get()).toBe(changesBeforeRetry);
      expect.soft(retry.headers.get("X-OpenRig-Queue-Created")).toBe("0");
      expect.soft(await retry.json()).toMatchObject({ qitemId: "qitem-live", body: "", contentErasedAt: scrubbedAt });
      expect.soft(queueIds()).toEqual(["qitem-live"]);
      expect.soft(repo.getById("qitem-live")).toEqual(surviving);

      if (!conflictFirst) await checkConflict();
      const stagedSender = await post({ ...retryInput, sourceSession: "a@old@staged-sender" }, "staged-sender");
      expect.soft(stagedSender.status).toBe(409);
      expect.soft(await stagedSender.json()).toMatchObject({ error: "qitem_erased" });
      await expect.soft(repo.create(retryInput)).rejects.toMatchObject({ code: "qitem_erased" });
      expect.soft(writes()).toEqual(beforeRetry);
      expect.soft(eventTypes()).toEqual([
        ...eventsBeforeRetry, "queue.create_refused", "queue.create_refused", "queue.create_refused",
      ]);

      // The marker's origin alone does not identify the surviving row. Record a known,
      // different holder before trying to deliver distinct work from the third sender.
      recordItemOrigin(destination, "qitem-live", "row-sender", null);
      const distinctInput = { ...retryInput, sourceSession: "a@old@third-sender", body: "distinct work" };
      const distinct = await post(distinctInput, "third-sender");
      expect.soft(distinct.status).toBe(201);
      expect.soft(distinct.headers.get("X-OpenRig-Queue-Created")).toBe("1");
      const distinctRow = await distinct.json();
      expect.soft(distinctRow).toMatchObject({ body: "distinct work" });
      expect.soft(distinctRow.qitemId).not.toBe("qitem-live");
      const duplicate = await post(distinctInput, "third-sender");
      expect.soft(duplicate.status).toBe(201);
      expect.soft(duplicate.headers.get("X-OpenRig-Queue-Created")).toBe("0");
      expect.soft(await duplicate.json()).toMatchObject({ qitemId: distinctRow.qitemId, body: "distinct work" });
      expect.soft(repo.getById("qitem-live")).toEqual(surviving);
      expect.soft(queueIds()).toHaveLength(2);
    } finally {
      setSelfHostId(null);
    }
  },
);

const legacyMethods = ["online-handshake", "operator-attestation"] as const;

it.each(legacyMethods)("refuses matching endpoints without a recorded local origin after %s", async (method) => {
  const { retryInput, post, writes } = await activateLegacyScrubbedRow(method);
  const before = writes();
  setSelfHostId("target");
  try {
    const retry = await post(retryInput);
    expect.soft(retry.status).toBe(409);
    expect.soft(await retry.json()).toMatchObject({ error: "qitem_erased" });
    const relay = await post({ ...retryInput, sourceSession: "a@old@third-sender" }, "third-sender");
    expect.soft(relay.status).toBe(409);
    expect.soft(await relay.json()).toMatchObject({ error: "qitem_erased" });
    expect.soft(writes()).toEqual(before);
  } finally {
    setSelfHostId(null);
  }
});

it.each(legacyMethods.flatMap(method => [false, true].map(localOrigin => ({ method, localOrigin }))))(
  "refuses readback when a pull receipt names the surviving row after $method (local origin: $localOrigin)",
  async ({ method, localOrigin }) => {
    const { repo, surviving, retryInput, post, writes } = await activateLegacyScrubbedRow(method);
    if (localOrigin) recordItemOrigin(destination, retryInput.qitemId, "target", LOCAL_CREATE_ORIGIN_DIGEST);
    // The receiver's retained receipt names this row by its local ID, even though scrubbing cleared its tags.
    destination.prepare(`INSERT INTO queue_pull_receipts
      (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at)
      VALUES (?, 'pull-receiver', 'qitem-other-id', 'pull-digest', 'foreign-host', '1')`).run(retryInput.qitemId);
    const before = writes();

    setSelfHostId("target");
    try {
      const retry = await post(retryInput);
      expect.soft(retry.status).toBe(409);
      expect.soft(await retry.json()).toMatchObject({ error: "qitem_erased" });
      expect.soft(repo.getById(surviving.qitemId)).toEqual(surviving);
      expect.soft(writes()).toEqual(before);
    } finally {
      setSelfHostId(null);
    }
  },
);

it("keeps the ordinary fresh local decision on schema 206", () => {
  const old = new Database(":memory:");
  try {
    migrate(old, ALL_MIGRATIONS.filter(migration => Number(migration.name.slice(0, 3)) <= 206));
    expect(decidePush(old, "qitem-fresh", {
      hostId: null, selfHostId: "target", localCaller: true, provenLocal: false, digest: "ordinary", keepsId: false,
    })).toEqual({ kind: "as-is", possibleDuplicateOf: [] });
  } finally {
    old.close();
  }
});

it.each(legacyMethods.flatMap(method => [null, LOCAL_CREATE_ORIGIN_DIGEST].map(digest => ({ method, digest }))))(
  "refuses a relay that names the recorded local holder after $method (digest: $digest)",
  async ({ method, digest }) => {
    const { retryInput, post, writes } = await activateLegacyScrubbedRow(method);
    recordItemOrigin(destination, retryInput.qitemId, "target", digest);
    const before = writes();

    setSelfHostId("target");
    try {
      const response = await post({ ...retryInput, sourceSession: "a@old@target" }, "target");
      expect.soft(response.status).toBe(409);
      expect.soft(await response.json()).toMatchObject({ error: "qitem_erased" });
      expect.soft(writes()).toEqual(before);
    } finally {
      setSelfHostId(null);
    }
  },
);

it.each(legacyMethods)("delivers distinct work from a third sender when the recorded holder and marker origin match after %s", async (method) => {
  const { repo, surviving, retryInput, post, queueIds } = await activateLegacyScrubbedRow(method);
  recordItemOrigin(destination, retryInput.qitemId, "staged-sender", null);

  setSelfHostId("target");
  try {
    const distinctInput = { ...retryInput, sourceSession: "a@old@third-sender", body: "distinct work" };
    const distinct = await post(distinctInput, "third-sender");
    expect.soft(distinct.status).toBe(201);
    expect.soft(distinct.headers.get("X-OpenRig-Queue-Created")).toBe("1");
    const distinctRow = await distinct.json();
    expect.soft(distinctRow).toMatchObject({ body: "distinct work" });
    expect.soft(distinctRow.qitemId).not.toBe("qitem-live");
    const duplicate = await post(distinctInput, "third-sender");
    expect.soft(duplicate.status).toBe(201);
    expect.soft(duplicate.headers.get("X-OpenRig-Queue-Created")).toBe("0");
    expect.soft(await duplicate.json()).toMatchObject({ qitemId: distinctRow.qitemId, body: "distinct work" });
    expect.soft(repo.getById("qitem-live")).toEqual(surviving);
    expect.soft(queueIds()).toHaveLength(2);
  } finally {
    setSelfHostId(null);
  }
});

// The sender must differ from the recorded holder and from the marker origin, and be known. Each refusal leaves the work state equal.
it.each(legacyMethods.flatMap(method => [
  { method, name: "names the recorded holder and marker origin", holder: "staged-sender", relay: "staged-sender" },
  { method, name: "names the marker origin while another host holds the row", holder: "row-sender", relay: "staged-sender" },
  { method, name: "names the holder while the marker origin differs", holder: "row-sender", relay: "row-sender" },
  { method, name: "is unknown while the holder and marker origin match", holder: "staged-sender", relay: null },
]))(
  "refuses a sender that $name after $method",
  async ({ method, holder, relay }) => {
    const { retryInput, post, writes } = await activateLegacyScrubbedRow(method);
    recordItemOrigin(destination, retryInput.qitemId, holder, null);
    const before = writes();

    setSelfHostId("target");
    try {
      const response = relay
        ? await post({ ...retryInput, sourceSession: `a@old@${relay}` }, relay)
        : await post({ ...retryInput, sourceSession: "a@old@third-sender" }, "third-sender", { "X-OpenRig-Origin-Unknown": "true" });
      expect.soft(response.status).toBe(409);
      expect.soft(await response.json()).toMatchObject({ error: "qitem_erased" });
      expect.soft(writes()).toEqual(before);
    } finally {
      setSelfHostId(null);
    }
  },
);

it.each(legacyMethods)("refuses a third sender when the marker origin is not recorded after %s", async (method) => {
  const { retryInput, post, writes } = await activateLegacyScrubbedRow(method);
  recordItemOrigin(destination, retryInput.qitemId, "row-sender", null);
  destination.prepare("UPDATE queue_erased_ids SET origin_host_id = NULL WHERE qitem_id = ?").run(retryInput.qitemId);
  const before = writes();

  setSelfHostId("target");
  try {
    const response = await post({ ...retryInput, sourceSession: "a@old@third-sender" }, "third-sender");
    expect.soft(response.status).toBe(409);
    expect.soft(await response.json()).toMatchObject({ error: "qitem_erased" });
    expect.soft(writes()).toEqual(before);
  } finally {
    setSelfHostId(null);
  }
});

it.each(legacyMethods)("returns a recorded local create's scrubbed row after %s", async (method) => {
  const { retryInput, post, surviving, writes } = await activateLegacyScrubbedRow(method);
  recordItemOrigin(destination, retryInput.qitemId, "target", LOCAL_CREATE_ORIGIN_DIGEST);
  const before = writes();

  setSelfHostId("target");
  try {
    const retry = await post(retryInput);
    expect.soft(retry.status).toBe(201);
    expect.soft(retry.headers.get("X-OpenRig-Queue-Created")).toBe("0");
    expect.soft(await retry.json()).toMatchObject({
      qitemId: surviving.qitemId, body: "", contentErasedAt: surviving.contentErasedAt,
    });
    expect.soft(writes()).toEqual(before);
  } finally {
    setSelfHostId(null);
  }
});

// A relay's earlier delivery of this ID was accepted here under another ID, and a receipt names it.
// The earlier delivery's receipt records no kind by default, as every receipt did before #4345 item 10 recorded which
// create made it; `kind` writes one that does.
async function activateWithEarlierDelivery(method: LegacyActivationMethod, receiptSender = "third-sender", source = "a@old@third-sender",
  kind: "seat" | "relay" | null = null) {
  const context = await activateLegacyScrubbedRow(method);
  const relayInput = { ...context.retryInput, sourceSession: source };
  await context.repo.create({ ...relayInput, qitemId: "qitem-earlier-relay" });
  recordPushReceipt(destination, "qitem-earlier-relay", context.retryInput.qitemId, receiptSender, "prior-push", undefined, null, kind ?? "relay");
  if (kind === null) destination.prepare("UPDATE queue_pull_receipts SET create_kind = NULL WHERE local_qitem_id = 'qitem-earlier-relay'").run();
  return { ...context, relayInput };
}

const earlierDeliveryHolders = [
  { name: "no holder or marker origin is recorded", holder: null, markerOrigin: null },
  { name: "no holder is recorded", holder: null, markerOrigin: "staged-sender" },
  { name: "the sender is the recorded holder", holder: "third-sender", markerOrigin: "staged-sender" },
  { name: "another host is the recorded holder", holder: "row-sender", markerOrigin: "staged-sender" },
] as const;

it.each(legacyMethods.flatMap(method => earlierDeliveryHolders.map(held => ({ method, ...held }))))(
  "answers a relay's retry from its earlier delivery when $name after $method",
  async ({ method, holder, markerOrigin }) => {
    const { surviving, repo, relayInput, post, writes } = await activateWithEarlierDelivery(method);
    if (holder) recordItemOrigin(destination, relayInput.qitemId, holder, null);
    if (markerOrigin === null) destination.prepare("UPDATE queue_erased_ids SET origin_host_id = NULL WHERE qitem_id = ?").run(relayInput.qitemId);
    const before = writes();

    setSelfHostId("target");
    try {
      const retry = await post(relayInput, "third-sender");
      expect.soft(retry.status).toBe(201);
      expect.soft(retry.headers.get("X-OpenRig-Queue-Created")).toBe("0");
      expect.soft(await retry.json()).toMatchObject({ qitemId: "qitem-earlier-relay" });
      expect.soft(writes()).toEqual(before);
      expect.soft(repo.getById("qitem-live")).toEqual(surviving);
    } finally {
      setSelfHostId(null);
    }
  },
);

it.each(legacyMethods.flatMap(method => [
  { method, name: "work was erased", target: "erased", error: "qitem_erased" },
  { method, name: "is no longer a row", target: "missing", error: "pull_receipt_conflict" },
]))("refuses a relay's retry when the receipt's target $name after $method", async ({ method, target, error }) => {
  const { relayInput, post, writes } = await activateWithEarlierDelivery(method);
  if (target === "erased") destination.prepare("UPDATE queue_items SET content_erased_at = '2026-12-08T00:00:00Z' WHERE qitem_id = 'qitem-earlier-relay'").run();
  else destination.prepare("DELETE FROM queue_items WHERE qitem_id = 'qitem-earlier-relay'").run();
  const before = writes();

  setSelfHostId("target");
  try {
    const retry = await post(relayInput, "third-sender");
    expect.soft(retry.status).toBe(409);
    const refusal = await retry.json();
    expect.soft(refusal).toMatchObject({ error, localQitemId: "qitem-earlier-relay" });
    // A relay's refusal carries no unchecked note: only a seat's create under an older receipt does.
    expect.soft(refusal.advisories).toBeUndefined();
    expect.soft(refusal.message).not.toContain("couldn't be checked");
    expect.soft(writes()).toEqual(before);
  } finally {
    setSelfHostId(null);
  }
});

// A seat's create refused by an older receipt (erased or missing target) is told that the match couldn't be checked, in the
// message and as the advisory, as on an answer.
it.each(legacyMethods.flatMap(method => [
  { method, name: "work was erased", target: "erased", error: "qitem_erased" },
  { method, name: "is no longer a row", target: "missing", error: "pull_receipt_conflict" },
]))("tells a seat's create the match is unchecked when the older receipt's target $name after $method", async ({ method, target, error }) => {
  const { retryInput, post, writes } = await activateWithEarlierDelivery(method, "target", "a@old");
  if (target === "erased") destination.prepare("UPDATE queue_items SET content_erased_at = '2026-12-08T00:00:00Z' WHERE qitem_id = 'qitem-earlier-relay'").run();
  else destination.prepare("DELETE FROM queue_items WHERE qitem_id = 'qitem-earlier-relay'").run();
  const before = writes();

  setSelfHostId("target");
  try {
    const retry = await post(retryInput);
    expect.soft(retry.status).toBe(409);
    const refusal = await retry.json();
    expect.soft(refusal).toMatchObject({ error, localQitemId: "qitem-earlier-relay" });
    expect.soft(refusal.advisories).toContainEqual(expect.objectContaining({ code: "receipt_match_unchecked" }));
    expect.soft(refusal.message).toMatch(/[a-z)]\. That receipt records no kind, so the match couldn't be checked\.$/);
    expect.soft(writes()).toEqual(before);
  } finally {
    setSelfHostId(null);
  }
});

it.each(legacyMethods)("gives another sender's receipt no answer to a different sender after %s", async (method) => {
  const { surviving, repo, relayInput, post, queueIds } = await activateWithEarlierDelivery(method);
  recordItemOrigin(destination, relayInput.qitemId, "row-sender", null);

  setSelfHostId("target");
  try {
    const other = await post({ ...relayInput, sourceSession: "a@old@fourth-sender", body: "fourth-sender work" }, "fourth-sender");
    expect.soft(other.status).toBe(201);
    expect.soft(other.headers.get("X-OpenRig-Queue-Created")).toBe("1");
    const row = await other.json();
    expect.soft(row).toMatchObject({ body: "fourth-sender work" });
    expect.soft(row.qitemId).not.toBe("qitem-earlier-relay");
    expect.soft(row.qitemId).not.toBe("qitem-live");
    expect.soft(repo.getById("qitem-live")).toEqual(surviving);
    expect.soft(queueIds()).toHaveLength(3);
  } finally {
    setSelfHostId(null);
  }
});

// A seat's create meets an older push receipt under this host's ID. The receipt records no kind, so it can be a same-host
// relay's. Main's answer stands, with no added refusal: the create follows the receipt, and the response says that the match
// couldn't be checked. A different payload gets the receipt's item and the repository's note that the new text wasn't saved.
it.each(legacyMethods.flatMap(method => [
  { method, name: "no holder", holder: null },
  { method, name: "another host as the holder", holder: "row-sender" },
]))("follows a same-host relay's older push receipt for a seat's create, with the match unchecked, when there is $name after $method", async ({ method, holder }) => {
  const { retryInput, post, writes } = await activateWithEarlierDelivery(method, "target", "a@old");
  if (holder) recordItemOrigin(destination, retryInput.qitemId, holder, null);
  const before = writes();

  setSelfHostId("target");
  try {
    const retry = await post({ ...retryInput, body: "changed text" });
    expect.soft(retry.status).toBe(201);
    expect.soft(retry.headers.get("X-OpenRig-Queue-Created")).toBe("0");
    const row = await retry.json();
    expect.soft(row).toMatchObject({ qitemId: "qitem-earlier-relay", body: "unrelated live work", createWarning: { code: "qitem_body_not_saved" } });
    expect.soft(row.advisories).toContainEqual(expect.objectContaining({ code: "receipt_match_unchecked" }));
    expect.soft(writes()).toEqual(before);
  } finally {
    setSelfHostId(null);
  }
});

// The same receipt with different endpoints gets the repository's own conflict, as on main, never `qitem_erased`.
it.each(legacyMethods)("gives a seat's create the repository's conflict beside a same-host relay's older receipt after %s", async (method) => {
  const { retryInput, post, writes } = await activateWithEarlierDelivery(method, "target");
  const before = writes();

  setSelfHostId("target");
  try {
    const retry = await post(retryInput);
    expect.soft(retry.status).toBe(409);
    const refusal = await retry.json();
    expect.soft(refusal).toMatchObject({ error: "qitem_id_reuse" });
    expect.soft(refusal.advisories).toContainEqual(expect.objectContaining({ code: "receipt_match_unchecked" }));
    expect.soft(refusal.message).toMatch(/[a-z)]\. That receipt records no kind, so the match couldn't be checked\.$/);
    expect.soft(writes()).toEqual(before);
  } finally {
    setSelfHostId(null);
  }
});

// #4345 item 10: a receipt that records the relay's create is not a seat's. A seat's create beside it doesn't follow it and
// isn't told the match couldn't be checked: with no other proof it is refused as the erased id (nothing written), and
// with another host as the holder it is distinct work and moves to a new id. A relay doesn't follow a seat's receipt.
it.each(legacyMethods.flatMap(method => [
  { method, name: "no holder", holder: null },
  { method, name: "another host as the holder", holder: "row-sender" },
]))("doesn't follow a relay-kinded receipt for a seat's create when there is $name after $method", async ({ method, holder }) => {
  const { retryInput, post, writes, queueIds } = await activateWithEarlierDelivery(method, "target", "a@old", "relay");
  if (holder) recordItemOrigin(destination, retryInput.qitemId, holder, null);
  const before = writes();

  setSelfHostId("target");
  try {
    const retry = await post({ ...retryInput, body: "changed text" });
    const answer = await retry.json();
    expect.soft(answer.advisories ?? []).not.toContainEqual(expect.objectContaining({ code: "receipt_match_unchecked" }));
    expect.soft(JSON.stringify(answer)).not.toContain("couldn't be checked");
    if (holder === null) {
      expect.soft(retry.status).toBe(409);
      expect.soft(answer).toMatchObject({ error: "qitem_erased", localQitemId: retryInput.qitemId });
      expect.soft(writes()).toEqual(before);
    } else {
      expect.soft(retry.status).toBe(201);
      expect.soft(retry.headers.get("X-OpenRig-Queue-Created")).toBe("1");
      expect.soft(answer.qitemId).not.toBe("qitem-earlier-relay");
      expect.soft(answer.qitemId).not.toBe(retryInput.qitemId);
      expect.soft(answer).toMatchObject({ body: "changed text" });
      expect.soft(queueIds()).toHaveLength(3);
    }
  } finally {
    setSelfHostId(null);
  }
});

// Where nothing proves the work distinct (the marker's origin isn't known), only a receipt can answer a seat's retry: its
// own seat receipt is followed there too, with no note, and the retry isn't refused as the erased id.
it.each(legacyMethods)("follows a seat's own kinded receipt when its work can't be proven distinct after %s", async (method) => {
  const { retryInput, post, writes } = await activateLegacyScrubbedRow(method);
  recordItemOrigin(destination, retryInput.qitemId, "staged-sender", null);

  setSelfHostId("target");
  try {
    const distinctInput = { ...retryInput, body: "seat distinct work" };
    const first = await post(distinctInput);
    expect.soft(first.status).toBe(201);
    const row = await first.json();
    expect.soft(destination.prepare("SELECT create_kind FROM queue_pull_receipts WHERE local_qitem_id = ?").get(row.qitemId)).toEqual({ create_kind: "seat" });
    destination.prepare("UPDATE queue_erased_ids SET origin_host_id = NULL WHERE qitem_id = ?").run(retryInput.qitemId);
    const before = writes();

    const retry = await post(distinctInput);
    expect.soft(retry.status).toBe(201);
    expect.soft(retry.headers.get("X-OpenRig-Queue-Created")).toBe("0");
    const answer = await retry.json();
    expect.soft(answer).toMatchObject({ qitemId: row.qitemId, body: "seat distinct work" });
    expect.soft(answer.advisories ?? []).not.toContainEqual(expect.objectContaining({ code: "receipt_match_unchecked" }));
    expect.soft(writes()).toEqual(before);
  } finally {
    setSelfHostId(null);
  }
});

it.each(legacyMethods)("doesn't follow a seat-kinded receipt for a relay's create after %s", async (method) => {
  const { relayInput, post, writes } = await activateWithEarlierDelivery(method, "target", "a@old@third-sender", "seat");
  const before = writes();

  setSelfHostId("target");
  try {
    const relayed = await post(relayInput, "target", { "X-OpenRig-Provenance": "" });
    const answer = await relayed.json();
    expect.soft(relayed.status).toBe(409);
    expect.soft(answer).toMatchObject({ error: "qitem_erased", localQitemId: relayInput.qitemId });
    expect.soft(answer.advisories ?? []).not.toContainEqual(expect.objectContaining({ code: "receipt_match_unchecked" }));
    expect.soft(writes()).toEqual(before);
  } finally {
    setSelfHostId(null);
  }
});

it.each(legacyMethods)("keeps a recorded local create's retry on its own row beside a same-host relay's receipt after %s", async (method) => {
  const { retryInput, post, writes, surviving } = await activateWithEarlierDelivery(method, "target");
  recordItemOrigin(destination, retryInput.qitemId, "target", LOCAL_CREATE_ORIGIN_DIGEST);
  const before = writes();

  setSelfHostId("target");
  try {
    const retry = await post(retryInput);
    expect.soft(retry.status).toBe(201);
    expect.soft(retry.headers.get("X-OpenRig-Queue-Created")).toBe("0");
    expect.soft(await retry.json()).toMatchObject({ qitemId: surviving.qitemId, body: "" });
    expect.soft(writes()).toEqual(before);
  } finally {
    setSelfHostId(null);
  }
});

// A seat's own distinct work, moved to a new id with a push receipt under this host's id, keeps its retry. A retry with
// changed text follows the same receipt to the same item, as on main, and the repository says the new text wasn't saved.
// The receipt records that a seat's create made it, so the match is checked and nothing more is said (#4345 item 10); an
// older receipt with no kind is followed the same way, and the answer says the match couldn't be checked.
it.each(legacyMethods.flatMap(method => ["staged-sender", "row-sender"].flatMap(holder => (["seat", "older"] as const).map(receipt => ({ method, holder, receipt })))))(
  "answers a seat's retry of its own distinct work, changed or not, when the recorded holder is $holder and the receipt is $receipt, after $method",
  async ({ method, holder, receipt }) => {
    const { repo, surviving, retryInput, post, writes, queueIds } = await activateLegacyScrubbedRow(method);
    recordItemOrigin(destination, retryInput.qitemId, holder, null);

    setSelfHostId("target");
    try {
      const distinctInput = { ...retryInput, body: "seat distinct work" };
      const first = await post(distinctInput);
      expect.soft(first.status).toBe(201);
      expect.soft(first.headers.get("X-OpenRig-Queue-Created")).toBe("1");
      const row = await first.json();
      expect.soft(row.qitemId).not.toBe("qitem-live");
      expect.soft(destination.prepare("SELECT create_kind FROM queue_pull_receipts WHERE local_qitem_id = ?").get(row.qitemId)).toEqual({ create_kind: "seat" });
      if (receipt === "older") destination.prepare("UPDATE queue_pull_receipts SET create_kind = NULL WHERE local_qitem_id = ?").run(row.qitemId);
      const unchecked = expect.objectContaining({ code: "receipt_match_unchecked" });
      const before = writes();

      const retry = await post(distinctInput);
      expect.soft(retry.status).toBe(201);
      expect.soft(retry.headers.get("X-OpenRig-Queue-Created")).toBe("0");
      const retryRow = await retry.json();
      expect.soft(retryRow).toMatchObject({ qitemId: row.qitemId, body: "seat distinct work" });
      if (receipt === "older") expect.soft(retryRow.advisories).toContainEqual(unchecked);
      else expect.soft(retryRow.advisories ?? []).not.toContainEqual(unchecked);
      expect.soft(writes()).toEqual(before);

      // The changed-payload control: the receipt's item, with the repository's note that the new text wasn't saved.
      const changed = await post({ ...distinctInput, body: "other text" });
      expect.soft(changed.status).toBe(201);
      expect.soft(changed.headers.get("X-OpenRig-Queue-Created")).toBe("0");
      const changedRow = await changed.json();
      expect.soft(changedRow).toMatchObject({ qitemId: row.qitemId, body: "seat distinct work", createWarning: { code: "qitem_body_not_saved" } });
      if (receipt === "older") expect.soft(changedRow.advisories).toContainEqual(unchecked);
      else expect.soft(changedRow.advisories ?? []).not.toContainEqual(unchecked);
      expect.soft(writes()).toEqual(before);
      expect.soft(repo.getById("qitem-live")).toEqual(surviving);
      expect.soft(queueIds()).toHaveLength(2);
    } finally {
      setSelfHostId(null);
    }
  },
);

// An identical payload under an older receipt that records no kind is an ambiguous match, not proof that the row is the
// seat's own work. The seat's create gets the receipt's row without a write, and the response says the match couldn't be checked.
it.each(legacyMethods)("returns a same-host relay's row to a seat's create with an identical payload, with the match unchecked, after %s", async (method) => {
  const { retryInput, post, writes } = await activateLegacyScrubbedRow(method);
  recordItemOrigin(destination, retryInput.qitemId, "row-sender", null);

  setSelfHostId("target");
  try {
    const sameWork = { ...retryInput, body: "same work" };
    const relayed = await post(sameWork, "target", { "X-OpenRig-Provenance": "" });
    expect.soft(relayed.status).toBe(201);
    expect.soft(relayed.headers.get("X-OpenRig-Queue-Created")).toBe("1");
    const relayedRow = await relayed.json();
    // An older receipt: written before receipts recorded which create made them.
    destination.prepare("UPDATE queue_pull_receipts SET create_kind = NULL WHERE local_qitem_id = ?").run(relayedRow.qitemId);
    const before = writes();

    const local = await post(sameWork);
    expect.soft(local.status).toBe(201);
    expect.soft(local.headers.get("X-OpenRig-Queue-Created")).toBe("0");
    const localRow = await local.json();
    expect.soft(localRow).toMatchObject({ qitemId: relayedRow.qitemId, body: "same work" });
    expect.soft(localRow.advisories).toContainEqual(expect.objectContaining({ code: "receipt_match_unchecked" }));
    expect.soft(writes()).toEqual(before);
  } finally {
    setSelfHostId(null);
  }
});

it.each(legacyMethods)("reports main's pull receipt conflict to a seat's create under this host's id after %s", async (method) => {
  const { repo, retryInput, post, writes } = await activateLegacyScrubbedRow(method);
  await repo.create({ ...retryInput, qitemId: "qitem-pulled", body: "pulled work" });
  destination.prepare("INSERT INTO queue_pull_receipts (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at) VALUES ('qitem-pulled', 'entry-1', ?, 'pulled', 'target', '2026-12-07T00:00:00Z')").run(retryInput.qitemId);
  const before = writes();

  setSelfHostId("target");
  try {
    const retry = await post(retryInput);
    expect.soft(retry.status).toBe(409);
    const refusal = await retry.json();
    expect.soft(refusal).toMatchObject({ error: "pull_receipt_conflict", localQitemId: "qitem-pulled" });
    expect.soft(refusal.advisories).toContainEqual(expect.objectContaining({ code: "receipt_match_unchecked" }));
    expect.soft(refusal.message).toMatch(/[a-z)]\. That receipt records no kind, so the match couldn't be checked\.$/);
    expect.soft(writes()).toEqual(before);
  } finally {
    setSelfHostId(null);
  }
});

// A pull receipt under this host's ID that holds the create's own payload answers the seat's create with that item, and the
// response says the match couldn't be checked (the route's answer branch).
it.each(legacyMethods)("answers a seat's create from a pull receipt with the same payload, with the match unchecked, after %s", async (method) => {
  const { repo, retryInput, post, writes } = await activateLegacyScrubbedRow(method);
  await repo.create({ ...retryInput, qitemId: "qitem-pulled", body: "pulled work" });
  const digest = pullPayloadDigest({ create: retryInput as unknown as Record<string, unknown>, carriedProvenance: null });
  destination.prepare("INSERT INTO queue_pull_receipts (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at) VALUES ('qitem-pulled', 'entry-1', ?, ?, 'target', '2026-12-07T00:00:00Z')").run(retryInput.qitemId, digest);
  const before = writes();

  setSelfHostId("target");
  try {
    const retry = await post(retryInput);
    expect.soft(retry.status).toBe(201);
    expect.soft(retry.headers.get("X-OpenRig-Queue-Created")).toBe("0");
    const row = await retry.json();
    expect.soft(row).toMatchObject({ qitemId: "qitem-pulled", body: "pulled work" });
    expect.soft(row.advisories).toContainEqual(expect.objectContaining({ code: "receipt_match_unchecked" }));
    expect.soft(writes()).toEqual(before);
  } finally {
    setSelfHostId(null);
  }
});

it.each(legacyMethods)("keeps an unknown sender from a receipt after %s", async (method) => {
  const { relayInput, post, writes } = await activateWithEarlierDelivery(method);
  const before = writes();

  setSelfHostId("target");
  try {
    const retry = await post(relayInput, "third-sender", { "X-OpenRig-Origin-Unknown": "true" });
    expect.soft(retry.status).toBe(409);
    expect.soft(await retry.json()).toMatchObject({ error: "qitem_erased" });
    expect.soft(writes()).toEqual(before);
  } finally {
    setSelfHostId(null);
  }
});

// The decision for a pull receipt, and for a create that keeps its id, through `decidePush` (the route reaches a kept
// id only from an authenticated local adapter).
it.each(legacyMethods)("decides from a pull receipt by its payload, and never for a create that keeps its id after %s", async (method) => {
  const { repo, retryInput } = await activateLegacyScrubbedRow(method);
  await repo.create({ ...retryInput, sourceSession: "a@old@third-sender", qitemId: "qitem-pulled", body: "pulled work" });
  destination.prepare("INSERT INTO queue_pull_receipts (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at) VALUES ('qitem-pulled', 'entry-1', ?, 'pulled', 'third-sender', '2026-12-07T00:00:00Z')").run(retryInput.qitemId);
  const relay = { hostId: "third-sender", provenLocal: false, localCaller: false, selfHostId: "target", digest: "pulled", keepsId: false };

  expect(decidePush(destination, retryInput.qitemId, relay)).toEqual({ kind: "answer", localQitemId: "qitem-pulled" });
  expect(decidePush(destination, retryInput.qitemId, { ...relay, digest: "changed" })).toMatchObject({ kind: "refuse", code: "pull_receipt_conflict", localQitemId: "qitem-pulled" });
  expect(decidePush(destination, retryInput.qitemId, { ...relay, keepsId: true })).toMatchObject({ kind: "refuse", code: "qitem_erased" });
  expect(decidePush(destination, retryInput.qitemId, { ...relay, hostId: null })).toMatchObject({ kind: "refuse", code: "qitem_erased" });

  // A seat's create under an older pull receipt for this host's id gets main's answer, with the match unchecked.
  await repo.create({ ...retryInput, qitemId: "qitem-pulled-seat", body: "pulled seat work" });
  destination.prepare("INSERT INTO queue_pull_receipts (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at) VALUES ('qitem-pulled-seat', 'entry-1', ?, 'pulled', 'target', '2026-12-07T00:00:00Z')").run(retryInput.qitemId);
  const seat = { hostId: "target", provenLocal: true, localCaller: true, selfHostId: "target", digest: "pulled", keepsId: false };
  expect(decidePush(destination, retryInput.qitemId, seat)).toEqual({ kind: "answer", localQitemId: "qitem-pulled-seat", matchUnchecked: true });
  expect(decidePush(destination, retryInput.qitemId, { ...seat, digest: "changed" })).toMatchObject({ kind: "refuse", code: "pull_receipt_conflict", localQitemId: "qitem-pulled-seat" });
  expect(decidePush(destination, retryInput.qitemId, { ...seat, keepsId: true })).toMatchObject({ kind: "refuse", code: "qitem_erased" });

  // A seat's refusal in the scrubbed-row block carries the unchecked mark and the note. The same refusal outside the block
  // (an id with no scrubbed row) is main's, without the block's mark and note; it carries the ordinary path's own sentence
  // that the match couldn't be checked, as for any record under this host's id that records no kind (#4345 item 10).
  destination.prepare("UPDATE queue_items SET content_erased_at = '2026-12-08T00:00:00Z' WHERE qitem_id = 'qitem-pulled-seat'").run();
  const inside = decidePush(destination, retryInput.qitemId, seat);
  expect(inside).toMatchObject({ kind: "refuse", code: "qitem_erased", localQitemId: "qitem-pulled-seat", matchUnchecked: true });
  await repo.create({ ...retryInput, qitemId: "qitem-pulled-elsewhere", body: "elsewhere" });
  destination.prepare("INSERT INTO queue_pull_receipts (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at) VALUES ('qitem-pulled-elsewhere', 'entry-1', 'qitem-elsewhere', 'pulled', 'target', '2026-12-07T00:00:00Z')").run();
  destination.prepare("UPDATE queue_items SET content_erased_at = '2026-12-08T00:00:00Z' WHERE qitem_id = 'qitem-pulled-elsewhere'").run();
  const outside = decidePush(destination, "qitem-elsewhere", seat);
  expect(outside).toMatchObject({ kind: "refuse", code: "qitem_erased", localQitemId: "qitem-pulled-elsewhere" });
  expect(outside).not.toHaveProperty("matchUnchecked");
  expect((outside as { message: string }).message).not.toContain(RECEIPT_MATCH_UNCHECKED_NOTE);
  expect((outside as { message: string }).message).toContain(originUncheckedMessage("qitem-elsewhere"));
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
