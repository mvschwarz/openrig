// #3269 — queue delivery pulled over SSH: the domain contract in domain/queue-pull.ts.
// Sender side: a staged row is keyed by its minted id, a retry returns the stored stage, and an acknowledgement clears
// only a row staged for that receiver with the digest it was listed with.
// Receiver side: the receipt (sender host id, remote id) is written in the create's own transaction, so a repeat creates
// nothing, and a create that fails leaves no receipt.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, QueueRepositoryError } from "../src/domain/queue-repository.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { ackStagedPulls, acceptPulledItem, attributeToEntry, getPullReceipt, getStagedPull, listStagedPulls, pullPayloadDigest, stagePull, type StagedPullPayload } from "../src/domain/queue-pull.js";
let db: Database.Database;
let repo: QueueRepository;

beforeEach(() => {
  db = cloneAllMigrationsTestDb();
  repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
});
afterEach(() => db.close());

const payload = (over: Record<string, unknown> = {}, carriedProvenance: string | null = "transport:v1"): StagedPullPayload => ({
  create: { qitemId: "qitem-s1", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", ...over },
  carriedProvenance,
});

const count = (sql: string, ...params: unknown[]) => (db.prepare(sql).get(...params) as { c: number }).c;
const queueRows = () => count("SELECT COUNT(*) c FROM queue_items");
const createdEvents = () => count("SELECT COUNT(*) c FROM events WHERE type = 'queue.created'");
const receipts = () => count("SELECT COUNT(*) c FROM queue_pull_receipts");

describe("pullPayloadDigest", () => {
  it("does not depend on key order or on absent (undefined) fields", () => {
    const a: StagedPullPayload = { create: { b: 1, a: { y: [1, { q: 2, p: 1 }], x: "s" } }, carriedProvenance: null };
    const b = { carriedProvenance: null, create: { a: { x: "s", y: [1, { p: 1, q: 2 }] }, b: 1, gone: undefined } } as unknown as StagedPullPayload;
    expect(pullPayloadDigest(a)).toBe(pullPayloadDigest(b));
    expect(pullPayloadDigest(a)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("changes when a value changes, and survives a JSON round trip", () => {
    const p = payload();
    expect(pullPayloadDigest(payload({ body: "other" }))).not.toBe(pullPayloadDigest(p));
    expect(pullPayloadDigest(payload({}, null))).not.toBe(pullPayloadDigest(p));
    expect(pullPayloadDigest(JSON.parse(JSON.stringify(p)) as StagedPullPayload)).toBe(pullPayloadDigest(p));
  });
});

describe("stagePull (sender)", () => {
  it("a same-id retry with the same receiver, source and destination returns the stored stage, created false", () => {
    const first = stagePull(db, { qitemId: "qitem-s1", receiver: "laptop", payload: payload() });
    expect(first).toMatchObject({ created: true, bodyNotSaved: false });
    expect(first.item).toMatchObject({ qitemId: "qitem-s1", receiver: "laptop", sourceSession: "orch@rig-a@host-sender",
      destinationSession: "dev@rig-b", state: "awaiting-pull", acceptedAt: null, digest: pullPayloadDigest(payload()) });

    const same = stagePull(db, { qitemId: "qitem-s1", receiver: "laptop", payload: payload() });
    expect(same).toMatchObject({ created: false, bodyNotSaved: false });
    expect(same.item).toEqual(first.item);

    const changed = stagePull(db, { qitemId: "qitem-s1", receiver: "laptop", payload: payload({ body: "changed" }) });
    expect(changed).toMatchObject({ created: false, bodyNotSaved: true });
    expect(changed.item.payload.create["body"]).toBe("do the thing");
    expect(count("SELECT COUNT(*) c FROM queue_pull_staged")).toBe(1);
  });

  it.each([
    ["a different receiver", { receiver: "other" }, {}],
    ["a different destination", {}, { destinationSession: "qa@rig-b" }],
    ["a different source", {}, { sourceSession: "lead@rig-a@host-sender" }],
  ])("reusing the id with %s is qitem_id_reuse and changes nothing", (_label, input, over) => {
    stagePull(db, { qitemId: "qitem-s1", receiver: "laptop", payload: payload() });
    let error: unknown;
    try { stagePull(db, { qitemId: "qitem-s1", receiver: "laptop", ...input, payload: payload(over) }); } catch (err) { error = err; }
    expect(error).toBeInstanceOf(QueueRepositoryError);
    expect((error as QueueRepositoryError).code).toBe("qitem_id_reuse");
    expect(getStagedPull(db, "qitem-s1")).toMatchObject({ receiver: "laptop", destinationSession: "dev@rig-b", sourceSession: "orch@rig-a@host-sender" });
  });

  it("refuses a payload without a source or destination session", () => {
    expect(() => stagePull(db, { qitemId: "qitem-x", receiver: "laptop", payload: { create: { body: "b" }, carriedProvenance: null } }))
      .toThrow(expect.objectContaining({ code: "invalid_pull_stage" }));
    expect(count("SELECT COUNT(*) c FROM queue_pull_staged")).toBe(0);
  });
});

describe("ackStagedPulls (sender)", () => {
  beforeEach(() => {
    stagePull(db, { qitemId: "qitem-s1", receiver: "laptop", payload: payload() });
    stagePull(db, { qitemId: "qitem-s2", receiver: "laptop", payload: payload({ qitemId: "qitem-s2" }) });
    stagePull(db, { qitemId: "qitem-o1", receiver: "other", payload: payload({ qitemId: "qitem-o1" }) });
  });
  const digestOf = (id: string) => getStagedPull(db, id)!.digest;

  it("clears only rows staged for that receiver with the listed digest; refusals change nothing", () => {
    const at = new Date("2026-11-30T12:00:00.000Z");
    const results = ackStagedPulls(db, "laptop", [
      { qitemId: "qitem-s1", digest: digestOf("qitem-s1"), localQitemId: "qitem-local-1" },
      { qitemId: "qitem-s2", digest: "sha256:0000" },
      { qitemId: "qitem-o1", digest: digestOf("qitem-o1") },
      { qitemId: "qitem-missing", digest: "sha256:0000" },
    ], at);
    expect(results).toEqual([
      { qitemId: "qitem-s1", outcome: "accepted" },
      { qitemId: "qitem-s2", outcome: "digest-mismatch" },
      { qitemId: "qitem-o1", outcome: "not-staged-for-receiver" },
      { qitemId: "qitem-missing", outcome: "not-staged-for-receiver" },
    ]);
    expect(getStagedPull(db, "qitem-s1")).toMatchObject({ state: "accepted", acceptedAt: at.toISOString(), acceptedLocalQitemId: "qitem-local-1" });
    expect(getStagedPull(db, "qitem-s2")).toMatchObject({ state: "awaiting-pull", acceptedAt: null });
    expect(getStagedPull(db, "qitem-o1")).toMatchObject({ state: "awaiting-pull", acceptedAt: null });
    expect(listStagedPulls(db, { receiver: "laptop" }).items.map((i) => i.qitemId)).toEqual(["qitem-s2"]);
    expect(listStagedPulls(db, { receiver: "laptop", state: "accepted" }).items.map((i) => i.qitemId)).toEqual(["qitem-s1"]);
  });

  it("a repeated acknowledgement is already-accepted and keeps the first acceptance", () => {
    const first = new Date("2026-11-30T12:00:00.000Z");
    ackStagedPulls(db, "laptop", [{ qitemId: "qitem-s1", digest: digestOf("qitem-s1"), localQitemId: "qitem-local-1" }], first);
    const again = ackStagedPulls(db, "laptop", [{ qitemId: "qitem-s1", digest: digestOf("qitem-s1"), localQitemId: "qitem-local-2" }],
      new Date("2026-11-30T13:00:00.000Z"));
    expect(again).toEqual([{ qitemId: "qitem-s1", outcome: "already-accepted" }]);
    expect(getStagedPull(db, "qitem-s1")).toMatchObject({ acceptedAt: first.toISOString(), acceptedLocalQitemId: "qitem-local-1" });
  });
});

describe("attributeToEntry (receiver)", () => {
  it.each([
    ["a bare session gets the entry", "orch@rig-a", "host-sender", "orch@rig-a@dell"],
    ["the sender's own id becomes the entry", "orch@rig-a@host-sender", "host-sender", "orch@rig-a@dell"],
    ["a third host's id is kept", "orch@rig-a@host-third", "host-sender", "orch@rig-a@host-third"],
    ["a triple is kept when the sender reported no id", "orch@rig-a@host-sender", null, "orch@rig-a@host-sender"],
    ["a session that is not member@rig is kept", "orch", "host-sender", "orch"],
  ])("%s", (_label, session, senderHostId, expected) => {
    expect(attributeToEntry(session, senderHostId, "dell")).toBe(expected);
  });
});

describe("acceptPulledItem (receiver)", () => {
  const create = { sourceSession: "orch@rig-a@dell", destinationSession: "dev@rig-b", body: "do the thing", nudge: false };
  const accept = (over: Partial<Parameters<typeof acceptPulledItem>[1]> = {}) => acceptPulledItem(repo, {
    senderEntry: "dell", senderHostId: "host-sender", remoteQitemId: "qitem-s1", digest: "sha256:aa", create, ...over,
  });

  it("the first accept creates one row, one receipt and one queue.created event", async () => {
    const result = await accept();
    expect(result.outcome).toBe("accepted");
    expect(queueRows()).toBe(1);
    expect(createdEvents()).toBe(1);
    expect(getPullReceipt(db, "host-sender", "qitem-s1")).toMatchObject({ localQitemId: result.localQitemId, digest: "sha256:aa", senderHostId: "host-sender" });
    expect(repo.getById(result.localQitemId)).toMatchObject({ sourceSession: "orch@rig-a@dell", destinationSession: "dev@rig-b", body: "do the thing" });
    expect(result.localQitemId).not.toBe("qitem-s1");
  });

  it("a repeat accept is already-accepted with the same local id, and creates no row and no event", async () => {
    const first = await accept();
    const again = await accept();
    expect(again).toEqual({ outcome: "already-accepted", localQitemId: first.localQitemId });
    expect(queueRows()).toBe(1);
    expect(createdEvents()).toBe(1);
    expect(receipts()).toBe(1);
  });

  it("the same remote id from two senders makes two rows; through two entries from one sender, one row", async () => {
    const a = await accept({ senderEntry: "dell" });
    const b = await accept({ senderEntry: "vps", senderHostId: "host-other" });
    expect(a.outcome).toBe("accepted");
    expect(b.outcome).toBe("accepted");
    expect(a.localQitemId).not.toBe(b.localQitemId);
    expect(await accept({ senderEntry: "lan" })).toEqual({ outcome: "already-accepted", localQitemId: a.localQitemId });
    expect(queueRows()).toBe(2);
    expect(receipts()).toBe(2);
  });

  it("the same sender and remote id with a different digest is a conflict that names the first local id", async () => {
    const first = await accept();
    const conflict = await accept({ digest: "sha256:bb" });
    expect(conflict).toMatchObject({ outcome: "conflict", localQitemId: first.localQitemId });
    expect(queueRows()).toBe(1);
    expect(getPullReceipt(db, "host-sender", "qitem-s1")?.digest).toBe("sha256:aa");
  });

  it("a create that fails validation inside the transaction leaves no receipt, so a later pull can retry", async () => {
    // humanIntent on an agent destination is refused inside the create's transaction, after the receipt insert ran.
    await expect(accept({ create: { ...create, humanIntent: "update" } })).rejects.toMatchObject({ code: "invalid_human_notification" });
    expect(receipts()).toBe(0);
    expect(queueRows()).toBe(0);
    expect(createdEvents()).toBe(0);

    const retry = await accept();
    expect(retry.outcome).toBe("accepted");
    expect(queueRows()).toBe(1);
  });

  it("a create refused before the transaction (unknown destination rig) leaves no receipt", async () => {
    const strict = new QueueRepository(db, new EventBus(db), { validateRig: () => false, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    await expect(acceptPulledItem(strict, { senderEntry: "dell", senderHostId: "host-sender", remoteQitemId: "qitem-s1", digest: "sha256:aa", create }))
      .rejects.toBeInstanceOf(Error);
    expect(receipts()).toBe(0);
    expect(queueRows()).toBe(0);
  });
});

describe("migration 206 on a database that ran 205", () => {
  it("keeps every receipt; a second receipt from one sender for one remote id is kept with no sender id; origins table added", () => {
    const old = new Database(":memory:");
    try {
      migrate(old, ALL_MIGRATIONS.filter((m) => m.name < "206"));
      const insert = old.prepare(`INSERT INTO queue_pull_receipts (sender_entry, remote_qitem_id, local_qitem_id, digest, sender_host_id, accepted_at)
        VALUES (?, ?, ?, 'sha256:d', ?, ?)`);
      insert.run("lan", "qitem-r1", "qitem-l1", "host-a", "2026-11-30T10:00:00Z");
      insert.run("vpn", "qitem-r1", "qitem-l2", "host-a", "2026-11-30T11:00:00Z");
      insert.run("lan", "qitem-r2", "qitem-l3", null, "2026-11-30T12:00:00Z");
      migrate(old, ALL_MIGRATIONS);
      expect(old.prepare("SELECT local_qitem_id, sender_entry, remote_qitem_id, sender_host_id FROM queue_pull_receipts ORDER BY local_qitem_id").all()).toEqual([
        { local_qitem_id: "qitem-l1", sender_entry: "lan", remote_qitem_id: "qitem-r1", sender_host_id: "host-a" },
        { local_qitem_id: "qitem-l2", sender_entry: "vpn", remote_qitem_id: "qitem-r1", sender_host_id: null },
        { local_qitem_id: "qitem-l3", sender_entry: "lan", remote_qitem_id: "qitem-r2", sender_host_id: null },
      ]);
      expect(getPullReceipt(old, "host-a", "qitem-r1")).toMatchObject({ localQitemId: "qitem-l1" });
      expect(old.prepare("SELECT name FROM pragma_table_info('queue_item_origins') ORDER BY cid").all().map((r) => (r as { name: string }).name))
        .toEqual(["qitem_id", "sender_host_id", "digest", "recorded_at"]);
    } finally {
      old.close();
    }
  });
  it("also upgrades the schema an unpublished build wrote under 205 (receipts keyed by sender, origins without a digest)", () => {
    const old = new Database(":memory:");
    try {
      migrate(old, ALL_MIGRATIONS.filter((m) => m.name < "206"));
      old.exec(`
        DROP TABLE queue_pull_receipts;
        CREATE TABLE queue_pull_receipts (local_qitem_id TEXT PRIMARY KEY, sender_entry TEXT NOT NULL, remote_qitem_id TEXT NOT NULL,
          digest TEXT NOT NULL, sender_host_id TEXT, accepted_at TEXT NOT NULL);
        CREATE UNIQUE INDEX idx_queue_pull_receipts_sender ON queue_pull_receipts(sender_host_id, remote_qitem_id) WHERE sender_host_id IS NOT NULL;
        CREATE INDEX idx_queue_pull_receipts_remote ON queue_pull_receipts(remote_qitem_id);
        CREATE TABLE queue_item_origins (qitem_id TEXT PRIMARY KEY, sender_host_id TEXT NOT NULL, recorded_at TEXT NOT NULL);
        INSERT INTO queue_pull_receipts VALUES ('qitem-l1', 'lan', 'qitem-r1', 'sha256:d', 'host-a', '2026-11-30T10:00:00Z');
        INSERT INTO queue_item_origins VALUES ('qitem-p1', 'host-a', '2026-11-30T10:00:00Z');
      `);
      migrate(old, ALL_MIGRATIONS);
      expect(getPullReceipt(old, "host-a", "qitem-r1")).toMatchObject({ localQitemId: "qitem-l1" });
      expect(old.prepare("SELECT * FROM queue_item_origins").all()).toEqual([
        { qitem_id: "qitem-p1", sender_host_id: "host-a", digest: null, recorded_at: "2026-11-30T10:00:00Z" },
      ]);
    } finally {
      old.close();
    }
  });
});
