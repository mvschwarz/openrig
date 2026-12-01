// #3269: the daemon side of queue pull, beyond the domain and route basics.
// - The listing pages with an `after` cursor, so rows a receiver keeps refusing can't hide newer ones.
// - An accepted stage keeps only ids, endpoints, digest and times: its content isn't held outside the queue's erasure.
// - A pulled replyTo names the sender's own id: it maps through this entry's receipts, or it's dropped and named.
// - A pulled evidenceRef is recorded with an empty root grant, so it never reads a file on this host.
// - The accept route checks each field's type, the source, the return route and the tags this host reserves.
// - A handoff (any write but create) to a pull-delivered host is refused before anything is written, never pushed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { eraseQueue } from "../src/domain/queue-erasure.js";
import { RETURN_ROUTE_NOT_CARRIED_TAG } from "../src/domain/return-route.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import {
  ackStagedPulls, listStagedPulls, pullPayloadDigest, resolvePulledReference, stagePull, stagedPullGroups, type StagedPullPayload,
} from "../src/domain/queue-pull.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LOCAL = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };

const SENDER_REGISTRY: HostRegistry = {
  hosts: [{ id: "relay-b", hostId: "host-relay", transport: "http", url: "http://relay-b:7433", queue_delivery: "pull" }],
  pullReceivers: [{ id: "laptop", hostId: "host-laptop", queue_delivery: "pull" }],
};
const LAPTOP_REGISTRY: HostRegistry = {
  hosts: [
    { id: "dell", hostId: "host-sender", transport: "ssh", target: "dell.local", queue_pull: true },
    { id: "other", transport: "ssh", target: "other.local", queue_pull: true },
  ],
};

interface Side { db: Database.Database; repo: QueueRepository; app: Hono; fetchSpy: ReturnType<typeof vi.fn> }

function makeSide(registry: HostRegistry, bindings: Record<string, { hostId: string; observedUrl?: string }> = {}): Side {
  const db = new Database(":memory:");
  migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
  const fetchSpy = vi.fn(async () => new Response("{}", { status: 201, headers: { "Content-Type": "application/json" } }));
  const app = new Hono();
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (k: string, v: unknown) => void;
    set("eventBus", bus);
    set("queueRepo", repo);
    set("db", db);
    set("hostRegistryLoader", () => ({ ok: true, registry }));
    set("hostBindingsLoader", () => ({ version: 1, bindings }));
    set("remoteFetchImpl", fetchSpy);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  return { db, repo, app, fetchSpy };
}

async function as<T>(hostId: string, fn: () => T | Promise<T>): Promise<T> {
  setSelfHostId(hostId);
  try { return await fn(); } finally { setSelfHostId(null); }
}

const payloadFor = (create: Record<string, unknown>): StagedPullPayload => ({ create, carriedProvenance: "transport:v1" });
const BASE = { sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", nudge: false };

let sender: Side;
let laptop: Side;
beforeEach(() => {
  sender = makeSide(SENDER_REGISTRY);
  laptop = makeSide(LAPTOP_REGISTRY);
});
afterEach(async () => {
  setSelfHostId(null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  sender.db.close();
  laptop.db.close();
});

function accept(entry: string, remoteId: string, create: Record<string, unknown>) {
  const payload = payloadFor(create);
  return as("host-laptop", () => laptop.app.request("/api/queue/pull/accept", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ entry, senderHostId: "host-sender", item: { qitemId: remoteId, digest: pullPayloadDigest(payload), payload } }),
  }, LOCAL));
}

describe("listing pages with an after cursor", () => {
  const stageAt = (id: string, at: string) => stagePull(sender.db, { qitemId: id, receiver: "laptop", payload: payloadFor({ ...BASE, qitemId: id }), now: new Date(at) });

  it("domain: a full page names nextAfter; the next page starts after it; the last page names none", () => {
    stageAt("qitem-a", "2026-11-30T10:00:00Z");
    stageAt("qitem-b", "2026-11-30T10:00:00Z");
    stageAt("qitem-c", "2026-11-30T10:01:00Z");
    const first = listStagedPulls(sender.db, { receiver: "laptop", limit: 2 });
    expect(first.items.map((i) => i.qitemId)).toEqual(["qitem-a", "qitem-b"]);
    expect(first.nextAfter).toBe("qitem-b");
    const second = listStagedPulls(sender.db, { receiver: "laptop", limit: 2, after: "qitem-b" });
    expect(second.items.map((i) => i.qitemId)).toEqual(["qitem-c"]);
    expect(second.nextAfter).toBeNull();
  });

  it("route: after= reaches rows behind a full page of refused ones; an unknown cursor is 400", async () => {
    for (let i = 0; i < 3; i += 1) stageAt(`qitem-old-${i}`, `2026-11-30T10:00:0${i}Z`);
    stageAt("qitem-new", "2026-11-30T11:00:00Z");
    const page1 = await as("host-sender", () => sender.app.request("/api/queue/pull/staged?for=laptop&limit=3", {}, LOCAL));
    const body1 = await page1.json() as { items: Array<{ qitemId: string }>; nextAfter: string | null };
    expect(body1.items.map((i) => i.qitemId)).not.toContain("qitem-new");
    expect(body1.nextAfter).toBe("qitem-old-2");
    const page2 = await as("host-sender", () => sender.app.request(`/api/queue/pull/staged?for=laptop&limit=3&after=${body1.nextAfter}`, {}, LOCAL));
    const body2 = await page2.json() as { items: Array<{ qitemId: string }>; nextAfter: string | null };
    expect(body2.items.map((i) => i.qitemId)).toEqual(["qitem-new"]);
    expect(body2.nextAfter).toBeNull();
    const bad = await as("host-sender", () => sender.app.request("/api/queue/pull/staged?for=laptop&after=qitem-never", {}, LOCAL));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: "pull_cursor_unknown" });
  });
});

describe("an accepted stage keeps no content", () => {
  it("ack scrubs the payload to the endpoints; a repeat ack with the same digest still says already-accepted", () => {
    const payload = payloadFor({ ...BASE, qitemId: "qitem-s", humanDetail: "private detail", tags: ["secret-tag"], evidenceRef: "/srv/x" });
    const { item } = stagePull(sender.db, { qitemId: "qitem-s", receiver: "laptop", payload });
    expect(ackStagedPulls(sender.db, "laptop", [{ qitemId: "qitem-s", digest: item.digest, localQitemId: "qitem-local" }])[0]!.outcome).toBe("accepted");
    const raw = (sender.db.prepare("SELECT payload, digest FROM queue_pull_staged WHERE qitem_id = 'qitem-s'").get() as { payload: string; digest: string });
    expect(raw.payload).not.toMatch(/do the thing|private detail|secret-tag|\/srv\/x/);
    expect(JSON.parse(raw.payload)).toEqual({ create: { sourceSession: BASE.sourceSession, destinationSession: BASE.destinationSession }, carriedProvenance: null, scrubbed: true });
    expect(raw.digest).toBe(item.digest);
    expect(ackStagedPulls(sender.db, "laptop", [{ qitemId: "qitem-s", digest: item.digest }])[0]!.outcome).toBe("already-accepted");
    expect(listStagedPulls(sender.db, { receiver: "laptop", state: "accepted" }).items[0]).toMatchObject({ qitemId: "qitem-s", acceptedLocalQitemId: "qitem-local", summary: null });
  });
});

describe("a pulled replyTo maps through this entry's receipts", () => {
  it("domain: a remote id maps to its local row; this entry's own local id stays; anything else is null", async () => {
    const parent = await (await accept("dell", "qitem-parent", { ...BASE, qitemId: "qitem-parent" })).json() as { localQitemId: string };
    expect(resolvePulledReference(laptop.db, "dell", "qitem-parent", "host-sender")).toBe(parent.localQitemId);
    expect(resolvePulledReference(laptop.db, "dell", parent.localQitemId, "host-sender")).toBe(parent.localQitemId);
    expect(resolvePulledReference(laptop.db, "other", "qitem-parent", "host-sender")).toBeNull();
    // The same entry pointed at another sender since: its receipts don't answer for that sender.
    expect(resolvePulledReference(laptop.db, "dell", "qitem-parent", "host-other")).toBeNull();
    expect(resolvePulledReference(laptop.db, "dell", "qitem-parent", null)).toBeNull();
    // A local row with the sender's id that this entry never delivered is never the parent.
    await laptop.repo.create({ qitemId: "qitem-unrelated", sourceSession: "x@y", destinationSession: "dev@rig-b", body: "b", nudge: false });
    expect(resolvePulledReference(laptop.db, "dell", "qitem-unrelated", "host-sender")).toBeNull();
  });

  it("route: an unresolved replyTo is dropped and named in a tag; the row is still accepted", async () => {
    await laptop.repo.create({ qitemId: "qitem-same-id", sourceSession: "x@y", destinationSession: "dev@rig-b", body: "b", nudge: false });
    const res = await accept("dell", "qitem-child", { ...BASE, qitemId: "qitem-child", replyTo: "qitem-same-id" });
    expect(res.status).toBe(200);
    const json = await res.json() as { localQitemId: string };
    const row = laptop.repo.getById(json.localQitemId)!;
    expect(row.replyTo ?? null).toBeNull();
    expect(row.tags).toContain("pull-reply-to-unresolved:qitem-same-id");
  });
});

describe("accept checks what crossed from another host", () => {
  it("a pulled evidenceRef is kept with an empty root grant", async () => {
    const json = await (await accept("dell", "qitem-ev", { ...BASE, qitemId: "qitem-ev", evidenceRef: "/home/shared/report.md" })).json() as { localQitemId: string };
    const raw = laptop.db.prepare("SELECT evidence_ref, evidence_ref_roots FROM queue_items WHERE qitem_id = ?").get(json.localQitemId) as { evidence_ref: string; evidence_ref_roots: string | null };
    expect(raw.evidence_ref).toBe("/home/shared/report.md");
    expect(JSON.parse(raw.evidence_ref_roots ?? "null")).toEqual([]);
  });

  it.each([
    ["a blank source", { sourceSession: "" }, "sourceSession"],
    ["a missing source", { sourceSession: undefined }, "sourceSession"],
    ["a source with four parts", { sourceSession: "a@b@c@d" }, "sourceSession"],
    ["a non-string priority", { priority: 3 }, "priority"],
    ["tags that are not strings", { tags: ["ok", 7] }, "tags"],
    ["a non-boolean nudge", { nudge: "yes" }, "nudge"],
    ["an unknown humanIntent", { humanIntent: "maybe" }, "humanIntent"],
  ])("%s is refused (400 pull_payload_invalid), with no row and no receipt", async (_label, over, field) => {
    const res = await accept("dell", "qitem-bad", { ...BASE, qitemId: "qitem-bad", ...over });
    expect(res.status).toBe(400);
    const json = await res.json() as { error: string; message: string };
    expect(json.error).toBe("pull_payload_invalid");
    expect(json.message).toContain(field);
    expect((laptop.db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c).toBe(0);
    expect((laptop.db.prepare("SELECT COUNT(*) c FROM queue_pull_receipts").get() as { c: number }).c).toBe(0);
  });

  it("a bare source, which staging keeps, is accepted as sent and tagged with the entry", async () => {
    const res = await accept("dell", "qitem-bare", { ...BASE, qitemId: "qitem-bare", sourceSession: "orch" });
    expect(res.status).toBe(200);
    const json = await res.json() as { outcome: string; localQitemId: string };
    expect(json.outcome).toBe("accepted");
    const row = laptop.repo.getById(json.localQitemId)!;
    expect(row.sourceSession).toBe("orch");
    expect(row.tags).toEqual(expect.arrayContaining(["pulled-from:dell", "pull-remote-id:qitem-bare"]));
  });

  it("tags this host reserves are dropped from the sender's list; the real ones are added here", async () => {
    const json = await (await accept("dell", "qitem-tags", {
      ...BASE, qitemId: "qitem-tags",
      tags: ["keep-me", "pulled-from:spoofed", "pull-remote-id:spoofed", "pull-sender-host:spoofed", "pull-sender-mismatch",
        "pull-reply-to-unresolved:x", "stuck-sweep-finding", "stuck-sweep:pull-wait:a~>b"],
    })).json() as { localQitemId: string };
    const tags = laptop.repo.getById(json.localQitemId)!.tags ?? [];
    expect(tags).toContain("keep-me");
    expect(tags.filter((t) => t.startsWith("pulled-from:"))).toEqual(["pulled-from:dell"]);
    expect(tags.filter((t) => t.startsWith("pull-remote-id:"))).toEqual(["pull-remote-id:qitem-tags"]);
    expect(tags.filter((t) => t.startsWith("pull-sender-host:"))).toEqual(["pull-sender-host:host-sender"]);
    expect(tags).not.toContain("pull-sender-mismatch");
    expect(tags.some((t) => t.startsWith("stuck-sweep") || t.startsWith("pull-reply-to-unresolved:"))).toBe(false);
  });

  it("a carried return route that is not a queue address is dropped and marked not carried", async () => {
    const json = await (await accept("dell", "qitem-route", { ...BASE, qitemId: "qitem-route", returnRoute: "not an address", returnRouteBasis: "named" })).json() as { localQitemId: string };
    const row = laptop.repo.getById(json.localQitemId)!;
    expect(row.returnRoute ?? null).toBeNull();
    // The exact marker: the always-added pull-remote-id tag also contains "route".
    expect(row.tags).toContain(RETURN_ROUTE_NOT_CARRIED_TAG);
  });

  it("a carried return route that is a queue address is attributed to the entry", async () => {
    const json = await (await accept("dell", "qitem-route-ok", { ...BASE, qitemId: "qitem-route-ok", returnRoute: "lead@rig-a@host-sender", returnRouteBasis: "named" })).json() as { localQitemId: string };
    expect(laptop.repo.getById(json.localQitemId)!.returnRoute).toBe("lead@rig-a@dell");
  });
});

describe("writes other than create to a pull-delivered host", () => {
  it("create through a learned binding to a pull-delivered http entry is staged, not pushed", async () => {
    const bound = makeSide(SENDER_REGISTRY, { "relay-b": { hostId: "host-relay-learned", observedUrl: "http://relay-b:7433" } });
    try {
      const res = await as("host-sender", () => bound.app.request("/api/queue/create", {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a" },
        body: JSON.stringify({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "b", hostId: "host-relay-learned" }),
      }));
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({ staged: true, receiver: "relay-b", state: "awaiting-pull" });
      expect(bound.fetchSpy).not.toHaveBeenCalled();
    } finally {
      bound.db.close();
    }
  });

  it.each([["an address-less pull receiver", "laptop"], ["an http entry with queue_delivery: pull", "relay-b"]])(
    "a handoff to %s is refused before anything is written, with a pull-delivery reason",
    async (_label, hostId) => {
      const row = await sender.repo.create({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "b", nudge: false });
      sender.repo.claim({ qitemId: row.qitemId, destinationSession: "dev@rig-a" });
      const res = await as("host-sender", () => sender.app.request(`/api/queue/${row.qitemId}/handoff`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dev@rig-a" },
        body: JSON.stringify({ toSession: "lead@rig-b", hostId, nudge: false }),
      }));
      expect(sender.fetchSpy).not.toHaveBeenCalled();
      expect(res.status).toBe(502);
      expect(await res.json()).toMatchObject({ failureClass: "unsupported-transport", detail: expect.stringMatching(/receives queue rows by pull/) });
      expect(sender.repo.getById(row.qitemId)!.state).toBe("in-progress");
    },
  );
});

// #3269: receiving side checks.
describe("a retried create keeps its identity across a change of delivery mode", () => {
  it("sender: an id already staged answers with its stage after the entry stops receiving by pull; nothing is pushed", async () => {
    const registry: HostRegistry = {
      hosts: [{ id: "relay-b", transport: "http", url: "http://relay-b:7433", queue_delivery: "pull" }],
      pullReceivers: [],
    };
    const side = makeSide(registry);
    try {
      const send = () => as("host-sender", () => side.app.request("/api/queue/create", {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a" },
        body: JSON.stringify({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "b", hostId: "relay-b", qitemId: "qitem-mode" }),
      }));
      expect((await send()).status).toBe(202);
      delete (registry.hosts[0] as { queue_delivery?: string }).queue_delivery; // the operator clears pull
      const retry = await send();
      expect(retry.status).toBe(202);
      expect(await retry.json()).toMatchObject({ qitemId: "qitem-mode", staged: true, receiver: "relay-b" });
      expect(side.fetchSpy).not.toHaveBeenCalled();
    } finally {
      side.db.close();
    }
  });

  it("sender: an id staged for one host and retried to another is qitem_id_reuse, never pushed", async () => {
    const registry: HostRegistry = {
      hosts: [{ id: "other-http", transport: "http", url: "http://other:7433" }],
      pullReceivers: [{ id: "laptop", queue_delivery: "pull" }],
    };
    const side = makeSide(registry);
    try {
      const send = (hostId: string) => as("host-sender", () => side.app.request("/api/queue/create", {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a" },
        body: JSON.stringify({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "b", hostId, qitemId: "qitem-two" }),
      }));
      expect((await send("laptop")).status).toBe(202);
      const other = await send("other-http");
      expect(other.status).toBe(409);
      expect(await other.json()).toMatchObject({ error: "qitem_id_reuse" });
      expect(side.fetchSpy).not.toHaveBeenCalled();
    } finally {
      side.db.close();
    }
  });

  it("a genuine push, then the same item pulled, ends as a reported conflict; no second row", async () => {
    await laptop.repo.create({ qitemId: "qitem-pushed", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", nudge: false });
    for (let n = 0; n < 2; n += 1) {
      const res = await accept("dell", "qitem-pushed", { ...BASE, qitemId: "qitem-pushed" });
      expect(res.status).toBe(409);
      const json = await res.json() as { outcome: string; localQitemId: string; message: string };
      expect(json).toMatchObject({ outcome: "conflict", localQitemId: "qitem-pushed" });
      // The reason the pull report shows for the item.
      expect(json.message).toBe("a row with id qitem-pushed already exists here and may be this same item, delivered earlier by push. "
        + "This host keeps no record of which daemon sent a push, so it can't tell, and it makes no second row. "
        + "If it is the same work, it is already here as qitem-pushed; it is not acknowledged and stays staged on the sender");
    }
    expect((laptop.db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c).toBe(1);
    expect((laptop.db.prepare("SELECT COUNT(*) c FROM queue_pull_receipts").get() as { c: number }).c).toBe(0);
  });

  it("receiver: a row with the same id from another host is unrelated work: the pulled item gets its own row", async () => {
    // Only a row that may be this item's (from the host this pull came from, or not proven unrelated) blocks the id here.
    await laptop.repo.create({ qitemId: "qitem-shared", sourceSession: "orch@rig-a@host-elsewhere", destinationSession: "dev@rig-b", body: "x", nudge: false });
    const res = await accept("dell", "qitem-shared", { ...BASE, qitemId: "qitem-shared" });
    expect(res.status).toBe(200);
    const json = await res.json() as { outcome: string; localQitemId: string };
    expect(json.outcome).toBe("accepted");
    expect(json.localQitemId).not.toBe("qitem-shared");
    expect(laptop.repo.getById("qitem-shared")!.body).toBe("x");
    expect((laptop.db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c).toBe(2);
  });
});

describe("listing order and cursor scope", () => {
  it("rows staged in the same millisecond list in the order they were staged, whatever their ids", () => {
    const at = new Date("2026-11-30T12:00:00.000Z");
    for (const id of ["qitem-z-parent", "qitem-a-child"]) stagePull(sender.db, { qitemId: id, receiver: "laptop", payload: payloadFor({ ...BASE, qitemId: id }), now: at });
    expect(listStagedPulls(sender.db, { receiver: "laptop" }).items.map((i) => i.qitemId)).toEqual(["qitem-z-parent", "qitem-a-child"]);
  });

  it("a cursor staged for another receiver is pull_cursor_unknown", () => {
    stagePull(sender.db, { qitemId: "qitem-for-relay", receiver: "relay-b", payload: payloadFor({ ...BASE, qitemId: "qitem-for-relay" }) });
    expect(() => listStagedPulls(sender.db, { receiver: "laptop", after: "qitem-for-relay" })).toThrow(/pull_cursor_unknown|no row/);
  });
});

describe("a pulled lineage names this host's rows only through receipts", () => {
  it("chainOfRecord maps a sender id with a receipt to its local row and qualifies any other id by the entry", async () => {
    const parent = await (await accept("dell", "qitem-chain-parent", { ...BASE, qitemId: "qitem-chain-parent" })).json() as { localQitemId: string };
    await laptop.repo.create({ qitemId: "qitem-local-lookalike", sourceSession: "x@y", destinationSession: "dev@rig-b", body: "b", nudge: false });
    const json = await (await accept("dell", "qitem-chain-child", {
      ...BASE, qitemId: "qitem-chain-child", chainOfRecord: ["qitem-chain-parent", "qitem-local-lookalike", "fallback-from:x@y"],
    })).json() as { localQitemId: string };
    expect(laptop.repo.getById(json.localQitemId)!.chainOfRecord).toEqual([
      parent.localQitemId, "pulled:dell:qitem-local-lookalike", "pulled:dell:fallback-from:x@y",
    ]);
  });
});

// #3269: a pushed row is never tied to a pulled item; one that may be the same item is a conflict.
describe("a row pushed earlier is never matched to a pulled item", () => {
  const otherAccept = (remoteId: string, create: Record<string, unknown>) => {
    const payload = payloadFor(create);
    return as("host-laptop", () => laptop.app.request("/api/queue/pull/accept", {
      method: "POST", headers: { "Content-Type": "application/json" },
      // "other" declares no hostId, and reports the same id as dell's sender.
      body: JSON.stringify({ entry: "other", senderHostId: "host-sender", item: { qitemId: remoteId, digest: pullPayloadDigest(payload), payload } }),
    }, LOCAL));
  };

  const conflictWithNothingWritten = async (res: Response, rowsBefore: number) => {
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ outcome: "conflict" });
    expect((laptop.db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c).toBe(rowsBefore);
    expect((laptop.db.prepare("SELECT COUNT(*) c FROM queue_pull_receipts").get() as { c: number }).c).toBe(0);
  };

  it("another entry that reports the same sender id, with a different seat and body: a conflict, no receipt to the pushed row", async () => {
    await laptop.repo.create({ qitemId: "job-1", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "A's work", nudge: false });
    await conflictWithNothingWritten(await otherAccept("job-1", { ...BASE, sourceSession: "lead@rig-z@host-sender", body: "B's different work", qitemId: "job-1" }), 1);
    expect(resolvePulledReference(laptop.db, "other", "job-1", "host-sender")).toBeNull();
  });

  it("an entry with no declared hostId, the same reported id, seat, destination and body, is still not matched", async () => {
    // A pushed row is never adopted, whatever the entry declares or the sender reports.
    await laptop.repo.create({ qitemId: "job-4", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", nudge: false });
    await conflictWithNothingWritten(await otherAccept("job-4", { ...BASE, qitemId: "job-4" }), 1);
  });

  it("the declared entry with another source seat under the same id: a conflict", async () => {
    await laptop.repo.create({ qitemId: "job-2", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", nudge: false });
    await conflictWithNothingWritten(await accept("dell", "job-2", { ...BASE, sourceSession: "lead@rig-z@host-sender", qitemId: "job-2" }), 1);
  });

  it("the declared entry, same seat and body, another destination: a conflict", async () => {
    await laptop.repo.create({ qitemId: "job-5", sourceSession: "orch@rig-a@host-sender", destinationSession: "qa@rig-b", body: "do the thing", nudge: false });
    await conflictWithNothingWritten(await accept("dell", "job-5", { ...BASE, qitemId: "job-5" }), 1);
  });

  it("a pushed row another entry's receipt already owns: a conflict for this entry", async () => {
    await laptop.repo.create({ qitemId: "job-6", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", nudge: false });
    laptop.db.prepare(`INSERT INTO queue_pull_receipts (sender_entry, remote_qitem_id, local_qitem_id, digest, sender_host_id, accepted_at)
      VALUES ('other', 'job-6-elsewhere', 'job-6', 'sha256:x', NULL, '2026-11-30T00:00:00Z')`).run();
    const res = await accept("dell", "job-6", { ...BASE, qitemId: "job-6" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ outcome: "conflict", localQitemId: "job-6" });
    expect((laptop.db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c).toBe(1);
  });

  it("a pulled source that names a third host is not the declared sender's push: a conflict", async () => {
    await laptop.repo.create({ qitemId: "job-7", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", nudge: false });
    await conflictWithNothingWritten(await accept("dell", "job-7", { ...BASE, sourceSession: "orch@rig-a@host-third", qitemId: "job-7" }), 1);
  });

  // PR 4235 item 2: the earlier push is compared with the source as the sender sent it, not with the attribution shown here.
  it("a two-part source (member@rig) from the sender is attributed to the entry, but never adopted as the declared sender's push: a conflict", async () => {
    await laptop.repo.create({ qitemId: "job-8", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", nudge: false });
    // attributeToEntry shows orch@rig-a as orch@rig-a@dell; the comparison uses the source as sent, and the row may be this item.
    await conflictWithNothingWritten(await accept("dell", "job-8", { ...BASE, sourceSession: "orch@rig-a", qitemId: "job-8" }), 1);
  });

  it("a source whose host part equals the entry name is that host's claim, never the declared sender's push: a conflict", async () => {
    await laptop.repo.create({ qitemId: "job-9", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", nudge: false });
    await conflictWithNothingWritten(await accept("dell", "job-9", { ...BASE, sourceSession: "orch@rig-a@dell", qitemId: "job-9" }), 1);
  });

  it("the same original source, declared and reported host, destination and body: still a conflict, never adopted", async () => {
    await laptop.repo.create({ qitemId: "job-10", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", nudge: false });
    await conflictWithNothingWritten(await accept("dell", "job-10", { ...BASE, qitemId: "job-10" }), 1);
    expect(resolvePulledReference(laptop.db, "dell", "job-10", "host-sender")).toBeNull();
  });

  it("the declared entry, same seat and destination, but a different body is a conflict: not acknowledged, no second row", async () => {
    await laptop.repo.create({ qitemId: "job-3", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "first words", nudge: false });
    const res = await accept("dell", "job-3", { ...BASE, body: "other words", qitemId: "job-3" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ outcome: "conflict", localQitemId: "job-3" });
    expect((laptop.db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c).toBe(1);
    expect((laptop.db.prepare("SELECT COUNT(*) c FROM queue_pull_receipts").get() as { c: number }).c).toBe(0);
  });
});

// #3269: an id this host already holds, by push, by pull or as erased, is never a
// second row by the other transport; a row that may be the same item is a conflict that stays staged.
describe("one item across both transports, and erasure", () => {
  // As a forwarding daemon sends it: the relay header names the host that pushed it (by default the source's host;
  // null sends none).
  const push = (qitemId: string, over: Record<string, unknown> = {}, relay?: string | null) => {
    const source = String(over.sourceSession ?? "orch@rig-a@host-sender");
    const relayedBy = relay === undefined ? source.split("@")[2] : relay;
    return as("host-laptop", () => laptop.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": source, ...(relayedBy ? { "X-OpenRig-Relay": relayedBy } : {}) },
      // A forward always carries the cross-host tag.
      body: JSON.stringify({ sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", nudge: false, tags: ["cross-host"], qitemId, ...over }),
    }));
  };
  const rows = () => (laptop.db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c;

  it("a late push from the same origin of an id already accepted by pull (declared hostId) is refused, nothing written", async () => {
    const pulled = await (await accept("dell", "qitem-late", { ...BASE, qitemId: "qitem-late" })).json() as { outcome: string; localQitemId: string };
    expect(pulled.outcome).toBe("accepted");
    const late = await push("qitem-late");
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: "pull_receipt_conflict" });
    expect(rows()).toBe(1);
  });

  it("no declared hostId: a late push from the host the sender reported is refused too", async () => {
    const payload = payloadFor({ ...BASE, qitemId: "qitem-late-2" });
    const pulled = await (await as("host-laptop", () => laptop.app.request("/api/queue/pull/accept", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry: "other", senderHostId: "host-sender", item: { qitemId: "qitem-late-2", digest: pullPayloadDigest(payload), payload } }),
    }, LOCAL))).json() as { outcome: string };
    expect(pulled.outcome).toBe("accepted");
    expect((await push("qitem-late-2")).status).toBe(409);
    expect(rows()).toBe(1);
  });

  // PR 4235 item 1: the checks ask whether this origin's item already arrived; unrelated work keeps its own id.
  it("pull, then a push of the same id from a host that never opted in: the push makes its own row", async () => {
    expect((await (await accept("dell", "qitem-o1", { ...BASE, qitemId: "qitem-o1" })).json() as { outcome: string }).outcome).toBe("accepted");
    const res = await push("qitem-o1", { sourceSession: "orch@rig-a@host-elsewhere" });
    expect(res.status).toBe(201);
    expect(laptop.repo.getById("qitem-o1")!.sourceSession).toBe("orch@rig-a@host-elsewhere");
    expect(rows()).toBe(2);
  });

  it("pull, then a local create with the same id: the create makes its own row", async () => {
    expect((await (await accept("dell", "qitem-o2", { ...BASE, qitemId: "qitem-o2" })).json() as { outcome: string }).outcome).toBe("accepted");
    const res = await as("host-laptop", () => laptop.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a" },
      body: JSON.stringify({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "local work", nudge: false, qitemId: "qitem-o2" }),
    }, LOCAL));
    expect(res.status).toBe(201);
    expect(laptop.repo.getById("qitem-o2")!.body).toBe("local work");
    expect(rows()).toBe(2);
  });

  it("a push from another host, then a pull of the same id: the pulled item gets its own row", async () => {
    expect((await push("qitem-o3", { sourceSession: "orch@rig-a@host-elsewhere" })).status).toBe(201);
    const pulled = await (await accept("dell", "qitem-o3", { ...BASE, qitemId: "qitem-o3" })).json() as { outcome: string; localQitemId: string };
    expect(pulled.outcome).toBe("accepted");
    expect(pulled.localQitemId).not.toBe("qitem-o3");
    expect(rows()).toBe(2);
  });

  const localCreate = (qitemId: string, headers: Record<string, string>) => as("host-laptop", () => laptop.app.request("/api/queue/create", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "local work", nudge: false, qitemId }),
  }, LOCAL));

  it("a local create with the same member and rig, then a pull of the same id: a conflict, one row (a row with no host isn't proven local)", async () => {
    expect((await localCreate("qitem-o4", { "X-OpenRig-Session": "orch@rig-a" })).status).toBe(201);
    const res = await accept("dell", "qitem-o4", { ...BASE, qitemId: "qitem-o4" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ outcome: "conflict", localQitemId: "qitem-o4" });
    expect(rows()).toBe(1);
  });

  it("a remote client's direct create (sender header, no relay), then the same seat's item pulled: a conflict, one row", async () => {
    // A direct create records the same identity as a local one, so the row can't be told apart from a local create.
    expect((await push("qitem-d1", { sourceSession: "orch@rig-a", tags: [] }, null)).status).toBe(201);
    const res = await accept("dell", "qitem-d1", { ...BASE, qitemId: "qitem-d1" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ outcome: "conflict", localQitemId: "qitem-d1" });
    expect(rows()).toBe(1);
  });

  it("a local create with another member and rig, then a pull of the same id: the pulled item gets its own row", async () => {
    expect((await as("host-laptop", () => laptop.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "lead@rig-z" },
      body: JSON.stringify({ sourceSession: "lead@rig-z", destinationSession: "dev@rig-b", body: "local work", nudge: false, qitemId: "qitem-o4h" }),
    }, LOCAL))).status).toBe(201);
    const pulled = await (await accept("dell", "qitem-o4h", { ...BASE, qitemId: "qitem-o4h" })).json() as { outcome: string; localQitemId: string };
    expect(pulled.outcome).toBe("accepted");
    expect(rows()).toBe(2);
  });

  it("a row whose origin isn't proven (a bare body claim, same member and rig), then a pull: a conflict, one row", async () => {
    expect((await localCreate("qitem-o4b", {})).status).toBe(201);
    const res = await accept("dell", "qitem-o4b", { ...BASE, qitemId: "qitem-o4b" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ outcome: "conflict", localQitemId: "qitem-o4b" });
    expect(rows()).toBe(1);
  });

  it("a pull, then a bare body claim over loopback with the same id: refused (origin unknown)", async () => {
    expect((await (await accept("dell", "qitem-o4c", { ...BASE, qitemId: "qitem-o4c" })).json() as { outcome: string }).outcome).toBe("accepted");
    expect((await localCreate("qitem-o4c", {})).status).toBe(409);
    expect(rows()).toBe(1);
  });

  it("a pull, then the same seat's create on this machine marked origin-unknown: refused, one row", async () => {
    expect((await (await accept("dell", "qitem-o4f", { ...BASE, qitemId: "qitem-o4f" })).json() as { outcome: string }).outcome).toBe("accepted");
    const res = await localCreate("qitem-o4f", { "X-OpenRig-Session": "orch@rig-a", "X-OpenRig-Origin-Unknown": "true" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "pull_receipt_conflict" });
    expect(rows()).toBe(1);
    // The same create without the marker, under the same id, is a proven local create and keeps its own id.
    expect((await localCreate("qitem-o4f", { "X-OpenRig-Session": "orch@rig-a" })).status).toBe(201);
    expect(rows()).toBe(2);
  });

  it("a receipt answers only for the sender that reported the same id: after the entry points at another host, the same id and payload is a conflict", async () => {
    expect((await (await acceptFrom("dell", "qitem-s1", { ...BASE, sourceSession: "orch", qitemId: "qitem-s1" }, "host-sender")).json() as { outcome: string }).outcome).toBe("accepted");
    // The same sender listing it again (a lost acknowledgement) is still already accepted.
    expect(await (await acceptFrom("dell", "qitem-s1", { ...BASE, sourceSession: "orch", qitemId: "qitem-s1" }, "host-sender")).json()).toMatchObject({ outcome: "already-accepted" });
    for (const other of ["host-new", null]) {
      const res = await acceptFrom("dell", "qitem-s1", { ...BASE, sourceSession: "orch", qitemId: "qitem-s1" }, other as string);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ outcome: "conflict", message: expect.stringMatching(/can't be told to be the same item/) });
    }
    expect(rows()).toBe(1);
  });

  it("a replyTo maps through receipts from the same sender only; another sender's is unresolved and tagged", async () => {
    const parent = await (await acceptFrom("dell", "qitem-s2", { ...BASE, qitemId: "qitem-s2" }, "host-sender")).json() as { localQitemId: string };
    const child = await (await acceptFrom("dell", "qitem-s3", { ...BASE, sourceSession: "orch@rig-a@host-new", qitemId: "qitem-s3", replyTo: "qitem-s2" }, "host-new")).json() as { localQitemId: string };
    const row = laptop.repo.getById(child.localQitemId)!;
    expect(row.replyTo ?? null).not.toBe(parent.localQitemId);
    expect(row.tags).toContain("pull-reply-to-unresolved:qitem-s2");
  });

  it("a sender that reports no host id can't prove it is the same sender: relisting its accepted item is a conflict", async () => {
    expect((await (await acceptFrom("dell", "qitem-s5", { ...BASE, qitemId: "qitem-s5" }, null as unknown as string)).json() as { outcome: string }).outcome).toBe("accepted");
    const again = await acceptFrom("dell", "qitem-s5", { ...BASE, qitemId: "qitem-s5" }, null as unknown as string);
    expect(again.status).toBe(409);
    expect(rows()).toBe(1);
  });

  it("a relayed create marked origin-unknown whose source names a host: still checked against every receipt", async () => {
    expect((await (await accept("dell", "qitem-s4", { ...BASE, qitemId: "qitem-s4" })).json() as { outcome: string }).outcome).toBe("accepted");
    const res = await as("host-laptop", () => laptop.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a@host-elsewhere",
        "X-OpenRig-Relay": "host-elsewhere", "X-OpenRig-Origin-Unknown": "true" },
      body: JSON.stringify({ sourceSession: "orch@rig-a@host-elsewhere", destinationSession: "dev@rig-b", body: "do the thing", nudge: false, qitemId: "qitem-s4", tags: ["cross-host"] }),
    }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "pull_receipt_conflict" });
    expect(rows()).toBe(1);
  });

  it("a pull, then a relayed push whose source names no host (it may have started elsewhere): refused", async () => {
    expect((await (await acceptFrom("other", "qitem-o4e", { ...BASE, sourceSession: "orch@rig-a@host-third", qitemId: "qitem-o4e" }, "host-third")).json() as { outcome: string }).outcome).toBe("accepted");
    expect((await push("qitem-o4e", { sourceSession: "orch" }, "host-elsewhere")).status).toBe(409);
    expect((await push("qitem-o4e", { sourceSession: "orch@rig-a@host-elsewhere" })).status).toBe(201);
    expect(rows()).toBe(2);
  });

  it("the declared sender's push is not adopted when the pull's sender reports no id: a conflict, one row", async () => {
    expect((await push("qitem-o4d")).status).toBe(201);
    const res = await acceptFrom("dell", "qitem-o4d", { ...BASE, qitemId: "qitem-o4d" }, null as unknown as string);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ outcome: "conflict", localQitemId: "qitem-o4d" });
    expect(rows()).toBe(1);
  });

  it("a lost acknowledgement: the same item listed again is already accepted, one row", async () => {
    const first = await (await accept("dell", "qitem-o5", { ...BASE, qitemId: "qitem-o5" })).json() as { outcome: string; localQitemId: string };
    const again = await (await accept("dell", "qitem-o5", { ...BASE, qitemId: "qitem-o5" })).json() as { outcome: string; localQitemId: string };
    expect(first.outcome).toBe("accepted");
    expect(again).toMatchObject({ outcome: "already-accepted", localQitemId: first.localQitemId });
    expect(rows()).toBe(1);
  });

  // A bare or third-host source names no sending host, so the same item is recognised by its source.
  const acceptFrom = (entry: string, remoteId: string, create: Record<string, unknown>, senderHostId: string) => {
    const payload = payloadFor(create);
    return as("host-laptop", () => laptop.app.request("/api/queue/pull/accept", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry, senderHostId, item: { qitemId: remoteId, digest: pullPayloadDigest(payload), payload } }),
    }, LOCAL));
  };

  it.each([
    ["a bare source", "orch"],
    ["a source naming a third host", "orch@rig-a@host-third"],
  ])("%s: pushed by the sender, then the same item pulled: a conflict, one row", async (_label, source) => {
    expect((await push("qitem-p1", { sourceSession: source }, "host-sender")).status).toBe(201);
    const res = await accept("dell", "qitem-p1", { ...BASE, sourceSession: source, qitemId: "qitem-p1" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ outcome: "conflict", localQitemId: "qitem-p1" });
    expect(rows()).toBe(1);
  });

  it.each([
    ["a bare source", "orch"],
    ["a source naming a third host", "orch@rig-a@host-third"],
  ])("%s: pulled, then the delayed push of the same item from the sender: refused, one row", async (_label, source) => {
    expect((await (await accept("dell", "qitem-p2", { ...BASE, sourceSession: source, qitemId: "qitem-p2" })).json() as { outcome: string }).outcome).toBe("accepted");
    const late = await push("qitem-p2", { sourceSession: source }, "host-sender");
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: "pull_receipt_conflict" });
    expect(rows()).toBe(1);
  });

  it("a push from another host with no relay header has an unknown origin: refused when the id was pulled", async () => {
    expect((await (await accept("dell", "qitem-p3", { ...BASE, qitemId: "qitem-p3" })).json() as { outcome: string }).outcome).toBe("accepted");
    expect((await push("qitem-p3", { sourceSession: "orch" }, null)).status).toBe(409);
    expect(rows()).toBe(1);
  });

  it("a receipt keeps the origin of its delivery; after the entry is repointed, the new host's own work keeps its id", async () => {
    expect((await (await accept("dell", "qitem-p4", { ...BASE, qitemId: "qitem-p4" })).json() as { outcome: string }).outcome).toBe("accepted");
    const dell = LAPTOP_REGISTRY.hosts[0] as { hostId?: string };
    dell.hostId = "host-new";
    try {
      const res = await push("qitem-p4", { sourceSession: "orch@rig-a@host-new", body: "other work" });
      expect(res.status).toBe(201);
      expect(rows()).toBe(2);
      // The old origin is still refused.
      expect((await push("qitem-p4")).status).toBe(409);
    } finally {
      dell.hostId = "host-sender";
    }
  });

  it("an entry that declares one host while its sender reports another: the delivery's origin is the reported one, both orders", async () => {
    // Pull first: the declared host's own push is unrelated work.
    expect((await (await acceptFrom("dell", "qitem-p5", { ...BASE, sourceSession: "orch@rig-a@host-b", qitemId: "qitem-p5" }, "host-b")).json() as { outcome: string }).outcome).toBe("accepted");
    expect((await push("qitem-p5", { body: "the declared host's own work" })).status).toBe(201);
    expect(rows()).toBe(2);
    // Push first: the pull from the reporting host is unrelated to the declared host's row.
    expect((await push("qitem-p6", { body: "the declared host's own work" })).status).toBe(201);
    const pulled = await (await acceptFrom("dell", "qitem-p6", { ...BASE, sourceSession: "orch@rig-a@host-b", qitemId: "qitem-p6" }, "host-b")).json() as { outcome: string; localQitemId: string };
    expect(pulled.outcome).toBe("accepted");
    expect(pulled.localQitemId).not.toBe("qitem-p6");
    expect(rows()).toBe(4);
  });

  it("pulled, then the delayed forward of the same create arrives over loopback with no relay header: refused, one row", async () => {
    expect((await (await accept("dell", "qitem-q1", { ...BASE, qitemId: "qitem-q1" })).json() as { outcome: string }).outcome).toBe("accepted");
    // A forward always carries the cross-host tag; with no relay header its origin is unknown, even from loopback.
    const late = await as("host-laptop", () => laptop.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...BASE, sourceSession: "orch@rig-a", qitemId: "qitem-q1", tags: ["cross-host", "from-host:sender-box"] }),
    }, LOCAL));
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: "pull_receipt_conflict" });
    expect(rows()).toBe(1);
  });

  it("pushed with a host id, then pulled after the sender lost it (no declared hostId): a conflict, one row", async () => {
    expect((await push("qitem-q2")).status).toBe(201);
    const res = await acceptFrom("other", "qitem-q2", { ...BASE, sourceSession: "orch@rig-a", qitemId: "qitem-q2" }, null as unknown as string);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ outcome: "conflict", localQitemId: "qitem-q2" });
    expect(rows()).toBe(1);
  });

  it("a sender that reports another id, keeping the declared host's actor, is never adopted: a conflict, nothing acknowledged", async () => {
    await laptop.repo.create({ qitemId: "qitem-q3", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", nudge: false });
    const res = await acceptFrom("dell", "qitem-q3", { ...BASE, qitemId: "qitem-q3" }, "host-b");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ outcome: "conflict", localQitemId: "qitem-q3" });
    expect((laptop.db.prepare("SELECT COUNT(*) c FROM queue_pull_receipts").get() as { c: number }).c).toBe(0);
    expect(rows()).toBe(1);
  });

  it("a receipt whose sender reported no id has no proven origin, so it refuses a late push from any host", async () => {
    expect((await (await acceptFrom("dell", "qitem-q5", { ...BASE, qitemId: "qitem-q5" }, null as unknown as string)).json() as { outcome: string }).outcome).toBe("accepted");
    expect((await push("qitem-q5")).status).toBe(409);
    expect((await push("qitem-q5", { sourceSession: "orch@rig-a@host-elsewhere" })).status).toBe(409);
    expect(rows()).toBe(1);
  });

  it("a pushed member@rig row (the sender had no id then), then the same seat's item pulled with its host: a conflict, one row", async () => {
    expect((await push("qitem-q6", { sourceSession: "orch@rig-a" }, "host-sender")).status).toBe(201);
    const res = await accept("dell", "qitem-q6", { ...BASE, qitemId: "qitem-q6" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ outcome: "conflict", localQitemId: "qitem-q6" });
    expect(rows()).toBe(1);
  });


  it("host A pushed a job carrying B's actor; B's own job under the same id is a conflict, not acknowledged", async () => {
    expect((await push("qitem-r1", { sourceSession: "orch@rig-a@host-sender" }, "host-a")).status).toBe(201);
    const res = await acceptFrom("dell", "qitem-r1", { ...BASE, qitemId: "qitem-r1" }, "host-sender");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ outcome: "conflict", localQitemId: "qitem-r1" });
    expect((laptop.db.prepare("SELECT COUNT(*) c FROM queue_pull_receipts").get() as { c: number }).c).toBe(0);
    expect(rows()).toBe(1);
  });

  it("pulled with no reported id while the entry declares a stale id; the delayed push is refused, one row", async () => {
    expect((await (await acceptFrom("dell", "qitem-r2", { ...BASE, sourceSession: "orch@rig-a@host-real", qitemId: "qitem-r2" }, null as unknown as string)).json() as { outcome: string }).outcome).toBe("accepted");
    const late = await push("qitem-r2", { sourceSession: "orch@rig-a@host-real" });
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: "pull_receipt_conflict" });
    expect(rows()).toBe(1);
  });

  it("a sender that reports another id than the entry declares is never adopted as the declared sender's push", async () => {
    await laptop.repo.create({ qitemId: "qitem-p7", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", nudge: false });
    const res = await acceptFrom("dell", "qitem-p7", { ...BASE, sourceSession: "orch@rig-a@host-impostor", qitemId: "qitem-p7" }, "host-impostor");
    const json = await res.json() as { outcome: string; localQitemId: string; configFinding?: { code: string } };
    expect(json.outcome).toBe("accepted");
    expect(json.localQitemId).not.toBe("qitem-p7");
    expect(json.configFinding).toMatchObject({ code: "pull_sender_mismatch" });
    expect(laptop.repo.getById(json.localQitemId)!.tags).toContain("pull-sender-mismatch");
    expect(resolvePulledReference(laptop.db, "dell", "qitem-p7", "host-impostor")).toBe(json.localQitemId);
  });

  it("a completed push, then a pull by an entry with no declared hostId: a conflict, one row", async () => {
    expect((await push("qitem-pp")).status).toBe(201);
    const payload = payloadFor({ ...BASE, qitemId: "qitem-pp" });
    const res = await as("host-laptop", () => laptop.app.request("/api/queue/pull/accept", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry: "other", senderHostId: "host-sender", item: { qitemId: "qitem-pp", digest: pullPayloadDigest(payload), payload } }),
    }, LOCAL));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ outcome: "conflict", localQitemId: "qitem-pp" });
    expect(rows()).toBe(1);
  });

  it("a completed push, then the same item pulled (a reported conflict), then the push retried: one row throughout", async () => {
    expect((await push("qitem-three")).status).toBe(201);
    expect(await (await accept("dell", "qitem-three", { ...BASE, qitemId: "qitem-three" })).json()).toMatchObject({ outcome: "conflict", localQitemId: "qitem-three" });
    const retry = await push("qitem-three");
    expect(retry.status).toBeLessThan(300);
    expect(rows()).toBe(1);
  });

  it("the accepted item erased here: its receipt still answers, a same-origin push is refused, an unrelated push makes its row", async () => {
    const pulled = await (await accept("dell", "qitem-e1", { ...BASE, qitemId: "qitem-e1" })).json() as { localQitemId: string };
    const report = await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: pulled.localQitemId, action: "delete" }] } });
    expect(report.error).toBeUndefined();
    expect(rows()).toBe(0);
    // Listed again (a lost acknowledgement): already accepted, never a new row for erased work.
    expect(await (await accept("dell", "qitem-e1", { ...BASE, qitemId: "qitem-e1" })).json()).toMatchObject({ outcome: "already-accepted", localQitemId: pulled.localQitemId });
    expect((await push("qitem-e1")).status).toBe(409);
    expect(rows()).toBe(0);
    expect((await push("qitem-e1", { sourceSession: "orch@rig-a@host-elsewhere" })).status).toBe(201);
    expect(rows()).toBe(1);
  });

  it("a pushed row erased here, then the same item pulled: a conflict before and after the erasure, nothing made again", async () => {
    expect((await push("qitem-e2")).status).toBe(201);
    expect(await (await accept("dell", "qitem-e2", { ...BASE, qitemId: "qitem-e2" })).json()).toMatchObject({ outcome: "conflict", localQitemId: "qitem-e2" });
    const report = await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: "qitem-e2", action: "delete" }] } });
    expect(report.error).toBeUndefined();
    expect(await (await accept("dell", "qitem-e2", { ...BASE, qitemId: "qitem-e2" })).json()).toMatchObject({ outcome: "conflict", message: expect.stringMatching(/erased/) });
    expect(rows()).toBe(0);
  });

  it("an id erased here is not created again by pull: a conflict, nothing written (the marker keeps no origin)", async () => {
    laptop.db.prepare(`INSERT INTO queue_erased_ids (qitem_id, erased_at, reason) VALUES ('qitem-gone', '2026-11-30T00:00:00Z', 'test')`).run();
    const res = await accept("dell", "qitem-gone", { ...BASE, qitemId: "qitem-gone" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ outcome: "conflict", message: expect.stringMatching(/erased/) });
    expect(rows()).toBe(0);
    expect((laptop.db.prepare("SELECT COUNT(*) c FROM queue_pull_receipts").get() as { c: number }).c).toBe(0);
  });

  it("by push, for comparison: the same erased id is refused (qitem_erased)", async () => {
    laptop.db.prepare(`INSERT INTO queue_erased_ids (qitem_id, erased_at, reason) VALUES ('qitem-gone-2', '2026-11-30T00:00:00Z', 'test')`).run();
    const res = await push("qitem-gone-2");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "qitem_erased" });
  });
});

// #3269: queue erasure of an id that exists here only as a staged pull item.
describe("erasure of a staged pull item", () => {
  const staged = (id: string) => stagePull(sender.db, { qitemId: id, receiver: "laptop", payload: payloadFor({ ...BASE, qitemId: id, body: "private words" }) });
  const erase = (id: string, action: "delete" | "scrub", apply = true) =>
    eraseQueue(sender.db, { apply, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: id, action }] } });
  const listing = async () => (await as("host-sender", () => sender.app.request("/api/queue/pull/staged?for=laptop", {}, LOCAL))).json() as Promise<{ items: Array<{ qitemId: string }> }>;
  const stagedCount = (id: string) => (sender.db.prepare("SELECT COUNT(*) c FROM queue_pull_staged WHERE qitem_id = ?").get(id) as { c: number }).c;

  it("erasing a staged-only id removes the item: reported as erased, not listed, not acknowledged, never staged again", async () => {
    const item = staged("qitem-x1").item;
    expect((await listing()).items.map((i) => i.qitemId)).toEqual(["qitem-x1"]);
    const report = await erase("qitem-x1", "delete");
    expect(report.error).toBeUndefined();
    expect(report.qitems).toEqual([{ qitemId: "qitem-x1", action: "delete", state: "staged-pull" }]);
    expect(report.alreadyAbsent).toEqual([]);
    expect(stagedCount("qitem-x1")).toBe(0);
    expect(JSON.stringify(sender.db.prepare("SELECT * FROM queue_pull_staged").all())).not.toContain("private words");
    expect((await listing()).items).toEqual([]);
    // The sender no longer lists or acknowledges it. (A receiver that listed it before the erasure holds its own copy;
    // that copy is the receiver's, and the sender refuses its acknowledgement.)
    expect(ackStagedPulls(sender.db, "laptop", [{ qitemId: "qitem-x1", digest: item.digest }])).toEqual([{ qitemId: "qitem-x1", outcome: "not-staged-for-receiver" }]);
    // A retried create with the same id isn't staged again.
    expect(() => staged("qitem-x1")).toThrow(/erased/);
    expect(stagedCount("qitem-x1")).toBe(0);
  });

  it("a dry run reports the staged item it would erase and removes nothing", async () => {
    staged("qitem-x2");
    const report = await erase("qitem-x2", "delete", false);
    expect(report.qitems).toEqual([{ qitemId: "qitem-x2", action: "delete", state: "staged-pull" }]);
    expect(stagedCount("qitem-x2")).toBe(1);
  });

  it("an item the receiver already accepted keeps today's behaviour: the id is already absent, its id-only record stays", async () => {
    const item = staged("qitem-x3").item;
    expect(ackStagedPulls(sender.db, "laptop", [{ qitemId: "qitem-x3", digest: item.digest }])[0]!.outcome).toBe("accepted");
    const report = await erase("qitem-x3", "delete");
    expect(report.alreadyAbsent).toEqual(["qitem-x3"]);
    expect(report.qitems).toEqual([]);
    expect(stagedCount("qitem-x3")).toBe(1);
    expect(ackStagedPulls(sender.db, "laptop", [{ qitemId: "qitem-x3", digest: item.digest }])[0]!.outcome).toBe("already-accepted");
  });

  it("account deletion removes the waiting staged items its seats sent; items only addressed to a member, others and accepted ones stay", async () => {
    const stageFrom = (id: string, source: string, destination: string) =>
      stagePull(sender.db, { qitemId: id, receiver: "laptop", payload: payloadFor({ ...BASE, qitemId: id, sourceSession: source, destinationSession: destination, body: "private words" }) }).item;
    stageFrom("qitem-m1", "orch@rig-a@host-sender", "dev@rig-b"); // sent by the account's seat (stamped with this host's id)
    stageFrom("qitem-m2", "lead@rig-z@host-sender", "orch@rig-a"); // names the account's seat
    stageFrom("qitem-m3", "lead@rig-z@host-sender", "dev@rig-b"); // another account's work
    const accepted = stageFrom("qitem-m4", "orch@rig-a@host-sender", "dev@rig-b");
    expect(ackStagedPulls(sender.db, "laptop", [{ qitemId: "qitem-m4", digest: accepted.digest }])[0]!.outcome).toBe("accepted");

    const report = await as("host-sender", () => eraseQueue(sender.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "members", members: ["orch@rig-a"] } }));
    expect(report.error).toBeUndefined();
    expect(report.qitems.filter((q) => q.state === "staged-pull").map((q) => q.qitemId)).toEqual(["qitem-m1"]);
    expect(stagedCount("qitem-m1")).toBe(0);
    // Only addressed to a member's name: a seat on the receiving host, another account's item, left and reported.
    expect(stagedCount("qitem-m2")).toBe(1);
    expect(report.mixed).toContainEqual({ qitemId: "qitem-m2", memberEndpoint: "destination" });
    expect(sender.db.prepare("SELECT 1 FROM queue_erased_ids WHERE qitem_id = 'qitem-m2'").get()).toBeUndefined();
    expect(stagedCount("qitem-m3")).toBe(1);
    expect(stagedCount("qitem-m4")).toBe(1);
    expect(JSON.stringify(sender.db.prepare("SELECT payload FROM queue_pull_staged WHERE qitem_id = 'qitem-m1'").all())).not.toContain("private words");
    expect((await listing()).items.map((i) => i.qitemId)).toEqual(["qitem-m2", "qitem-m3"]);
    expect(ackStagedPulls(sender.db, "laptop", [{ qitemId: "qitem-m1", digest: "sha256:any" }])).toEqual([{ qitemId: "qitem-m1", outcome: "not-staged-for-receiver" }]);
    expect(() => stageFrom("qitem-m1", "orch@rig-a@host-sender", "dev@rig-b")).toThrow(/erased/);
  });

  it("a scrub of a staged-only id removes the item and retires the id (no content-free form); a scrub of an unknown id is not found", async () => {
    staged("qitem-x4");
    const report = await erase("qitem-x4", "scrub");
    expect(report.qitems).toEqual([{ qitemId: "qitem-x4", action: "scrub", state: "staged-pull" }]);
    expect(report.gaps).toEqual([]);
    expect(stagedCount("qitem-x4")).toBe(0);
    expect(sender.db.prepare("SELECT 1 FROM queue_erased_ids WHERE qitem_id = 'qitem-x4'").get()).toBeDefined();
    expect(() => staged("qitem-x4")).toThrow(/erased/);
    const none = await erase("qitem-x5", "scrub");
    expect(none.gaps).toEqual([{ code: "not-found", qitemId: "qitem-x5" }]);
  });
  it("an id that is both a queue row and a waiting stage (data from before ids were kept unique): erasure removes both, delete and scrub", async () => {
    for (const [id, action] of [["qitem-y1", "delete"], ["qitem-y2", "scrub"]] as const) {
      // Made directly, as the routes now refuse to make the second one.
      sender.db.prepare(`INSERT INTO queue_pull_staged (qitem_id, receiver, source_session, destination_session, payload, digest, staged_at)
        VALUES (?, 'laptop', 'orch@rig-a@host-sender', 'dev@rig-b', '{"create":{"body":"private words"}}', 'sha256:x', '2026-12-01T00:00:00Z')`).run(id);
      await sender.repo.create({ qitemId: id, sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "row words", nudge: false });
      const report = await erase(id, action);
      expect(report.error).toBeUndefined();
      expect(report.qitems).toContainEqual({ qitemId: id, action, state: "staged-pull" });
      expect(stagedCount(id)).toBe(0);
    }
    expect((await listing()).items).toEqual([]);
  });

  it("one id names one thing: a queue row's id isn't staged, and a staged id isn't made a local row", async () => {
    await sender.repo.create({ qitemId: "qitem-y3", sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "row", nudge: false });
    expect(() => staged("qitem-y3")).toThrow(/already a queue row/);
    staged("qitem-y4");
    const res = await as("host-sender", () => sender.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a" },
      body: JSON.stringify({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "local", nudge: false, qitemId: "qitem-y4" }),
    }, LOCAL));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "qitem_id_reuse" });
  });

  it("a waiting stage whose id was already marked erased (before erasure removed stages) is never listed, acknowledged or restaged", async () => {
    const item = staged("qitem-y5").item;
    sender.db.prepare(`INSERT INTO queue_erased_ids (qitem_id, erased_at, reason) VALUES ('qitem-y5', '2026-12-01T00:00:00Z', 'erase-by-id')`).run();
    expect((await listing()).items).toEqual([]);
    expect(ackStagedPulls(sender.db, "laptop", [{ qitemId: "qitem-y5", digest: item.digest }])).toEqual([{ qitemId: "qitem-y5", outcome: "not-staged-for-receiver" }]);
    expect(() => staged("qitem-y5")).toThrow(/erased/);
    // Erasing the id again removes the body.
    const report = await erase("qitem-y5", "delete");
    expect(report.qitems).toEqual([{ qitemId: "qitem-y5", action: "delete", state: "staged-pull" }]);
    expect(stagedCount("qitem-y5")).toBe(0);
  });

  it("account deletion matches a member listed in host-qualified form, and items to the same seat name on two receivers stay", async () => {
    const stageTo = (id: string, receiver: string, source: string, destination: string) =>
      stagePull(sender.db, { qitemId: id, receiver, payload: payloadFor({ ...BASE, qitemId: id, sourceSession: source, destinationSession: destination, body: "private words" }) });
    stageTo("qitem-y6", "laptop", "orch@rig-a@host-sender", "dev@rig-b");
    stageTo("qitem-y7", "laptop", "lead@rig-z@host-sender", "orch@rig-a");
    stageTo("qitem-y8", "relay-b", "lead@rig-z@host-sender", "orch@rig-a");
    const report = await as("host-sender", () => eraseQueue(sender.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "members", members: ["orch@rig-a@host-sender"] } }));
    expect(report.qitems.filter((q) => q.state === "staged-pull").map((q) => q.qitemId)).toEqual(["qitem-y6"]);
    expect(stagedCount("qitem-y6")).toBe(0);
    expect(stagedCount("qitem-y7") + stagedCount("qitem-y8")).toBe(2);
  });

  it("account deletion finds this host's id in the database when the daemon's own isn't set", async () => {
    sender.db.prepare("INSERT OR REPLACE INTO self_host_identity (singleton, host_id, minted_at, reconciled_at) VALUES (1, 'host-sender', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')").run();
    staged("qitem-y9");
    const report = await eraseQueue(sender.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "members", members: ["orch@rig-a"] } });
    expect(report.qitems.filter((q) => q.state === "staged-pull").map((q) => q.qitemId)).toEqual(["qitem-y9"]);
  });
  // A staged item's ledger line says so: a replay touches only queue_pull_staged and always keeps the id as erased.
  const ledgerEntries = (path: string) => readFileSync(path, "utf-8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  const replay = (db: Database.Database, lines: Array<Record<string, unknown>>) => {
    const commits = lines.filter((l) => l.qitemId === undefined && typeof l.batch === "string").map((l) => ({ batch: l.batch as string, committed: l.committed as boolean }));
    const entries = lines.filter((l) => typeof l.qitemId === "string").map((l) => ({
      qitemId: l.qitemId as string, action: l.action as "delete" | "scrub", batch: l.batch as string,
      ...(l.record === "staged-pull" ? { record: "staged-pull" as const } : {}),
    }));
    return eraseQueue(db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries, commits } });
  };

  it("a replayed staged-only erasure never reaches an unrelated restored row with that id, from the repository or a direct insert", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pull-ledger-"));
    try {
      const ledgerPath = join(dir, "ledger.jsonl");
      stagePull(sender.db, { qitemId: "qitem-z1", receiver: "laptop", payload: payloadFor({ ...BASE, qitemId: "qitem-z1" }) });
      const stagedFrom = (id: string) => stagePull(sender.db, { qitemId: id, receiver: "laptop", payload: payloadFor({ ...BASE, qitemId: id, sourceSession: "orch@rig-a@host-sender" }) });
      stagedFrom("qitem-z2");
      await eraseQueue(sender.db, { apply: true, ledgerPath, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: "qitem-z1", action: "delete" }] } });
      await as("host-sender", () => eraseQueue(sender.db, { apply: true, ledgerPath, nowIso: new Date().toISOString(), scope: { kind: "members", members: ["orch@rig-a"] } }));
      const lines = ledgerEntries(ledgerPath);
      expect(lines.filter((l) => typeof l.qitemId === "string").map((l) => [l.qitemId, l.record])).toEqual([["qitem-z1", "staged-pull"], ["qitem-z2", "staged-pull"]]);

      // A restore holding unrelated work under both ids: one made through the repository, one inserted directly (as a
      // transfer activation does).
      const restored = makeSide(SENDER_REGISTRY);
      try {
        await restored.repo.create({ qitemId: "qitem-z1", sourceSession: "lead@rig-z", destinationSession: "dev@rig-b", body: "other work", nudge: false });
        await restored.repo.create({ qitemId: "qitem-tmp", sourceSession: "lead@rig-z", destinationSession: "dev@rig-b", body: "transferred work", nudge: false });
        restored.db.prepare("UPDATE queue_items SET qitem_id = 'qitem-z2' WHERE qitem_id = 'qitem-tmp'").run();
        const report = await replay(restored.db, lines);
        expect(report.error).toBeUndefined();
        expect(restored.repo.getById("qitem-z1")!.body).toBe("other work");
        expect(restored.repo.getById("qitem-z2")!.body).toBe("transferred work");
        expect(report.qitems).toEqual([]);
        expect(report.alreadyAbsent.sort()).toEqual(["qitem-z1", "qitem-z2"]);
        expect((restored.db.prepare("SELECT COUNT(*) c FROM queue_erased_ids WHERE qitem_id IN ('qitem-z1', 'qitem-z2')").get() as { c: number }).c).toBe(2);
      } finally {
        restored.db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a replayed staged-only scrub on a backup older than the stage still keeps the id as erased", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pull-ledger-"));
    try {
      const ledgerPath = join(dir, "ledger.jsonl");
      stagePull(sender.db, { qitemId: "qitem-z3", receiver: "laptop", payload: payloadFor({ ...BASE, qitemId: "qitem-z3" }) });
      await eraseQueue(sender.db, { apply: true, ledgerPath, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: "qitem-z3", action: "scrub" }] } });
      const lines = ledgerEntries(ledgerPath);
      expect(lines.find((l) => l.qitemId === "qitem-z3")).toMatchObject({ action: "scrub", record: "staged-pull" });
      const older = makeSide(SENDER_REGISTRY);
      try {
        const report = await replay(older.db, lines);
        expect(report.gaps).toEqual([]);
        expect(report.alreadyAbsent).toEqual(["qitem-z3"]);
        expect(older.db.prepare("SELECT 1 FROM queue_erased_ids WHERE qitem_id = 'qitem-z3'").get()).toBeDefined();
        expect(() => stagePull(older.db, { qitemId: "qitem-z3", receiver: "laptop", payload: payloadFor({ ...BASE, qitemId: "qitem-z3" }) })).toThrow(/erased/);
      } finally {
        older.db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the erase route keeps a ledger line's or report entry's staged record", async () => {
    await sender.repo.create({ qitemId: "qitem-z4", sourceSession: "lead@rig-z", destinationSession: "dev@rig-b", body: "keep me", nudge: false });
    const res = await as("host-sender", () => sender.app.request("/api/queue/erase", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "admin@rig-a" },
      body: JSON.stringify({ apply: true, ids: [{ qitemId: "qitem-z4", action: "delete", record: "staged-pull" }, { qitemId: "qitem-z5", action: "delete", state: "staged-pull" }] }),
    }, LOCAL));
    expect(res.status).toBe(200);
    expect(sender.repo.getById("qitem-z4")!.body).toBe("keep me");
  });

  it("an erased waiting stage forms no stuck-sweep group", () => {
    staged("qitem-z6");
    expect(stagedPullGroups(sender.db).map((g) => g.count)).toEqual([1]);
    sender.db.prepare(`INSERT INTO queue_erased_ids (qitem_id, erased_at, reason) VALUES ('qitem-z6', '2026-12-01T00:00:00Z', 'erase-by-id')`).run();
    expect(stagedPullGroups(sender.db)).toEqual([]);
  });
  it("a create that asks for a park isn't staged for a pull receiver: refused with a clear error, nothing staged", async () => {
    for (const park of [{ blockedOn: "external:meeting", wakeAfterSeconds: 600 }, { blockedOn: "external:meeting" }, { wakeAfterSeconds: 600 }]) {
      const res = await as("host-sender", () => sender.app.request("/api/queue/create", {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a" },
        body: JSON.stringify({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "later", hostId: "laptop", qitemId: "qitem-park", ...park }),
      }, LOCAL));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "pull_park_unsupported", message: expect.stringMatching(/pull/) });
      expect(stagedCount("qitem-park")).toBe(0);
    }
    // Without the park, the same create is staged.
    const ok = await as("host-sender", () => sender.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a" },
      body: JSON.stringify({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "later", hostId: "laptop", qitemId: "qitem-park" }),
    }, LOCAL));
    expect(ok.status).toBe(202);
    expect(stagedCount("qitem-park")).toBe(1);
  });
});
