// #3269 review round 1 (b0c832cb): the daemon fixes.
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
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import {
  ackStagedPulls, listStagedPulls, pullPayloadDigest, resolvePulledReference, stagePull, type StagedPullPayload,
} from "../src/domain/queue-pull.js";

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
    expect(resolvePulledReference(laptop.db, "dell", "qitem-parent")).toBe(parent.localQitemId);
    expect(resolvePulledReference(laptop.db, "dell", parent.localQitemId)).toBe(parent.localQitemId);
    expect(resolvePulledReference(laptop.db, "other", "qitem-parent")).toBeNull();
    // A local row with the sender's id that this entry never delivered is never the parent.
    await laptop.repo.create({ qitemId: "qitem-unrelated", sourceSession: "x@y", destinationSession: "dev@rig-b", body: "b", nudge: false });
    expect(resolvePulledReference(laptop.db, "dell", "qitem-unrelated")).toBeNull();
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
    expect(row.tags?.some((t) => t.includes("route"))).toBe(true);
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

// #3269 review round 2 (28123e05).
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

  it("receiver: a pulled id that the same sender pushed here earlier maps to that row; no second row", async () => {
    await laptop.repo.create({ qitemId: "qitem-pushed", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", nudge: false });
    const res = await accept("dell", "qitem-pushed", { ...BASE, qitemId: "qitem-pushed" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ outcome: "already-accepted", localQitemId: "qitem-pushed" });
    expect((laptop.db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c).toBe(1);
    const again = await accept("dell", "qitem-pushed", { ...BASE, qitemId: "qitem-pushed" });
    expect(await again.json()).toMatchObject({ outcome: "already-accepted", localQitemId: "qitem-pushed" });
    expect((laptop.db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c).toBe(1);
  });

  it("receiver: another sender's row with the same id is not this item; it gets its own row", async () => {
    await laptop.repo.create({ qitemId: "qitem-shared", sourceSession: "orch@rig-a@host-elsewhere", destinationSession: "dev@rig-b", body: "x", nudge: false });
    const json = await (await accept("dell", "qitem-shared", { ...BASE, qitemId: "qitem-shared" })).json() as { outcome: string; localQitemId: string };
    expect(json.outcome).toBe("accepted");
    expect(json.localQitemId).not.toBe("qitem-shared");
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

// #3269 pre-round-3 audit: a pushed row is tied to an entry only through the hostId declared on that entry.
describe("a row pushed earlier is matched only through the entry's declared hostId and the same seat", () => {
  const otherAccept = (remoteId: string, create: Record<string, unknown>) => {
    const payload = payloadFor(create);
    return as("host-laptop", () => laptop.app.request("/api/queue/pull/accept", {
      method: "POST", headers: { "Content-Type": "application/json" },
      // "other" declares no hostId, and reports the same id as dell's sender.
      body: JSON.stringify({ entry: "other", senderHostId: "host-sender", item: { qitemId: remoteId, digest: pullPayloadDigest(payload), payload } }),
    }, LOCAL));
  };

  it("another entry that reports the same sender id gets its own row, and no receipt to the pushed row", async () => {
    await laptop.repo.create({ qitemId: "job-1", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "A's work", nudge: false });
    const res = await otherAccept("job-1", { ...BASE, sourceSession: "lead@rig-z@host-sender", body: "B's different work", qitemId: "job-1" });
    const json = await res.json() as { outcome: string; localQitemId: string };
    expect(json.outcome).toBe("accepted");
    expect(json.localQitemId).not.toBe("job-1");
    expect(laptop.repo.getById(json.localQitemId)!.body).toBe("B's different work");
    expect(resolvePulledReference(laptop.db, "other", "job-1")).toBe(json.localQitemId);
  });

  it("the declared entry with another source seat under the same id is a different item: its own row", async () => {
    await laptop.repo.create({ qitemId: "job-2", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", nudge: false });
    const json = await (await accept("dell", "job-2", { ...BASE, sourceSession: "lead@rig-z@host-sender", qitemId: "job-2" })).json() as { outcome: string; localQitemId: string };
    expect(json.outcome).toBe("accepted");
    expect(json.localQitemId).not.toBe("job-2");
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
