// #4345 items 5 and 6: a queue row and a waiting staged pull item can share an id on a sending host (an internal
// repository create, or a queue transfer activation). Both stay, each keeps working through its own records, and an
// erasure of one leaves the other.
import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { QueueTransferActivation } from "../src/domain/queue-transfer-activation.js";
import { buildQueueTransfer } from "../src/domain/queue-transfer-export.js";
import { mappingDigest } from "../src/domain/queue-transfer-mapping.js";
import { transferSelection } from "../src/domain/queue-transfer-operation.js";
import { parseQueueTransfer } from "../src/domain/queue-transfer-parse.js";
import { AUTHORIZATION_KIND, RECEIPT_KIND, authorizationDigest, parseAuthorization, parseReceipt, rowsDigest } from "../src/domain/queue-transfer-records.js";
import { QueueTransferStaging } from "../src/domain/queue-transfer-staging.js";
import { QUEUE_ROW_RECORD, STAGED_PULL_STATE, eraseQueue } from "../src/domain/queue-erasure.js";
import { acceptPulledItem, ackStagedPulls, listStagedPulls, stagePull, stagedPullGroups, type StagedPullPayload } from "../src/domain/queue-pull.js";

const ID = "qitem-shared";
const payload: StagedPullPayload = { create: { sourceSession: "orch@rig-a@target", destinationSession: "dev@rig-b", body: "staged work", nudge: false, qitemId: ID }, carriedProvenance: "transport:v1" };

let source: Database.Database;
let db: Database.Database;
let repo: QueueRepository;
beforeEach(() => {
  source = new Database(":memory:");
  db = new Database(":memory:");
  for (const store of [source, db]) migrate(store, ALL_MIGRATIONS);
  source.exec("INSERT INTO self_host_identity VALUES (1, 'origin', 'minted', 'reconciled')");
  db.exec("INSERT INTO self_host_identity VALUES (1, 'target', 'minted', 'reconciled')");
  repo = new QueueRepository(db, new EventBus(db));
});
afterEach(() => { source.close(); db.close(); });

/** A whole-host archive from another host holding one finished row under the shared id, ready to activate here. */
function transferIn(markerOnly = false) {
  if (markerOnly) {
    source.prepare(`INSERT INTO queue_erased_ids (qitem_id, erased_at, reason, record_kind)
      VALUES (?, '1', 'erase-by-id', 'queue-row')`).run(ID);
  } else {
    source.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body)
      VALUES (?, '1', '1', 'a@old', 'b@old', 'done', 'transferred work')`).run(ID);
  }
  const { archive } = buildQueueTransfer(source, { kind: "host" });
  const manifest = new QueueTransferStaging(db).import(archive).stage!;
  const parsed = parseQueueTransfer(archive);
  const seatMapping = [{ from: "b@old", to: "daemon@kernel" }];
  const authorization = parseAuthorization({ kind: AUTHORIZATION_KIND, operationId: "op", archiveDigest: parsed.digest, origin: parsed.origin,
    destination: { hostId: "target", authorizedAt: "3", seatMapping }, intervention: { kind: "operator-attestation", actor: "operator", recordedAt: "3", limits: "offline" } });
  const receipt = parseReceipt({ kind: RECEIPT_KIND, transferId: parsed.transferId, archiveDigest: parsed.digest,
    origin: parsed.origin, destination: { hostId: "target", mappingDigest: mappingDigest(seatMapping) }, sourceState: "isolated",
    method: "operator-attestation", intervention: "power removed", limits: "offline", actor: "operator", recordedAt: "3",
    rowsDigest: rowsDigest(transferSelection(parsed)), authorizationDigest: authorizationDigest(authorization), note: "" });
  return new QueueTransferActivation(repo).activate({ importId: manifest.importId, authorization, receipt, actor: { actorSession: "operator" } });
}

const listed = () => listStagedPulls(db, { receiver: "laptop" }).items.map((item) => item.qitemId);
/** The sender's own row under the shared id: a transferred row's body, or a local create's. */
const transferredOrLocalBody = () => (repo.getById(ID)!.sourceSession === "x@y" ? "local work" : "transferred work");

describe.each([
  ["queue transfer activation", async () => { expect(transferIn()).toMatchObject({ status: "activated" }); }],
  ["an internal repository create", async () => { await repo.create({ qitemId: ID, sourceSession: "x@y", destinationSession: "dev@rig-b", body: "local work", nudge: false }); }],
])("a staged id that %s also makes a queue row", (_label, makeRow) => {
  it("both stay: the row is readable, and the stage still lists, groups, retries and acknowledges", async () => {
    const staged = stagePull(db, { qitemId: ID, receiver: "laptop", payload });
    await makeRow();
    expect(repo.getById(ID)).not.toBeNull();
    expect(listed()).toEqual([ID]);
    expect(stagedPullGroups(db)).toMatchObject([{ receiver: "laptop", count: 1 }]);
    // The staged create's own retry still finds its stage.
    expect(stagePull(db, { qitemId: ID, receiver: "laptop", payload })).toMatchObject({ created: false, bodyNotSaved: false });
    // A receiver accepts the staged item as its own row, and the sender takes the acknowledgement; each keeps its body.
    const laptopDb = new Database(":memory:");
    try {
      migrate(laptopDb, ALL_MIGRATIONS);
      const laptop = new QueueRepository(laptopDb, new EventBus(laptopDb), { validateRig: () => true });
      const { qitemId: _id, ...create } = staged.item.payload.create as Record<string, unknown>;
      const accepted = await acceptPulledItem(laptop, { senderEntry: "dell", senderHostId: "target", originalSourceSession: String(create.sourceSession),
        remoteQitemId: ID, digest: staged.item.digest, create: create as Parameters<typeof acceptPulledItem>[1]["create"] });
      expect(accepted.outcome).toBe("accepted");
      const local = (accepted as { localQitemId: string }).localQitemId;
      expect(laptop.getById(local)!.body).toBe("staged work");
      expect(ackStagedPulls(db, "laptop", [{ qitemId: ID, digest: staged.item.digest, localQitemId: local }])).toEqual([{ qitemId: ID, outcome: "accepted" }]);
    } finally {
      laptopDb.close();
    }
    expect(listed()).toEqual([]);
    expect(repo.getById(ID)!.body).toBe(transferredOrLocalBody());
  });

  it("a plain erasure of the id removes both", async () => {
    stagePull(db, { qitemId: ID, receiver: "laptop", payload });
    await makeRow();
    const report = await eraseQueue(db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: ID, action: "delete" }] } });
    expect(report.error).toBeUndefined();
    expect(repo.getById(ID)).toBeNull();
    expect(listStagedPulls(db, { receiver: "laptop", state: "all" }).items).toEqual([]);
  });

  // Item 6: erasing only the queue row doesn't hide the waiting stage with its id.
  it("erasing only the queue row leaves the waiting stage listed, grouped and acknowledgeable", async () => {
    const staged = stagePull(db, { qitemId: ID, receiver: "laptop", payload });
    await makeRow();
    const report = await eraseQueue(db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: ID, action: "delete", record: QUEUE_ROW_RECORD }] } });
    expect(report.error).toBeUndefined();
    expect(repo.getById(ID)).toBeNull();
    expect(db.prepare("SELECT record_kind FROM queue_erased_ids WHERE qitem_id = ?").get(ID)).toEqual({ record_kind: "queue-row" });
    expect(listed()).toEqual([ID]);
    expect(stagedPullGroups(db)).toMatchObject([{ receiver: "laptop", count: 1 }]);
    expect(ackStagedPulls(db, "laptop", [{ qitemId: ID, digest: staged.item.digest, localQitemId: "qitem-at-laptop" }])).toEqual([{ qitemId: ID, outcome: "accepted" }]);
  });
});

describe("an erased-id marker's record kind", () => {
  const kind = () => (db.prepare("SELECT record_kind FROM queue_erased_ids WHERE qitem_id = ?").get(ID) as { record_kind: string | null } | undefined)?.record_kind;

  it("a replayed ledger line for a queue row, with no row here, marks a queue row and leaves the waiting stage", async () => {
    stagePull(db, { qitemId: ID, receiver: "laptop", payload });
    const report = await eraseQueue(db, { apply: true, nowIso: new Date().toISOString(),
      scope: { kind: "ids", entries: [{ qitemId: ID, action: "delete", batch: "b1", originHostId: null, markerKind: QUEUE_ROW_RECORD }], commits: [{ batch: "b1", committed: true }] } });
    expect(report.error).toBeUndefined();
    expect(kind()).toBe("queue-row");
    expect(listed()).toEqual([ID]);
  });

  it("a replayed ledger line from before kinds, with no row here, marks no kind and hides the waiting stage as before", async () => {
    stagePull(db, { qitemId: ID, receiver: "laptop", payload });
    const report = await eraseQueue(db, { apply: true, nowIso: new Date().toISOString(),
      scope: { kind: "ids", entries: [{ qitemId: ID, action: "delete", batch: "b1", originHostId: null, record: QUEUE_ROW_RECORD }], commits: [{ batch: "b1", committed: true }] } });
    expect(report.error).toBeUndefined();
    expect(kind()).toBeNull();
    expect(listed()).toEqual([]);
  });

  it("a marker from before kinds (none recorded) still hides the waiting stage", () => {
    stagePull(db, { qitemId: ID, receiver: "laptop", payload });
    db.prepare("INSERT INTO queue_erased_ids (qitem_id, erased_at, reason) VALUES (?, '1', 'older')").run(ID);
    expect(listed()).toEqual([]);
    expect(stagedPullGroups(db)).toEqual([]);
  });

  it("an erased stage marks a staged item; a plain erasure of a row and a stage under one id marks neither kind", async () => {
    stagePull(db, { qitemId: ID, receiver: "laptop", payload });
    await eraseQueue(db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: ID, action: "delete" }] } });
    expect(kind()).toBe("staged-pull");
    const other = "qitem-both";
    stagePull(db, { qitemId: other, receiver: "laptop", payload: { ...payload, create: { ...payload.create, qitemId: other } } });
    await repo.create({ qitemId: other, sourceSession: "x@y", destinationSession: "dev@rig-b", body: "local work", nudge: false });
    await eraseQueue(db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: other, action: "delete" }] } });
    expect(db.prepare("SELECT record_kind FROM queue_erased_ids WHERE qitem_id = ?").get(other)).toEqual({ record_kind: null });
    expect(repo.getById(other)).toBeNull();
    expect(listStagedPulls(db, { receiver: "laptop", state: "all" }).items).toEqual([]);
  });
});

describe("marker kinds through the ledger, retries and migration", () => {
  const nowIso = "2026-12-03T04:18:58.000Z";

  it("a ledger round trip keeps a plain absent id's unknown kind, so it hides a restored stage", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "erasure-ledger-"));
    const ledgerPath = join(scratch, "ledger.jsonl");
    try {
      const original = await eraseQueue(source, { apply: true, nowIso, ledgerPath,
        scope: { kind: "ids", entries: [{ qitemId: ID, action: "delete" }] } });
      expect(original.error).toBeUndefined();
      expect(original.alreadyAbsent).toEqual([ID]);
      expect(source.prepare("SELECT record_kind FROM queue_erased_ids WHERE qitem_id = ?").get(ID))
        .toEqual({ record_kind: null });
      const lines = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      stagePull(db, { qitemId: ID, receiver: "laptop", payload });
      const replay = await eraseQueue(db, { apply: true, nowIso, scope: { kind: "ids",
        entries: lines.filter((line) => line.qitemId), commits: lines.filter((line) => !line.qitemId) } });
      expect(replay.error).toBeUndefined();
      expect(listed(), JSON.stringify(lines)).toEqual([]);
    } finally {
      unlinkSync(ledgerPath);
      rmdirSync(scratch);
    }
  });

  it("a report entry for a queue row already gone marks a queue row, and leaves a waiting stage", async () => {
    const stage = stagePull(db, { qitemId: ID, receiver: "laptop", payload });
    const report = await eraseQueue(db, { apply: true, nowIso,
      scope: { kind: "ids", entries: [{ qitemId: ID, action: "delete", record: QUEUE_ROW_RECORD }] } });
    expect(report.error).toBeUndefined();
    expect(report.alreadyAbsent).toEqual([ID]);
    expect(listed()).toEqual([ID]);
    expect(ackStagedPulls(db, "laptop", [{ qitemId: ID, digest: stage.item.digest, localQitemId: "qitem-at-laptop" }]))
      .toEqual([{ qitemId: ID, outcome: "accepted" }]);
  });

  it("a retry returns an existing stage when only the queue row was erased", async () => {
    const stage = stagePull(db, { qitemId: ID, receiver: "laptop", payload });
    await repo.create({ ...payload.create, sourceSession: "x@y", destinationSession: "dev@rig-b",
      qitemId: ID, body: "local work", nudge: false });
    const report = await eraseQueue(db, { apply: true, nowIso,
      scope: { kind: "ids", entries: [{ qitemId: ID, action: "delete", record: QUEUE_ROW_RECORD }] } });
    expect(report.error).toBeUndefined();
    expect(listed()).toEqual([ID]);
    expect(stagePull(db, { qitemId: ID, receiver: "laptop", payload }))
      .toMatchObject({ created: false, item: { digest: stage.item.digest } });
  });

  it("migration 209 preserves an existing marker and defaults to an unknown kind", () => {
    const legacy = new Database(":memory:");
    try {
      migrate(legacy, ALL_MIGRATIONS.filter((migration) => !migration.name.startsWith("209_")));
      stagePull(legacy, { qitemId: ID, receiver: "laptop", payload });
      legacy.prepare("INSERT INTO queue_erased_ids (qitem_id, erased_at, reason, origin_host_id) VALUES (?, ?, 'older', 'legacy')").run(ID, nowIso);
      migrate(legacy, ALL_MIGRATIONS);
      expect(legacy.prepare("SELECT qitem_id, erased_at, reason, origin_host_id, record_kind FROM queue_erased_ids").get())
        .toEqual({ qitem_id: ID, erased_at: nowIso, reason: "older", origin_host_id: "legacy", record_kind: null });
      expect(listStagedPulls(legacy, { receiver: "laptop" }).items).toEqual([]);
    } finally {
      legacy.close();
    }
  });
});

describe("limits that stay", () => {
  it("keeps the old refusal when there is no existing stage and only the queue row was erased", async () => {
    await repo.create({ qitemId: ID, sourceSession: "x@y", destinationSession: "dev@rig-b", body: "local work", nudge: false });
    const report = await eraseQueue(db, { apply: true, nowIso: "2026-12-03T04:18:58.000Z",
      scope: { kind: "ids", entries: [{ qitemId: ID, action: "delete", record: QUEUE_ROW_RECORD }] } });
    expect(report.error).toBeUndefined();
    expect(() => stagePull(db, { qitemId: ID, receiver: "laptop", payload })).toThrow(/was erased/);
  });

  it("a marker that arrives by queue transfer has no kind, and hides a waiting stage as before", () => {
    stagePull(db, { qitemId: ID, receiver: "laptop", payload });
    expect(transferIn(true)).toMatchObject({ status: "activated" });
    expect(db.prepare("SELECT record_kind FROM queue_erased_ids WHERE qitem_id = ?").get(ID))
      .toEqual({ record_kind: null });
    expect(listed()).toEqual([]);
  });
});

describe("replays that keep an unknown kind", () => {
  const nowIso = "2026-12-03T04:38:15.000Z";
  const kind = () => db.prepare("SELECT record_kind AS kind FROM queue_erased_ids WHERE qitem_id = ?").get(ID);
  const batches = [{ batch: "before", committed: true }, { batch: "after", committed: true }];
  const oldLine = { qitemId: ID, action: "delete" as const, record: QUEUE_ROW_RECORD, originHostId: null, batch: "before" };
  const typedLine = { ...oldLine, markerKind: QUEUE_ROW_RECORD, batch: "after" };

  it.each([undefined, null, QUEUE_ROW_RECORD])("uses the ledger kind when the restore has a queue row and stage, kind=%s", async (markerKind) => {
    stagePull(db, { qitemId: ID, receiver: "laptop", payload });
    await repo.create({ qitemId: ID, sourceSession: "x@y", destinationSession: "dev@rig-b", body: "restored row", nudge: false });
    const report = await eraseQueue(db, { apply: true, nowIso,
      scope: { kind: "ids", entries: [{ ...oldLine, markerKind }], commits: batches } });
    expect(report.error).toBeUndefined();
    expect(repo.getById(ID)).toBeNull();
    expect(listed()).toEqual(markerKind === QUEUE_ROW_RECORD ? [ID] : []);
    expect(kind()).toEqual({ kind: markerKind ?? null });
  });


  it("keeps a marker that the source preserved when it recorded an absent queue row", async () => {
    source.prepare("INSERT INTO queue_erased_ids (qitem_id, erased_at, reason) VALUES (?, ?, 'older')").run(ID, nowIso);
    const scratch = mkdtempSync(join(tmpdir(), "erasure-ledger-replay-"));
    const ledgerPath = join(scratch, "ledger.jsonl");
    try {
      const report = await eraseQueue(source, { apply: true, nowIso, ledgerPath,
        scope: { kind: "ids", entries: [{ qitemId: ID, action: "delete", record: QUEUE_ROW_RECORD }] } });
      expect(report.error).toBeUndefined();
      expect(source.prepare("SELECT record_kind AS kind FROM queue_erased_ids WHERE qitem_id = ?").get(ID))
        .toEqual({ kind: null });
      const lines = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      stagePull(db, { qitemId: ID, receiver: "laptop", payload });
      const replay = await eraseQueue(db, { apply: true, nowIso,
        scope: { kind: "ids", entries: lines.filter((line) => line.qitemId), commits: lines.filter((line) => !line.qitemId) } });
      expect(replay.error).toBeUndefined();
      expect(listed(), JSON.stringify(lines)).toEqual([]);
    } finally {
      unlinkSync(ledgerPath);
      rmdirSync(scratch);
    }
  });
  it("preserves unknown scope when one replay contains old and new entries for the same id", async () => {
    stagePull(db, { qitemId: ID, receiver: "laptop", payload });
    const report = await eraseQueue(db, { apply: true, nowIso,
      scope: { kind: "ids", entries: [oldLine, typedLine], commits: batches } });
    expect(report.error).toBeUndefined();
    expect(listed()).toEqual([]);
    expect(kind()).toEqual({ kind: null });
  });
});

describe("a replay that merges a kind into a marker already there", () => {
  const nowIso = "2026-12-03T04:44:33.000Z";
  const marker = (store: Database.Database) => store.prepare("SELECT record_kind AS kind FROM queue_erased_ids WHERE qitem_id = ?").get(ID);

  it.each([false, true])("a second replay uses the kind stored after the first merge (restored row=%s)", async (hasRow) => {
    if (hasRow) {
      const sourceRepo = new QueueRepository(source, new EventBus(source));
      await sourceRepo.create({ qitemId: ID, sourceSession: "x@y", destinationSession: "dev@rig-b", body: "restored queue row", nudge: false });
    }
    source.prepare("INSERT INTO queue_erased_ids (qitem_id, erased_at, reason) VALUES (?, ?, 'older')").run(ID, nowIso);
    const scratch = mkdtempSync(join(tmpdir(), "erasure-ledger-merge-"));
    const ledgerPath = join(scratch, "second-ledger.jsonl");
    try {
      const first = await eraseQueue(source, { apply: true, nowIso, ledgerPath, scope: { kind: "ids",
        entries: [{ qitemId: ID, action: "delete", record: QUEUE_ROW_RECORD, batch: "incoming",
          originHostId: null, markerKind: QUEUE_ROW_RECORD }], commits: [{ batch: "incoming", committed: true }] } });
      expect(first.error).toBeUndefined();
      expect(marker(source)).toEqual({ kind: null });
      const lines = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      stagePull(db, { qitemId: ID, receiver: "laptop", payload });
      const second = await eraseQueue(db, { apply: true, nowIso, scope: { kind: "ids",
        entries: lines.filter((line) => line.qitemId), commits: lines.filter((line) => !line.qitemId) } });
      expect(second.error).toBeUndefined();
      expect(listed(), JSON.stringify(lines)).toEqual([]);
      expect(marker(db)).toEqual(marker(source));
    } finally {
      unlinkSync(ledgerPath);
      rmdirSync(scratch);
    }
  });
});

describe("a queue row's scrub line in a replay", () => {
  it("says nothing about the marker: an older scrub and a later delete of the row replay as a queue row", async () => {
    stagePull(db, { qitemId: ID, receiver: "laptop", payload });
    await repo.create({ qitemId: ID, sourceSession: "x@y", destinationSession: "dev@rig-b", body: "local work", nudge: false });
    // The earlier build's scrub line (no markerKind), then this build's delete line, both committed.
    const report = await eraseQueue(db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids",
      entries: [{ qitemId: ID, action: "scrub", batch: "b1", originHostId: null, record: QUEUE_ROW_RECORD },
        { qitemId: ID, action: "delete", batch: "b2", originHostId: null, record: QUEUE_ROW_RECORD, markerKind: QUEUE_ROW_RECORD }],
      commits: [{ batch: "b1", committed: true }, { batch: "b2", committed: true }] } });
    expect(report.error).toBeUndefined();
    expect(db.prepare("SELECT record_kind FROM queue_erased_ids WHERE qitem_id = ?").get(ID)).toEqual({ record_kind: "queue-row" });
    expect(listed()).toEqual([ID]);
  });
});

describe("a replayed staged record keeps the kind its line recorded", () => {
  const nowIso = "2026-12-03T04:50:46.000Z";
  const kind = (store: Database.Database) => store.prepare("SELECT record_kind AS kind FROM queue_erased_ids WHERE qitem_id = ?").get(ID);

  it.each([
    [QUEUE_ROW_RECORD, true, true],
    [STAGED_PULL_STATE, false, false],
  ] as const)("preserves the kept marker on replay of a %s record", async (record, incoming, restoreStage) => {
    source.prepare("INSERT INTO queue_erased_ids (qitem_id, erased_at, reason, record_kind) VALUES (?, ?, 'older', 'queue-row')")
      .run(ID, nowIso);
    const scratch = mkdtempSync(join(tmpdir(), "erasure-ledger-staged-"));
    const ledgerPath = join(scratch, "ledger.jsonl");
    try {
      const entry = { qitemId: ID, action: "delete" as const, record };
      const first = await eraseQueue(source, { apply: true, nowIso, ledgerPath, scope: { kind: "ids",
        entries: [incoming ? { ...entry, batch: "incoming", markerKind: record, originHostId: null } : entry],
        commits: incoming ? [{ batch: "incoming", committed: true }] : [],
      } });
      expect(first.error).toBeUndefined();
      expect(kind(source)).toEqual({ kind: "queue-row" });
      const lines = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(lines[0]).toMatchObject({ record, markerKind: "queue-row" });
      if (restoreStage) stagePull(db, { qitemId: ID, receiver: "laptop", payload });
      const second = await eraseQueue(db, { apply: true, nowIso, scope: { kind: "ids",
        entries: lines.filter((line) => line.qitemId), commits: lines.filter((line) => !line.qitemId) } });
      expect(second.error).toBeUndefined();
      expect(listed()).toEqual(restoreStage ? [ID] : []);
      expect(kind(db)).toEqual(kind(source));
    } finally {
      unlinkSync(ledgerPath);
      rmdirSync(scratch);
    }
  });
});
