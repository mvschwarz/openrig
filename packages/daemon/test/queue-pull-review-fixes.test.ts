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

  it.each([["a fraction", "1.5"], ["a word", "many"], ["zero", "0"]])("route: a limit that is %s is invalid input, never passed to SQLite", async (_label, limit) => {
    const res = await as("host-sender", () => sender.app.request(`/api/queue/pull/staged?for=laptop&limit=${limit}`, {}, LOCAL));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_limit" });
  });

  it("domain: a fractional limit is refused", () => {
    expect(() => listStagedPulls(sender.db, { receiver: "laptop", limit: 1.5 })).toThrow(/whole number/);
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
  it("domain: a remote id maps to its local row; a local id this sender's receipt names stays; anything else is null", async () => {
    const parent = await (await accept("dell", "qitem-parent", { ...BASE, qitemId: "qitem-parent" })).json() as { localQitemId: string };
    expect(resolvePulledReference(laptop.db, "qitem-parent", "host-sender")).toBe(parent.localQitemId);
    expect(resolvePulledReference(laptop.db, parent.localQitemId, "host-sender")).toBe(parent.localQitemId);
    // Another sender's item, or one from a sender that reported no id, never maps through this receipt.
    expect(resolvePulledReference(laptop.db, "qitem-parent", "host-other")).toBeNull();
    expect(resolvePulledReference(laptop.db, parent.localQitemId, "host-other")).toBeNull();
    expect(resolvePulledReference(laptop.db, "qitem-parent", null)).toBeNull();
    // A local row with the sender's id that this sender never delivered is never the parent.
    await laptop.repo.create({ qitemId: "qitem-unrelated", sourceSession: "x@y", destinationSession: "dev@rig-b", body: "b", nudge: false });
    expect(resolvePulledReference(laptop.db, "qitem-unrelated", "host-sender")).toBeNull();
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

describe("the accept route's configuration finding says what happened to the item", () => {
  const fromX = (body: string) => {
    const payload = payloadFor({ ...BASE, body, qitemId: "qitem-cf" });
    return as("host-laptop", () => laptop.app.request("/api/queue/pull/accept", {
      method: "POST", headers: { "Content-Type": "application/json" },
      // dell declares host-sender; this sender reports host-x.
      body: JSON.stringify({ entry: "dell", senderHostId: "host-x", item: { qitemId: "qitem-cf", digest: pullPayloadDigest(payload), payload } }),
    }, LOCAL));
  };

  it.each([
    ["delivered", "first", 200, "The item was delivered and attributed to 'dell'; check the entry."],
    ["already here", "first", 200, /The item was already here as qitem-\S+; check the entry\.$/],
    ["a conflict (409)", "changed", 409, "The item was not delivered: it is a conflict (see the message); check the entry."],
  ] as const)("%s", async (label, body, status, ending) => {
    if (label !== "delivered") await fromX("first");
    const res = await fromX(body);
    expect(res.status).toBe(status);
    const finding = ((await res.json()) as { configFinding: { code: string; message: string } }).configFinding;
    expect(finding.code).toBe("pull_sender_mismatch");
    if (typeof ending === "string") expect(finding.message.endsWith(ending)).toBe(true);
    else expect(finding.message).toMatch(ending);
  });
});

describe("a staged park from an earlier build", () => {
  it.each([["blockedOn", { blockedOn: "external:meeting" }], ["wakeAfterSeconds", { wakeAfterSeconds: 600 }]])(
    "an item staged with %s is refused at accept (pull_park_unsupported), never delivered without it", async (_label, park) => {
      const res = await accept("dell", "qitem-park-old", { ...BASE, qitemId: "qitem-park-old", ...park });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "pull_park_unsupported" });
      expect((laptop.db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c).toBe(0);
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

  it("sender: a retry names its entry by exact id before another entry's hostId, as the normal resolver does", async () => {
    const registry: HostRegistry = {
      hosts: [{ id: "box", transport: "http", url: "http://box:7433", queue_delivery: "pull" }],
      pullReceivers: [{ id: "laptop", hostId: "box", queue_delivery: "pull" }],
    };
    const side = makeSide(registry);
    try {
      const send = () => as("host-sender", () => side.app.request("/api/queue/create", {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a" },
        body: JSON.stringify({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "b", hostId: "box", qitemId: "qitem-exact" }),
      }));
      expect(await (await send()).json()).toMatchObject({ staged: true, receiver: "box" });
      delete (registry.hosts[0] as { queue_delivery?: string }).queue_delivery; // the operator clears pull on box
      const retry = await send();
      expect(retry.status).toBe(202);
      expect(await retry.json()).toMatchObject({ qitemId: "qitem-exact", staged: true, receiver: "box" });
      expect(side.fetchSpy).not.toHaveBeenCalled();
    } finally {
      side.db.close();
    }
  });

  it("sender: a staged create with a scope tag says the scope check was skipped and the row staged, not forwarded", async () => {
    const res = await as("host-sender", () => sender.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a" },
      body: JSON.stringify({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "b", hostId: "laptop", tags: ["mission:m1"] }),
    }));
    expect(res.status).toBe(202);
    const advisories = ((await res.json()) as { advisories?: Array<{ code: string; message: string }> }).advisories ?? [];
    expect(advisories).toContainEqual({ code: "scope_check_skipped", message: "queue create scope check skipped for cross-host write (mission:m1); row was staged here for pull, not forwarded." });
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

// #3269 (maintainer review 7300212648, point 1): an item's identity is (the daemon that sent it, the id it gave it). A
// pull's sender is the id its listing reported; a push's is the daemon that relayed it, recorded with the row. The same
// sender's item is matched across push and pull in either order; the same id from another sender arrives as its own
// row; an item whose sender can't be identified arrives as its own row and the possible duplicate is reported.
describe("one item across push and pull: identity is the sending daemon and its id", () => {
  // The create body a forwarding daemon sends, and stages unchanged for a pull receiver: a forward always carries the
  // cross-host tag.
  const PUSHED = { ...BASE, tags: ["cross-host"] };
  // As a forwarding daemon sends it: the relay header names the daemon that pushed it (by default the source's host;
  // null sends none), with the provenance marker a staged copy carries too.
  const push = (qitemId: string, over: Record<string, unknown> = {}, relay?: string | null) => {
    const source = String(over.sourceSession ?? "orch@rig-a@host-sender");
    const relayedBy = relay === undefined ? source.split("@")[2] : relay;
    return as("host-laptop", () => laptop.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": source,
        ...(relayedBy ? { "X-OpenRig-Relay": relayedBy, "X-OpenRig-Provenance": "transport:v1" } : {}) },
      body: JSON.stringify({ ...PUSHED, qitemId, ...over }),
    }));
  };
  const acceptFrom = (entry: string, remoteId: string, create: Record<string, unknown>, senderHostId: string | null) => {
    const payload = payloadFor(create);
    return as("host-laptop", () => laptop.app.request("/api/queue/pull/accept", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry, senderHostId, item: { qitemId: remoteId, digest: pullPayloadDigest(payload), payload } }),
    }, LOCAL));
  };
  const localCreate = (qitemId: string, headers: Record<string, string>, body: Record<string, unknown> = {}) => as("host-laptop", () => laptop.app.request("/api/queue/create", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "local work", nudge: false, qitemId, ...body }),
  }, LOCAL));
  const rows = () => (laptop.db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c;
  const receipts = () => (laptop.db.prepare("SELECT COUNT(*) c FROM queue_pull_receipts").get() as { c: number }).c;
  const advisoryCodes = async (res: Response) => ((await res.json()) as { advisories?: Array<{ code: string }> }).advisories?.map((a) => a.code) ?? [];
  const outcome = async (res: Response) => (await res.json()) as { outcome: string; localQitemId?: string; possibleDuplicateOf?: string[]; message?: string; configFinding?: { code: string; message: string } };

  describe("the same sender, in either order", () => {
    it.each([
      ["the entry that declares that host", "dell"],
      ["an entry that declares no host (only the reported id counts)", "other"],
    ])("pushed, then pulled through %s: already here as the pushed row, acknowledged, no second row", async (_label, entry) => {
      expect((await push("qitem-same-1")).status).toBe(201);
      for (let n = 0; n < 2; n += 1) {
        // The sender's staged copy of the same create: the same body and provenance as the push.
        const res = await acceptFrom(entry, "qitem-same-1", { ...PUSHED, qitemId: "qitem-same-1" }, "host-sender");
        expect(res.status).toBe(200);
        expect(await outcome(res)).toEqual({ outcome: "already-accepted", localQitemId: "qitem-same-1" });
      }
      expect(rows()).toBe(1);
      expect(receipts()).toBe(0);
    });

    // One create through the real routes, forwarded as a push, then
    // staged after the entry switches to pull. The digest the push recorded is the stage's, so the pull matches it.
    it("a real forward and the sender's later stage of the same create carry one digest; the pull is already here", async () => {
      const registry: HostRegistry = { hosts: [{ id: "laptop-http", hostId: "host-laptop", transport: "http", url: "http://laptop:7433" }] };
      const side = makeSide(registry);
      try {
        const request = { sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "review schedule", hostId: "laptop-http",
          qitemId: "qitem-digest", priority: "urgent", tags: ["schedule"], nudge: false };
        const send = () => as("host-sender", () => side.app.request("/api/queue/create", {
          method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a" }, body: JSON.stringify(request),
        }, LOCAL));
        expect((await send()).status).toBe(201);
        // The forwarded request, delivered to the laptop's create route as it was sent.
        const [, init] = side.fetchSpy.mock.calls[0] as unknown as [URL, RequestInit];
        expect((await as("host-laptop", () => laptop.app.request("/api/queue/create", init))).status).toBe(201);
        Object.assign(registry.hosts[0]!, { queue_delivery: "pull" });
        expect((await send()).status).toBe(202);
        const stage = listStagedPulls(side.db, { receiver: "laptop-http" }).items[0]!;
        expect(laptop.db.prepare("SELECT sender_host_id, digest FROM queue_item_origins WHERE qitem_id = 'qitem-digest'").get())
          .toEqual({ sender_host_id: "host-sender", digest: stage.digest });
        const pulled = await as("host-laptop", () => laptop.app.request("/api/queue/pull/accept", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ entry: "dell", senderHostId: "host-sender", item: { qitemId: stage.qitemId, digest: stage.digest, payload: stage.payload } }),
        }, LOCAL));
        expect(await pulled.json()).toEqual({ outcome: "already-accepted", localQitemId: "qitem-digest" });
        expect(rows()).toBe(1);
      } finally {
        side.db.close();
      }
    });

    it.each([
      ["another body", { body: "changed words" }],
      ["another source seat", { sourceSession: "lead@rig-z@host-sender" }],
      ["another destination", { destinationSession: "qa@rig-b" }],
      ["another priority (outside source, destination and body)", { priority: "urgent" }],
      ["other tags", { tags: ["cross-host", "mission:m2"] }],
    ])("pushed, then pulled from the same sender with %s: a conflict, not acknowledged, no second row", async (_label, change) => {
      expect((await push("qitem-same-2")).status).toBe(201);
      const res = await acceptFrom("dell", "qitem-same-2", { ...PUSHED, ...change, qitemId: "qitem-same-2" }, "host-sender");
      expect(res.status).toBe(409);
      expect(await outcome(res)).toMatchObject({ outcome: "conflict", localQitemId: "qitem-same-2", message: expect.stringMatching(/same sender \(host-sender\) pushed .* with a different payload/) });
      expect(rows()).toBe(1);
      expect(receipts()).toBe(0);
    });

    it.each([
      ["a qualified source", "orch@rig-a@host-sender"],
      ["a bare source", "orch"],
      ["a source naming a third host", "orch@rig-a@host-third"],
    ])("pulled, then pushed by the same sender with %s: refused before anything is written, one row", async (_label, source) => {
      const pulled = await outcome(await acceptFrom("dell", "qitem-same-3", { ...BASE, sourceSession: source, qitemId: "qitem-same-3" }, "host-sender"));
      expect(pulled.outcome).toBe("accepted");
      const late = await push("qitem-same-3", { sourceSession: source }, "host-sender");
      expect(late.status).toBe(409);
      expect(await late.json()).toMatchObject({ error: "pull_receipt_conflict", localQitemId: pulled.localQitemId });
      expect(rows()).toBe(1);
    });

    it("the same sender's push retried: the ordinary retry answer, one row", async () => {
      expect((await push("qitem-same-6")).status).toBe(201);
      const retry = await push("qitem-same-6");
      expect(retry.status).toBe(201);
      expect(retry.headers.get("X-OpenRig-Queue-Created")).toBe("0");
      expect(rows()).toBe(1);
    });

    it("a lost acknowledgement: the same item listed again is already accepted, one row", async () => {
      const first = await outcome(await accept("dell", "qitem-same-4", { ...BASE, qitemId: "qitem-same-4" }));
      const again = await outcome(await accept("dell", "qitem-same-4", { ...BASE, qitemId: "qitem-same-4" }));
      expect(first.outcome).toBe("accepted");
      expect(again).toEqual({ outcome: "already-accepted", localQitemId: first.localQitemId });
      expect(rows()).toBe(1);
    });

    it("two entries that reach the same sender: one row; the second entry's listing is already accepted", async () => {
      const first = await outcome(await acceptFrom("dell", "qitem-same-5", { ...BASE, qitemId: "qitem-same-5" }, "host-sender"));
      const second = await outcome(await acceptFrom("other", "qitem-same-5", { ...BASE, qitemId: "qitem-same-5" }, "host-sender"));
      expect(second).toEqual({ outcome: "already-accepted", localQitemId: first.localQitemId });
      expect(rows()).toBe(1);
    });
  });

  describe("independent senders with one id, equal content included", () => {
    it("pushed by one daemon, then pulled from another: the pulled item is its own row, nothing reported", async () => {
      // Equal id, payload and displayed source: only the sending daemon differs.
      expect((await push("qitem-ind-1", {}, "host-elsewhere")).status).toBe(201);
      const pulled = await outcome(await acceptFrom("dell", "qitem-ind-1", { ...BASE, qitemId: "qitem-ind-1" }, "host-sender"));
      expect(pulled.outcome).toBe("accepted");
      expect(pulled.localQitemId).not.toBe("qitem-ind-1");
      expect(pulled.possibleDuplicateOf).toBeUndefined();
      expect(rows()).toBe(2);
    });

    it("pulled from one daemon, then pushed by another: the push keeps its id, nothing reported", async () => {
      expect((await outcome(await acceptFrom("dell", "qitem-ind-2", { ...BASE, qitemId: "qitem-ind-2" }, "host-sender"))).outcome).toBe("accepted");
      const res = await push("qitem-ind-2", {}, "host-elsewhere");
      expect(res.status).toBe(201);
      expect(await advisoryCodes(res)).not.toContain("possible_duplicate");
      expect(rows()).toBe(2);
    });

    it("a local create here and a pulled item with one id, in either order: two rows, nothing reported", async () => {
      expect((await localCreate("qitem-ind-3", { "X-OpenRig-Session": "orch@rig-a" })).status).toBe(201);
      const pulled = await outcome(await accept("dell", "qitem-ind-3", { ...BASE, qitemId: "qitem-ind-3" }));
      expect(pulled.outcome).toBe("accepted");
      expect(pulled.possibleDuplicateOf).toBeUndefined();
      expect((await outcome(await accept("dell", "qitem-ind-4", { ...BASE, qitemId: "qitem-ind-4" }))).outcome).toBe("accepted");
      const created = await localCreate("qitem-ind-4", { "X-OpenRig-Session": "orch@rig-a" });
      expect(created.status).toBe(201);
      expect(await advisoryCodes(created)).not.toContain("possible_duplicate");
      expect(rows()).toBe(4);
    });

    // A pushed row keeps its sender's id as its own, so a second sender's push under that id can't be another row: it is
    // refused, never absorbed into the first sender's row.
    it.each([
      ["with equal content", {}],
      ["with other endpoints", { destinationSession: "qa@rig-b" }],
    ])("two senders push one id %s: the second is refused (qitem_id_held), the first row unchanged", async (_label, change) => {
      expect((await push("qitem-held-1")).status).toBe(201);
      const before = laptop.repo.getById("qitem-held-1");
      const second = await push("qitem-held-1", change, "host-elsewhere");
      expect(second.status).toBe(409);
      expect(await second.json()).toMatchObject({ error: "qitem_id_held" });
      expect(laptop.repo.getById("qitem-held-1")).toEqual(before);
      expect(laptop.db.prepare("SELECT sender_host_id FROM queue_item_origins WHERE qitem_id = 'qitem-held-1'").get()).toEqual({ sender_host_id: "host-sender" });
      expect(rows()).toBe(1);
    });

    it.each([
      ["a push with no relay after a known sender's push", async () => { expect((await push("qitem-held-2")).status).toBe(201); return push("qitem-held-2", {}, null); }],
      ["a proven local create after a push", async () => { expect((await push("qitem-held-2")).status).toBe(201); return localCreate("qitem-held-2", { "X-OpenRig-Session": "orch@rig-a" }); }],
      ["a push relayed under this host's own id after a proven local create", async () => {
        expect((await localCreate("qitem-held-2", { "X-OpenRig-Session": "orch@rig-a" })).status).toBe(201);
        return push("qitem-held-2", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "other work" }, "host-laptop");
      }],
    ])("%s under the same id: refused, one row", async (_label, run) => {
      const res = await run();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "qitem_id_held" });
      expect(rows()).toBe(1);
    });

    // A row with no recorded sender may be this daemon's own (made through its own paths, or a local create from before
    // senders were recorded) or a legacy pushed row: nothing recorded tells them apart. Each path into such a row:
    describe("a row with no recorded sender (a local row or a legacy pushed row, which can't be told apart)", () => {
      const legacy = (qitemId: string) => laptop.repo.create({ qitemId, ...PUSHED });
      it("a known sender's push into it: refused (qitem_id_held), the row unchanged", async () => {
        await legacy("qitem-nosender-1");
        const before = laptop.repo.getById("qitem-nosender-1");
        const res = await push("qitem-nosender-1");
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: "qitem_id_held" });
        expect(laptop.repo.getById("qitem-nosender-1")).toEqual(before);
        expect(rows()).toBe(1);
      });
      // Only a proven local create is this host's own: a relay that names this host's id is still a relay.
      it.each([
        ["a push relayed under this host's own id", () => push("qitem-nosender-5", {}, "host-laptop")],
        ["a loopback create that carries a relay header with this host's id", () => as("host-laptop", () => laptop.app.request("/api/queue/create", {
          method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a@host-sender", "X-OpenRig-Relay": "host-laptop", "X-OpenRig-Provenance": "transport:v1" },
          body: JSON.stringify({ ...BASE, qitemId: "qitem-nosender-5" }),
        }, LOCAL))],
      ])("%s into it: refused (qitem_id_held), the row unchanged", async (_label, run) => {
        await legacy("qitem-nosender-5");
        const before = laptop.repo.getById("qitem-nosender-5");
        const res = await run();
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: "qitem_id_held" });
        expect(laptop.repo.getById("qitem-nosender-5")).toEqual(before);
        expect(rows()).toBe(1);
      });

      it("a push with no relay (unknown sender) into it: the ordinary retry answer, the existing row returned, one row", async () => {
        await legacy("qitem-nosender-2");
        const before = laptop.repo.getById("qitem-nosender-2");
        const res = await push("qitem-nosender-2", {}, null);
        expect(res.status).toBe(201);
        expect(await res.json()).toMatchObject({ qitemId: "qitem-nosender-2" });
        expect(laptop.repo.getById("qitem-nosender-2")).toEqual(before);
        expect(rows()).toBe(1);
      });
      it("a pull of the same id from a known sender: delivered as its own row and reported as a possible duplicate", async () => {
        await legacy("qitem-nosender-3");
        const pulled = await outcome(await accept("dell", "qitem-nosender-3", { ...BASE, qitemId: "qitem-nosender-3" }));
        expect(pulled).toMatchObject({ outcome: "accepted", possibleDuplicateOf: ["qitem-nosender-3"] });
        expect(pulled.localQitemId).not.toBe("qitem-nosender-3");
        expect(rows()).toBe(2);
      });
      it("a local create retried against a row this daemon made itself: the ordinary retry answer, nothing recorded, one row", async () => {
        await laptop.repo.create({ qitemId: "qitem-nosender-4", sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "local work", nudge: false });
        const before = laptop.repo.getById("qitem-nosender-4");
        const res = await localCreate("qitem-nosender-4", { "X-OpenRig-Session": "orch@rig-a" });
        expect(res.status).toBe(201);
        expect(await res.json()).toMatchObject({ qitemId: "qitem-nosender-4" });
        expect(laptop.repo.getById("qitem-nosender-4")).toEqual(before);
        expect(laptop.db.prepare("SELECT 1 FROM queue_item_origins WHERE qitem_id = 'qitem-nosender-4'").get()).toBeUndefined();
        expect(rows()).toBe(1);
      });
    });

    // The retry fails the insert, so its transaction, with anything this route recorded in it, is rolled back.
    it("a sender's retry with another body leaves the sender and digest recorded for its row unchanged", async () => {
      expect((await push("qitem-own-2")).status).toBe(201);
      const origin = () => laptop.db.prepare("SELECT sender_host_id, digest FROM queue_item_origins WHERE qitem_id = 'qitem-own-2'").get();
      const recorded = origin();
      expect(recorded).toMatchObject({ sender_host_id: "host-sender", digest: expect.any(String) });
      expect((await push("qitem-own-2", { body: "other work" })).status).toBe(201);
      expect(origin()).toEqual(recorded);
      expect(rows()).toBe(1);
    });

    it("an entry repointed to another sender: its item with the same id and payload is its own row; each sender's own retries match", async () => {
      const first = await outcome(await acceptFrom("dell", "qitem-rep", { ...BASE, sourceSession: "orch", qitemId: "qitem-rep" }, "host-sender"));
      const second = await outcome(await acceptFrom("dell", "qitem-rep", { ...BASE, sourceSession: "orch", qitemId: "qitem-rep" }, "host-new"));
      expect(second.outcome).toBe("accepted");
      expect(second.localQitemId).not.toBe(first.localQitemId);
      expect(second.possibleDuplicateOf).toBeUndefined();
      expect(await outcome(await acceptFrom("dell", "qitem-rep", { ...BASE, sourceSession: "orch", qitemId: "qitem-rep" }, "host-sender")))
        .toEqual({ outcome: "already-accepted", localQitemId: first.localQitemId });
      // dell still declares host-sender: the new sender's answers carry the configuration finding.
      expect(await outcome(await acceptFrom("dell", "qitem-rep", { ...BASE, sourceSession: "orch", qitemId: "qitem-rep" }, "host-new")))
        .toMatchObject({ outcome: "already-accepted", localQitemId: second.localQitemId, configFinding: { code: "pull_sender_mismatch" } });
      // A push from either sender is that sender's own item, already here.
      expect((await push("qitem-rep", { sourceSession: "orch" }, "host-sender")).status).toBe(409);
      expect((await push("qitem-rep", { sourceSession: "orch" }, "host-new")).status).toBe(409);
      expect(rows()).toBe(2);
    });

    it("the entry's declared hostId never stands in: pushed by the declared host, pulled from a sender reporting another id, both orders", async () => {
      expect((await push("qitem-decl-1")).status).toBe(201);
      const pulled = await outcome(await acceptFrom("dell", "qitem-decl-1", { ...BASE, qitemId: "qitem-decl-1" }, "host-impostor"));
      expect(pulled).toMatchObject({ outcome: "accepted", configFinding: { code: "pull_sender_mismatch" } });
      expect(pulled.localQitemId).not.toBe("qitem-decl-1");
      expect(laptop.repo.getById(pulled.localQitemId!)!.tags).toContain("pull-sender-mismatch");
      expect((await outcome(await acceptFrom("dell", "qitem-decl-2", { ...BASE, qitemId: "qitem-decl-2" }, "host-impostor"))).outcome).toBe("accepted");
      expect((await push("qitem-decl-2")).status).toBe(201);
      expect(rows()).toBe(4);
    });

    it("a sender's id maps through that sender's own work only: its receipt or its pushed row", async () => {
      const parent = await outcome(await accept("dell", "qitem-parent-a", { ...BASE, qitemId: "qitem-parent-a" }));
      expect((await push("qitem-parent-b")).status).toBe(201);
      expect((await push("qitem-parent-c", {}, "host-elsewhere")).status).toBe(201);
      const child = await outcome(await accept("dell", "qitem-child-a", { ...BASE, qitemId: "qitem-child-a",
        chainOfRecord: ["qitem-parent-a", "qitem-parent-b", "qitem-parent-c"] }));
      expect(laptop.repo.getById(child.localQitemId!)!.chainOfRecord).toEqual([parent.localQitemId, "qitem-parent-b", "pulled:dell:qitem-parent-c"]);
      expect(resolvePulledReference(laptop.db, "qitem-parent-b", "host-sender")).toBe("qitem-parent-b");
      expect(resolvePulledReference(laptop.db, "qitem-parent-b", "host-elsewhere")).toBeNull();
      const stranger = await outcome(await acceptFrom("dell", "qitem-child-b", { ...BASE, qitemId: "qitem-child-b", replyTo: "qitem-parent-a" }, "host-new"));
      expect(laptop.repo.getById(stranger.localQitemId!)!.tags).toContain("pull-reply-to-unresolved:qitem-parent-a");
    });
  });

  describe("a sender that can't be identified: delivered as its own row, the possible duplicate reported", () => {
    it("a sender that reports no id, listed twice: two rows, the second names the first", async () => {
      const first = await outcome(await acceptFrom("dell", "qitem-unk-1", { ...BASE, qitemId: "qitem-unk-1" }, null));
      expect(first.outcome).toBe("accepted");
      expect(first.possibleDuplicateOf).toBeUndefined();
      const again = await outcome(await acceptFrom("dell", "qitem-unk-1", { ...BASE, qitemId: "qitem-unk-1" }, null));
      expect(again).toMatchObject({ outcome: "accepted", possibleDuplicateOf: [first.localQitemId] });
      expect(again.localQitemId).not.toBe(first.localQitemId);
      expect(rows()).toBe(2);
    });

    it("a sender that reports no id, after a row pushed with that id: its own row, the pushed row named", async () => {
      expect((await push("qitem-unk-2")).status).toBe(201);
      const res = await acceptFrom("dell", "qitem-unk-2", { ...BASE, qitemId: "qitem-unk-2" }, null);
      expect(res.status).toBe(200);
      expect(await outcome(res)).toMatchObject({ outcome: "accepted", possibleDuplicateOf: ["qitem-unk-2"],
        possibleDuplicate: { code: "possible_duplicate" } });
      expect(rows()).toBe(2);
    });

    it.each([
      ["created with no recorded sender (before origins were recorded)", async () => { await laptop.repo.create({ qitemId: "qitem-unk-3", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", nudge: false }); }],
      ["pushed with no relay header", async () => { expect((await push("qitem-unk-3", {}, null)).status).toBe(201); }],
      ["a bare body claim over loopback", async () => { expect((await localCreate("qitem-unk-3", {})).status).toBe(201); }],
    ])("a row %s, then the same id pulled from a known sender: its own row, that row named", async (_label, before) => {
      await before();
      const pulled = await outcome(await accept("dell", "qitem-unk-3", { ...BASE, qitemId: "qitem-unk-3" }));
      expect(pulled).toMatchObject({ outcome: "accepted", possibleDuplicateOf: ["qitem-unk-3"] });
      expect(rows()).toBe(2);
    });

    it.each([
      ["a push with no relay header", () => push("qitem-unk-4", { sourceSession: "orch" }, null)],
      ["a relayed push marked origin-unknown", () => as("host-laptop", () => laptop.app.request("/api/queue/create", {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a@host-sender",
          "X-OpenRig-Relay": "host-sender", "X-OpenRig-Origin-Unknown": "true" },
        body: JSON.stringify({ ...BASE, qitemId: "qitem-unk-4", tags: ["cross-host"] }),
      }))],
      ["a create on this machine marked origin-unknown", () => localCreate("qitem-unk-4", { "X-OpenRig-Session": "orch@rig-a", "X-OpenRig-Origin-Unknown": "true" })],
      ["a forward over loopback with no relay header", () => localCreate("qitem-unk-4", {}, { tags: ["cross-host", "from-host:sender-box"] })],
    ])("pulled from a known sender, then %s: created with its id, the pulled row named", async (_label, create) => {
      const pulled = await outcome(await accept("dell", "qitem-unk-4", { ...BASE, qitemId: "qitem-unk-4" }));
      const res = await create();
      expect(res.status).toBe(201);
      const json = await res.json() as { qitemId: string; advisories?: Array<{ code: string; message: string }> };
      expect(json.qitemId).toBe("qitem-unk-4");
      expect(json.advisories).toContainEqual({ code: "possible_duplicate", message: expect.stringContaining(pulled.localQitemId!) });
      expect(rows()).toBe(2);
    });

    it("pulled from a sender that reported no id, then pushed by any daemon: created, the pulled row named", async () => {
      const pulled = await outcome(await acceptFrom("dell", "qitem-unk-5", { ...BASE, qitemId: "qitem-unk-5" }, null));
      const res = await push("qitem-unk-5");
      expect(res.status).toBe(201);
      expect(((await res.json()) as { advisories?: Array<{ code: string; message: string }> }).advisories)
        .toContainEqual({ code: "possible_duplicate", message: expect.stringContaining(pulled.localQitemId!) });
      expect(rows()).toBe(2);
    });

    it("a sender that reports no id, after its earlier delivery of the id was erased here: a conflict, the body isn't stored again", async () => {
      const first = await outcome(await acceptFrom("dell", "qitem-unk-8", { ...BASE, body: "erased words", qitemId: "qitem-unk-8" }, null));
      const report = await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: first.localQitemId!, action: "delete" }] } });
      expect(report.error).toBeUndefined();
      const again = await acceptFrom("dell", "qitem-unk-8", { ...BASE, body: "erased words", qitemId: "qitem-unk-8" }, null);
      expect(again.status).toBe(409);
      expect(await outcome(again)).toMatchObject({ outcome: "conflict", localQitemId: first.localQitemId, message: expect.stringMatching(/was erased/) });
      expect(rows()).toBe(0);
      expect(JSON.stringify(laptop.db.prepare("SELECT * FROM queue_items").all())).not.toContain("erased words");
    });

    const eraseLocal = (qitemId: string, action: "delete" | "scrub") =>
      eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId, action }] } });

    it("a sender that reports no id, after its earlier delivery of the id was scrubbed here: a conflict, the body isn't stored again", async () => {
      const first = await outcome(await acceptFrom("dell", "qitem-unk-10", { ...BASE, body: "scrubbed words", qitemId: "qitem-unk-10" }, null));
      expect((await eraseLocal(first.localQitemId!, "scrub")).error).toBeUndefined();
      const again = await acceptFrom("dell", "qitem-unk-10", { ...BASE, body: "scrubbed words", qitemId: "qitem-unk-10" }, null);
      expect(again.status).toBe(409);
      expect(await outcome(again)).toMatchObject({ outcome: "conflict", localQitemId: first.localQitemId, message: expect.stringMatching(/was erased/) });
      expect(JSON.stringify(laptop.db.prepare("SELECT * FROM queue_items").all())).not.toContain("scrubbed words");
    });

    it("a row with no recorded sender that was scrubbed, then the same id pulled from a known sender: a conflict", async () => {
      await laptop.repo.create({ qitemId: "qitem-unk-11", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "scrubbed words", nudge: false });
      expect((await eraseLocal("qitem-unk-11", "scrub")).error).toBeUndefined();
      const res = await accept("dell", "qitem-unk-11", { ...BASE, body: "scrubbed words", qitemId: "qitem-unk-11" });
      expect(res.status).toBe(409);
      expect(await outcome(res)).toMatchObject({ outcome: "conflict", localQitemId: "qitem-unk-11" });
      expect(rows()).toBe(1);
    });

    it.each([["deleted", "delete" as const], ["scrubbed", "scrub" as const]])(
      "pulled from a sender that reported no id, %s here, then pushed: refused (qitem_erased), nothing stored again", async (_label, action) => {
        const first = await outcome(await acceptFrom("dell", "qitem-unk-12", { ...BASE, body: "erased words", qitemId: "qitem-unk-12" }, null));
        expect((await eraseLocal(first.localQitemId!, action)).error).toBeUndefined();
        const res = await push("qitem-unk-12", { body: "erased words" });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: "qitem_erased", localQitemId: first.localQitemId });
        expect(laptop.repo.getById("qitem-unk-12")).toBeNull();
      });

    it.each([
      ["origin-unknown provenance without the flag", "origin-unknown:v1"],
      ["claimed provenance (a relay of a relay)", "claimed:v1"],
    ])("a relayed push carrying %s has no known sender: created, the pulled row named, no sender recorded", async (_label, provenance) => {
      const pulled = await outcome(await accept("dell", "qitem-unk-9", { ...BASE, qitemId: "qitem-unk-9" }));
      const res = await as("host-laptop", () => laptop.app.request("/api/queue/create", {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a@host-sender",
          "X-OpenRig-Relay": "host-sender", "X-OpenRig-Provenance": provenance },
        body: JSON.stringify({ ...PUSHED, qitemId: "qitem-unk-9" }),
      }));
      expect(res.status).toBe(201);
      expect(((await res.json()) as { advisories?: Array<{ code: string; message: string }> }).advisories)
        .toContainEqual({ code: "possible_duplicate", message: expect.stringContaining(pulled.localQitemId!) });
      expect(laptop.db.prepare("SELECT 1 FROM queue_item_origins WHERE qitem_id = 'qitem-unk-9'").get()).toBeUndefined();
    });

    it("a sender that reports no id has no receipt identity: no replyTo maps through it", async () => {
      await acceptFrom("dell", "qitem-unk-6", { ...BASE, qitemId: "qitem-unk-6" }, null);
      const child = await outcome(await acceptFrom("dell", "qitem-unk-7", { ...BASE, qitemId: "qitem-unk-7", replyTo: "qitem-unk-6" }, null));
      expect(laptop.repo.getById(child.localQitemId!)!.tags).toContain("pull-reply-to-unresolved:qitem-unk-6");
    });
  });

  describe("erasure", () => {
    it("the accepted item erased here: its receipt still answers, the same sender's push is refused, another's makes its row", async () => {
      const pulled = await outcome(await accept("dell", "qitem-e1", { ...BASE, qitemId: "qitem-e1" }));
      const report = await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: pulled.localQitemId!, action: "delete" }] } });
      expect(report.error).toBeUndefined();
      expect(rows()).toBe(0);
      // Listed again (a lost acknowledgement): already accepted, never a new row for erased work.
      expect(await outcome(await accept("dell", "qitem-e1", { ...BASE, qitemId: "qitem-e1" }))).toEqual({ outcome: "already-accepted", localQitemId: pulled.localQitemId });
      expect((await push("qitem-e1")).status).toBe(409);
      expect(rows()).toBe(0);
      expect((await push("qitem-e1", {}, "host-elsewhere")).status).toBe(201);
      expect(rows()).toBe(1);
    });

    it("a pushed row erased here: its recorded sender goes with it, and a pull of the id from any sender is a conflict (the marker keeps no origin)", async () => {
      expect((await push("qitem-e2")).status).toBe(201);
      expect(laptop.db.prepare("SELECT sender_host_id FROM queue_item_origins WHERE qitem_id = 'qitem-e2'").get()).toEqual({ sender_host_id: "host-sender" });
      const report = await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: "qitem-e2", action: "delete" }] } });
      expect(report.error).toBeUndefined();
      expect(laptop.db.prepare("SELECT 1 FROM queue_item_origins WHERE qitem_id = 'qitem-e2'").get()).toBeUndefined();
      for (const sender of ["host-sender", "host-new"]) {
        const res = await acceptFrom("dell", "qitem-e2", { ...BASE, qitemId: "qitem-e2" }, sender);
        expect(res.status).toBe(409);
        expect(await outcome(res)).toMatchObject({ outcome: "conflict", message: expect.stringMatching(/erased/) });
      }
      expect(rows()).toBe(0);
      expect(receipts()).toBe(0);
    });

    it("by push, for comparison: the same erased id is refused (qitem_erased)", async () => {
      laptop.db.prepare(`INSERT INTO queue_erased_ids (qitem_id, erased_at, reason) VALUES ('qitem-gone-2', '2026-11-30T00:00:00Z', 'test')`).run();
      const res = await push("qitem-gone-2");
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "qitem_erased" });
    });
  });
});

// #3269: queue erasure of an id that exists here only as a staged pull item.
describe("erasure of a staged pull item", () => {
  const staged = (id: string) => stagePull(sender.db, { qitemId: id, receiver: "laptop", payload: payloadFor({ ...BASE, qitemId: id, body: "staged words" }) });
  const erase = (id: string, action: "delete" | "scrub", apply = true) =>
    eraseQueue(sender.db, { apply, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: id, action }] } });
  const listing = async () => (await as("host-sender", () => sender.app.request("/api/queue/pull/staged?for=laptop", {}, LOCAL))).json() as Promise<{ items: Array<{ qitemId: string }> }>;
  const stagedCount = (id: string) => (sender.db.prepare("SELECT COUNT(*) c FROM queue_pull_staged WHERE qitem_id = ?").get(id) as { c: number }).c;

  it("erasing a staged-only id removes the item: reported as erased, not listed, not acknowledged, never staged again", async () => {
    const item = staged("qitem-x1").item;
    expect((await listing()).items.map((i) => i.qitemId)).toEqual(["qitem-x1"]);
    const report = await erase("qitem-x1", "delete");
    expect(report.error).toBeUndefined();
    expect(report.qitems).toEqual([{ qitemId: "qitem-x1", action: "delete", state: "staged-pull", record: "staged-pull" }]);
    expect(report.alreadyAbsent).toEqual([]);
    expect(stagedCount("qitem-x1")).toBe(0);
    expect(JSON.stringify(sender.db.prepare("SELECT * FROM queue_pull_staged").all())).not.toContain("staged words");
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
    expect(report.qitems).toEqual([{ qitemId: "qitem-x2", action: "delete", state: "staged-pull", record: "staged-pull" }]);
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
      stagePull(sender.db, { qitemId: id, receiver: "laptop", payload: payloadFor({ ...BASE, qitemId: id, sourceSession: source, destinationSession: destination, body: "staged words" }) }).item;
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
    expect(JSON.stringify(sender.db.prepare("SELECT payload FROM queue_pull_staged WHERE qitem_id = 'qitem-m1'").all())).not.toContain("staged words");
    expect((await listing()).items.map((i) => i.qitemId)).toEqual(["qitem-m2", "qitem-m3"]);
    expect(ackStagedPulls(sender.db, "laptop", [{ qitemId: "qitem-m1", digest: "sha256:any" }])).toEqual([{ qitemId: "qitem-m1", outcome: "not-staged-for-receiver" }]);
    expect(() => stageFrom("qitem-m1", "orch@rig-a@host-sender", "dev@rig-b")).toThrow(/erased/);
  });

  it("a scrub of a staged-only id removes the item and retires the id (no content-free form); a scrub of an unknown id is not found", async () => {
    staged("qitem-x4");
    const report = await erase("qitem-x4", "scrub");
    expect(report.qitems).toEqual([{ qitemId: "qitem-x4", action: "scrub", state: "staged-pull", record: "staged-pull" }]);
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
        VALUES (?, 'laptop', 'orch@rig-a@host-sender', 'dev@rig-b', '{"create":{"body":"staged words"}}', 'sha256:x', '2026-12-01T00:00:00Z')`).run(id);
      await sender.repo.create({ qitemId: id, sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "row words", nudge: false });
      const report = await erase(id, action);
      expect(report.error).toBeUndefined();
      expect(report.qitems).toContainEqual({ qitemId: id, action, state: "staged-pull", record: "staged-pull" });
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
    expect(report.qitems).toEqual([{ qitemId: "qitem-y5", action: "delete", state: "staged-pull", record: "staged-pull" }]);
    expect(stagedCount("qitem-y5")).toBe(0);
  });

  it("account deletion matches a member listed in host-qualified form, and items to the same seat name on two receivers stay", async () => {
    const stageTo = (id: string, receiver: string, source: string, destination: string) =>
      stagePull(sender.db, { qitemId: id, receiver, payload: payloadFor({ ...BASE, qitemId: id, sourceSession: source, destinationSession: destination, body: "staged words" }) });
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
      ...(l.record === "staged-pull" || l.record === "queue-row" ? { record: l.record } : {}),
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

  // A queue row's ledger line carries record queue-row, and its replay touches only queue rows.
  it("an account deletion's queue-row line, replayed, never removes another account's waiting stage with that id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pull-ledger-"));
    try {
      const ledgerPath = join(dir, "ledger.jsonl");
      await sender.repo.create({ qitemId: "qitem-w1", sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "account work", nudge: false });
      const deletion = await eraseQueue(sender.db, { apply: true, ledgerPath, nowIso: new Date().toISOString(), scope: { kind: "members", members: ["orch@rig-a", "dev@rig-a"] } });
      expect(deletion.qitems).toContainEqual(expect.objectContaining({ qitemId: "qitem-w1", record: "queue-row" }));
      const lines = ledgerEntries(ledgerPath);
      expect(lines.find((l) => l.qitemId === "qitem-w1")).toMatchObject({ record: "queue-row" });
      // A restore holding the account's row and, under the same id, another account's waiting stage (inserted directly,
      // as the routes refuse to make both).
      const restored = makeSide(SENDER_REGISTRY);
      try {
        await restored.repo.create({ qitemId: "qitem-w1", sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "account work", nudge: false });
        restored.db.prepare(`INSERT INTO queue_pull_staged (qitem_id, receiver, source_session, destination_session, payload, digest, staged_at)
          VALUES ('qitem-w1', 'laptop', 'lead@rig-z@host-sender', 'dev@rig-b', '{"create":{"body":"other account"}}', 'sha256:x', '2026-12-01T00:00:00Z')`).run();
        const report = await replay(restored.db, lines);
        expect(report.error).toBeUndefined();
        expect(restored.repo.getById("qitem-w1")).toBeNull();
        expect(report.qitems.map((q) => [q.qitemId, q.record])).toEqual([["qitem-w1", "queue-row"]]);
        expect((restored.db.prepare("SELECT COUNT(*) c FROM queue_pull_staged WHERE qitem_id = 'qitem-w1'").get() as { c: number }).c).toBe(1);
      } finally {
        restored.db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["a queue-row record", { record: "queue-row" }, 1],
    ["a ledger line from before records (a batch, no record)", { batch: "b-old" }, 1],
    ["a report entry with a queue row's state", { state: "done" }, 1],
    ["a plain id (a person's choice)", {}, 0],
  ])("the erase route: %s beside a waiting stage with the same id leaves the stage at %d", async (_label, extra, left) => {
    sender.db.prepare(`INSERT INTO queue_pull_staged (qitem_id, receiver, source_session, destination_session, payload, digest, staged_at)
      VALUES ('qitem-w2', 'laptop', 'orch@rig-a@host-sender', 'dev@rig-b', '{"create":{"body":"staged words"}}', 'sha256:x', '2026-12-01T00:00:00Z')`).run();
    if ("batch" in extra) sender.db.prepare("INSERT INTO queue_erasure_batches (batch_id, committed_at) VALUES ('b-old', '2026-12-01T00:00:00Z')").run();
    const res = await as("host-sender", () => sender.app.request("/api/queue/erase", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "admin@rig-a" },
      body: JSON.stringify({ apply: true, ids: [{ qitemId: "qitem-w2", action: "delete", ...extra }] }),
    }, LOCAL));
    expect(res.status).toBe(200);
    expect(stagedCount("qitem-w2")).toBe(left);
  });

  it("domain: a ledger line with a batch and no record (from before records) never reaches a waiting stage", async () => {
    sender.db.prepare(`INSERT INTO queue_pull_staged (qitem_id, receiver, source_session, destination_session, payload, digest, staged_at)
      VALUES ('qitem-w4', 'laptop', 'orch@rig-a@host-sender', 'dev@rig-b', '{"create":{"body":"staged words"}}', 'sha256:x', '2026-12-01T00:00:00Z')`).run();
    sender.db.prepare("INSERT INTO queue_erasure_batches (batch_id, committed_at) VALUES ('b-older', '2026-12-01T00:00:00Z')").run();
    const report = await eraseQueue(sender.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: "qitem-w4", action: "delete", batch: "b-older" }] } });
    expect(report.error).toBeUndefined();
    expect(stagedCount("qitem-w4")).toBe(1);
  });

  it("the erase route refuses a record it doesn't know", async () => {
    const res = await as("host-sender", () => sender.app.request("/api/queue/erase", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "admin@rig-a" },
      body: JSON.stringify({ apply: true, ids: [{ qitemId: "qitem-w3", action: "delete", record: "something-else" }] }),
    }, LOCAL));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "erase_entry_invalid" });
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
